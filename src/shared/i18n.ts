// Unified bilingual (zh-CN / en) human-friendly copy & platform shortcut formatter.
// All user-facing text avoids internal jargon (DASH, sidx, WebM, fMP4, Byte-Range, CDN,
// Referer, grantId, Canvas, Bottom Offset %). Technical details are separated into optional diagnostics.

export type UiLocale = "zh" | "en"

let localeOverride: UiLocale | null = null

export function setLocaleOverride(locale: UiLocale | null): void {
  localeOverride = locale
}

export function getUiLocale(): UiLocale {
  if (localeOverride) return localeOverride
  try {
    if (typeof chrome !== "undefined" && typeof chrome.i18n?.getUILanguage === "function") {
      const lang = chrome.i18n.getUILanguage().toLowerCase()
      return lang.startsWith("zh") ? "zh" : "en"
    }
  } catch {
    // ignore
  }
  if (typeof navigator !== "undefined" && typeof navigator.language === "string") {
    return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en"
  }
  return "zh"
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const plat = (nav.userAgentData?.platform || navigator.platform || navigator.userAgent || "").toLowerCase()
  return plat.includes("mac")
}

export interface PlatformKeys {
  paste: string
  saveShot: string
  copyShot: string
  addStitch: string
  openClip: string
}

export function getPlatformKeys(mac = isMacPlatform()): PlatformKeys {
  if (mac) {
    return {
      paste: "⌘V",
      saveShot: "⌥S",
      copyShot: "⌥C",
      addStitch: "⇧S",
      openClip: "⌥X"
    }
  }
  return {
    paste: "Ctrl+V",
    saveShot: "Alt+S",
    copyShot: "Alt+C",
    addStitch: "Shift+S",
    openClip: "Alt+X"
  }
}

export function t(zh: string, en: string, locale: UiLocale = getUiLocale()): string {
  return locale === "zh" ? zh : en
}

export interface FriendlyErrorInfo {
  summary: string
  detail?: string
}

/**
 * Translates raw runtime / network / browser errors into calm, human-friendly explanations
 * without leaking internal jargon (DASH, sidx, Byte-Range, CDN, Referer, grantId, Canvas).
 * Preserves raw technical detail ONLY for an optional collapsed "View details" disclosure.
 */
export function toFriendlyClipError(err: unknown, locale: UiLocale = getUiLocale()): FriendlyErrorInfo {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  const lower = raw.toLowerCase()

  if (!raw) {
    return {
      summary: t("暂时无法完成操作，请重试", "Could not complete this action. Please try again.", locale)
    }
  }

  if (lower.includes("300") || raw.includes("5 分钟") || raw.includes("上限")) {
    return {
      summary: t(
        "保存的片段不能超过 5 分钟，请缩短后重试",
        "Saved clips cannot exceed 5 minutes. Please shorten the selection and try again.",
        locale
      ),
      detail: raw
    }
  }

  if (raw.includes("权限") || lower.includes("permission")) {
    return {
      summary: t("还没允许快速保存", "Quick Save permission has not been granted yet.", locale),
      detail: raw
    }
  }

  if (raw.includes("试看") || raw.includes("付费") || raw.includes("加密") || lower.includes("drm")) {
    return {
      summary: t(
        "试看、付费或受保护的视频不能保存片段",
        "Preview, paid, or protected videos cannot be clipped.",
        locale
      ),
      detail: raw
    }
  }

  if (raw.includes("重定向") || raw.includes("番剧") || raw.includes("公开投稿")) {
    return {
      summary: t(
        "只能保存公开投稿的片段，这条视频不支持保存",
        "Only public user-uploaded videos can be clipped. This video is not supported.",
        locale
      ),
      detail: raw
    }
  }

  if (raw.includes("无法连接") || lower.includes("http ") || lower.includes("timeout") || raw.includes("超时")) {
    return {
      summary: t("B 站暂时没有响应，请重试", "Bilibili did not respond in time. Please try again.", locale),
      detail: raw
    }
  }

  if (raw.includes("手动拖动")) {
    return {
      summary: t(
        "播放进度被拖动，录制已停止。请重试",
        "Playback position was moved during recording. Please try again.",
        locale
      ),
      detail: raw
    }
  }

  if (raw.includes("切换") || raw.includes("不一致")) {
    return {
      summary: t(
        "视频已切换或尚未进入正片，请重新选择片段",
        "Video changed or main playback hasn't started yet. Please reselect the clip.",
        locale
      ),
      detail: raw
    }
  }

  if (raw.includes("浏览器不支持") || raw.includes("Chrome")) {
    return {
      summary: t(
        "这个浏览器无法录制视频，可更新 Chrome 或尝试快速保存",
        "This browser cannot record clips locally. Update Chrome or try Quick Save.",
        locale
      ),
      detail: raw
    }
  }

  if (raw.includes("无法解析") || raw.includes("不完整") || raw.includes("为空")) {
    return {
      summary: t(
        "录制的视频不完整，没有保存。请重试，或试着选短一点",
        "The recorded clip was incomplete and not saved. Try again or pick a shorter range.",
        locale
      ),
      detail: raw
    }
  }

  if (raw.includes("帧尚未就绪") || raw.includes("未捕获")) {
    return {
      summary: t(
        "还没找到可录制的画面，请等视频开始后再试",
        "Video frame isn't ready yet. Wait for playback to start and try again.",
        locale
      ),
      detail: raw
    }
  }

  return {
    summary: t("暂时无法快速保存，可重试或改用边播边录", "Quick Save failed. Try again or record while playing.", locale),
    detail: raw
  }
}

export function toFriendlyImageError(
  err: unknown,
  kind: "capture" | "copy" | "stitch",
  locale: UiLocale = getUiLocale()
): FriendlyErrorInfo {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  const lower = raw.toLowerCase()

  if (lower.includes("ready") || raw.includes("加载") || raw.includes("未就绪")) {
    return {
      summary: t("等画面出现后，再截图", "Wait for the video frame to appear, then capture.", locale),
      detail: raw
    }
  }

  if (kind === "copy") {
    if (raw.includes("不支持") || lower.includes("clipboarditem") || lower.includes("not supported")) {
      return {
        summary: t(
          "这个浏览器无法复制图片，你仍可以保存图片",
          "This browser cannot copy images directly. You can still save the image.",
          locale
        ),
        detail: raw
      }
    }
    return {
      summary: t(
        "没能复制。点一下视频页面后重试，或保存图片",
        "Could not copy. Click the video page and retry, or save the image.",
        locale
      ),
      detail: raw
    }
  }

  return {
    summary: t("没能生成图片，请重试", "Could not create the image. Please try again.", locale),
    detail: raw
  }
}
