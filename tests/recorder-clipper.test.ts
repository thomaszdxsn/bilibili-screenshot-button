import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  measureMp4DurationSec,
  parseMp4Duration,
  rationalExceedsSeconds
} from "../src/core/clipper/mp4-duration"
import {
  pickSupportedRecorderMime,
  RECORDER_MP4_AV_MIME_CANDIDATES,
  RECORDER_MP4_VIDEO_ONLY_MIME_CANDIDATES,
  recordVideoClip,
  verifyRecordedOutputDuration
} from "../src/core/clipper/recorder-clipper"
import {
  computeOpusPacketDurationNs,
  measureWebmDurationSec,
  parseWebmDuration
} from "../src/core/clipper/webm-duration"

function hasFfmpegAndFfprobe(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" })
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter((p): p is string => Boolean(p))
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  for (const cmd of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      const resolved = execFileSync("which", [cmd], { encoding: "utf8" }).trim()
      if (resolved && existsSync(resolved)) return resolved
    } catch {
      // ignore
    }
  }
  return null
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function mp4Box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength)
  const v = new DataView(out.buffer)
  v.setUint32(0, out.byteLength, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(payload, 8)
  return out
}

function mp4FullBox(type: string, version: number, flags: number, body: Uint8Array): Uint8Array {
  const payload = new Uint8Array(4 + body.byteLength)
  const v = new DataView(payload.buffer)
  v.setUint32(0, ((version & 0xff) << 24) | (flags & 0xffffff), false)
  payload.set(body, 4)
  return mp4Box(type, payload)
}

/**
 * Builds a minimal spec-valid fragmented MP4 (ftyp + moov + moof + mdat) whose
 * `trun` sample durations sum to `durationMs` milliseconds (timescale=1000) and
 * whose sample byte ranges land strictly inside `mdat` payload.
 */
function buildValidSyntheticFmp4(
  durationMs: number,
  options?: {
    tfdtMs?: number
    explicitZeroDur?: boolean
    emptyMdatPayload?: boolean
    shortenMdatPayloadBy?: number
    openEndedMdat?: boolean
    elstEmptyDelayMs?: number
    omitMvhdDur?: boolean
  }
): Uint8Array {
  const ftypPayload = new Uint8Array(12)
  ftypPayload.set([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x6d])
  const ftyp = mp4Box("ftyp", ftypPayload)

  const mvhdBody = new Uint8Array(16)
  new DataView(mvhdBody.buffer).setUint32(8, 1000, false) // timescale = 1000
  new DataView(mvhdBody.buffer).setUint32(12, options?.omitMvhdDur ? 0 : 0, false)
  const mvhd = mp4FullBox("mvhd", 0, 0, mvhdBody)

  const tkhdBody = new Uint8Array(12)
  new DataView(tkhdBody.buffer).setUint32(8, 1, false) // trackId = 1
  const tkhd = mp4FullBox("tkhd", 0, 0, tkhdBody)

  const mdhdBody = new Uint8Array(16)
  new DataView(mdhdBody.buffer).setUint32(8, 1000, false) // timescale = 1000
  const mdhd = mp4FullBox("mdhd", 0, 0, mdhdBody)
  const mdia = mp4Box("mdia", mdhd)

  const trakParts: Uint8Array[] = [tkhd]
  if (options?.elstEmptyDelayMs && options.elstEmptyDelayMs > 0) {
    // 2 v0 elst entries: [empty edit delay, normal 1x edit segment_duration=0 media_time=0]
    const elstBody = new Uint8Array(4 + 2 * 12)
    const ev = new DataView(elstBody.buffer)
    ev.setUint32(0, 2, false)
    ev.setUint32(4, options.elstEmptyDelayMs, false)
    ev.setInt32(8, -1, false)
    ev.setInt16(12, 1, false)
    ev.setInt16(14, 0, false)
    ev.setUint32(16, 0, false)
    ev.setInt32(20, 0, false)
    ev.setInt16(24, 1, false)
    ev.setInt16(26, 0, false)
    trakParts.push(mp4Box("edts", mp4FullBox("elst", 0, 0, elstBody)))
  }
  trakParts.push(mdia)
  const trak = mp4Box("trak", concatBytes(trakParts))

  const trexBody = new Uint8Array(20)
  new DataView(trexBody.buffer).setUint32(0, 1, false) // trackId = 1
  const trex = mp4FullBox("trex", 0, 0, trexBody)
  const mvex = mp4Box("mvex", trex)

  const moov = mp4Box("moov", concatBytes([mvhd, trak, mvex]))

  // tfhd with default-base-is-moof (0x020000)
  const tfhdBody = new Uint8Array(4)
  new DataView(tfhdBody.buffer).setUint32(0, 1, false)
  const tfhd = mp4FullBox("tfhd", 0, 0x020000, tfhdBody)

  const tfdtBody = new Uint8Array(4)
  new DataView(tfdtBody.buffer).setUint32(0, options?.tfdtMs ?? 0, false)
  const tfdt = mp4FullBox("tfdt", 0, 0, tfdtBody)

  // 2 samples totaling `durationMs`, each 4 bytes -> 8 bytes in mdat payload
  const s1 = options?.explicitZeroDur ? 0 : Math.floor(durationMs / 2)
  const s2 = options?.explicitZeroDur ? 0 : durationMs - s1

  // trun with data-offset-present (0x000001) | sample-duration-present (0x000100) | sample-size-present (0x000200)
  const buildTrun = (dataOffset: number) => {
    const trunBody = new Uint8Array(8 + 2 * 8)
    const tv = new DataView(trunBody.buffer)
    tv.setUint32(0, 2, false) // sample_count = 2
    tv.setInt32(4, dataOffset, false) // signed data_offset from moof start
    tv.setUint32(8, s1, false)
    tv.setUint32(12, 4, false)
    tv.setUint32(16, s2, false)
    tv.setUint32(20, 4, false)
    return mp4FullBox("trun", 0, 0x000301, trunBody)
  }

  // First compute moof size so data_offset points exactly to `moof.byteLength + 8` (mdat payload start)
  const probeMoof = mp4Box("moof", mp4Box("traf", concatBytes([tfhd, tfdt, buildTrun(0)])))
  const moof = mp4Box(
    "moof",
    mp4Box("traf", concatBytes([tfhd, tfdt, buildTrun(probeMoof.byteLength + 8)]))
  )

  const mdatPayloadLen = options?.emptyMdatPayload
    ? 0
    : Math.max(0, 8 - (options?.shortenMdatPayloadBy ?? 0))
  const mdat = mp4Box("mdat", new Uint8Array(mdatPayloadLen))
  if (options?.openEndedMdat) {
    new DataView(mdat.buffer).setUint32(0, 0, false)
  }

  return concatBytes([ftyp, moov, moof, mdat])
}

