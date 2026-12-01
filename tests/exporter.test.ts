import { describe, expect, it, vi } from "vitest"
import {
  buildClipFilename,
  buildScreenshotFilename,
  ClipboardWriteError,
  copyPngPromiseToClipboard,
  formatDisplayTime,
  formatMediaTime,
  isEditableEvent,
  parseDisplayTime,
  sanitizeFilename
} from "../src/core/exporter"
import { normalizeSettings } from "../src/shared/settings"

describe("exporter, clipboard user-activation & settings", () => {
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

  it("detects editable targets including Shadow DOM composedPath & Bilibili custom editors", () => {
    const fakeInput = { tagName: "INPUT" } as unknown as EventTarget
    const fakeTextarea = { tagName: "TEXTAREA" } as unknown as EventTarget
    const fakeEditable = {
      tagName: "DIV",
      isContentEditable: true
    } as unknown as EventTarget
    const fakeBiliComments = { tagName: "BILI-COMMENTS" } as unknown as EventTarget
    const fakeDiv = {
      tagName: "DIV",
      isContentEditable: false,
      getAttribute: () => null
    } as unknown as EventTarget

    expect(isEditableEvent({ target: fakeInput })).toBe(true)
    expect(isEditableEvent({ target: fakeTextarea })).toBe(true)
    expect(isEditableEvent({ target: fakeEditable })).toBe(true)
    expect(isEditableEvent({ target: fakeBiliComments })).toBe(true)
    expect(isEditableEvent({ target: fakeDiv })).toBe(false)
    expect(
      isEditableEvent({
        target: fakeDiv,
        composedPath: () => [fakeInput, fakeDiv]
      })
    ).toBe(true)
  })

  it("calls navigator.clipboard.write synchronously with PNG Promise and maps NotAllowedError (P1-9)", async () => {
    let writeCalledSync = false
    let capturedMimeKeys: string[] = []
    const writeSpy = vi.fn(async (items: Array<{ items: Record<string, unknown> }>) => {
      writeCalledSync = true
      capturedMimeKeys = Object.keys(items[0].items)
    })

    class MockClipboardItem {
      public readonly items: Record<string, unknown>
      constructor(items: Record<string, unknown>) {
        this.items = items
      }
    }

    const origNav = globalThis.navigator
    const origClipItem = globalThis.ClipboardItem
    try {
      Object.defineProperty(globalThis, "navigator", {
        value: { clipboard: { write: writeSpy } },
        configurable: true
      })
      Object.defineProperty(globalThis, "ClipboardItem", {
        value: MockClipboardItem,
        configurable: true
      })

      let resolveBlob!: (b: Blob) => void
      const deferredBlob = new Promise<Blob>((r) => {
        resolveBlob = r
      })

      const copyPromise = copyPngPromiseToClipboard(deferredBlob)
      // clipboard.write MUST be invoked synchronously BEFORE the blob finishes encoding!
      expect(writeCalledSync).toBe(true)
      expect(capturedMimeKeys).toEqual(["image/png"])

      resolveBlob(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }))
      await copyPromise

      // NotAllowedError maps to clear permission error recommending Save PNG
      const deniedWrite = vi.fn(async () => {
        const err = new Error("Document is not focused")
        err.name = "NotAllowedError"
        throw err
      })
      Object.defineProperty(globalThis, "navigator", {
        value: { clipboard: { write: deniedWrite } },
        configurable: true
      })

      await expect(
        copyPngPromiseToClipboard(Promise.resolve(new Blob([], { type: "image/png" })))
      ).rejects.toThrow(ClipboardWriteError)
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        value: origNav,
        configurable: true
      })
      Object.defineProperty(globalThis, "ClipboardItem", {
        value: origClipItem,
        configurable: true
      })
    }
  })

  it("clamps and normalizes user settings including stitch defaults", () => {
    const normalized = normalizeSettings({
      defaultAction: "copy",
      defaultFormat: "jpeg",
      jpegQuality: 120,
      filenameTemplate: "{bvid}_{time}",
      stitchSubtitleHeightPct: 50,
      stitchBottomOffsetPct: -5
    })
    expect(normalized.defaultAction).toBe("copy")
    expect(normalized.defaultFormat).toBe("jpeg")
    expect(normalized.jpegQuality).toBe(98)
    expect(normalized.stitchSubtitleHeightPct).toBe(35)
    expect(normalized.stitchBottomOffsetPct).toBe(0)

    const defaults = normalizeSettings({})
    expect(defaults.stitchSubtitleHeightPct).toBe(18)
  })
})
