import { describe, expect, it } from "vitest"
import {
  formatFirstQuickSavePermissionHint,
  formatPublicQualityCapBannerText,
  formatPublicQualityCapControlHint,
  formatPublicQualityCapSwitchLabel,
  formatPublicQualityStaticHint,
  resolvePublicQualityCap
} from "../src/core/clipper/public-quality-cap"
import type { DashStreamInfo } from "../src/core/clipper/types"

function track(partial: Partial<DashStreamInfo> & Pick<DashStreamInfo, "id" | "height">): DashStreamInfo {
  return {
    baseUrl: "https://upos.example/v.m4s",
    codecs: "avc1.64001f",
    mimeType: "video/mp4",
    width: 852,
    qualityLabel: partial.height === 480 ? "480P" : partial.height === 360 ? "360P" : undefined,
    ...partial
  }
}

describe("resolvePublicQualityCap", () => {
  it("shows the cap when acceptQualities include 720P/1080P even if the player is already 480P", () => {
    const state = resolvePublicQualityCap({
      maxPublicTrack: track({ id: 32, height: 480, qualityLabel: "480P" }),
      acceptQualities: [80, 64, 32, 16],
      playerHeight: 480
    })
    expect(state?.capped).toBe(true)
    expect(state?.maxPublicLabel).toBe("480P")
    expect(state?.higherLabel).toBe("1080P")
  })

  it("does not false-positive when the source itself tops out at 480P", () => {
    const state = resolvePublicQualityCap({
      maxPublicTrack: track({ id: 32, height: 480, qualityLabel: "480P" }),
      acceptQualities: [32, 16],
      playerHeight: 480
    })
    expect(state?.capped).toBe(false)
    expect(state?.maxPublicLabel).toBe("480P")
  })

  it("still flags a player playing above the public max even without acceptQualities", () => {
    const state = resolvePublicQualityCap({
      maxPublicTrack: track({ id: 32, height: 480, qualityLabel: "480P" }),
      acceptQualities: undefined,
      playerHeight: 1080
    })
    expect(state?.capped).toBe(true)
    expect(state?.higherLabel).toBe("1080P")
  })

  it("does not infer a guest cap from a 480P player when acceptQualities is missing", () => {
    const state = resolvePublicQualityCap({
      maxPublicTrack: track({ id: 32, height: 480, qualityLabel: "480P" }),
      acceptQualities: undefined,
      playerHeight: 480
    })
    expect(state?.capped).toBe(false)
  })

  it("keeps multi-tier public streams uncapped when acceptQualities match returned DASH tracks", () => {
    const state = resolvePublicQualityCap({
      maxPublicTrack: track({ id: 64, height: 720, qualityLabel: "720P", width: 1280 }),
      acceptQualities: [64, 32],
      playerHeight: 720
    })
    expect(state?.capped).toBe(false)
  })
})

describe("scheme B copy", () => {
  it("formats the default and compact banners plus the recorder switch", () => {
    expect(
      formatPublicQualityCapBannerText("zh", {
        maxPublicLabel: "480P",
        higherLabel: "1080P",
        compact: false
      })
    ).toBe("游客公开流最高 480P（不读 B 站登录态）· 需 1080P 原画请先切播放器画质")
    expect(
      formatPublicQualityCapBannerText("en", {
        maxPublicLabel: "480P",
        higherLabel: "1080P",
        compact: false
      })
    ).toBe("Guest Quick Save caps at 480P · For 1080P, switch player quality first")
    expect(
      formatPublicQualityCapBannerText("zh", {
        maxPublicLabel: "480P",
        higherLabel: "1080P",
        compact: true
      })
    ).toBe("公开最高 480P ·")
    expect(
      formatPublicQualityCapBannerText("en", {
        maxPublicLabel: "480P",
        higherLabel: "1080P",
        compact: true
      })
    ).toBe("Max 480P ·")
    expect(formatPublicQualityCapSwitchLabel("zh")).toBe("改用边播边录 →")
    expect(formatPublicQualityCapSwitchLabel("en")).toBe("Record while playing →")
    expect(formatPublicQualityCapControlHint("zh", "480P")).toContain("480P")
    expect(formatPublicQualityCapControlHint("en", "480P")).toContain("480P")
    expect(formatFirstQuickSavePermissionHint("zh")).toBe("首次快速保存需浏览器授权")
    expect(formatFirstQuickSavePermissionHint("en")).toBe("First Quick Save asks browser permission")
    expect(formatPublicQualityStaticHint("zh", "480P")).toBe("当前视频最高清晰度：480P")
    expect(formatPublicQualityStaticHint("en", "480P")).toBe("Video max quality: 480P")
    expect(formatPublicQualityStaticHint("en", "480P")).not.toMatch(/record|playing/i)
    expect(formatPublicQualityCapControlHint("en", "480P", { capped: true, canRecord: false })).toBe(
      "Does not read Bilibili login; public Quick Save caps at 480P."
    )
    expect(
      formatPublicQualityCapControlHint("en", "480P", { capped: true, canRecord: false })
    ).not.toMatch(/record|playing/i)
    expect(
      formatPublicQualityCapBannerText("en", {
        maxPublicLabel: "480P",
        higherLabel: "1080P",
        compact: false,
        canRecord: false
      })
    ).toBe("Guest Quick Save caps at 480P (no account access)")
    expect(formatFirstQuickSavePermissionHint("en", { compact: true })).toBe("First save asks permission")
    expect(formatFirstQuickSavePermissionHint("zh", { compact: true })).toBe("首次快速保存需授权")
    expect(
      formatPublicQualityCapBannerText("en", {
        maxPublicLabel: "480P",
        higherLabel: "1080P",
        compact: true,
        canRecord: false
      })
    ).toBe("Max 480P")
    expect(
      formatPublicQualityCapBannerText("zh", {
        maxPublicLabel: "480P",
        higherLabel: "1080P",
        compact: true,
        canRecord: false
      })
    ).toBe("公开最高 480P")
  })
})
