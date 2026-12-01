import { describe, expect, it } from "vitest"
import {
  computeStitchLayout,
  DEFAULT_STITCH_CONFIG,
  MAX_CANVAS_HEIGHT,
  resolveFrameCropRange,
  type StitchConfig,
  type StitchFrameMeta
} from "../src/core/stitch-engine"

function makeFrame(overrides: Partial<StitchFrameMeta> = {}): StitchFrameMeta {
  return {
    id: overrides.id ?? "f1",
    width: overrides.width ?? 1920,
    height: overrides.height ?? 1080,
    timestampSec: overrides.timestampSec ?? 10,
    subtitleText: overrides.subtitleText ?? "",
    subtitleEnabled: overrides.subtitleEnabled ?? false,
    isMain: overrides.isMain ?? false,
    hidden: overrides.hidden ?? false,
    customCrop: overrides.customCrop ?? null
  }
}

describe("stitch-engine crop & layout calculations", () => {
  it("resolves main frame as 0..100%, global strips, and per-frame custom crop overrides", () => {
    const cfg = { globalSubtitleHeightPct: 16, globalBottomOffsetPct: 2 }

    expect(resolveFrameCropRange(makeFrame({ isMain: true }), cfg)).toEqual({
      topPct: 0,
      bottomPct: 100
    })

    expect(resolveFrameCropRange(makeFrame({ isMain: false }), cfg)).toEqual({
      topPct: 82,
      bottomPct: 98
    })

    // Per-frame custom crop overrides global without mutating other frames
    expect(
      resolveFrameCropRange(
        makeFrame({ isMain: false, customCrop: { topPct: 70, bottomPct: 96 } }),
        cfg
      )
    ).toEqual({ topPct: 70, bottomPct: 96 })

    // Enforces minimum 4% crop height
    expect(
      resolveFrameCropRange(
        makeFrame({ isMain: false, customCrop: { topPct: 90, bottomPct: 91 } }),
        cfg
      )
    ).toEqual({ topPct: 90, bottomPct: 94 })
  })

  it("computes standard social 1280px layout with main frame + subtitle strips + gaps + footer", () => {
    const frames: StitchFrameMeta[] = [
      makeFrame({ id: "f1", isMain: true, width: 3840, height: 2160 }),
      makeFrame({ id: "f2", isMain: false, width: 3840, height: 2160 }),
      makeFrame({ id: "f3", isMain: false, width: 3840, height: 2160, hidden: true }),
      makeFrame({
        id: "f4",
        isMain: false,
        width: 3840,
        height: 2160,
        customCrop: { topPct: 75, bottomPct: 100 }
      })
    ]

    const config: StitchConfig = {
      ...DEFAULT_STITCH_CONFIG,
      globalSubtitleHeightPct: 16,
      globalBottomOffsetPct: 0,
      gapStyle: "thin",
      exportWidthMode: "social1280",
      showAttributionFooter: true,
      attributionText: "《测试影片》 · UP主 · 02:15"
    }

    const layout = computeStitchLayout(frames, config)
    expect(layout.wasScaledForLimit).toBe(false)
    expect(layout.outputWidth).toBe(1280)
    expect(layout.slices.length).toBe(3) // hidden frame excluded
    expect(layout.slices[0].destH).toBe(720) // full 16:9 main at 1280px
    expect(layout.slices[1].destH).toBe(Math.round((2160 * 0.16 * 1280) / 3840))
    expect(layout.slices[2].destH).toBe(Math.round((2160 * 0.25 * 1280) / 3840))
    expect(layout.footerHeight).toBeGreaterThanOrEqual(36)
    expect(layout.outputHeight).toBe(
      layout.slices[0].destH +
        layout.slices[1].destH +
        layout.slices[2].destH +
        2 * layout.gapPx +
        layout.footerHeight
    )
  })

  it("automatically downscales proportionally when exceeding Chrome Canvas safe height (16384px)", () => {
    // 20 full tall vertical frames (1080x1920) at original width would be ~38,400px tall
    const tallFrames: StitchFrameMeta[] = Array.from({ length: 20 }, (_, idx) =>
      makeFrame({
        id: `v_${idx}`,
        width: 1080,
        height: 1920,
        isMain: true
      })
    )

    const config: StitchConfig = {
      ...DEFAULT_STITCH_CONFIG,
      exportWidthMode: "original",
      gapStyle: "card"
    }

    const layout = computeStitchLayout(tallFrames, config)
    expect(layout.wasScaledForLimit).toBe(true)
    expect(layout.originalHeight).toBeGreaterThan(MAX_CANVAS_HEIGHT)
    expect(layout.outputHeight).toBeLessThanOrEqual(MAX_CANVAS_HEIGHT)
    expect(layout.outputWidth).toBeLessThan(1080)
    expect(layout.outputWidth).toBeGreaterThan(0)
    expect(layout.slices.length).toBe(20)
  })
})