function encodeVintSize(size: number): number[] {
  if (size < 0x7f) return [0x80 | size]
  if (size < 0x3fff) return [0x40 | (size >> 8), size & 0xff]
  if (size < 0x1fffff) return [0x20 | (size >> 16), (size >> 8) & 0xff, size & 0xff]
  return [0x10 | (size >> 24), (size >> 16) & 0xff, (size >> 8) & 0xff, size & 0xff]
}

function encodeUintBE(val: number): number[] {
  if (val <= 0xff) return [val]
  if (val <= 0xffff) return [(val >>> 8) & 0xff, val & 0xff]
  if (val <= 0xffffff) return [(val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]
  return [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]
}

function makeEl(idBytes: number[], payload: number[]): number[] {
  return [...idBytes, ...encodeVintSize(payload.length), ...payload]
}

function asciiBytes(str: string): number[] {
  return Array.from(str, (c) => c.charCodeAt(0))
}

function buildValidSyntheticWebm(
  startMs: number,
  lastBlockStartMs: number,
  frameDurMs = 40,
  options?: { omitDefaultDuration?: boolean; codecId?: string }
): Uint8Array {
  const ebmlHeader = makeEl([0x1a, 0x45, 0xdf, 0xa3], [
    ...makeEl([0x42, 0x86], [0x01]),
    ...makeEl([0x42, 0x82], asciiBytes("webm"))
  ])

  const infoEl = makeEl([0x15, 0x49, 0xa9, 0x66], [
    ...makeEl([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40])
  ])

  const trackFields: number[] = [
    ...makeEl([0xd7], [1]),
    ...makeEl([0x86], asciiBytes(options?.codecId ?? "V_VP9"))
  ]
  if (!options?.omitDefaultDuration) {
    trackFields.push(...makeEl([0x23, 0xe3, 0x83], encodeUintBE(frameDurMs * 1_000_000)))
  }
  const tracksEl = makeEl([0x16, 0x54, 0xae, 0x6b], makeEl([0xae], trackFields))

  const makeSimpleBlock = (trackNum: number, relTs: number): number[] => {
    const hi = (relTs >> 8) & 0xff
    const lo = relTs & 0xff
    return makeEl([0xa3], [0x80 | trackNum, hi, lo, 0x80, 0x00])
  }

  const cluster1 = makeEl([0x1f, 0x43, 0xb6, 0x75], [
    ...makeEl([0xe7], encodeUintBE(startMs)),
    ...makeSimpleBlock(1, 0),
    ...makeSimpleBlock(1, frameDurMs)
  ])

  const cluster2Start = Math.max(startMs, lastBlockStartMs - frameDurMs)
  const cluster2 = makeEl([0x1f, 0x43, 0xb6, 0x75], [
    ...makeEl([0xe7], encodeUintBE(cluster2Start)),
    ...makeSimpleBlock(1, 0),
    ...makeSimpleBlock(1, lastBlockStartMs - cluster2Start)
  ])

  const segment = makeEl(
    [0x18, 0x53, 0x80, 0x67],
    [...infoEl, ...tracksEl, ...cluster1, ...cluster2]
  )
  return new Uint8Array([...ebmlHeader, ...segment])
}

function buildSingleBlockWebm(params: {
  codecId: string
  defaultDurationNs?: number
  clusterTsMs: number
  blockPayload: number[]
}): Uint8Array {
  const ebmlHeader = makeEl([0x1a, 0x45, 0xdf, 0xa3], [
    ...makeEl([0x42, 0x86], [0x01]),
    ...makeEl([0x42, 0x82], asciiBytes("webm"))
  ])
  const infoEl = makeEl([0x15, 0x49, 0xa9, 0x66], [
    ...makeEl([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40])
  ])
  const trackFields: number[] = [
    ...makeEl([0xd7], [1]),
    ...makeEl([0x86], asciiBytes(params.codecId))
  ]
  if (params.defaultDurationNs !== undefined) {
    trackFields.push(...makeEl([0x23, 0xe3, 0x83], encodeUintBE(params.defaultDurationNs)))
  }
  const tracksEl = makeEl([0x16, 0x54, 0xae, 0x6b], makeEl([0xae], trackFields))
  const cluster = makeEl([0x1f, 0x43, 0xb6, 0x75], [
    ...makeEl([0xe7], encodeUintBE(params.clusterTsMs)),
    ...makeEl([0xa3], params.blockPayload)
  ])
  const segment = makeEl([0x18, 0x53, 0x80, 0x67], [...infoEl, ...tracksEl, ...cluster])
  return new Uint8Array([...ebmlHeader, ...segment])
}

class MockVideoElement extends EventTarget {
  public currentTime = 0
  public duration = 400
  public readyState = 4
  public videoWidth = 1280
  public videoHeight = 720
  public paused = false
  public playbackRate = 1
  public trackStopped = false

  public pause = vi.fn(() => {
    this.paused = true
  })
  public play = vi.fn(async () => {
    this.paused = false
  })
  public captureStream(): MediaStream {
    const track = {
      readyState: "live",
      stop: () => {
        this.trackStopped = true
        track.readyState = "ended"
      }
    }
    return {
      getTracks: () => [track],
      getVideoTracks: () => [track],
      getAudioTracks: () => [track]
    } as unknown as MediaStream
  }
}

async function runRealChromeMediaRecorderCases(
  chromePath: string,
  cases: Array<{ key: string; candidates: readonly string[]; withAudio: boolean }>
): Promise<Record<string, { selectedMime: string; actualMime: string; bytes: Uint8Array }>> {
  const userData = mkdtempSync(join(tmpdir(), "bilishot-chrome-mr-"))
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--remote-debugging-pipe",
      "--autoplay-policy=no-user-gesture-required",
      "--use-fake-ui-for-media-stream",
      `--user-data-dir=${userData}`,
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] }
  )

  const pipeWrite = proc.stdio[3] as NodeJS.WritableStream | null
  const pipeRead = proc.stdio[4] as NodeJS.ReadableStream | null
  if (!pipeWrite || !pipeRead) {
    proc.kill("SIGKILL")
    rmSync(userData, { recursive: true, force: true })
    throw new Error("Failed to open Chrome --remote-debugging-pipe streams")
  }

  let stderrBuf = ""
  proc.stderr?.on("data", (d) => {
    stderrBuf += d.toString()
  })

  try {
    let nextId = 1
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
    let rawBuf: Buffer = Buffer.alloc(0)

    pipeRead.on("data", (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk])
      let nulIdx: number
      while ((nulIdx = rawBuf.indexOf(0)) !== -1) {
        const text = rawBuf.subarray(0, nulIdx).toString("utf8")
        rawBuf = rawBuf.subarray(nulIdx + 1)
        const msg = JSON.parse(text) as {
          id?: number
          result?: unknown
          error?: { message?: string }
        }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!
          pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
          else p.resolve(msg.result)
        }
      }
    })

    proc.once("exit", (code) => {
      for (const p of pending.values()) {
        p.reject(new Error(`Chrome exited early (${String(code)}): ${stderrBuf}`))
      }
      pending.clear()
    })

    const cdp = (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string
    ) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP call timed out: ${method} (${stderrBuf})`))
        }, 25_000)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolve(v as Record<string, unknown>)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          }
        })
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
        pipeWrite.write(`${JSON.stringify(payload)}\0`)
      })

    const targetRes = await cdp("Target.createTarget", { url: "about:blank" })
    const targetId = String(targetRes.targetId || "")
    const attachRes = await cdp("Target.attachToTarget", { targetId, flatten: true })
    const sessionId = String(attachRes.sessionId || "")

    await cdp("Runtime.enable", {}, sessionId)
    const evalOut = await cdp(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
        const specs = ${JSON.stringify(cases)};
        async function recordOne(mime, withAudio) {
          const canvas = document.createElement("canvas");
          canvas.width = 64;
          canvas.height = 36;
          const ctx = canvas.getContext("2d");
          let frame = 0;
          const drawTimer = setInterval(() => {
            ctx.fillStyle = frame++ % 2 === 0 ? "#00a1d6" : "#fb7299";
            ctx.fillRect(0, 0, 64, 36);
          }, 40);

          const vStream = canvas.captureStream(25);
          const tracks = [...vStream.getVideoTracks()];
          let actx = null;
          if (withAudio) {
            actx = new AudioContext();
            const osc = actx.createOscillator();
            const dest = actx.createMediaStreamDestination();
            osc.frequency.value = 440;
            osc.connect(dest);
            osc.start();
            tracks.push(...dest.stream.getAudioTracks());
          }
          const stream = new MediaStream(tracks);
          const chunks = [];
          try {
            const mr = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 500_000 });
            mr.ondataavailable = (ev) => {
              if (ev.data && ev.data.size > 0) chunks.push(ev.data);
            };
            return await new Promise((resolve, reject) => {
              mr.onstop = async () => {
                const blob = new Blob(chunks, { type: mr.mimeType || mime });
                const buf = new Uint8Array(await blob.arrayBuffer());
                let bin = "";
                for (let i = 0; i < buf.length; i += 0x8000) {
                  bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
                }
                resolve({ selectedMime: mime, actualMime: mr.mimeType || mime, b64: btoa(bin) });
              };
              mr.onerror = (ev) => reject(new Error(ev?.error?.message || "MediaRecorder error"));
              mr.start(250);
              setTimeout(() => mr.stop(), 850);
            });
          } finally {
            clearInterval(drawTimer);
            for (const t of tracks) t.stop();
            if (actx) await actx.close();
          }
        }

        const out = {};
        for (const s of specs) {
          const picked = s.candidates.find((c) => MediaRecorder.isTypeSupported(c));
          if (!picked) {
            throw new Error("No supported MIME for " + s.key + " from " + JSON.stringify(s.candidates));
          }
          out[s.key] = await recordOne(picked, s.withAudio);
        }
        return out;
      })()`
      },
      sessionId
    )

    const resultObj = (evalOut.result as { value?: Record<string, { selectedMime: string; actualMime: string; b64: string }> })
      ?.value
    if (!resultObj) {
      throw new Error(`Chrome MediaRecorder evaluate failed: ${JSON.stringify(evalOut)}`)
    }

    const decoded: Record<string, { selectedMime: string; actualMime: string; bytes: Uint8Array }> = {}
    for (const [k, v] of Object.entries(resultObj)) {
      decoded[k] = {
        selectedMime: v.selectedMime,
        actualMime: v.actualMime,
        bytes: new Uint8Array(Buffer.from(v.b64, "base64"))
      }
    }
    return decoded
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL")
      await new Promise<void>((r) => proc.once("exit", () => r()))
    }
    try {
      rmSync(userData, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    } catch {
      // Chrome helper subprocesses may release profile locks asynchronously on Linux/macOS CI
    }
  }
}

