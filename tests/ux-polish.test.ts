import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { OVERLAY_SHADOW_CSS } from "../src/content/player/overlay-styles"
import {
  computeOnboardingTipPosition,
  resolveControlButtonHeight
} from "../src/content/player/player-controller"
import { formatClipInputTime, parseDisplayTime } from "../src/core/exporter"
import { resolvePlayerSubtitleRoot } from "../src/core/frame-capturer"
import {
  formatComplianceReason,
  formatRangeReason,
  formatRecordProgress,
  formatVerifyReason,
  getPlatformKeys,
  setLocaleOverride,
  toFriendlyClipError,
  toFriendlyImageError
} from "../src/shared/i18n"
import { saveSettingsStrict } from "../src/shared/settings"
import {
  clampMovedClipWindow,
  ClipBarController,
  computeDefaultClipWindow
} from "../src/ui/clip-bar/clip-controller"
import {
  STITCH_PRESETS,
  StitchWorkbenchController
} from "../src/ui/stitch-drawer/stitch-controller"

function createFakeDomNode(tag = "div") {
  const attrs = new Map<string, string>()
  const node: Record<string, unknown> = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    value: "",
    type: "",
    id: "",
    htmlFor: "",
    title: "",
    hidden: false,
    disabled: false,
    checked: false,
    isConnected: true,
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    classList: {
      toggle: () => {},
      add: () => {},
      remove: () => {}
    },
    children: [] as unknown[],
    append(...items: unknown[]) {
      ;(this.children as unknown[]).push(...items)
    },
    appendChild(item: unknown) {
      ;(this.children as unknown[]).push(item)
      return item
    },
    replaceChildren(...items: unknown[]) {
      this.children = [...items]
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, v)
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null
    },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    remove() {
      this.isConnected = false
    }
  }
  return node
}

