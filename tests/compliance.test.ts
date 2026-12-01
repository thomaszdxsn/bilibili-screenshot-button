import { describe, expect, it } from "vitest"
import {
  evaluateClipCompliance,
  MAX_CLIP_DURATION_SEC,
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

  it("hard-blocks bangumi, cheese paid courses, DRM, and non-UGC routes", () => {
    const bangumi = evaluateClipCompliance({
      url: "https://www.bilibili.com/bangumi/play/ep123456"
    })
    expect(bangumi.allowed).toBe(false)
    expect(bangumi.category).toBe("bangumi")
    expect(bangumi.reason).toContain("截屏与字幕叠图仍可正常使用")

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

    const otherHost = evaluateClipCompliance({
      url: "https://example.com/video/BV1xx411c7mD"
    })
    expect(otherHost.allowed).toBe(false)
    expect(otherHost.category).toBe("unsupported")
  })

  it("enforces the 5-minute (300s) clip duration ceiling and range validity", () => {
    expect(validateClipRange(10, 310, 600)).toEqual({
      valid: true,
      durationSec: MAX_CLIP_DURATION_SEC
    })

    const overLimit = validateClipRange(10, 311, 600)
    expect(overLimit.valid).toBe(false)
    expect(overLimit.reason).toContain("5 分钟")

    expect(validateClipRange(50, 50, 600).valid).toBe(false)
    expect(validateClipRange(50, 40, 600).valid).toBe(false)
    expect(validateClipRange(10, 10.2, 600).valid).toBe(false)
    expect(validateClipRange(-1, 10, 600).valid).toBe(false)
  })
})