describe("Real Chrome MediaRecorder.start(250) MP4 end-to-end verification & strict <= 300.0s fMP4 fence", () => {
  it("records real video-only and AV streams in Headless Chrome MediaRecorder.start(250), passes parseMp4Duration + ffprobe + ffmpeg -xerror, and rejects 1-byte truncation", async () => {
    const chromePath = findChromeBinary()
    const hasTools = hasFfmpegAndFfprobe()
    if (process.env.CI) {
      expect(chromePath).not.toBeNull()
      expect(hasTools).toBe(true)
    }
    if (!chromePath || !hasTools) return

    const recordings = await runRealChromeMediaRecorderCases(chromePath, [
      { key: "default_av", candidates: RECORDER_MP4_AV_MIME_CANDIDATES, withAudio: true },
      { key: "default_video_only", candidates: RECORDER_MP4_VIDEO_ONLY_MIME_CANDIDATES, withAudio: false },
      { key: "vp9_opus_mp4", candidates: ["video/mp4;codecs=vp9,opus"], withAudio: true },
      { key: "vp9_only_mp4", candidates: ["video/mp4;codecs=vp9"], withAudio: false }
    ])

    const dir = mkdtempSync(join(tmpdir(), "bilishot-chrome-check-"))
    let allPassed = false
    try {
      for (const [key, rec] of Object.entries(recordings)) {
        expect(rec.actualMime.toLowerCase()).toContain("mp4")
        expect(rec.bytes.byteLength).toBeGreaterThan(200)

        const filePath = join(dir, `${key}.mp4`)
        writeFileSync(filePath, rec.bytes)

        // 1) Strict FFmpeg decode asserting BOTH exit status 0 AND empty stderr.
        //    Pass `-fps_mode passthrough -enc_time_base -1` so the `null` muxer preserves the
        //    demuxer's exact 30kHz/48kHz timebase instead of quantizing VFR frames to coarse
        //    1/r_frame_rate integer ticks (which caused false `3 >= 3` muxer warnings on valid VFR MP4s).
        const decodeProc = spawnSync(
          "ffmpeg",
          [
            "-v",
            "error",
            "-xerror",
            "-i",
            filePath,
            "-map",
            "0",
            "-fps_mode",
            "passthrough",
            "-enc_time_base",
            "-1",
            "-f",
            "null",
            "-"
          ],
          { encoding: "utf8" }
        )
        const decodeStderr = (decodeProc.stderr || "").trim()
        if (decodeProc.status !== 0 || decodeStderr !== "") {
          throw new Error(
            `FFmpeg decode failed for [${key}] (selectedMime=${rec.selectedMime}, actualMime=${rec.actualMime}, kept=${filePath}): status=${String(
              decodeProc.status
            )}, stderr=${decodeStderr}`
          )
        }

        // 2) Verify ffprobe stream list (video-only vs AV), strictly monotonic per-stream packet DTS,
        //    AND exact duration match with parseMp4Duration.
        const probeJson = JSON.parse(
          execFileSync(
            "ffprobe",
            [
              "-v",
              "error",
              "-show_entries",
              "format=duration:stream=index,codec_type,codec_name:packet=stream_index,dts",
              "-of",
              "json",
              filePath
            ],
            { encoding: "utf8" }
          )
        ) as {
          format?: { duration?: string }
          streams?: Array<{ index?: number; codec_type?: string; codec_name?: string }>
          packets?: Array<{ stream_index?: number; dts?: string | number }>
        }
        const streamTypes = (probeJson.streams ?? []).map((s) => s.codec_type)
        expect(streamTypes).toContain("video")
        if (key === "default_av" || key === "vp9_opus_mp4") {
          expect(streamTypes).toContain("audio")
        } else {
          expect(streamTypes).not.toContain("audio")
        }

        // Explicitly assert every packet has valid stream_index & dts, every expected stream has >=1 packet,
        // and every recorded stream's raw packet DTS is strictly monotonically increasing!
        const expectedStreamIndices = (probeJson.streams ?? [])
          .filter((s) => s.codec_type === "video" || s.codec_type === "audio")
          .map((s) => s.index)
          .filter((idx): idx is number => typeof idx === "number")
        expect(expectedStreamIndices.length).toBe(
          key === "default_av" || key === "vp9_opus_mp4" ? 2 : 1
        )

        const lastDtsByStream = new Map<number, number>()
        const packetCountByStream = new Map<number, number>()
        const packets = probeJson.packets ?? []
        expect(packets.length).toBeGreaterThan(0)
        for (let pIdx = 0; pIdx < packets.length; pIdx++) {
          const pkt = packets[pIdx]
          if (typeof pkt.stream_index !== "number" || pkt.dts === undefined) {
            throw new Error(
              `Packet #${pIdx} missing stream_index or dts in [${key}] (selectedMime=${rec.selectedMime}, kept=${filePath}): ${JSON.stringify(pkt)}`
            )
          }
          const dtsNum = Number(pkt.dts)
          if (!Number.isFinite(dtsNum)) {
            throw new Error(
              `Packet #${pIdx} has non-finite dts in [${key}] stream ${pkt.stream_index} (selectedMime=${rec.selectedMime}, kept=${filePath}): ${String(pkt.dts)}`
            )
          }
          const prev = lastDtsByStream.get(pkt.stream_index)
          if (prev !== undefined && dtsNum <= prev) {
            throw new Error(
              `Non-monotonic packet DTS in [${key}] stream ${pkt.stream_index} (selectedMime=${rec.selectedMime}, kept=${filePath}): prev=${prev}, cur=${dtsNum}`
            )
          }
          lastDtsByStream.set(pkt.stream_index, dtsNum)
          packetCountByStream.set(
            pkt.stream_index,
            (packetCountByStream.get(pkt.stream_index) ?? 0) + 1
          )
        }
        for (const sIdx of expectedStreamIndices) {
          expect(packetCountByStream.get(sIdx) ?? 0).toBeGreaterThanOrEqual(1)
        }

        const probeSec = Number.parseFloat(probeJson.format?.duration || "0")
        const parsed = parseMp4Duration(rec.bytes)
        expect(parsed).not.toBeNull()
        expect(parsed!.fragmentCount).toBeGreaterThanOrEqual(1)
        expect(parsed!.totalSampleCount).toBeGreaterThan(0)
        expect(parsed!.durationSec).toBeGreaterThan(0.4)
        expect(parsed!.durationSec).toBeLessThan(3.0)
        expect(Math.abs(parsed!.durationSec - probeSec)).toBeLessThan(0.15)

        // 3) Passes verifyRecordedOutputDuration
        expect(
          verifyRecordedOutputDuration({
            wallElapsedSec: 1.0,
            rawMediaElapsedSec: 1.0,
            mediaDurationSec: parsed!.durationSec
          }).valid
        ).toBe(true)

        // 4) Truncating the final 1 byte (mfra/mdat physical truncation) MUST fail closed
        const trunc1 = rec.bytes.subarray(0, rec.bytes.length - 1)
        expect(parseMp4Duration(trunc1)).toBeNull()
        expect(
          verifyRecordedOutputDuration({
            wallElapsedSec: 1.0,
            rawMediaElapsedSec: 1.0,
            mediaDurationSec: measureMp4DurationSec(trunc1)
          }).valid
        ).toBe(false)
      }
      allPassed = true
    } finally {
      // Preserve failing sample files for ffprobe triage; clean up on pass.
      if (allPassed) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }, 45_000)

  it("enforces unified movie timeline (edts/elst & delayed tracks), mdat payload coverage, explicit-zero rejection, and <= 300.0s zero-grace fence on real FFmpeg fMP4", () => {
    // 1) Synthetic mdat payload & timeline edge-case checks (Blockers 1 & 2)
    expect(measureMp4DurationSec(buildValidSyntheticFmp4(300_000, { omitMvhdDur: true }))).toBe(300)
    const over1ms = parseMp4Duration(buildValidSyntheticFmp4(300_001, { omitMvhdDur: true }))
    expect(over1ms).not.toBeNull()
    expect(rationalExceedsSeconds(over1ms!.exactDuration, 300)).toBe(true)
    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 1,
        rawMediaElapsedSec: 1,
        mediaDurationSec: over1ms!.durationSec
      }).valid
    ).toBe(false)

    // Delayed track via non-zero tfdt (299.5s + 1.0s = 300.5s) MUST NOT be zeroed per-track!
    const delayedTfdt = parseMp4Duration(buildValidSyntheticFmp4(1_000, { tfdtMs: 299_500 }))
    expect(delayedTfdt).not.toBeNull()
    expect(delayedTfdt!.durationSec).toBeCloseTo(300.5, 2)
    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 1,
        rawMediaElapsedSec: 1,
        mediaDurationSec: delayedTfdt!.durationSec
      }).valid
    ).toBe(false)

    // Delayed track via `edts/elst` empty edit (299.5s delay + 1.0s media = 300.5s) MUST reject!
    const delayedElst = parseMp4Duration(
      buildValidSyntheticFmp4(1_000, { elstEmptyDelayMs: 299_500 })
    )
    expect(delayedElst).not.toBeNull()
    expect(delayedElst!.durationSec).toBeCloseTo(300.5, 2)
    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 1,
        rawMediaElapsedSec: 1,
        mediaDurationSec: delayedElst!.durationSec
      }).valid
    ).toBe(false)

    // Blocker 2: Empty mdat payload, 1-byte shortened mdat payload (valid box length!), open-ended size=0 box, explicit 0 sample_duration -> ALL return null!
    expect(parseMp4Duration(buildValidSyntheticFmp4(1_000, { emptyMdatPayload: true }))).toBeNull()
    expect(parseMp4Duration(buildValidSyntheticFmp4(1_000, { shortenMdatPayloadBy: 1 }))).toBeNull()
    expect(parseMp4Duration(buildValidSyntheticFmp4(1_000, { openEndedMdat: true }))).toBeNull()
    expect(parseMp4Duration(buildValidSyntheticFmp4(1_000, { explicitZeroDur: true }))).toBeNull()

    const hasTools = hasFfmpegAndFfprobe()
    if (process.env.CI) {
      expect(hasTools).toBe(true)
    }
    if (!hasTools) return

    const dir = mkdtempSync(join(tmpdir(), "bilishot-fmp4-300-"))
    try {
      // 2) Real FFmpeg H.264/AAC fMP4 with 1s video + 299.5s-delayed 1s audio -> ffprobe ~300.5s -> HARD REJECT!
      const delayedAudioPath = join(dir, "delayed_audio.mp4")
      execFileSync(
        "ffmpeg",
        [
          "-v", "error", "-y",
          "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=10:d=1.0",
          "-itsoffset", "299.5",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.0",
          "-c:v", "libx264", "-preset", "ultrafast",
          "-c:a", "aac",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          delayedAudioPath
        ],
        { stdio: "ignore" }
      )
      const delayedDec = spawnSync(
        "ffmpeg",
        ["-v", "error", "-xerror", "-i", delayedAudioPath, "-map", "0", "-f", "null", "-"],
        { encoding: "utf8" }
      )
      expect(delayedDec.status).toBe(0)
      expect((delayedDec.stderr || "").trim()).toBe("")
      const delayedAudioBytes = new Uint8Array(readFileSync(delayedAudioPath))
      const parsedDelayedAudio = parseMp4Duration(delayedAudioBytes)
      expect(parsedDelayedAudio).not.toBeNull()
      expect(parsedDelayedAudio!.durationSec).toBeGreaterThan(300.0)
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 1.0,
          rawMediaElapsedSec: 1.0,
          mediaDurationSec: parsedDelayedAudio!.durationSec
        }).valid
      ).toBe(false)

      // 3) Real FFmpeg delayed video track (299.5s video delay + 1s audio) -> HARD REJECT!
      const delayedVideoPath = join(dir, "delayed_video.mp4")
      execFileSync(
        "ffmpeg",
        [
          "-v", "error", "-y",
          "-itsoffset", "299.5",
          "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=10:d=1.0",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.0",
          "-c:v", "libx264", "-preset", "ultrafast",
          "-c:a", "aac",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          delayedVideoPath
        ],
        { stdio: "ignore" }
      )
      const parsedDelayedVideo = parseMp4Duration(new Uint8Array(readFileSync(delayedVideoPath)))
      expect(parsedDelayedVideo).not.toBeNull()
      expect(parsedDelayedVideo!.durationSec).toBeGreaterThan(300.0)
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 1.0,
          rawMediaElapsedSec: 1.0,
          mediaDurationSec: parsedDelayedVideo!.durationSec
        }).valid
      ).toBe(false)

      // 4) Real FFmpeg 300.0s fMP4 (empty_moov -> no mvhd/mehd duration) -> PASS
      const f300 = join(dir, "fmp4_300.mp4")
      execFileSync(
        "ffmpeg",
        [
          "-v", "error", "-y",
          "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=5:d=300.0",
          "-c:v", "libx264", "-preset", "ultrafast", "-g", "25",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          f300
        ],
        { stdio: "ignore" }
      )
      const bytes300 = new Uint8Array(readFileSync(f300))
      const parsed300 = parseMp4Duration(bytes300)
      expect(parsed300).not.toBeNull()
      expect(parsed300!.durationSec).toBeCloseTo(300.0, 2)
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 299.9,
          rawMediaElapsedSec: 299.9,
          mediaDurationSec: parsed300!.durationSec
        }).valid
      ).toBe(true)

      // 5) Real FFmpeg 300.2s fMP4 -> HARD REJECT + physical truncation of mfra & mdat + emptied mdat box -> null!
      const f300_2 = join(dir, "fmp4_300_2.mp4")
      execFileSync(
        "ffmpeg",
        [
          "-v", "error", "-y",
          "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=5:d=300.2",
          "-c:v", "libx264", "-preset", "ultrafast", "-g", "25",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          f300_2
        ],
        { stdio: "ignore" }
      )
      const bytes300_2 = new Uint8Array(readFileSync(f300_2))
      const parsed300_2 = parseMp4Duration(bytes300_2)
      expect(parsed300_2).not.toBeNull()
      expect(parsed300_2!.durationSec).toBeGreaterThan(300.0)
      expect(parsed300_2!.durationSec).toBeCloseTo(300.2, 1)
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 299.8,
          rawMediaElapsedSec: 299.8,
          mediaDurationSec: parsed300_2!.durationSec
        }).valid
      ).toBe(false)

      // Physical 1-byte truncation of trailing mfra -> null
      expect(parseMp4Duration(bytes300_2.subarray(0, bytes300_2.length - 1))).toBeNull()

      // Rebuild file with last mdat payload emptied (keeping valid box length 8!) -> MUST return null!
      const view300 = new DataView(bytes300_2.buffer, bytes300_2.byteOffset, bytes300_2.byteLength)
      const rebuiltParts: Uint8Array[] = []
      let p = 0
      let emptiedOne = false
      while (p + 8 <= bytes300_2.length) {
        const sz = view300.getUint32(p, false)
        const tp = String.fromCharCode(
          bytes300_2[p + 4],
          bytes300_2[p + 5],
          bytes300_2[p + 6],
          bytes300_2[p + 7]
        )
        if (tp === "mdat" && !emptiedOne) {
          emptiedOne = true
          rebuiltParts.push(mp4Box("mdat", new Uint8Array(0)))
        } else {
          rebuiltParts.push(bytes300_2.subarray(p, p + sz))
        }
        p += sz
      }
      expect(emptiedOne).toBe(true)
      expect(parseMp4Duration(concatBytes(rebuiltParts))).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 25_000)

  it("handles natural ended early stop, rejects >300s drift, corrupt MP4, unsupported browser, forward seek, and start() throw cleanup", async () => {
    const origMR = globalThis.MediaRecorder

    try {
      let nowClock = 1000
      let nextMockMp4Bytes: Uint8Array = buildValidSyntheticFmp4(12_000)
      let activeRecorder: {
        state: string
        mimeType: string
        ondataavailable: ((e: { data: Blob }) => void) | null
        onstop: (() => void) | null
        onerror: (() => void) | null
        start: () => void
        stop: () => void
      } | null = null

      class MockMp4MediaRecorder {
        public static isTypeSupported(mime: string) {
          return mime.startsWith("video/mp4")
        }
        public state = "inactive"
        public mimeType = "video/mp4;codecs=avc1.42E01E,mp4a.40.2"
        public ondataavailable: ((e: { data: Blob }) => void) | null = null
        public onstop: (() => void) | null = null
        public onerror: (() => void) | null = null
        constructor() {
          activeRecorder = this
        }
        public start() {
          this.state = "recording"
        }
        public stop() {
          if (this.state === "inactive") return
          this.state = "inactive"
          const bytes = nextMockMp4Bytes
          const copy = bytes.slice()
          this.ondataavailable?.({
            data: new Blob([copy.buffer as ArrayBuffer], { type: this.mimeType })
          })
          this.onstop?.()
        }
      }

      Object.defineProperty(globalThis, "MediaRecorder", {
        value: MockMp4MediaRecorder,
        configurable: true
      })

      expect(pickSupportedRecorderMime(true)).toBe("video/mp4;codecs=avc1.42E01E,mp4a.40.2")
      expect(pickSupportedRecorderMime(false)).toBe("video/mp4;codecs=avc1.42E01E")

      // 1) Natural `ended` early stop succeeds (ext === "mp4"), stops capture tracks, and restores playing state
      const video1 = new MockVideoElement()
      video1.currentTime = 10
      video1.paused = false

      const recPromise = recordVideoClip({
        video: video1 as unknown as HTMLVideoElement,
        startSec: 10,
        endSec: 40,
        nowMs: () => nowClock
      })

      await new Promise((r) => setTimeout(r, 20))
      nowClock += 12_000
      video1.currentTime = 22
      video1.dispatchEvent(new Event("ended"))

      const res1 = await recPromise
      expect(res1.ext).toBe("mp4")
      expect(res1.actualEndSec - res1.actualStartSec).toBeCloseTo(12, 1)
      expect(video1.trackStopped).toBe(true)
      expect(video1.play).toHaveBeenCalledTimes(2)

      // 2) > 300.0s recorded MP4 (300.2s) MUST be hard rejected even when timers claim 299.8s
      nowClock = 1000
      nextMockMp4Bytes = buildValidSyntheticFmp4(300_200)
      const video2 = new MockVideoElement()
      video2.currentTime = 0
      const recPromise2 = recordVideoClip({
        video: video2 as unknown as HTMLVideoElement,
        startSec: 0,
        endSec: 300,
        nowMs: () => nowClock
      })
      await new Promise((r) => setTimeout(r, 20))
      nowClock += 299_800
      video2.currentTime = 299.8
      video2.dispatchEvent(new Event("ended"))
      await expect(recPromise2).rejects.toThrow("300.0 秒")
      expect(video2.trackStopped).toBe(true)

      // 3) Truncated / corrupt MP4 fails closed even when timers say 5s
      nowClock = 1000
      const full12 = buildValidSyntheticFmp4(12_000)
      nextMockMp4Bytes = full12.subarray(0, full12.length - 1)
      const videoCorrupt = new MockVideoElement()
      videoCorrupt.currentTime = 10
      const recCorrupt = recordVideoClip({
        video: videoCorrupt as unknown as HTMLVideoElement,
        startSec: 10,
        endSec: 20,
        nowMs: () => nowClock
      })
      await new Promise((r) => setTimeout(r, 20))
      nowClock += 5_000
      videoCorrupt.currentTime = 15
      videoCorrupt.dispatchEvent(new Event("ended"))
      await expect(recCorrupt).rejects.toThrow("无法解析并验证")
      expect(videoCorrupt.trackStopped).toBe(true)

      // 4) Forward manual seek INSIDE [A, B] aborts immediately
      nowClock = 1000
      nextMockMp4Bytes = buildValidSyntheticFmp4(12_000)
      const video3 = new MockVideoElement()
      video3.currentTime = 10
      const recPromise3 = recordVideoClip({
        video: video3 as unknown as HTMLVideoElement,
        startSec: 10,
        endSec: 50,
        nowMs: () => nowClock
      })
      await new Promise((r) => setTimeout(r, 20))
      video3.currentTime = 25
      video3.dispatchEvent(new Event("seeking"))
      await expect(recPromise3).rejects.toThrow("手动拖动")
      expect(video3.trackStopped).toBe(true)

      // 5) Synchronous throw inside `recorder.start()` cleans up tracks & timers
      class ThrowingStartRecorder extends MockMp4MediaRecorder {
        public override start(): void {
          throw new Error("Hardware encoder busy")
        }
      }
      Object.defineProperty(globalThis, "MediaRecorder", {
        value: ThrowingStartRecorder,
        configurable: true
      })
      const video4 = new MockVideoElement()
      video4.currentTime = 5
      await expect(
        recordVideoClip({
          video: video4 as unknown as HTMLVideoElement,
          startSec: 5,
          endSec: 20,
          nowMs: () => nowClock
        })
      ).rejects.toThrow("Hardware encoder busy")
      expect(video4.trackStopped).toBe(true)
      expect(activeRecorder).not.toBeNull()

      // 6) Browser with WebM-only MediaRecorder (no MP4 support) fails fast instead of recording an unverifiable WebM
      class WebmOnlyRecorder {
        public static isTypeSupported(mime: string) {
          return mime.startsWith("video/webm")
        }
      }
      Object.defineProperty(globalThis, "MediaRecorder", {
        value: WebmOnlyRecorder,
        configurable: true
      })
      expect(pickSupportedRecorderMime(true)).toBe("")
      const video5 = new MockVideoElement()
      await expect(
        recordVideoClip({
          video: video5 as unknown as HTMLVideoElement,
          startSec: 5,
          endSec: 20,
          nowMs: () => nowClock
        })
      ).rejects.toThrow("无法录制视频")
    } finally {
      Object.defineProperty(globalThis, "MediaRecorder", {
        value: origMR,
        configurable: true
      })
    }
  })
})