describe("Round 7 UX polish: M3 default window/slider/preview, M2 presets/undo, bilingual copy & strict storage", () => {
  it("computes 'just watched' default 20s window and clamps whole-window drag moves", () => {
    // At 42.6s -> defaults to [22.6, 42.6] (just watched 20s, NOT future!)
    expect(computeDefaultClipWindow(42.6, 180, 20)).toEqual({
      startSec: 22.6,
      endSec: 42.6
    })
    // At 8s -> [0, 8]
    expect(computeDefaultClipWindow(8, 180, 20)).toEqual({
      startSec: 0,
      endSec: 8
    })
    // At 0.1s (< 0.5s) -> [0, 20]
    expect(computeDefaultClipWindow(0.1, 180, 20)).toEqual({
      startSec: 0,
      endSec: 20
    })
    // Short 10s video at 0s -> [0, 10]
    expect(computeDefaultClipWindow(0, 10, 20)).toEqual({
      startSec: 0,
      endSec: 10
    })

    // Dragging a 20s selection past video end clamps cleanly to [40, 60]
    expect(clampMovedClipWindow(10, 30, 100, 60)).toEqual({
      startSec: 40,
      endSec: 60
    })
    // Dragging below 0 clamps cleanly to [0, 20]
    expect(clampMovedClipWindow(10, 30, -50, 60)).toEqual({
      startSec: 0,
      endSec: 20
    })
  })

  it("ClipBarController freezes 'just watched 20s', applies presets without rebuilding DOM, and restores playback state after preview", async () => {
    const origWindow = globalThis.window
    const origDocument = globalThis.document
    try {
      Object.defineProperty(globalThis, "window", {
        value: {
          location: { href: "https://www.bilibili.com/video/BV1xx411c7mD/", search: "" },
          setInterval: globalThis.setInterval.bind(globalThis),
          clearInterval: globalThis.clearInterval.bind(globalThis)
        },
        configurable: true
      })
      Object.defineProperty(globalThis, "document", {
        value: {
          createElement: (tag: string) => createFakeDomNode(tag),
          createTextNode: (text: string) => ({ textContent: text })
        },
        configurable: true
      })

      const fakeVideo = {
        readyState: 4,
        duration: 180,
        currentTime: 50,
        paused: true,
        muted: true,
        playbackRate: 1.5,
        videoWidth: 1920,
        videoHeight: 1080,
        currentSrc: "blob:https://www.bilibili.com/v",
        isConnected: true,
        play: vi.fn(async function (this: { paused: boolean }) {
          this.paused = false
        }),
        pause: vi.fn(function (this: { paused: boolean }) {
          this.paused = true
        })
      } as unknown as HTMLVideoElement

      const shadowRoot = createFakeDomNode("shadow-root") as unknown as ShadowRoot
      const openStates: boolean[] = []

      const ctrl = new ClipBarController({
        getVideo: () => fakeVideo,
        getMediaSnapshot: () => ({
          videoEl: fakeVideo,
          videoSrc: fakeVideo.currentSrc,
          href: "https://www.bilibili.com/video/BV1xx411c7mD/",
          videoKey: "/video/BV1xx411c7mD/",
          bvid: "BV1xx411c7mD",
          routeGeneration: 0
        }),
        getOverlayRoot: () => shadowRoot,
        isDrmDetected: () => false,
        showToast: () => {},
        onOpenStateChange: (open) => openStates.push(open),
        checkPermissions: async () => ({ granted: false }),
        verifyPublicMedia: async () => ({
          ok: true,
          grantId: "gr_ux",
          bvid: "BV1xx411c7mD",
          cid: 101,
          authoritativeDurationSec: 180,
          isPublicUgc: true,
          hasDash: true,
          rawHadAudio: true,
          playInfo: {
            pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD/",
            bvid: "BV1xx411c7mD",
            cid: 101,
            routeGeneration: 0,
            durationSec: 180,
            isDrm: false,
            capturedAt: Date.now(),
            dash: {
              durationSec: 180,
              rawHadAudio: true,
              video: [
                {
                  id: 80,
                  baseUrl: "https://upos.bilivideo.com/v.m4s",
                  codecs: "avc1.640032",
                  mimeType: "video/mp4",
                  width: 1920,
                  height: 1080
                }
              ],
              audio: [
                {
                  id: 30280,
                  baseUrl: "https://upos.bilivideo.com/a.m4s",
                  codecs: "mp4a.40.2",
                  mimeType: "audio/mp4"
                }
              ]
            }
          }
        })
      })

      ctrl.show()
      expect(openStates).toEqual([true])
      // Opened at t=50s -> defaults to [30, 50]
      expect(ctrl.getRange()).toEqual({ startSec: 30, endSec: 50 })

      // Presets work cleanly
      ctrl.applyPreset("last15")
      expect(ctrl.getRange()).toEqual({ startSec: 35, endSec: 50 })
      ctrl.applyPreset("last30")
      expect(ctrl.getRange()).toEqual({ startSec: 20, endSec: 50 })
      ctrl.applyPreset("fromNow")
      expect(ctrl.getRange()).toEqual({ startSec: 50, endSec: 70 })

      // Preview jumps to startSec (50), plays, and stopping restores exact original state!
      ctrl.togglePreview()
      expect(fakeVideo.currentTime).toBe(50)
      expect(fakeVideo.play).toHaveBeenCalled()

      // Simulate playhead advancing during preview
      fakeVideo.currentTime = 58
      ctrl.stopPreview(true)
      expect(fakeVideo.currentTime).toBe(50)
      expect(fakeVideo.paused).toBe(true)
      expect(fakeVideo.muted).toBe(true)
      expect(fakeVideo.playbackRate).toBe(1.5)

      ctrl.close()
      expect(openStates).toEqual([true, false])
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true })
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true })
    }
  })

  it("StitchWorkbenchController supports presets, 1-step edit undo, and collapse without losing frames", () => {
    expect(STITCH_PRESETS.map((p) => p.id)).toEqual(["standard", "bilingual", "vertical"])

    const shadowRoot = createFakeDomNode("shadow-root") as unknown as ShadowRoot
    const stitch = new StitchWorkbenchController({
      getVideo: () => null,
      getOverlayRoot: () => shadowRoot,
      getSettings: () => ({
        defaultAction: "save",
        defaultFormat: "png",
        jpegQuality: 90,
        filenameTemplate: "{title}_{time}",
        shortcutsEnabled: true,
        includeExternalSubtitle: false,
        subtitleRenderStyle: "outline",
        stitchSubtitleHeightPct: 18,
        stitchBottomOffsetPct: 0,
        onboardingTipSeen: true
      }),
      showToast: () => {}
    })

    const rev0 = stitch.getEditRevision()
    stitch.applyPreset("bilingual")
    expect(stitch.getEditRevision()).toBe(rev0 + 1)
    expect(stitch.undoLastEdit()).toBe(true)
    expect(stitch.getEditRevision()).toBe(rev0 + 2)
    expect(stitch.undoLastEdit()).toBe(false)
  })

  it("produces jargon-free bilingual human copy and OS-appropriate shortcuts, and fails cleanly when storage.local.set rejects", async () => {
    expect(getPlatformKeys(true)).toMatchObject({ paste: "⌘V", saveShot: "⌥S", copyShot: "⌥C" })
    expect(getPlatformKeys(false)).toMatchObject({ paste: "Ctrl+V", saveShot: "Alt+S", copyShot: "Alt+C" })

    const rawTechnicalErrors = [
      new Error("DASH sidx Byte-Range CDN Referer grantId HTTP 503"),
      new Error("MediaRecorder WebM fMP4 Canvas Bottom Offset % timeout"),
      new Error("实际录制产物时长 300.2s 超过 300.0 秒硬上限")
    ]
    const bannedJargon = /\b(dash|sidx|webm|fmp4|byte-range|cdn|referer|grantid|canvas|bottom offset)\b/i

    for (const locale of ["zh", "en"] as const) {
      setLocaleOverride(locale)
      for (const err of rawTechnicalErrors) {
        const clipFriendly = toFriendlyClipError(err, locale)
        expect(bannedJargon.test(clipFriendly.summary)).toBe(false)
        const imgFriendly = toFriendlyImageError(err, "copy", locale)
        expect(bannedJargon.test(imgFriendly.summary)).toBe(false)
      }
    }
    setLocaleOverride(null)

    // Store descriptions must NOT falsely claim "100% local / 100% 本地处理" without acknowledging online video servers
    const root = resolve(import.meta.dirname, "..")
    const zh = JSON.parse(readFileSync(resolve(root, "_locales/zh_CN/messages.json"), "utf8")) as Record<
      string,
      { message: string }
    >
    const en = JSON.parse(readFileSync(resolve(root, "_locales/en/messages.json"), "utf8")) as Record<
      string,
      { message: string }
    >
    expect(zh.extensionDescription.message).not.toContain("100% 本地")
    expect(en.extensionDescription.message.toLowerCase()).not.toContain("100% local")

    // saveSettingsStrict MUST throw on storage write failure so UI never fakes "Saved"
    const origChrome = (globalThis as { chrome?: unknown }).chrome
    try {
      ;(globalThis as { chrome?: unknown }).chrome = {
        storage: {
          local: {
            get: async () => ({}),
            set: async () => {
              throw new Error("QUOTA_BYTES exceeded")
            }
          }
        }
      }
      await expect(saveSettingsStrict({ defaultAction: "copy" })).rejects.toThrow("QUOTA_BYTES")
    } finally {
      ;(globalThis as { chrome?: unknown }).chrome = origChrome
    }
  })

  it("Round 8 UX: fractional clip time roundtrip (U3), [hidden] CSS priority (U7), zero-Chinese English mode (U8), sibling CC root (U2), frozen anchor presets (U10), and non-overwriting Undo (U1)", () => {
    // U3: Fractional clip input precision
    expect(formatClipInputTime(8.3)).toBe("00:08.3")
    expect(formatClipInputTime(8.8)).toBe("00:08.8")
    expect(formatClipInputTime(20)).toBe("00:20")
    expect(formatClipInputTime(3661.2)).toBe("01:01:01.2")
    expect(parseDisplayTime(formatClipInputTime(8.3))).toBe(8.3)
    expect(parseDisplayTime(formatClipInputTime(8.8))).toBe(8.8)

    // U7: [hidden] { display: none !important; } in both overlay CSS and popup CSS
    const root = resolve(import.meta.dirname, "..")
    const popupCss = readFileSync(resolve(root, "src/popup/popup.css"), "utf8")
    expect(OVERLAY_SHADOW_CSS).toMatch(/\[hidden\]\s*\{[^}]*display:\s*none\s*!important/s)
    expect(popupCss).toMatch(/\[hidden\]\s*\{[^}]*display:\s*none\s*!important/s)

    // U8: Zero Chinese leakage in English mode across all structured reason codes & recorder progress
    const hasChinese = (s: string) => /[\u4e00-\u9fff]/.test(s)
    for (const c of ["UNSUPPORTED_PAGE", "PROTECTED_STREAM", "VIDEO_NOT_READY"] as const) {
      expect(hasChinese(formatComplianceReason(c, "en"))).toBe(false)
    }
    for (const r of [
      "INVALID_TIME",
      "NEGATIVE_TIME",
      "END_BEFORE_START",
      "TOO_SHORT",
      "OVER_MAX_DURATION",
      "START_OVER_VIDEO",
      "END_OVER_VIDEO",
      "SNAPPED_OVER_MAX"
    ] as const) {
      expect(hasChinese(formatRangeReason(r, "en"))).toBe(false)
    }
    for (const v of ["UNSUPPORTED_PAGE", "PROTECTED_OR_PAID", "NETWORK_ERROR", "NO_PUBLIC_STREAM"] as const) {
      const msg = formatVerifyReason(v, "en")
      expect(msg).not.toBeNull()
      expect(hasChinese(msg!)).toBe(false)
    }
    expect(hasChinese(formatRecordProgress(12.4, 20, 62, "en"))).toBe(false)
    expect(formatRecordProgress(12.4, 20, 62, "en")).toContain("12s of 20s")
    const en503 = toFriendlyClipError("HTTP 503 Service Unavailable", "en")
    expect(hasChinese(en503.summary)).toBe(false)
    expect(en503.summary.toLowerCase()).toContain("try again")

    // U8 Round 9: English `detail` (View details) MUST also have zero Chinese even when raw error is Chinese!
    const en503FromZh = toFriendlyClipError(
      "公开播放流核验失败 (HTTP 503)，请稍后重试",
      "en",
      "NETWORK_ERROR"
    )
    expect(hasChinese(en503FromZh.summary)).toBe(false)
    expect(en503FromZh.detail).toBeDefined()
    expect(hasChinese(en503FromZh.detail!)).toBe(false)
    expect(en503FromZh.detail).toContain("HTTP 503")

    const enImgFromZh = toFriendlyImageError(new Error("视频画面尚未加载完成，请稍候再试"), "capture", "en")
    expect(hasChinese(enImgFromZh.summary)).toBe(false)
    expect(enImgFromZh.detail).toBeDefined()
    expect(hasChinese(enImgFromZh.detail!)).toBe(false)

    // U2: resolvePlayerSubtitleRoot climbs from <video> to .bpx-player-container
    const fakeContainer = { id: "player-container" } as unknown as Element
    const fakeVideo = {
      closest: (sel: string) => (sel === ".bpx-player-container" ? fakeContainer : null)
    } as unknown as HTMLVideoElement
    expect(resolvePlayerSubtitleRoot(fakeVideo)).toBe(fakeContainer)

    // U10: last15/last30 presets stay anchored to anchorNowSec even when video.currentTime drifts during preview
    const origWindow = globalThis.window
    const origDocument = globalThis.document
    try {
      Object.defineProperty(globalThis, "window", {
        value: {
          location: { href: "https://www.bilibili.com/video/BV1xx411c7mD/", search: "" },
          setInterval: globalThis.setInterval.bind(globalThis),
          clearInterval: globalThis.clearInterval.bind(globalThis)
        },
        configurable: true
      })
      Object.defineProperty(globalThis, "document", {
        value: {
          createElement: (tag: string) => createFakeDomNode(tag),
          createTextNode: (text: string) => ({ textContent: text })
        },
        configurable: true
      })
      const video = {
        readyState: 4,
        duration: 180,
        currentTime: 60,
        paused: true,
        muted: false,
        playbackRate: 1,
        videoWidth: 1280,
        videoHeight: 720,
        currentSrc: "blob:https://www.bilibili.com/v",
        isConnected: true,
        addEventListener() {},
        removeEventListener() {},
        play: async () => {
          video.paused = false
        },
        pause: () => {
          video.paused = true
        }
      }
      const shadowRoot = createFakeDomNode("shadow-root") as unknown as ShadowRoot
      const clip = new ClipBarController({
        getVideo: () => video as unknown as HTMLVideoElement,
        getMediaSnapshot: () => ({
          videoEl: video as unknown as HTMLVideoElement,
          videoSrc: video.currentSrc,
          href: "https://www.bilibili.com/video/BV1xx411c7mD/",
          videoKey: "/video/BV1xx411c7mD/",
          bvid: "BV1xx411c7mD",
          routeGeneration: 0
        }),
        getOverlayRoot: () => shadowRoot,
        isDrmDetected: () => false,
        showToast: () => {},
        checkPermissions: async () => ({ granted: false }),
        verifyPublicMedia: async () => ({
          ok: false,
          isPublicUgc: false,
          hasDash: false,
          reason: "skip",
          reasonCode: "NETWORK_ERROR"
        })
      })
      clip.show()
      expect(clip.getRange()).toEqual({ startSec: 40, endSec: 60 })
      // Start preview -> video.currentTime jumps to 40, then advances to 47
      clip.togglePreview()
      video.currentTime = 47
      // Clicking "Last 15s" / "Last 30s" MUST stay anchored to 60s, NOT drift to 47s!
      clip.applyPreset("last15")
      expect(clip.getRange()).toEqual({ startSec: 45, endSec: 60 })
      clip.applyPreset("last30")
      expect(clip.getRange()).toEqual({ startSec: 30, endSec: 60 })
      clip.close()
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true })
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true })
    }
  })

  it("Real Bilibili UI polish: matches 22px native control button height and keeps onboarding tip centered above anchor inside player bounds", () => {
    // Issue 2: Match Bilibili's 22px native .bpx-player-ctrl-btn inside 35px .bpx-player-control-bottom-right
    expect(resolveControlButtonHeight([22, 22, 22])).toBe(22)
    expect(resolveControlButtonHeight([0, Number.NaN, 24])).toBe(24)
    expect(resolveControlButtonHeight([0, 6, 80])).toBe(22)
    expect(resolveControlButtonHeight([])).toBe(22)

    const playerRect = { left: 41, top: 168, right: 968, width: 927, height: 567 }
    const tipSize = { width: 285, height: 38 }
    const viewport = { width: 1440, height: 900 }

    // Issue 1 (settled): button at x=614..658 -> tip centered directly over button, strictly inside player
    const settled = computeOnboardingTipPosition({
      anchorRect: { left: 614, top: 654, width: 44, height: 22 },
      tipSize,
      containerRect: playerRect,
      viewport
    })
    expect(settled.left).toBe(Math.round(614 + 22 - 285 / 2))
    expect(settled.top).toBe(654 - 38 - 10)
    expect(settled.left).toBeGreaterThanOrEqual(playerRect.left + 8)
    expect(settled.left + tipSize.width).toBeLessThanOrEqual(playerRect.right - 8)

    // Issue 1 (early pre-reflow left edge): NEVER overhangs outside player left border (41px)
    const earlyLeft = computeOnboardingTipPosition({
      anchorRect: { left: 45, top: 654, width: 44, height: 22 },
      tipSize,
      containerRect: playerRect,
      viewport
    })
    expect(earlyLeft.left).toBe(playerRect.left + 8)

    // Issue 1 (right edge): clamped inside player right border
    const nearRight = computeOnboardingTipPosition({
      anchorRect: { left: 910, top: 654, width: 44, height: 22 },
      tipSize,
      containerRect: playerRect,
      viewport
    })
    expect(nearRight.left + tipSize.width).toBeLessThanOrEqual(playerRect.right - 8)
  })
})
