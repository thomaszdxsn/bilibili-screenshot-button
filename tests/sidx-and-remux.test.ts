import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { remuxDashToMp4 } from "../src/core/clipper/mp4-remuxer"
import {
  parseBoxes,
  parseByteRangeString,
  parseSidxBox,
  readInt32BE,
  selectBestDashStreams,
  selectSegmentsForRange
} from "../src/core/clipper/sidx-parser"
import type { CapturedPlayInfo } from "../src/core/clipper/types"

function writeU32(buf: Uint8Array, offset: number, val: number): void {
  const v = val >>> 0
  buf[offset] = (v >>> 24) & 0xff
  buf[offset + 1] = (v >>> 16) & 0xff
  buf[offset + 2] = (v >>> 8) & 0xff
  buf[offset + 3] = v & 0xff
}

function writeI32(buf: Uint8Array, offset: number, val: number): void {
  const v = val | 0
  buf[offset] = (v >>> 24) & 0xff
  buf[offset + 1] = (v >>> 16) & 0xff
  buf[offset + 2] = (v >>> 8) & 0xff
  buf[offset + 3] = v & 0xff
}

function writeU64(buf: Uint8Array, offset: number, val: bigint): void {
  writeU32(buf, offset, Number((val >> 32n) & 0xffffffffn))
  writeU32(buf, offset + 4, Number(val & 0xffffffffn))
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length)
  writeU32(out, 0, out.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(payload, 8)
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

function buildSyntheticSidxV0(
  timescale: number,
  earliestPts: number,
  firstOffset: number,
  refs: Array<{
    size: number
    duration: number
    sap: boolean
    sapType?: number
    refType?: number
  }>,
  version = 0
): Uint8Array {
  const payload = new Uint8Array(24 + refs.length * 12)
  payload[0] = version
  writeU32(payload, 4, 1)
  writeU32(payload, 8, timescale)
  writeU32(payload, 12, earliestPts)
  writeU32(payload, 16, firstOffset)
  payload[22] = (refs.length >>> 8) & 0xff
  payload[23] = refs.length & 0xff

  let pos = 24
  for (const r of refs) {
    const w0 = (((r.refType ?? 0) & 1) << 31) | (r.size & 0x7fffffff)
    const sapType = r.sapType ?? (r.sap ? 1 : 0)
    const w2 = ((r.sap ? 1 : 0) << 31) | ((sapType & 0x7) << 28)
    writeU32(payload, pos, w0 >>> 0)
    writeU32(payload, pos + 4, r.duration)
    writeU32(payload, pos + 8, w2 >>> 0)
    pos += 12
  }
  return makeBox("sidx", payload)
}

function buildSyntheticSidxV1(
  timescale: number,
  earliestPts: bigint,
  firstOffset: bigint,
  refs: Array<{ size: number; duration: number; sap: boolean }>
): Uint8Array {
  const payload = new Uint8Array(32 + refs.length * 12)
  payload[0] = 1
  writeU32(payload, 4, 1)
  writeU32(payload, 8, timescale)
  writeU64(payload, 12, earliestPts)
  writeU64(payload, 20, firstOffset)
  payload[30] = (refs.length >>> 8) & 0xff
  payload[31] = refs.length & 0xff

  let pos = 32
  for (const r of refs) {
    writeU32(payload, pos, r.size & 0x7fffffff)
    writeU32(payload, pos + 4, r.duration)
    writeU32(payload, pos + 8, r.sap ? 0x90000000 : 0x00000000)
    pos += 12
  }
  return makeBox("sidx", payload)
}

function buildSyntheticInit(trackId: number, mediaTimescale: number): Uint8Array {
  const ftyp = makeBox("ftyp", new Uint8Array(16))

  const mvhdPayload = new Uint8Array(100)
  writeU32(mvhdPayload, 12, 1000)
  writeU32(mvhdPayload, 16, 60000)
  writeU32(mvhdPayload, 96, 2)
  const mvhd = makeBox("mvhd", mvhdPayload)

  const tkhdPayload = new Uint8Array(84)
  writeU32(tkhdPayload, 12, trackId)
  writeU32(tkhdPayload, 20, 60000)
  const tkhd = makeBox("tkhd", tkhdPayload)

  const mdhdPayload = new Uint8Array(24)
  writeU32(mdhdPayload, 12, mediaTimescale)
  writeU32(mdhdPayload, 16, 60 * mediaTimescale)
  const mdhd = makeBox("mdhd", mdhdPayload)

  const minf = makeBox("minf", makeBox("stbl", new Uint8Array(0)))
  const mdia = makeBox("mdia", concat(mdhd, minf))
  const edts = makeBox("edts", new Uint8Array(16))
  const trak = makeBox("trak", concat(tkhd, edts, mdia))

  const trexPayload = new Uint8Array(24)
  writeU32(trexPayload, 4, trackId)
  writeU32(trexPayload, 8, 1)
  writeU32(trexPayload, 12, Math.round(mediaTimescale / 30))
  const mvex = makeBox("mvex", makeBox("trex", trexPayload))

  const moov = makeBox("moov", concat(mvhd, trak, mvex))
  return concat(ftyp, moov)
}

function buildSyntheticFragment(
  trackId: number,
  seq: number,
  baseDecodeTime: number,
  sampleDuration: number,
  sampleCount: number,
  sampleSize: number,
  options: { insertFreeBoxBytes?: number; trunVersion?: number; mdatBytesOverride?: number } = {}
): Uint8Array {
  const mfhdPayload = new Uint8Array(8)
  writeU32(mfhdPayload, 4, seq)
  const mfhd = makeBox("mfhd", mfhdPayload)

  const tfhdPayload = new Uint8Array(16)
  tfhdPayload[1] = 0x02 // default-base-is-moof
  tfhdPayload[3] = 0x18 // default-sample-duration | default-sample-size
  writeU32(tfhdPayload, 4, trackId)
  writeU32(tfhdPayload, 8, sampleDuration)
  writeU32(tfhdPayload, 12, sampleSize)
  const tfhd = makeBox("tfhd", tfhdPayload)

  const tfdtPayload = new Uint8Array(8)
  writeU32(tfdtPayload, 4, baseDecodeTime)
  const tfdt = makeBox("tfdt", tfdtPayload)

  const trunPayload = new Uint8Array(12)
  trunPayload[0] = options.trunVersion ?? 0
  trunPayload[3] = 0x01 // data-offset-present
  writeU32(trunPayload, 4, sampleCount)
  const trun = makeBox("trun", trunPayload)

  const traf = makeBox("traf", concat(tfhd, tfdt, trun))
  const moof = makeBox("moof", concat(mfhd, traf))

  const freeBox =
    options.insertFreeBoxBytes && options.insertFreeBoxBytes >= 8
      ? makeBox("free", new Uint8Array(options.insertFreeBoxBytes - 8))
      : new Uint8Array(0)

  writeI32(moof, moof.length - 4, moof.length + freeBox.length + 8)

  const mdatLen =
    options.mdatBytesOverride !== undefined
      ? options.mdatBytesOverride
      : sampleCount * sampleSize
  const mdatPayload = new Uint8Array(mdatLen)
  const mdat = makeBox("mdat", mdatPayload)

  return concat(moof, freeBox, mdat)
}

function injectFreeBoxBetweenMoofAndMdat(buf: Uint8Array, freeBoxSize = 24): Uint8Array {
  const boxes = parseBoxes(buf)
  const outParts: Uint8Array[] = []
  const freeBox = makeBox("free", new Uint8Array(freeBoxSize - 8))

  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]
    if (b.type === "moof" && boxes[i + 1]?.type === "mdat") {
      const moofCopy = buf.slice(b.offset, b.end)
      const moofChildren = parseBoxes(moofCopy, b.headerSize, moofCopy.length)
      for (const c of moofChildren) {
        if (c.type !== "traf") continue
        const trafChildren = parseBoxes(moofCopy, c.offset + c.headerSize, c.end)
        for (const tc of trafChildren) {
          if (tc.type !== "trun") continue
          const p = tc.offset + tc.headerSize
          const flags =
            (moofCopy[p + 1] << 16) | (moofCopy[p + 2] << 8) | moofCopy[p + 3]
          if (flags & 0x000001) {
            const orig = readInt32BE(moofCopy, p + 8)
            writeI32(moofCopy, p + 8, orig + freeBoxSize)
          }
        }
      }
      outParts.push(moofCopy, freeBox)
    } else {
      outParts.push(buf.slice(b.offset, b.end))
    }
  }
  return concat(...outParts)
}

