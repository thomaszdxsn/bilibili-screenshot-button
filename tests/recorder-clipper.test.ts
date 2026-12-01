import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  recordVideoClipToWebm,
  verifyRecordedOutputDuration
} from "../src/core/clipper/recorder-clipper"
import {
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

/**
 * Builds a valid hierarchical WebM EBML stream (EBML -> Segment -> Info -> Cluster -> SimpleBlock)
 * spanning from `startMs` to `lastBlockEndMs` (with `frameDurMs` spacing).
 */
function buildValidSyntheticWebm(
  startMs: number,
  lastBlockStartMs: number,
  frameDurMs = 40
): Uint8Array {
  const ebmlHeader = makeEl([0x1a, 0x45, 0xdf, 0xa3], [
    ...makeEl([0x42, 0x86], [0x01]), // EBMLVersion = 1
    ...makeEl([0x42, 0x82], [0x77, 0x65, 0x62, 0x6d]) // DocType = "webm"
  ])

  const infoEl = makeEl([0x15, 0x49, 0xa9, 0x66], [
    ...makeEl([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40]) // TimestampScale = 1_000_000 ns (1ms)
  ])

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

  const penultimateRel = Math.max(0, lastBlockStartMs - startMs - frameDurMs)
  const cluster2Start = Math.max(startMs, lastBlockStartMs - frameDurMs)
  const cluster2 = makeEl([0x1f, 0x43, 0xb6, 0x75], [
    ...makeEl([0xe7], encodeUintBE(cluster2Start)),
    ...(penultimateRel > 0 ? makeSimpleBlock(1, 0) : []),
    ...makeSimpleBlock(1, lastBlockStartMs - cluster2Start)
  ])

  const segment = makeEl([0x18, 0x53, 0x80, 0x67], [...infoEl, ...cluster1, ...cluster2])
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
      getVideoTracks: () => [track]
    } as unknown as MediaStream
  }
}

