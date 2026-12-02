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

describe("stitch-engine crop & integer pixel budget (P1-8 & P2-2)", () => {
  it("uses 18% PRD default height and resolves main, global, and custom crop overrides", () => {
    expect(DEFAULT_STITCH_CONFIG.globalSubtitleHeightPct).toBe(18)

    const cfg = { globalSubtitleHeightPct: 18, globalBottomOffsetPct: 2 }

    expect(resolveFrameCropRange(makeFrame({ isMain: true }), cfg)).toEqual({
      topPct: 0,
      bottomPct: 100
    })

    expect(resolveFrameCropRange(makeFrame({ isMain: false }), cfg)).toEqual({
      topPct: 80,
      bottomPct: 98
    })

    expect(
      resolveFrameCropRange(
        makeFrame({ isMain: false, customCrop: { topPct: 70, bottomPct: 96 } }),
        cfg
      )
    ).toEqual({ topPct: 70, bottomPct: 96 })

    expect(
      resolveFrameCropRange(
        makeFrame({ isMain: false, customCrop: { topPct: 90, bottomPct: 91 } }),
        cfg
      )
    ).toEqual({ topPct: 90, bottomPct: 94 })
  })

  it("clamps srcY strictly within [0, height - 1] even for 1px tall frames (P1-8)", () => {
    const tinyFrame = makeFrame({ id: "tiny", width: 100, height: 1, isMain: false })
    const layout = computeStitchLayout([tinyFrame], DEFAULT_STITCH_CONFIG)
    expect(layout.slices.length).toBe(1)
    expect(layout.slices[0].srcY).toBe(0)
    expect(layout.slices[0].srcH).toBe(1)
    expect(layout.slices[0].srcY + layout.slices[0].srcH).toBeLessThanOrEqual(1)
  })

  it("never overflows 16,384px or overlaps slices/footer (9x 1080x4514 + 4px gap + footer P1-8 regression)", () => {
    const frames: StitchFrameMeta[] = Array.from({ length: 9 }, (_, idx) =>
      makeFrame({
        id: `tall_${idx}`,
        width: 1080,
        height: 4514,
        isMain: true
      })
    )

    const config: StitchConfig = {
      ...DEFAULT_STITCH_CONFIG,
      exportWidthMode: "original",
      gapStyle: "card", // 4px gap
      showAttributionFooter: true,
      attributionText: "《超高竖屏回归测试》 · UP主 · 00:10"
    }

    const layout = computeStitchLayout(frames, config)
    expect(layout.wasScaledForLimit).toBe(true)
    expect(layout.outputHeight).toBeLessThanOrEqual(MAX_CANVAS_HEIGHT)

    const lastSlice = layout.slices[layout.slices.length - 1]
    const lastSliceBottom = lastSlice.destY + lastSlice.destH
    // Footer must sit completely inside outputHeight with ZERO overlap against last slice!
    expect(lastSliceBottom + layout.footerHeight).toBe(layout.outputHeight)
    expect(lastSliceBottom + layout.footerHeight).toBeLessThanOrEqual(MAX_CANVAS_HEIGHT)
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
      globalSubtitleHeightPct: 18,
      globalBottomOffsetPct: 0,
      gapStyle: "thin",
      exportWidthMode: "social1280",
      showAttributionFooter: true,
      attributionText: "《测试影片》 · UP主 · 02:15"
    }

    const layout = computeStitchLayout(frames, config)
    expect(layout.wasScaledForLimit).toBe(false)
    expect(layout.outputWidth).toBe(1280)
    expect(layout.slices.length).toBe(3)
    expect(layout.slices[0].destH).toBe(720)
    expect(layout.footerHeight).toBeGreaterThanOrEqual(36)
  })
})
