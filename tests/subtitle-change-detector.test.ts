import { describe, expect, it } from "vitest"
import {
  computeHorizontalEdgeEnergy,
  computeLumaDiff,
  SUBTITLE_SAMPLE_HEIGHT,
  SUBTITLE_SAMPLE_WIDTH,
  SubtitleChangeDetector
} from "../src/core/subtitle-change-detector"

function makeBlankFrame(level = 16): Uint8Array {
  return new Uint8Array(SUBTITLE_SAMPLE_WIDTH * SUBTITLE_SAMPLE_HEIGHT).fill(level)
}

/**
 * Generates a synthetic 64x16 grayscale subtitle strip with alternating vertical text-stroke bars
 * parameterized by `seed` so distinct subtitle lines produce high MAD and realistic edge energy.
 */
function makeSubtitlePattern(seed: number): Uint8Array {
  const buf = makeBlankFrame(20)
  for (let y = 4; y < 12; y++) {
    for (let x = 6; x < 58; x++) {
      const hash = ((x * 31 + y * 17 + seed * 97) ^ (x * seed * 13)) >>> 0
      if (hash % 5 < 2) {
        buf[y * SUBTITLE_SAMPLE_WIDTH + x] = 235
      }
    }
  }
  return buf
}

describe("M2 hard-subtitle change detector & deduplication", () => {
  it("ignores blank/uniform regions with insufficient text stroke contrast", () => {
    const detector = new SubtitleChangeDetector()
    const blank = makeBlankFrame(18)
    expect(computeHorizontalEdgeEnergy(blank)).toBe(0)
    expect(detector.evaluate(blank, 0)).toBe("idle")
    expect(detector.evaluate(blank, 500)).toBe("idle")
  })

  it("captures once subtitle stabilizes for >=300ms and deduplicates unchanged frames", () => {
    const detector = new SubtitleChangeDetector({
      settleDurationMs: 300,
      minCaptureIntervalMs: 400
    })

    const subA = makeSubtitlePattern(1)
    const subB = makeSubtitlePattern(4)
    expect(computeLumaDiff(subA, subB).mad).toBeGreaterThan(30)

    // Subtitle A appears -> pending until stable for >=300ms
    expect(detector.evaluate(subA, 1000)).toBe("pending")
    expect(detector.evaluate(subA, 1200)).toBe("pending")
    expect(detector.evaluate(subA, 1320)).toBe("capture")

    // Continued Subtitle A -> deduplicated ("idle")
    expect(detector.evaluate(subA, 1600)).toBe("idle")
    expect(detector.evaluate(subA, 2000)).toBe("idle")

    // Subtitle B replaces A -> pending, then captures after stabilizing >=300ms
    expect(detector.evaluate(subB, 2250)).toBe("pending")
    expect(detector.evaluate(subB, 2450)).toBe("pending")
    expect(detector.evaluate(subB, 2600)).toBe("capture")
  })

  it("does not fire during continuous rapid scene flicker without stability", () => {
    const detector = new SubtitleChangeDetector({ settleDurationMs: 300 })
    for (let i = 0; i < 6; i++) {
      const frame = makeSubtitlePattern(i + 1)
      expect(detector.evaluate(frame, i * 200)).toBe("pending")
    }
  })
})
