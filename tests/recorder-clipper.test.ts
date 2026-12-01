import { describe, expect, it, vi } from "vitest"
import {
  measureWebmClusterSpanSec,
  recordVideoClipToWebm,
  verifyRecordedOutputDuration
} from "../src/core/clipper/recorder-clipper"

/**
 * Builds a minimal synthetic WebM EBML byte buffer containing TimecodeScale (1ms) and
 * two Cluster elements with Timecodes `startMs` and `endMs`.
 */
function buildSyntheticWebmWithClusters(startMs: number, endMs: number): Uint8Array {
  const encodeUintBE = (val: number): number[] => {
    if (val <= 0xff) return [val]
    if (val <= 0xffff) return [(val >>> 8) & 0xff, val & 0xff]
    if (val <= 0xffffff) return [(val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]
    return [
      (val >>> 24) & 0xff,
      (val >>> 16) & 0xff,
      (val >>> 8) & 0xff,
      val & 0xff
    ]
  }
  const makeCluster = (tcMs: number): number[] => {
    const tcBytes = encodeUintBE(tcMs)
    const tcVintSize = 0x80 | tcBytes.length
    const clusterBody = [0xe7, tcVintSize, ...tcBytes, 0xa3, 0x81, 0x00]
    return [0x1f, 0x43, 0xb6, 0x75, 0x80 | clusterBody.length, ...clusterBody]
  }

  // TimecodeScale = 1,000,000 ns (0x0F4240)
  const header = [0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01, 0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]
  return new Uint8Array([...header, ...makeCluster(startMs), ...makeCluster(endMs)])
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

describe("P0-3 & P1-6 WebM recorder hard 300s fence & unified cleanup", () => {
  it("measures actual WebM cluster span and enforces hard 300s ceiling regardless of clamped endSec", () => {
    const webm302s = buildSyntheticWebmWithClusters(0, 302_000)
    expect(measureWebmClusterSpanSec(webm302s)).toBeCloseTo(302, 2)

    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 300,
        rawMediaElapsedSec: 300,
        webmClusterSpanSec: 299.9
      }).valid
    ).toBe(true)

    // Wall-clock drift > 300.25s rejected
    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 301.5,
        rawMediaElapsedSec: 299,
        webmClusterSpanSec: null
      }).valid
    ).toBe(false)

    // Unclamped WebM cluster span > 300.25s rejected
    expect(
      verifyRecordedOutputDuration({
        wallElapsedSec: 299,
        rawMediaElapsedSec: 299,
        webmClusterSpanSec: 302
      }).valid
    ).toBe(false)
  })

  it("handles natural ended early stop, rejects >300s timer-throttled drift, aborts on forward seek, and cleans up on start() throw", async () => {
    const origMR = globalThis.MediaRecorder

    try {
      // 1) Natural `ended` early stop succeeds, stops capture tracks, and restores playing state
      let nowClock = 1000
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
          const bytes = buildSyntheticWebmWithClusters(0, 12_000)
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
      // Restored original playing state (wasPaused=false -> play called on restore)
      expect(video1.play).toHaveBeenCalledTimes(2)

      // 2) Background timer drift > 300s MUST reject even when requested [0, 300]
      nowClock = 1000
      const video2 = new MockVideoElement()
      video2.currentTime = 0
      const recPromise2 = recordVideoClipToWebm({
        video: video2 as unknown as HTMLVideoElement,
        startSec: 0,
        endSec: 300,
        nowMs: () => nowClock
      })
      await new Promise((r) => setTimeout(r, 20))
      nowClock += 302_000 // simulated background tab throttling
      video2.currentTime = 302
      video2.dispatchEvent(new Event("ended"))
      await expect(recPromise2).rejects.toThrow("300 秒")
      expect(video2.trackStopped).toBe(true)

      // 3) Forward manual seek INSIDE [A, B] aborts immediately (P1-6)
      nowClock = 1000
      const video3 = new MockVideoElement()
      video3.currentTime = 10
      const recPromise3 = recordVideoClipToWebm({
        video: video3 as unknown as HTMLVideoElement,
        startSec: 10,
        endSec: 50,
        nowMs: () => nowClock
      })
      await new Promise((r) => setTimeout(r, 20))
      video3.currentTime = 25 // forward jump inside [10, 50]
      video3.dispatchEvent(new Event("seeking"))
      await expect(recPromise3).rejects.toThrow("手动拖动")
      expect(video3.trackStopped).toBe(true)

      // 4) Synchronous throw inside `recorder.start()` still cleans up all tracks & timers via unified finally (P1-6)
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
