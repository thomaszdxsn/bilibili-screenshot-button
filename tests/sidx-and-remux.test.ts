import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { remuxDashToMp4 } from "../src/core/clipper/mp4-remuxer"
import {
  parseBoxes,
  parseByteRangeString,
  parseSidxBox,
  readUint32BE,
  readUint64BE,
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
  refs: Array<{ size: number; duration: number; sap: boolean }>
): Uint8Array {
  const payload = new Uint8Array(24 + refs.length * 12)
  // version=0, flags=0
  writeU32(payload, 4, 1) // reference_ID
  writeU32(payload, 8, timescale)
  writeU32(payload, 12, earliestPts)
  writeU32(payload, 16, firstOffset)
  payload[22] = (refs.length >>> 8) & 0xff
  payload[23] = refs.length & 0xff

  let pos = 24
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
  writeU32(mvhdPayload, 12, 1000) // timescale
  writeU32(mvhdPayload, 16, 60000) // duration
  writeU32(mvhdPayload, 96, 2) // next_track_id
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
  mdatPayloadSize: number
): Uint8Array {
  const mfhdPayload = new Uint8Array(8)
  writeU32(mfhdPayload, 4, seq)
  const mfhd = makeBox("mfhd", mfhdPayload)

  // tfhd with default-base-is-moof (0x020000) + default-sample-duration (0x000008)
  const tfhdPayload = new Uint8Array(12)
  tfhdPayload[1] = 0x02
  tfhdPayload[3] = 0x08
  writeU32(tfhdPayload, 4, trackId)
  writeU32(tfhdPayload, 8, sampleDuration)
  const tfhd = makeBox("tfhd", tfhdPayload)

  // tfdt v0
  const tfdtPayload = new Uint8Array(8)
  writeU32(tfdtPayload, 4, baseDecodeTime)
  const tfdt = makeBox("tfdt", tfdtPayload)

  // trun with data-offset-present (0x000001)
  const trunPayload = new Uint8Array(12)
  trunPayload[3] = 0x01
  writeU32(trunPayload, 4, sampleCount)
  // placeholder data_offset; patched after moof size is known
  const trun = makeBox("trun", trunPayload)

  const traf = makeBox("traf", concat(tfhd, tfdt, trun))
  const moof = makeBox("moof", concat(mfhd, traf))
  // Patch trun data_offset = moof.length + 8
  const trunOffsetPos = moof.length - 4
  writeU32(moof, trunOffsetPos, moof.length + 8)

  const mdat = makeBox("mdat", new Uint8Array(mdatPayloadSize))
  return concat(moof, mdat)
}

