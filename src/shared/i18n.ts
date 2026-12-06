// Unified bilingual (zh-CN / en) human-friendly copy & platform shortcut formatter.
// All user-facing text uses structured reason codes (no Chinese leakage in English mode,
// no fragile substring precedence bugs, and zero internal jargon in visible copy).

import type {
  ClipRangeReasonCode,
  ComplianceReasonCode
} from "../core/clipper/compliance"

export type UiLocale = "zh" | "en"
export type LanguageMode = "system" | "zh" | "en"

const LANG_CACHE_KEY = "bilishot_language_mode_cache_v1"

let localeOverride: UiLocale | null = null
let activeLanguageMode: LanguageMode = "system"

export function setLocaleOverride(locale: UiLocale | null): void {
  localeOverride = locale
}

export function setLanguageMode(mode: LanguageMode): void {
  activeLanguageMode = mode === "zh" || mode === "en" ? mode : "system"
}

export function getLanguageMode(): LanguageMode {
  return activeLanguageMode
}

export function readCachedLanguageMode(): LanguageMode {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(LANG_CACHE_KEY)
      if (raw === "zh" || raw === "en" || raw === "system") return raw
    }
  } catch {
    // ignore (e.g. sandboxed / restricted storage)
  }
  return "system"
}

export function writeCachedLanguageMode(mode: LanguageMode): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LANG_CACHE_KEY, mode)
    }
  } catch {
    // ignore
  }
}