describe("Strict EBML WebM parser, lacing/Opus proof, truncation rejection & <= 300.0s zero-grace fence", () => {
  it("enforces strict <= 300.0s zero-grace ceiling, rejects unproven tail samples without guessing, and validates Xiph / Fixed-size / EBML lacing", () => {
    const webm300 = buildValidSyntheticWebm(0, 299_960, 40)
    expect(measureWebmDurationSec(webm300)).toBeCloseTo(300.0, 3)

    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 300.0,
        rawMediaElapsedSec: 300.0,
        webmDurationSec: 300.0
      }).valid
    ).toBe(true)

    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 299.5,
        rawMediaElapsedSec: 299.5,
        webmDurationSec: 300.01
      }).valid
    ).toBe(false)

    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 299.9,
        rawMediaElapsedSec: 299.9,
        webmDurationSec: 300.2
      }).valid
    ).toBe(false)

    const unprovenVfr = buildValidSyntheticWebm(0, 10_000, 40, { omitDefaultDuration: true })
    expect(parseWebmDuration(unprovenVfr)).toBeNull()
    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 10,
        rawMediaElapsedSec: 10,
        webmDurationSec: measureWebmDurationSec(unprovenVfr)
      }).valid
    ).toBe(false)

    expect(parseWebmDuration(webm300.subarray(0, webm300.length - 1))).toBeNull()

    const opus20msToc = (31 << 3) | 0
    expect(computeOpusPacketDurationNs(new Uint8Array([opus20msToc, 0xaa]), 0, 2)).toBe(20_000_000)

    const xiphWebm = buildSingleBlockWebm({
      codecId: "A_OPUS",
      clusterTsMs: 1000,
      blockPayload: [
        0x81, 0x00, 0x00, 0x02,
        0x02,
        0x02, 0x02,
        opus20msToc, 0x01,
        opus20msToc, 0x02,
        opus20msToc, 0x03
      ]
    })
    expect(measureWebmDurationSec(xiphWebm)).toBeCloseTo(0.06, 4)

    const fixedLaceWebm = buildSingleBlockWebm({
      codecId: "V_VP9",
      defaultDurationNs: 40_000_000,
      clusterTsMs: 0,
      blockPayload: [0x81, 0x00, 0x00, 0x04, 0x01, 0xaa, 0xbb, 0xcc, 0xdd]
    })
    expect(measureWebmDurationSec(fixedLaceWebm)).toBeCloseTo(0.08, 4)

    const badFixedLace = buildSingleBlockWebm({
      codecId: "V_VP9",
      defaultDurationNs: 40_000_000,
      clusterTsMs: 0,
      blockPayload: [0x81, 0x00, 0x00, 0x04, 0x01, 0xaa, 0xbb, 0xcc]
    })
    expect(parseWebmDuration(badFixedLace)).toBeNull()

    const ebmlLaceWebm = buildSingleBlockWebm({
      codecId: "V_VP9",
      defaultDurationNs: 20_000_000,
      clusterTsMs: 0,
      blockPayload: [
        0x81, 0x00, 0x00, 0x06,
        0x02,
        0x82,
        0xc0,
        0x01, 0x02,
        0x03, 0x04, 0x05,
        0x06, 0x07
      ]
    })
    expect(measureWebmDurationSec(ebmlLaceWebm)).toBeCloseTo(0.06, 4)

    const garbage = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x1f, 0x43, 0xb6, 0x75, 0x00, 0x01])
    expect(parseWebmDuration(garbage)).toBeNull()
  })

  it("accurately measures real FFmpeg VP9/Opus WebM (12.0s, streamed 300.0s pass, streamed 300.2s hard reject, and 1-byte truncated streamed 300.2s strictly returns null)", () => {
    const hasTools = hasFfmpegAndFfprobe()
    if (process.env.CI) {
      expect(hasTools).toBe(true)
    }
    if (!hasTools) return

    const dir = mkdtempSync(join(tmpdir(), "bilishot-webm-"))
    try {
      const probeDuration = (filePath: string): number => {
        const out = execFileSync(
          "ffprobe",
          ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath],
          { encoding: "utf8" }
        ).trim()
        return Number.parseFloat(out)
      }

      const f12 = join(dir, "clip12.webm")
      execFileSync(
        "ffmpeg",
        [
          "-v", "error", "-y",
          "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=10:d=12.0",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12.0",
          "-c:v", "libvpx-vp9", "-cpu-used", "8", "-deadline", "realtime",
          "-c:a", "libopus",
          f12
        ],
        { stdio: "ignore" }
      )
      const probe12 = probeDuration(f12)
      const parsed12 = parseWebmDuration(new Uint8Array(readFileSync(f12)))
      expect(parsed12).not.toBeNull()
      expect(parsed12!.sampleEndSec).toBeGreaterThanOrEqual(11.8)
      expect(parsed12!.sampleEndSec).toBeLessThanOrEqual(12.2)
      expect(Math.abs(parsed12!.durationSec - probe12)).toBeLessThan(0.15)

      const streamed12Bytes = execFileSync("ffmpeg", [
        "-v", "error",
        "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=10:d=12.0",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12.0",
        "-c:v", "libvpx-vp9", "-cpu-used", "8", "-deadline", "realtime",
        "-c:a", "libopus",
        "-f", "webm", "pipe:1"
      ])
      const parsed12Stream = parseWebmDuration(new Uint8Array(streamed12Bytes))
      expect(parsed12Stream).not.toBeNull()
      expect(parsed12Stream!.infoDurationSec).toBeNull()
      expect(parsed12Stream!.durationSec).toBeGreaterThanOrEqual(11.8)
      expect(parsed12Stream!.durationSec).toBeLessThanOrEqual(12.2)

      const streamed300Bytes = execFileSync("ffmpeg", [
        "-v", "error",
        "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=5:d=300.0",
        "-c:v", "libvpx-vp9", "-cpu-used", "8", "-deadline", "realtime", "-threads", "4",
        "-f", "webm", "pipe:1"
      ])
      const parsed300Stream = parseWebmDuration(new Uint8Array(streamed300Bytes))
      expect(parsed300Stream).not.toBeNull()
      expect(parsed300Stream!.infoDurationSec).toBeNull()
      expect(parsed300Stream!.durationSec).toBeCloseTo(300.0, 2)
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 299.9,
          rawMediaElapsedSec: 299.9,
          webmDurationSec: parsed300Stream!.durationSec
        }).valid
      ).toBe(true)

      const streamed300_2Bytes = new Uint8Array(
        execFileSync("ffmpeg", [
          "-v", "error",
          "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=5:d=300.2",
          "-c:v", "libvpx-vp9", "-cpu-used", "8", "-deadline", "realtime", "-threads", "4",
          "-f", "webm", "pipe:1"
        ])
      )
      const parsed300_2Stream = parseWebmDuration(streamed300_2Bytes)
      expect(parsed300_2Stream).not.toBeNull()
      expect(parsed300_2Stream!.infoDurationSec).toBeNull()
      expect(parsed300_2Stream!.durationSec).toBeGreaterThan(300.0)
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 299.8,
          rawMediaElapsedSec: 299.8,
          webmDurationSec: parsed300_2Stream!.durationSec
        }).valid
      ).toBe(false)

      const truncatedBy1Byte = streamed300_2Bytes.subarray(0, streamed300_2Bytes.length - 1)
      expect(parseWebmDuration(truncatedBy1Byte)).toBeNull()
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 299.8,
          rawMediaElapsedSec: 299.8,
          webmDurationSec: measureWebmDurationSec(truncatedBy1Byte)
        }).valid
      ).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 25_000)

  it("T4: parseMp4Duration fails closed on unsupported trun version (!= 0/1) and multiple/interleaved finite elst edits", () => {
    const makeBox = (type: string, payload: Uint8Array): Uint8Array => {
      const out = new Uint8Array(8 + payload.length)
      const dv = new DataView(out.buffer)
      dv.setUint32(0, out.length, false)
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
      out.set(payload, 8)
      return out
    }
    const concat = (...parts: Uint8Array[]): Uint8Array => {
      const total = parts.reduce((s, p) => s + p.length, 0)
      const out = new Uint8Array(total)
      let off = 0
      for (const p of parts) {
        out.set(p, off)
        off += p.length
      }
      return out
    }
    const makeFullBoxPayload = (ver: number, flags: number, body: Uint8Array): Uint8Array => {
      const out = new Uint8Array(4 + body.length)
      out[0] = ver
      out[1] = (flags >>> 16) & 0xff
      out[2] = (flags >>> 8) & 0xff
      out[3] = flags & 0xff
      out.set(body, 4)
      return out
    }
    const u32be = (...nums: number[]): Uint8Array => {
      const out = new Uint8Array(nums.length * 4)
      const dv = new DataView(out.buffer)
      nums.forEach((n, i) => dv.setUint32(i * 4, n >>> 0, false))
      return out
    }

    const ftyp = makeBox("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]))
    // mvhd v0: timescale = 1000, duration = 1000 (1s)
    const mvhd = makeBox("mvhd", makeFullBoxPayload(0, 0, u32be(0, 0, 1000, 1000)))
    // tkhd v0: track_ID = 1
    const tkhd = makeBox("tkhd", makeFullBoxPayload(0, 3, u32be(0, 0, 1, 0, 1000)))
    // mdhd v0: timescale = 1000, duration = 1000
    const mdhd = makeBox("mdhd", makeFullBoxPayload(0, 0, u32be(0, 0, 1000, 1000)))
    const mdia = makeBox("mdia", mdhd)
    // trex: track_ID=1, default_sample_description_index=1, default_sample_duration=500, default_sample_size=4, default_sample_flags=0
    const trex = makeBox("trex", makeFullBoxPayload(0, 0, u32be(1, 1, 500, 4, 0)))
    const mvex = makeBox("mvex", trex)

    const buildFragment = (trunVersion: number) => {
      // tfhd: flags = 0x020000 (default-base-is-moof), track_ID=1
      const tfhd = makeBox("tfhd", makeFullBoxPayload(0, 0x020000, u32be(1)))
      const tfdt = makeBox("tfdt", makeFullBoxPayload(0, 0, u32be(0)))
      // Compute moof size first so trun data_offset points exactly to mdat payload (moof.length + 8)
      const placeholderTrun = makeBox("trun", makeFullBoxPayload(trunVersion, 0x000001, u32be(2, 0)))
      const moofSize = 8 + 8 + tfhd.length + tfdt.length + placeholderTrun.length
      const trun = makeBox(
        "trun",
        makeFullBoxPayload(trunVersion, 0x000001, u32be(2, moofSize + 8))
      )
      const traf = makeBox("traf", concat(tfhd, tfdt, trun))
      const moof = makeBox("moof", traf)
      const mdat = makeBox("mdat", new Uint8Array(8)) // 2 samples * 4 bytes
      return concat(moof, mdat)
    }

    // 1) Valid trun version 0 -> parses cleanly (1.0s)
    const validTrak = makeBox("trak", concat(tkhd, mdia))
    const validMoov = makeBox("moov", concat(mvhd, validTrak, mvex))
    const validMp4 = concat(ftyp, validMoov, buildFragment(0))
    expect(parseMp4Duration(validMp4)?.durationSec).toBeCloseTo(1.0, 2)

    // 2) Unsupported trun version 2 -> MUST fail closed (null)
    const badTrunMp4 = concat(ftyp, validMoov, buildFragment(2))
    expect(parseMp4Duration(badTrunMp4)).toBeNull()

    // 3) Multiple finite elst media edits -> MUST fail closed (null)
    const multiEditElst = makeBox(
      "elst",
      makeFullBoxPayload(
        0,
        0,
        u32be(
          2, // entry_count = 2
          500, 0, 0x00010000, // edit 1: 500ms at media_time 0
          500, 500, 0x00010000 // edit 2: 500ms at media_time 500
        )
      )
    )
    const multiEdts = makeBox("edts", multiEditElst)
    const multiEditTrak = makeBox("trak", concat(tkhd, multiEdts, mdia))
    const multiEditMoov = makeBox("moov", concat(mvhd, multiEditTrak, mvex))
    const multiEditMp4 = concat(ftyp, multiEditMoov, buildFragment(0))
    expect(parseMp4Duration(multiEditMp4)).toBeNull()

    // 4) Interleaved media edit followed by empty dwell edit -> MUST fail closed (null)
    const interleavedElst = makeBox(
      "elst",
      makeFullBoxPayload(
        0,
        0,
        u32be(
          2,
          500, 0, 0x00010000, // media edit
          250, 0xffffffff, 0x00010000 // trailing empty edit
        )
      )
    )
    const interleavedTrak = makeBox("trak", concat(tkhd, makeBox("edts", interleavedElst), mdia))
    const interleavedMoov = makeBox("moov", concat(mvhd, interleavedTrak, mvex))
    const interleavedMp4 = concat(ftyp, interleavedMoov, buildFragment(0))
    expect(parseMp4Duration(interleavedMp4)).toBeNull()
  })
})