describe("DASH sidx parser & keyframe selection", () => {
  it("parses byte ranges and sidx v0 entries with exact file offsets", () => {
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

    const expectedFirstByte = fileOffset + sidxBuf.length + 16
    expect(parsed.segments[0].byteStart).toBe(expectedFirstByte)
    expect(parsed.segments[0].byteEnd).toBe(expectedFirstByte + 5000 - 1)
    expect(parsed.segments[1].byteStart).toBe(expectedFirstByte + 5000)
    expect(parsed.segments[1].startTimeSec).toBe(4)
    expect(parsed.segments[1].startsWithSap).toBe(false)

    // Selecting [5s, 10s] lands in segment 1 (non-SAP) -> snaps backward to segment 0 (SAP!)
    const selected = selectSegmentsForRange(parsed.segments, 5, 10)
    expect(selected.startIdx).toBe(0)
    expect(selected.endIdx).toBe(2)
    expect(selected.snappedToKeyframe).toBe(true)
    expect(selected.actualStartSec).toBe(0)
    expect(selected.actualEndSec).toBe(12)
    expect(selected.byteStart).toBe(parsed.segments[0].byteStart)
    expect(selected.byteEnd).toBe(parsed.segments[2].byteEnd)
  })

  it("selects matching resolution and prefers AVC over HEVC/AV1 at equal resolution", () => {
    const playInfo: CapturedPlayInfo = {
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      bvid: "BV1xx411c7mD",
      durationSec: 120,
      isDrm: false,
      capturedAt: Date.now(),
      dash: {
        durationSec: 120,
        video: [
          {
            id: 80,
            baseUrl: "https://cdn.bilivideo.com/hevc.m4s",
            backupUrls: [],
            codecs: "hev1.1.6.L120.90",
            mimeType: "video/mp4",
            width: 1920,
            height: 1080,
            bandwidth: 2_500_000
          },
          {
            id: 80,
            baseUrl: "https://cdn.bilivideo.com/avc.m4s",
            backupUrls: [],
            codecs: "avc1.640032",
            mimeType: "video/mp4",
            width: 1920,
            height: 1080,
            bandwidth: 2_400_000
          }
        ],
        audio: [
          {
            id: 30280,
            baseUrl: "https://cdn.bilivideo.com/audio.m4s",
            backupUrls: [],
            codecs: "mp4a.40.2",
            mimeType: "audio/mp4",
            bandwidth: 192_000
          }
        ]
      }
    }

    const picked = selectBestDashStreams(playInfo, 1920, 1080)
    expect(picked?.video.baseUrl).toBe("https://cdn.bilivideo.com/avc.m4s")
    expect(picked?.audio?.baseUrl).toBe("https://cdn.bilivideo.com/audio.m4s")
  })
})

