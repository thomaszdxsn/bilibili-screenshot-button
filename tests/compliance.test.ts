import { describe, expect, it } from "vitest"
import {
  evaluateClipCompliance,
  MAX_CLIP_DURATION_SEC,
  validateActualExportDuration,
  validateClipRange
} from "../src/core/clipper/compliance"

describe("M3 clip compliance guardrails", () => {
  it("allows public UGC video pages and watchlater", () => {
    expect(
      evaluateClipCompliance({
        url: "https://www.bilibili.com/video/BV1xx411c7mD/?p=2",
        hasPlayableVideo: true
      })
    ).toMatchObject({ allowed: true, category: "public-ugc" })

    expect(
      evaluateClipCompliance({
        url: "https://www.bilibili.com/list/watchlater?bvid=BV1xx411c7mD",
        hasPlayableVideo: true
      })
    ).toMatchObject({ allowed: true, category: "public-ugc" })
  })

  it("hard-blocks bangumi, cheese paid courses, DRM, HTTP, and non-UGC routes", () => {
    const bangumi = evaluateClipCompliance({
      url: "https://www.bilibili.com/bangumi/play/ep123456"
    })
    expect(bangumi.allowed).toBe(false)
    expect(bangumi.category).toBe("bangumi")
    expect(bangumi.reason).toContain("公开投稿")

    const cheese = evaluateClipCompliance({
      url: "https://www.bilibili.com/cheese/play/ss9999"
    })
    expect(cheese.allowed).toBe(false)
    expect(cheese.category).toBe("cheese")

    const drm = evaluateClipCompliance({
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
      hasMediaKeys: true
    })
    expect(drm.allowed).toBe(false)
    expect(drm.category).toBe("drm")

    const httpUrl = evaluateClipCompliance({
      url: "http://www.bilibili.com/video/BV1xx411c7mD"
    })
    expect(httpUrl.allowed).toBe(false)

    const otherHost = evaluateClipCompliance({
      url: "https://example.com/video/BV1xx411c7mD"
    })
    expect(otherHost.allowed).toBe(false)
    expect(otherHost.category).toBe("unsupported")
  })

  it("enforces 300s ceiling and rejects endSec exceeding total video duration (P0-3)", () => {
    expect(validateClipRange(10, 310, 600)).toEqual({
      valid: true,
      durationSec: MAX_CLIP_DURATION_SEC
    })

    const overLimit = validateClipRange(10, 311, 600)
    expect(overLimit.valid).toBe(false)
    expect(overLimit.reason).toContain("5 分钟")

    // P0-3 regression: 15-20s on an 18s video MUST be rejected
    const overVideoDur = validateClipRange(15, 20, 18)
    expect(overVideoDur.valid).toBe(false)
    expect(overVideoDur.reason).toContain("总时长")

    expect(validateClipRange(50, 50, 600).valid).toBe(false)
    expect(validateClipRange(50, 40, 600).valid).toBe(false)
    expect(validateClipRange(10, 10.2, 600).valid).toBe(false)
    expect(validateClipRange(-1, 10, 600).valid).toBe(false)

    // U3 IEEE-754 tenths boundary: 8.2 - 7.7 === 0.4999999999999991 in JS, MUST be accepted as 0.5s!
    expect(validateClipRange(7.7, 8.2, 600)).toEqual({ valid: true, durationSec: 0.5 })
    expect(validateClipRange(0.2, 0.7, 600)).toEqual({ valid: true, durationSec: 0.5 })
    // Truly < 0.5s MUST still be rejected
    expect(validateClipRange(0.2, 0.6, 600)).toMatchObject({ valid: false, reasonCode: "TOO_SHORT" })
    // 300.0s hard ceiling MUST NEVER be relaxed
    expect(validateClipRange(0, 300.001, 600)).toMatchObject({ valid: false, reasonCode: "OVER_MAX_DURATION" })
  })

  it("enforces 300s ceiling on actual keyframe-aligned export range (P0-3)", () => {
    expect(validateActualExportDuration(0, 300).valid).toBe(true)
    // Example: 5s segments where input 0.5-300.5 snaps to 0-305s
    const snappedOver = validateActualExportDuration(0, 305)
    expect(snappedOver.valid).toBe(false)
    expect(snappedOver.reason).toContain("300 秒")
  })
})