function hasFfmpegAndFfprobe(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" })
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

/**
 * P1-10: Strict full-stream decode check using `spawnSync` + `-xerror` + `-map 0`,
 * asserting BOTH exit code 0 AND empty `stderr` (never checking stdout by mistake!).
 */
function assertStrictFfmpegDecode(filePath: string): void {
  const proc = spawnSync(
    "ffmpeg",
    ["-v", "error", "-xerror", "-i", filePath, "-map", "0", "-f", "null", "-"],
    { encoding: "utf8" }
  )
  expect(proc.error).toBeUndefined()
  expect(proc.status).toBe(0)
  expect((proc.stderr || "").trim()).toBe("")
}

describe("DASH sidx parser & range coverage (P1-2 & P1-5)", () => {
  it("parses byte ranges and sidx v0/v1 (including >4GB 64-bit offsets) accurately", () => {
    expect(parseByteRangeString("0-976")).toEqual({ start: 0, end: 976 })
    expect(parseByteRangeString("bad")).toBeNull()

    const sidxBuf = buildSyntheticSidxV0(1000, 0, 16, [
      { size: 5000, duration: 4000, sap: true },
      { size: 4500, duration: 4000, sap: false },
      { size: 6000, duration: 4000, sap: true },
      { size: 5500, duration: 4000, sap: true }
    ])

    const fileOffset = 1000
    const parsed = parseSidxBox(sidxBuf, fileOffset)
    expect(parsed.timescale).toBe(1000)
    expect(parsed.segments.length).toBe(4)

    const selected = selectSegmentsForRange(parsed.segments, 5, 10)
    expect(selected.startIdx).toBe(0)
    expect(selected.endIdx).toBe(2)
    expect(selected.snappedToKeyframe).toBe(true)

    // P1-5: Rejects incomplete sidx start/end coverage instead of silently jumping or truncating
    expect(() => selectSegmentsForRange(parsed.segments, 5, 25)).toThrow("未覆盖所选终点")

    const lateStartSidx = parseSidxBox(
      buildSyntheticSidxV0(1000, 10_000, 0, [{ size: 5000, duration: 4000, sap: true }]),
      0
    )
    expect(() => selectSegmentsForRange(lateStartSidx.segments, 2, 12)).toThrow("未覆盖所选起点")

    // v1 64-bit offsets > 2^32 handled cleanly via BigInt
    const bigOffset = 5_000_000_000n
    const v1Buf = buildSyntheticSidxV1(1000, 10_000n, bigOffset, [
      { size: 8000, duration: 2000, sap: true }
    ])
    const parsedV1 = parseSidxBox(v1Buf, 0)
    expect(parsedV1.version).toBe(1)
    expect(parsedV1.segments[0].byteStart).toBe(v1Buf.length + Number(bigOffset))
  })

  it("rejects invalid versions, truncated refs, zero lengths, hierarchical/multi sidx, and missing SAP", () => {
    const badVer = buildSyntheticSidxV0(
      1000,
      0,
      0,
      [{ size: 100, duration: 100, sap: true }],
      2
    )
    expect(() => parseSidxBox(badVer, 0)).toThrow("不支持的 sidx 版本")

    const valid = buildSyntheticSidxV0(1000, 0, 0, [
      { size: 100, duration: 100, sap: true },
      { size: 100, duration: 100, sap: true }
    ])
    const truncated = valid.slice(0, valid.length - 6)
    writeU32(truncated, 0, truncated.length)
    expect(() => parseSidxBox(truncated, 0)).toThrow("截断")

    const zeroSize = buildSyntheticSidxV0(1000, 0, 0, [
      { size: 0, duration: 1000, sap: true }
    ])
    expect(() => parseSidxBox(zeroSize, 0)).toThrow("零长度")

    const hierarchical = buildSyntheticSidxV0(1000, 0, 0, [
      { size: 100, duration: 1000, sap: true, refType: 1 }
    ])
    expect(() => parseSidxBox(hierarchical, 0)).toThrow("多级嵌套")

    expect(() => parseSidxBox(concat(valid, valid), 0)).toThrow("多段分散 sidx")

    const noSap = buildSyntheticSidxV0(1000, 0, 0, [
      { size: 500, duration: 2000, sap: false },
      { size: 500, duration: 2000, sap: false }
    ])
    expect(() => selectSegmentsForRange(parseSidxBox(noSap, 0).segments, 1, 3)).toThrow(
      "未找到可用关键帧"
    )
  })

  it("preserves hasDeclaredAudio=true via rawHadAudio even when filtered audio array is empty (P1-5)", () => {
    const playInfo: CapturedPlayInfo = {
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      bvid: "BV1xx411c7mD",
      routeGeneration: 0,
      durationSec: 120,
      isDrm: false,
      capturedAt: Date.now(),
      dash: {
        durationSec: 120,
        rawHadAudio: true,
        video: [
          {
            id: 80,
            baseUrl: "https://cdn.bilivideo.com/avc.m4s",
            codecs: "avc1.640032",
            mimeType: "video/mp4",
            width: 1920,
            height: 1080,
            bandwidth: 2_400_000
          }
        ],
        audio: []
      }
    }

    const picked = selectBestDashStreams(playInfo, 1920, 1080)
    expect(picked?.hasDeclaredAudio).toBe(true)
    expect(picked?.audio).toBeNull()
  })
})

describe("pure-TS fMP4 remuxer (P0-4, P0-5, P1-4, P1-10 regressions)", () => {
  it("rejects malformed tiny trun DoS boxes BEFORE sample allocation (huge sample_count, zero defaults, bad version) (P0-4)", () => {
    const videoInit = buildSyntheticInit(1, 30000)

    // Tiny box claiming 500,000,000 samples -> MUST reject instantaneously before looping!
    const hugeCountFrag = buildSyntheticFragment(1, 1, 0, 1000, 500_000_000, 16, {
      mdatBytesOverride: 32
    })
    expect(() => remuxDashToMp4({ videoInit, videoMedia: hugeCountFrag })).toThrow(
      "超出安全上限"
    )

    // Zero default sample size with !hasSize -> MUST reject!
    const zeroSizeFrag = buildSyntheticFragment(1, 1, 0, 1000, 100, 0, {
      mdatBytesOverride: 32
    })
    expect(() => remuxDashToMp4({ videoInit, videoMedia: zeroSizeFrag })).toThrow(
      "默认样本尺寸为 0"
    )

    // Zero default sample duration with !hasDuration -> MUST reject!
    const zeroDurFrag = buildSyntheticFragment(1, 1, 0, 0, 10, 16, {
      mdatBytesOverride: 160
    })
    expect(() => remuxDashToMp4({ videoInit, videoMedia: zeroDurFrag })).toThrow(
      "默认样本时长为 0"
    )

    // Unsupported trun version 2 -> MUST reject!
    const badVerFrag = buildSyntheticFragment(1, 1, 0, 1000, 5, 16, {
      trunVersion: 2
    })
    expect(() => remuxDashToMp4({ videoInit, videoMedia: badVerFrag })).toThrow(
      "不支持的 trun 版本"
    )
  })

  it("handles real FFmpeg H.264 fMP4 with 24-byte free box and passes strict -xerror stderr decode (P0-4 & P1-10)", () => {
    const hasTools = hasFfmpegAndFfprobe()
    if (process.env.CI) expect(hasTools).toBe(true)
    if (!hasTools) return

    const dir = mkdtempSync(join(tmpdir(), "bilishot-p04-"))
    try {
      const vidPath = join(dir, "video.m4s")
      const outPath = join(dir, "out-p04.mp4")

      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=4:size=320x180:rate=25",
          "-c:v",
          "libx264",
          "-g",
          "50",
          "-keyint_min",
          "50",
          "-sc_threshold",
          "0",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+global_sidx",
          "-f",
          "mp4",
          vidPath
        ],
        { stdio: "ignore" }
      )

      const rawVid = new Uint8Array(readFileSync(vidPath))
      const rawMoov = parseBoxes(rawVid).find((b) => b.type === "moov")!
      const rawSidx = parseSidxBox(rawVid, 0)
      const vSel = selectSegmentsForRange(rawSidx.segments, 2.0, 4.0)

      const mediaWithFree = injectFreeBoxBetweenMoofAndMdat(
        rawVid.slice(vSel.byteStart, vSel.byteEnd + 1),
        24
      )

      const remuxed = remuxDashToMp4({
        videoInit: rawVid.slice(0, rawMoov.end),
        videoMedia: mediaWithFree
      })

      writeFileSync(outPath, remuxed.data)
      assertStrictFfmpegDecode(outPath)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("trims straddling 1.5s audio fragments cleanly against 2.0s B-frame video start with strict -xerror decode & monotonic DTS (P0-5 & P1-10)", () => {
    const hasTools = hasFfmpegAndFfprobe()
    if (process.env.CI) expect(hasTools).toBe(true)
    if (!hasTools) return

    const dir = mkdtempSync(join(tmpdir(), "bilishot-p05-"))
    try {
      const vidPath = join(dir, "video.m4s")
      const audPath = join(dir, "audio.m4s")
      const outPath = join(dir, "out-p05.mp4")

      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=4:size=320x180:rate=25",
          "-c:v",
          "libx264",
          "-g",
          "50",
          "-keyint_min",
          "50",
          "-sc_threshold",
          "0",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+global_sidx",
          "-f",
          "mp4",
          vidPath
        ],
        { stdio: "ignore" }
      )

      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=4",
          "-c:a",
          "aac",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+global_sidx",
          "-frag_duration",
          "1500000",
          "-f",
          "mp4",
          audPath
        ],
        { stdio: "ignore" }
      )

      const vBuf = new Uint8Array(readFileSync(vidPath))
      const aBuf = new Uint8Array(readFileSync(audPath))
      const vMoov = parseBoxes(vBuf).find((b) => b.type === "moov")!
      const aMoov = parseBoxes(aBuf).find((b) => b.type === "moov")!
      const vSidx = parseSidxBox(vBuf, 0)
      const aSidx = parseSidxBox(aBuf, 0)

      const vSel = selectSegmentsForRange(vSidx.segments, 2.0, 4.0)
      const aSel = selectSegmentsForRange(
        aSidx.segments,
        vSel.actualStartSec,
        vSel.actualEndSec,
        { snapToleranceSec: 0.04, requireSap: false }
      )
      expect(aSel.actualStartSec).toBeLessThan(vSel.actualStartSec)

      const remuxed = remuxDashToMp4({
        videoInit: vBuf.slice(0, vMoov.end),
        videoMedia: vBuf.slice(vSel.byteStart, vSel.byteEnd + 1),
        videoMediaOffset: vSel.byteStart,
        audioInit: aBuf.slice(0, aMoov.end),
        audioMedia: aBuf.slice(aSel.byteStart, aSel.byteEnd + 1),
        audioMediaOffset: aSel.byteStart
      })

      writeFileSync(outPath, remuxed.data)
      assertStrictFfmpegDecode(outPath)

      const probeJson = execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_format",
          "-show_streams",
          "-show_packets",
          "-of",
          "json",
          outPath
        ],
        { encoding: "utf8" }
      )
      const probe = JSON.parse(probeJson) as {
        streams: Array<{ codec_type: string; start_time: string }>
        format: { duration: string }
        packets: Array<{ codec_type: string; dts: number; pts: number }>
      }

      expect(probe.streams.map((s) => s.codec_type).sort()).toEqual(["audio", "video"])

      const audioPackets = probe.packets.filter((p) => p.codec_type === "audio")
      expect(audioPackets.length).toBeGreaterThan(30)
      for (let i = 1; i < audioPackets.length; i++) {
        expect(audioPackets[i].dts).toBeGreaterThan(audioPackets[i - 1].dts)
      }

      const videoStream = probe.streams.find((s) => s.codec_type === "video")!
      const audioStream = probe.streams.find((s) => s.codec_type === "audio")!
      expect(Math.abs(Number(videoStream.start_time))).toBeLessThan(0.05)
      expect(Math.abs(Number(audioStream.start_time))).toBeLessThan(0.05)

      const duration = Number(probe.format.duration)
      expect(duration).toBeGreaterThan(1.85)
      expect(duration).toBeLessThan(2.15)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports exact 300.0s presentation duration on 4fps B-frame video matching ffprobe (P1-4)", () => {
    const hasTools = hasFfmpegAndFfprobe()
    if (process.env.CI) expect(hasTools).toBe(true)
    if (!hasTools) return

    const dir = mkdtempSync(join(tmpdir(), "bilishot-p14-"))
    try {
      const vidPath = join(dir, "bframe300.m4s")
      const outPath = join(dir, "out-300.mp4")

      // Exact reproduction from review: 300s 4fps H.264 with B-frames (tiny 64x36 encodes in <1s!)
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=blue:s=64x36:r=4:d=300",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-bf",
          "2",
          "-g",
          "20",
          "-keyint_min",
          "20",
          "-sc_threshold",
          "0",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+global_sidx",
          "-f",
          "mp4",
          vidPath
        ],
        { stdio: "ignore" }
      )

      const vBuf = new Uint8Array(readFileSync(vidPath))
      const vMoov = parseBoxes(vBuf).find((b) => b.type === "moov")!
      const vSidx = parseSidxBox(vBuf, 0)
      const vSel = selectSegmentsForRange(vSidx.segments, 0, 300)

      const remuxed = remuxDashToMp4({
        videoInit: vBuf.slice(0, vMoov.end),
        videoMedia: vBuf.slice(vSel.byteStart, vSel.byteEnd + 1),
        videoMediaOffset: vSel.byteStart
      })

      writeFileSync(outPath, remuxed.data)
      assertStrictFfmpegDecode(outPath)

      const probeJson = execFileSync(
        "ffprobe",
        ["-v", "error", "-show_format", "-of", "json", outPath],
        { encoding: "utf8" }
      )
      const probe = JSON.parse(probeJson) as { format: { duration: string } }
      const ffprobeDuration = Number(probe.format.duration)

      // Must match ffprobe's actual 300.0s presentation duration (not under-report 299.5s!)
      expect(Math.abs(remuxed.durationSec - ffprobeDuration)).toBeLessThan(0.05)
      expect(remuxed.durationSec).toBeGreaterThanOrEqual(299.95)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("throws instead of silently falling back when audio does not cover video timeline (P0-5)", () => {
    const videoInit = buildSyntheticInit(1, 30000)
    const audioInit = buildSyntheticInit(1, 48000)

    const videoMedia = buildSyntheticFragment(1, 1, 3_000_000, 1000, 30, 32)
    const audioMedia = buildSyntheticFragment(1, 1, 0, 1024, 47, 16)

    expect(() =>
      remuxDashToMp4({ videoInit, videoMedia, audioInit, audioMedia })
    ).toThrow("无有效对齐采样")
  })
})
