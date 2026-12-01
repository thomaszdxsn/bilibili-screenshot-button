import { describe, expect, it } from "vitest"
import {
  buildClipFilename,
  buildScreenshotFilename,
  formatDisplayTime,
  formatMediaTime,
  isEditableEvent,
  parseDisplayTime,
  sanitizeFilename
} from "../src/core/exporter"
import { normalizeSettings } from "../src/shared/settings"

describe("exporter & filename sanitization", () => {
  it("strips Bilibili suffixes and illegal characters and truncates <= 60 chars", () => {
    expect(sanitizeFilename("测试:视频/标题*?<>|_哔哩哔哩_bilibili")).toBe("测试 视频 标题")

    const longTitle = "这是一段非常非常长的测试标题".repeat(8) + "_哔哩哔哩_bilibili"
    const sanitized = sanitizeFilename(longTitle, 60)
    expect(Array.from(sanitized).length).toBeLessThanOrEqual(60)
    expect(sanitized.includes("_哔哩哔哩")).toBe(false)

    expect(sanitizeFilename("   ///...   ")).toBe("bilibili_video")
  })

  it("formats and parses media times accurately", () => {
    expect(formatMediaTime(135, "-")).toBe("02-15")
    expect(formatMediaTime(3735, "-")).toBe("01-02-15")
    expect(formatDisplayTime(72)).toBe("01:12")
    expect(formatDisplayTime(-5)).toBe("00:00")

    expect(parseDisplayTime("01:12")).toBe(72)
    expect(parseDisplayTime("01:02:15")).toBe(3735)
    expect(parseDisplayTime("95")).toBe(95)
    expect(parseDisplayTime("01:75")).toBeNull()
    expect(parseDisplayTime("abc")).toBeNull()
  })

  it("builds screenshot and clip filenames from templates", () => {
    const fixedDate = new Date(2026, 11, 1, 9, 5, 3)

    expect(
      buildScreenshotFilename({
        template: "{title}_{time}",
        title: "电影解说:第一集_哔哩哔哩_bilibili",
        bvid: "BV1xx411c7mD",
        currentTimeSec: 135,
        format: "png",
        now: fixedDate
      })
    ).toBe("电影解说 第一集_02-15.png")

    expect(
      buildScreenshotFilename({
        template: "{bvid}_{time}",
        title: "ignored",
        bvid: "BV1xx411c7mD",
        currentTimeSec: 135,
        format: "jpeg",
        now: fixedDate
      })
    ).toBe("BV1xx411c7mD_02-15.jpg")

    expect(
      buildScreenshotFilename({
        template: "bilibili_{timestamp}",
        title: "ignored",
        currentTimeSec: 0,
        format: "png",
        now: fixedDate
      })
    ).toBe("bilibili_20261201_090503.png")

    expect(buildClipFilename("精彩剪辑_哔哩哔哩_bilibili", 72, 106, "mp4")).toBe(
      "精彩剪辑_clip_01-12_01-46.mp4"
    )
  })

  it("detects editable targets including Shadow DOM composedPath", () => {
    const fakeInput = { tagName: "INPUT" } as unknown as EventTarget
    const fakeTextarea = { tagName: "TEXTAREA" } as unknown as EventTarget
    const fakeEditable = {
      tagName: "DIV",
      isContentEditable: true
    } as unknown as EventTarget
    const fakeDiv = {
      tagName: "DIV",
      isContentEditable: false,
      getAttribute: () => null
    } as unknown as EventTarget

    expect(isEditableEvent({ target: fakeInput })).toBe(true)
    expect(isEditableEvent({ target: fakeTextarea })).toBe(true)
    expect(isEditableEvent({ target: fakeEditable })).toBe(true)
    expect(isEditableEvent({ target: fakeDiv })).toBe(false)
    expect(
      isEditableEvent({
        target: fakeDiv,
        composedPath: () => [fakeInput, fakeDiv]
      })
    ).toBe(true)
  })

  it("clamps and normalizes user settings safely", () => {
    const normalized = normalizeSettings({
      defaultAction: "copy",
      defaultFormat: "jpeg",
      jpegQuality: 120,
      filenameTemplate: "{bvid}_{time}"
    })
    expect(normalized.defaultAction).toBe("copy")
    expect(normalized.defaultFormat).toBe("jpeg")
    expect(normalized.jpegQuality).toBe(98)

    const low = normalizeSettings({ jpegQuality: 10 })
    expect(low.jpegQuality).toBe(70)
  })
})