export function detectSystemUiLocale(): UiLocale {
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

export function resolveUiLocale(mode: LanguageMode = activeLanguageMode): UiLocale {
  if (localeOverride) return localeOverride
  if (mode === "zh") return "zh"
  if (mode === "en") return "en"
  return detectSystemUiLocale()
}

export function getUiLocale(): UiLocale {
  return resolveUiLocale(activeLanguageMode)
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const plat = (
    nav.userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    ""
  ).toLowerCase()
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

export function formatComplianceReason(
  code?: ComplianceReasonCode,
  locale: UiLocale = getUiLocale()
): string {
  switch (code) {
    case "PROTECTED_STREAM":
      return t(
        "试看、付费或受保护的视频不能保存片段。你仍可在支持的视频上截图或做长图",
        "Preview, paid, or protected videos cannot be clipped. You can still take screenshots or stitch supported videos.",
        locale
      )
    case "VIDEO_NOT_READY":
      return t(
        "还没找到可保存的画面，请等视频开始播放后再试",
        "Video frame isn't ready yet. Wait for playback to start and try again.",
        locale
      )
    case "UNSUPPORTED_PAGE":
    default:
      return t(
        "只能保存公开投稿的片段，这条视频不支持保存。你仍可在支持的视频上截图或做长图",
        "Only public user-uploaded videos can be clipped. You can still take screenshots or stitch supported videos.",
        locale
      )
  }
}

export function formatRangeReason(
  code?: ClipRangeReasonCode,
  locale: UiLocale = getUiLocale()
): string {
  switch (code) {
    case "END_BEFORE_START":
      return t("结束要晚于开始", "End time must be after start time.", locale)
    case "TOO_SHORT":
      return t("片段时长至少需要 0.5 秒", "Clip must be at least 0.5 seconds long.", locale)
    case "OVER_MAX_DURATION":
      return t(
        "保存的片段不能超过 5 分钟，请缩短后重试",
        "Saved clips cannot exceed 5 minutes. Please shorten the selection.",
        locale
      )
    case "SNAPPED_OVER_MAX":
      return t(
        "保存时需要多带前后一点，选中的片段太长，请稍微缩短",
        "Saving needs slight padding at the edges, making this clip exceed 5 minutes. Please shorten it slightly.",
        locale
      )
    case "START_OVER_VIDEO":
    case "END_OVER_VIDEO":
    case "NEGATIVE_TIME":
    case "INVALID_TIME":
    default:
      return t(
        "请填写视频以内的时间，例如 01:25",
        "Enter a time within the video, e.g. 01:25.",
        locale
      )
  }
}

export function formatVerifyReason(
  code?: string,
  locale: UiLocale = getUiLocale()
): string | null {
  switch (code) {
    case "NETWORK_ERROR":
      return t(
        "B 站暂时没有响应，请重试",
        "Bilibili did not respond in time. Please try again.",
        locale
      )
    case "PROTECTED_OR_PAID":
      return t(
        "试看、付费或受保护的视频不能保存片段",
        "Preview, paid, or protected videos cannot be clipped.",
        locale
      )
    case "PAGE_NOT_FOUND":
      return t(
        "没有找到这一分集的公开播放信息，请切换到有效分集后再试",
        "Could not find this video part. Switch to a valid part and try again.",
        locale
      )
    case "UNSUPPORTED_PAGE":
    case "NO_PUBLIC_STREAM":
      return t(
        "只能保存公开投稿的片段，这条视频不支持保存",
        "Only public user-uploaded videos can be clipped. This video is not supported.",
        locale
      )
    default:
      return null
  }
}

export function formatRecordProgress(
  elapsedSec: number | undefined,
  totalSec: number | undefined,
  percent: number,
  locale: UiLocale = getUiLocale()
): string {
  if (percent >= 100) {
    return t("准备保存…", "Ready to save…", locale)
  }
  if (typeof elapsedSec === "number" && typeof totalSec === "number" && totalSec > 0) {
    return t(
      `正在播放并录制：第 ${Math.round(elapsedSec)} 秒，共 ${Math.round(totalSec)} 秒`,
      `Recording while playing: ${Math.round(elapsedSec)}s of ${Math.round(totalSec)}s`,
      locale
    )
  }
  return t("正在定位到起点并准备录制…", "Seeking to start and preparing recording…", locale)
}

export interface FriendlyErrorInfo {
  summary: string
  detail?: string
}

// P2-D: Closed bilingual user-facing detail catalog. Raw technical errors are NEVER echoed
// directly into UI details (no CID, DASH, sidx, EBML, fMP4, CDN, Referer, 分片, or DRM-restricted stream).
const CLOSED_DETAIL_MAP: Record<string, { zh: string; en: string }> = {
  NETWORK_ERROR: {
    zh: "连接视频信息服务超时或暂时不可用，请稍后重试，或改用边播边录。",
    en: "Could not reach the video service right now. Please try again or record while playing."
  },
  PROTECTED_OR_PAID: {
    zh: "这条视频受版权、付费或试看限制，按规定不支持保存片段。",
    en: "This video is protected, paid, or preview-only, so clip saving is unavailable."
  },
  PAGE_NOT_FOUND: {
    zh: "没有找到当前分集的公开播放信息，请切换到有效分集后再试。",
    en: "Could not find public playback info for this part. Switch to a valid part and try again."
  },
  UNSUPPORTED_PAGE: {
    zh: "当前页面不是公开投稿视频页，不支持保存片段。",
    en: "Clip saving is only available on public user-uploaded video pages."
  },
  NO_PUBLIC_STREAM: {
    zh: "暂时无法读取这个视频的公开播放信息，暂不支持保存片段。",
    en: "Public playback info for this video is currently unavailable, so clip saving is not supported."
  },
  DURATION_EXCEEDED: {
    zh: "每次保存的片段最长支持 5 分钟，请缩短选中区间后再试。",
    en: "Saved clips can be up to 5 minutes long. Shorten your selection and try again."
  },
  SNAPPED_OVER_MAX: {
    zh: "保存时需要对齐视频关键帧，实际会略超 5 分钟上限，请把选中区间缩短几秒后再试。",
    en: "Saving aligns to video keyframes, pushing this clip just over the 5-minute limit. Shorten the range by a few seconds and try again."
  },
  SIZE_LIMIT_EXCEEDED: {
    zh: "所选片段体积超过单次快速保存安全上限，请缩短区间、切换较低清晰度，或改用边播边录。",
    en: "This selection exceeds the single-clip size limit. Choose a shorter range, lower quality, or record while playing."
  },
  TIMEOUT: {
    zh: "读取选中视频片段响应超时，请稍后重试，或改用边播边录。",
    en: "Reading the selected clip timed out. Please try again or record while playing."
  },
  HTTP_FORBIDDEN: {
    zh: "视频节点暂时拒绝了本次读取请求，请稍后重试，或改用边播边录。",
    en: "The media server temporarily rejected this request. Please retry or record while playing."
  },
  OPAQUE_REDIRECT: {
    zh: "当前视频地址发生了临时跳转，暂无法直接快速保存，请重试或改用边播边录。",
    en: "The video stream redirected unexpectedly. Please try again or record while playing."
  },
  PERMISSION_REQUIRED: {
    zh: "快速保存需要一次性授予视频播放地址访问权限；你也可以免授权改用边播边录。",
    en: "Quick Save needs a one-time access permission, or you can record while playing without extra permission."
  },
  RECORDING_INTERRUPTED: {
    zh: "录制期间播放进度被调整，请保持正常播放并重试。",
    en: "Playback position changed during recording. Keep playback steady and try again."
  },
  SOURCE_CHANGED: {
    zh: "当前视频已切换或尚未进入正片，请重新选择片段后再保存。",
    en: "The video changed or main playback has not started yet. Please reselect the clip."
  },
  RECORDER_UNAVAILABLE: {
    zh: "当前浏览器不支持本地视频录制，建议更新 Chrome 或尝试快速保存。",
    en: "This browser does not support local video recording. Update Chrome or try Quick Save."
  },
  INCOMPLETE_RECORDING: {
    zh: "录制出的视频不完整，未保存到本地，请重试或选择更短的区间。",
    en: "The recorded video was incomplete and was not saved. Please retry or choose a shorter range."
  },
  VIDEO_NOT_READY: {
    zh: "视频画面尚未加载完成，请等开始播放后再试。",
    en: "The video frame is not ready yet. Wait for playback to start and try again."
  },
  IMAGE_COPY_UNSUPPORTED: {
    zh: "当前浏览器不支持直接复制图片，请改为保存图片到本地。",
    en: "This browser does not support copying images directly. Please save the image instead."
  },
  IMAGE_COPY_FAILED: {
    zh: "图片未能写入剪贴板，请保持页面在前台并重试，或直接保存图片。",
    en: "Could not write image to clipboard. Keep the tab focused and try again, or save the image."
  },
  IMAGE_ENCODE_FAILED: {
    zh: "暂时无法生成图片，请重试。",
    en: "Could not create the image right now. Please try again."
  },
  QUICK_SAVE_FAILED: {
    zh: "暂时无法直接读取所选片段，请重试或改用边播边录。",
    en: "Could not save this clip directly. Please try again or switch to record-while-playing."
  }
}

function buildLocalizedDetail(
  raw: string,
  locale: UiLocale,
  reasonCode?: string,
  fallbackCode: keyof typeof CLOSED_DETAIL_MAP = "QUICK_SAVE_FAILED"
): string | undefined {
  if (!raw && !reasonCode) return undefined
  const key = reasonCode && reasonCode in CLOSED_DETAIL_MAP ? reasonCode : fallbackCode
  const entry = CLOSED_DETAIL_MAP[key] ?? CLOSED_DETAIL_MAP.QUICK_SAVE_FAILED
  const httpMatch = raw.match(/HTTP\s+(\d{3})/i)
  if (key === "NETWORK_ERROR" && httpMatch) {
    return locale === "zh"
      ? `连接视频信息服务暂时异常（HTTP ${httpMatch[1]}），请稍后重试，或改用边播边录。`
      : `HTTP ${httpMatch[1]} — Could not reach the video service right now. Please try again or record while playing.`
  }
  return locale === "zh" ? entry.zh : entry.en
}

/**
 * Translates structured reason codes or runtime errors into calm, bilingual human-friendly copy.
 * Network/HTTP errors are ALWAYS checked before generic content keywords so HTTP 503 is never
 * misclassified as "unsupported video".
 */
export function toFriendlyClipError(
  err: unknown,
  locale: UiLocale = getUiLocale(),
  reasonCode?: string
): FriendlyErrorInfo {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  const embeddedCode =
    !reasonCode &&
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : undefined
  const effectiveCode = reasonCode ?? embeddedCode

  const fromCode = formatVerifyReason(effectiveCode, locale)
  if (fromCode) {
    return {
      summary: fromCode,
      detail: buildLocalizedDetail(raw, locale, effectiveCode)
    }
  }

  // Structured runtime error codes take strict precedence over raw text heuristics!
  if (effectiveCode === "SNAPPED_OVER_MAX") {
    return {
      summary: formatRangeReason("SNAPPED_OVER_MAX", locale),
      detail: buildLocalizedDetail(raw, locale, "SNAPPED_OVER_MAX")
    }
  }
  if (effectiveCode === "SIZE_LIMIT_EXCEEDED") {
    return {
      summary: t(
        "所选片段体积过大，请缩短区间或调低清晰度",
        "Selected clip is too large. Shorten the range or pick a lower quality.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "SIZE_LIMIT_EXCEEDED")
    }
  }
  if (effectiveCode === "PERMISSION_REQUIRED") {
    return {
      summary: t("还没允许快速保存", "Quick Save permission has not been granted yet.", locale),
      detail: buildLocalizedDetail(raw, locale, "PERMISSION_REQUIRED")
    }
  }
  if (effectiveCode === "HTTP_FORBIDDEN") {
    return {
      summary: t(
        "视频节点暂时拒绝访问，请重试或改用边播边录",
        "Video server temporarily denied access. Retry or record while playing.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "HTTP_FORBIDDEN")
    }
  }
  if (effectiveCode === "OPAQUE_REDIRECT") {
    return {
      summary: t(
        "当前视频节点发生跳转，请重试或改用边播边录",
        "Video stream redirected. Try again or record while playing.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "OPAQUE_REDIRECT")
    }
  }
  if (effectiveCode === "TIMEOUT") {
    return {
      summary: t("读取选中片段超时，请重试或改用边播边录", "Clip request timed out. Retry or record while playing.", locale),
      detail: buildLocalizedDetail(raw, locale, "TIMEOUT")
    }
  }
  if (effectiveCode === "HTTP_SERVER_ERROR" || effectiveCode === "NETWORK_ERROR") {
    return {
      summary: t("B 站暂时没有响应，请重试", "Bilibili did not respond in time. Please try again.", locale),
      detail: buildLocalizedDetail(raw, locale, "NETWORK_ERROR")
    }
  }

  const lower = raw.toLowerCase()
  if (!raw) {
    return {
      summary: t("暂时无法完成操作，请重试", "Could not complete this action. Please try again.", locale)
    }
  }

  // 0) Size budget ceiling BEFORE duration ceiling (both contain "上限")
  if (raw.includes("累计拉取字节") || raw.includes("单次 Range 请求超出")) {
    return {
      summary: t(
        "所选片段体积过大，请缩短区间或调低清晰度",
        "Selected clip is too large. Shorten the range or pick a lower quality.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "SIZE_LIMIT_EXCEEDED")
    }
  }

  // 0.5) CDN opaque redirect BEFORE non-UGC redirect check (both contain "重定向")
  if (raw.includes("CDN 返回了重定向") || lower.includes("opaqueredirect")) {
    return {
      summary: t(
        "当前视频节点发生跳转，请重试或改用边播边录",
        "Video stream redirected. Try again or record while playing.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "OPAQUE_REDIRECT")
    }
  }

  // 1) Network / HTTP / timeout FIRST (before any generic keywords like "公开投稿"!)
  if (
    lower.includes("http 403") ||
    raw.includes("HTTP 403")
  ) {
    return {
      summary: t(
        "视频节点暂时拒绝访问，请重试或改用边播边录",
        "Video server temporarily denied access. Retry or record while playing.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "HTTP_FORBIDDEN")
    }
  }

  if (
    lower.includes("http ") ||
    lower.includes("timeout") ||
    lower.includes("etimedout") ||
    lower.includes("network") ||
    lower.includes("failed to fetch") ||
    raw.includes("无法连接") ||
    raw.includes("超时") ||
    raw.includes("请求失败")
  ) {
    return {
      summary: t("B 站暂时没有响应，请重试", "Bilibili did not respond in time. Please try again.", locale),
      detail: buildLocalizedDetail(raw, locale, "NETWORK_ERROR")
    }
  }

  // 2) Duration ceiling
  if (lower.includes("300") || raw.includes("5 分钟") || raw.includes("上限")) {
    return {
      summary: t(
        "保存的片段不能超过 5 分钟，请缩短后重试",
        "Saved clips cannot exceed 5 minutes. Please shorten the selection and try again.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "DURATION_EXCEEDED")
    }
  }

  // 3) Permission
  if (raw.includes("权限") || lower.includes("permission")) {
    return {
      summary: t("还没允许快速保存", "Quick Save permission has not been granted yet.", locale),
      detail: buildLocalizedDetail(raw, locale, "PERMISSION_REQUIRED")
    }
  }

  // 4) Protected / paid / preview / DRM
  if (raw.includes("试看") || raw.includes("付费") || raw.includes("加密") || lower.includes("drm")) {
    return {
      summary: t(
        "试看、付费或受保护的视频不能保存片段",
        "Preview, paid, or protected videos cannot be clipped.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "PROTECTED_OR_PAID")
    }
  }

  // 4.5) Missing part / page
  if (raw.includes("分 P") || raw.includes("分集")) {
    return {
      summary: t(
        "没有找到这一分集的公开播放信息，请切换到有效分集后再试",
        "Could not find this video part. Switch to a valid part and try again.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "PAGE_NOT_FOUND")
    }
  }

  // 5) Unsupported non-UGC route
  if (raw.includes("重定向") || raw.includes("番剧") || raw.includes("公开投稿")) {
    return {
      summary: t(
        "只能保存公开投稿的片段，这条视频不支持保存",
        "Only public user-uploaded videos can be clipped. This video is not supported.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "UNSUPPORTED_PAGE")
    }
  }

  // 6) Recording interruption / source swap / unsupported browser / incomplete blob
  if (raw.includes("手动拖动")) {
    return {
      summary: t(
        "播放进度被拖动，录制已停止，请重试",
        "Playback position moved during recording. Please try again.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "RECORDING_INTERRUPTED")
    }
  }

  if (raw.includes("切换") || raw.includes("不一致")) {
    return {
      summary: t(
        "视频已切换或尚未进入正片，请重新选择片段",
        "Video changed or main playback hasn't started yet. Please reselect the clip.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "SOURCE_CHANGED")
    }
  }

  if (raw.includes("无法录制") || raw.includes("浏览器不支持") || lower.includes("chrome")) {
    return {
      summary: t(
        "这个浏览器无法录制视频，可更新 Chrome 或尝试快速保存",
        "This browser cannot record clips locally. Update Chrome or try Quick Save.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "RECORDER_UNAVAILABLE")
    }
  }

  if (raw.includes("无法解析") || raw.includes("不完整") || raw.includes("为空")) {
    return {
      summary: t(
        "录制的视频不完整，没有保存。请重试，或试着选短一点",
        "The recorded clip was incomplete and not saved. Try again or pick a shorter range.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "INCOMPLETE_RECORDING")
    }
  }

  if (raw.includes("帧尚未就绪") || raw.includes("未捕获") || raw.includes("开始播放")) {
    return {
      summary: t(
        "还没找到可录制的画面，请等视频开始后再试",
        "Video frame isn't ready yet. Wait for playback to start and try again.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "VIDEO_NOT_READY")
    }
  }

  return {
    summary: t(
      "暂时无法快速保存，可重试或改用边播边录",
      "Quick Save failed. Try again or record while playing.",
      locale
    ),
    detail: buildLocalizedDetail(raw, locale, "QUICK_SAVE_FAILED")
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
      detail: buildLocalizedDetail(raw, locale, "VIDEO_NOT_READY")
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
        detail: buildLocalizedDetail(raw, locale, "IMAGE_COPY_UNSUPPORTED")
      }
    }
    return {
      summary: t(
        "没能复制。点一下视频页面后重试，或保存图片",
        "Could not copy. Click the video page and retry, or save the image.",
        locale
      ),
      detail: buildLocalizedDetail(raw, locale, "IMAGE_COPY_FAILED")
    }
  }

  return {
    summary: t("没能生成图片，请重试", "Could not create the image. Please try again.", locale),
    detail: buildLocalizedDetail(raw, locale, "IMAGE_ENCODE_FAILED")
  }
}