describe("pure-TS fMP4 remuxer", () => {
  it("merges video + audio fragments, zeroes PTS/DTS, strips edts, and updates trun data_offset", () => {
    const videoInit = buildSyntheticInit(1, 30000)
    const audioInit = buildSyntheticInit(1, 48000)

    // Original stream starts at t = 100s (video: 3,000,000 ticks; audio: 4,800,000 ticks)
    const videoMedia = concat(
      buildSyntheticFragment(1, 50, 3_000_000, 1000, 30, 512), // t=100s..101s
      buildSyntheticFragment(1, 51, 3_030_000, 1000, 30, 512) // t=101s..102s
    )
    const audioMedia = concat(
      buildSyntheticFragment(1, 50, 4_800_000, 1024, 47, 256), // t=100s..101s
      buildSyntheticFragment(1, 51, 4_848_128, 1024, 47, 256) // t=101s..102s
    )

    const result = remuxDashToMp4({ videoInit, videoMedia, audioInit, audioMedia })
    expect(result.videoFragmentCount).toBe(2)
    expect(result.audioFragmentCount).toBe(2)
    expect(result.durationSec).toBeGreaterThan(1.9)

    const topBoxes = parseBoxes(result.data)
    expect(topBoxes[0].type).toBe("ftyp")
    expect(topBoxes[1].type).toBe("moov")

    // Verify moov contains mvhd, 2 traks (without edts), and mvex with mehd + 2 trex
    const moov = topBoxes[1]
    const moovChildren = parseBoxes(
      result.data,
      moov.offset + moov.headerSize,
      moov.end
    )
    const traks = moovChildren.filter((b) => b.type === "trak")
    expect(traks.length).toBe(2)
    for (const t of traks) {
      const tChildren = parseBoxes(result.data, t.offset + t.headerSize, t.end)
      expect(tChildren.some((c) => c.type === "edts")).toBe(false)
    }

    // Verify interleaved moof/mdat boxes have zero-aligned tfdt and accurate trun data_offset
    const moofs = topBoxes.filter((b) => b.type === "moof")
    expect(moofs.length).toBe(4)

    const firstMoof = moofs[0]
    const firstMoofChildren = parseBoxes(
      result.data,
      firstMoof.offset + firstMoof.headerSize,
      firstMoof.end
    )
    const mfhd = firstMoofChildren.find((c) => c.type === "mfhd")!
    expect(readUint32BE(result.data, mfhd.offset + mfhd.headerSize + 4)).toBe(1)

    const traf = firstMoofChildren.find((c) => c.type === "traf")!
    const trafChildren = parseBoxes(
      result.data,
      traf.offset + traf.headerSize,
      traf.end
    )
    const tfdt = trafChildren.find((c) => c.type === "tfdt")!
    // Rewritten to v1 with zeroed baseMediaDecodeTime = 0
    expect(result.data[tfdt.offset + tfdt.headerSize]).toBe(1)
    expect(readUint64BE(result.data, tfdt.offset + tfdt.headerSize + 4)).toBe(0)

    const trun = trafChildren.find((c) => c.type === "trun")!
    const dataOffset = readUint32BE(result.data, trun.offset + trun.headerSize + 8)
    expect(dataOffset).toBe(firstMoof.size + 8)
  })

  it("produces a real playable MP4 verified by ffprobe when ffmpeg is available", () => {
    let hasTools = true
    try {
      execFileSync("ffmpeg", ["-version"], { stdio: "ignore" })
      execFileSync("ffprobe", ["-version"], { stdio: "ignore" })
    } catch {
      hasTools = false
    }
    if (!hasTools) return

    const dir = mkdtempSync(join(tmpdir(), "bilishot-test-"))
    try {
      const vidPath = join(dir, "video.m4s")
      const audPath = join(dir, "audio.m4s")
      const outPath = join(dir, "clipped.mp4")

      // Generate real DASH-style fMP4 video + audio with sidx boxes (6 seconds, 2s GOP)
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=6:size=320x180:rate=25",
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
          "sine=frequency=440:duration=6",
          "-c:a",
          "aac",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+global_sidx",
          "-frag_duration",
          "2000000",
          "-f",
          "mp4",
          audPath
        ],
        { stdio: "ignore" }
      )

      const vBuf = new Uint8Array(readFileSync(vidPath))
      const aBuf = new Uint8Array(readFileSync(audPath))

      const vBoxes = parseBoxes(vBuf)
      const aBoxes = parseBoxes(aBuf)
      const vMoov = vBoxes.find((b) => b.type === "moov")!
      const aMoov = aBoxes.find((b) => b.type === "moov")!
      const vSidx = parseSidxBox(vBuf, 0)
      const aSidx = parseSidxBox(aBuf, 0)

      // Clip [2.5s, 5.5s] -> snaps to 2.0s keyframe and ends at 6.0s
      const vSel = selectSegmentsForRange(vSidx.segments, 2.5, 5.5)
      const aSel = selectSegmentsForRange(
        aSidx.segments,
        vSel.actualStartSec,
        vSel.actualEndSec,
        { snapToleranceSec: 0.2 }
      )

      const remuxed = remuxDashToMp4({
        videoInit: vBuf.slice(0, vMoov.end),
        videoMedia: vBuf.slice(vSel.byteStart, vSel.byteEnd + 1),
        audioInit: aBuf.slice(0, aMoov.end),
        audioMedia: aBuf.slice(aSel.byteStart, aSel.byteEnd + 1)
      })

      writeFileSync(outPath, remuxed.data)

      const probeJson = execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_format",
          "-show_streams",
          "-of",
          "json",
          outPath
        ],
        { encoding: "utf8" }
      )
      const probe = JSON.parse(probeJson) as {
        streams: Array<{ codec_type: string; start_time: string }>
        format: { duration: string }
      }

      const types = probe.streams.map((s) => s.codec_type).sort()
      expect(types).toEqual(["audio", "video"])

      const duration = Number(probe.format.duration)
      expect(duration).toBeGreaterThan(3.0)
      expect(duration).toBeLessThan(4.6)

      // Start time is zero-aligned (not stuck at 2.0s)
      const videoStream = probe.streams.find((s) => s.codec_type === "video")!
      expect(Math.abs(Number(videoStream.start_time))).toBeLessThan(0.2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