describe("Structured EBML WebM parser & strict <= 300.0s zero-grace fail-closed fence (Blocking #2)", () => {
  it("enforces strict <= 300.0s zero-grace ceiling and fails closed when WebM duration is unparseable", () => {
    // Valid synthetic EBML ending at 300.0s (last sample at 299960ms + 40ms frame dur = 300.0s)
    const webm300 = buildValidSyntheticWebm(0, 299_960, 40)
    expect(measureWebmDurationSec(webm300)).toBeCloseTo(300.0, 2)

    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 300.0,
        rawMediaElapsedSec: 300.0,
        webmDurationSec: 300.0
      }).valid
    ).toBe(true)

    // ZERO GRACE: 300.01s and 300.2s MUST be hard-rejected!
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

    // Wall-clock drift > 300.0s rejected
    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 300.1,
        rawMediaElapsedSec: 299.0,
        webmDurationSec: 299.0
      }).valid
    ).toBe(false)

    // FAIL CLOSED: unparseable / corrupt WebM -> parseWebmDuration === null -> MUST reject even if timers say 10s!
    const garbage = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x1f, 0x43, 0xb6, 0x75, 0x00, 0x01])
    expect(parseWebmDuration(garbage)).toBeNull()
    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 10,
        rawMediaElapsedSec: 10,
        webmDurationSec: measureWebmDurationSec(garbage)
      }).valid
    ).toBe(false)
  })

  it("accurately measures real FFmpeg VP9/Opus WebM fixtures (12.0s, 300.0s pass, 300.2s hard reject, both seekable and streamed without Info.Duration)", () => {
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

      // 1) Real 12.0s VP9 + Opus WebM (seekable with Info.Duration)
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
      // Must match ffprobe (~12.0s), NOT last cluster timestamp (~10.4s)!
      expect(parsed12!.sampleEndSec).toBeGreaterThanOrEqual(11.8)
      expect(parsed12!.sampleEndSec).toBeLessThanOrEqual(12.2)
      expect(Math.abs(parsed12!.durationSec - probe12)).toBeLessThan(0.15)

      // 2) Real 12.0s VP9 + Opus WebM in MediaRecorder-like streamed format (unknown-size Segment/Cluster, NO Info.Duration!)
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

      // 3) Real 300.0s VP9 WebM -> strictly <= 300.0s PASSES
      const f300 = join(dir, "clip300.webm")
      execFileSync(
        "ffmpeg",
        [
          "-v", "error", "-y",
          "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=5:d=300.0",
          "-c:v", "libvpx-vp9", "-cpu-used", "8", "-deadline", "realtime", "-threads", "4",
          f300
        ],
        { stdio: "ignore" }
      )
      const probe300 = probeDuration(f300)
      const parsed300 = parseWebmDuration(new Uint8Array(readFileSync(f300)))
      expect(probe300).toBeLessThanOrEqual(300.0)
      expect(parsed300).not.toBeNull()
      expect(parsed300!.durationSec).toBeLessThanOrEqual(300.0)
      expect(parsed300!.durationSec).toBeGreaterThanOrEqual(299.5)
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 299.9,
          rawMediaElapsedSec: 299.9,
          webmDurationSec: parsed300!.durationSec
        }).valid
      ).toBe(true)

      // 4) Real 300.2s VP9 WebM (both seekable AND streamed without Info.Duration) -> HARD REJECTED!
      const f300_2 = join(dir, "clip300_2.webm")
      execFileSync(
        "ffmpeg",
        [
          "-v", "error", "-y",
          "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=5:d=300.2",
          "-c:v", "libvpx-vp9", "-cpu-used", "8", "-deadline", "realtime", "-threads", "4",
          f300_2
        ],
        { stdio: "ignore" }
      )
      const probe300_2 = probeDuration(f300_2)
      const parsed300_2 = parseWebmDuration(new Uint8Array(readFileSync(f300_2)))
      expect(probe300_2).toBeCloseTo(300.2, 1)
      expect(parsed300_2).not.toBeNull()
      expect(parsed300_2!.durationSec).toBeGreaterThan(300.0)
      expect(Math.abs(parsed300_2!.durationSec - probe300_2)).toBeLessThan(0.15)
      expect(
        verifyRecordedOutputDuration({
          wallElapsedSec: 299.8,
          rawMediaElapsedSec: 299.8,
          webmDurationSec: parsed300_2!.durationSec
        }).valid
      ).toBe(false)

      const streamed300_2Bytes = execFileSync("ffmpeg", [
        "-v", "error",
        "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=5:d=300.2",
        "-c:v", "libvpx-vp9", "-cpu-used", "8", "-deadline", "realtime", "-threads", "4",
        "-f", "webm", "pipe:1"
      ])
      const parsed300_2Stream = parseWebmDuration(new Uint8Array(streamed300_2Bytes))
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
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 25_000)

  it("handles natural ended early stop, rejects >300s drift & corrupt WebM, aborts on forward seek, and cleans up on start() throw", async () => {
    const origMR = globalThis.MediaRecorder

    try {
      let nowClock = 1000
      let nextMockWebmBytes: Uint8Array = buildValidSyntheticWebm(0, 11_960, 40)
      let activeRecorder: {
        state: string
        mimeType: string
        ondataavailable: ((e: { data: Blob }) => void) | null
        onstop: (() => void) | null
        onerror: (() => void) | null
        start: () => void
        stop: () => void
      } | null = null

      class MockMediaRecorder {
        public static isTypeSupported(mime: string) {
          return mime.includes("webm")
        }
        public state = "inactive"
        public mimeType = "video/webm;codecs=vp9,opus"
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
          const bytes = nextMockWebmBytes
          this.ondataavailable?.({
            data: new Blob([bytes.buffer as ArrayBuffer], { type: this.mimeType })
          })
          this.onstop?.()
        }
      }

      Object.defineProperty(globalThis, "MediaRecorder", {
        value: MockMediaRecorder,
        configurable: true
      })

      // 1) Natural `ended` early stop succeeds, stops capture tracks, and restores playing state
      const video1 = new MockVideoElement()
      video1.currentTime = 10
      video1.paused = false

      const recPromise = recordVideoClipToWebm({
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
      expect(res1.ext).toBe("webm")
      expect(res1.actualEndSec - res1.actualStartSec).toBeCloseTo(12, 1)
      expect(video1.trackStopped).toBe(true)
      expect(video1.play).toHaveBeenCalledTimes(2)

      // 2) Background timer drift > 300.0s MUST reject even when requested [0, 300]
      nowClock = 1000
      nextMockWebmBytes = buildValidSyntheticWebm(0, 300_160, 40) // 300.2s WebM
      const video2 = new MockVideoElement()
      video2.currentTime = 0
      const recPromise2 = recordVideoClipToWebm({
        video: video2 as unknown as HTMLVideoElement,
        startSec: 0,
        endSec: 300,
        nowMs: () => nowClock
      })
      await new Promise((r) => setTimeout(r, 20))
      nowClock += 299_800 // even if wall clock < 300s, actual WebM is 300.2s -> REJECT!
      video2.currentTime = 299.8
      video2.dispatchEvent(new Event("ended"))
      await expect(recPromise2).rejects.toThrow("300.0 秒")
      expect(video2.trackStopped).toBe(true)

      // 3) Corrupt / unparseable WebM fails closed even when timers say 5s
      nowClock = 1000
      nextMockWebmBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07])
      const videoCorrupt = new MockVideoElement()
      videoCorrupt.currentTime = 10
      const recCorrupt = recordVideoClipToWebm({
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
      nextMockWebmBytes = buildValidSyntheticWebm(0, 11_960, 40)
      const video3 = new MockVideoElement()
      video3.currentTime = 10
      const recPromise3 = recordVideoClipToWebm({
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

      // 5) Synchronous throw inside `recorder.start()` still cleans up all tracks & timers via unified finally
      class ThrowingStartRecorder extends MockMediaRecorder {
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
        recordVideoClipToWebm({
          video: video4 as unknown as HTMLVideoElement,
          startSec: 5,
          endSec: 20,
          nowMs: () => nowClock
        })
      ).rejects.toThrow("Hardware encoder busy")
      expect(video4.trackStopped).toBe(true)
      expect(activeRecorder).not.toBeNull()
    } finally {
      Object.defineProperty(globalThis, "MediaRecorder", {
        value: origMR,
        configurable: true
      })
    }
  })
})
