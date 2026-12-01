export const MAX_CLIP_DURATION_SEC = 300
export const MIN_CLIP_DURATION_SEC = 0.5
const DURATION_EPSILON_SEC = 0.05

export type ComplianceCategory =
  | "public-ugc"
  | "bangumi"
  | "cheese"
  | "drm"
  | "unsupported"

export interface ComplianceCheckInput {
  url: string
  hasMediaKeys?: boolean
  isDrmFlag?: boolean
  hasPlayableVideo?: boolean
}

export type ComplianceReasonCode =
  | "UNSUPPORTED_PAGE"
  | "PROTECTED_STREAM"
  | "VIDEO_NOT_READY"

export interface ComplianceCheckResult {
  allowed: boolean
  category: ComplianceCategory
  reason?: string
  reasonCode?: ComplianceReasonCode
}

export const COMPLIANCE_BLOCK_MESSAGE =
  "只能保存公开投稿的片段，这条视频不支持保存。你仍可在支持的视频上截图或做长图"

const PUBLIC_UGC_PATH_PATTERNS = [
  /^\/video\/BV[0-9A-Za-z]+(?:\/|$)/i,
  /^\/list\/watchlater(?:\/|$)/i
]

export function evaluateClipCompliance(
  input: ComplianceCheckInput
): ComplianceCheckResult {
  let parsed: URL
  try {
    parsed = new URL(input.url)
  } catch {
    return {
      allowed: false,
      category: "unsupported",
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  if (parsed.protocol !== "https:") {
    return {
      allowed: false,
      category: "unsupported",
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  const host = parsed.hostname.toLowerCase()
  const isBilibiliHost = host === "bilibili.com" || host.endsWith(".bilibili.com")
  if (!isBilibiliHost) {
    return {
      allowed: false,
      category: "unsupported",
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  const path = parsed.pathname
  if (/^\/bangumi\/play(?:\/|$)/i.test(path)) {
    return {
      allowed: false,
      category: "bangumi",
      reasonCode: "UNSUPPORTED_PAGE",
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  if (/^\/cheese(?:\/|$)/i.test(path)) {
    return {
      allowed: false,
      category: "cheese",
      reasonCode: "UNSUPPORTED_PAGE",
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  if (input.hasMediaKeys || input.isDrmFlag) {
    return {
      allowed: false,
      category: "drm",
      reasonCode: "PROTECTED_STREAM",
      reason: "试看、付费或受保护的视频不能保存片段。你仍可在支持的视频上截图或做长图"
    }
  }

  const isAllowedPath = PUBLIC_UGC_PATH_PATTERNS.some((re) => re.test(path))
  if (!isAllowedPath) {
    return {
      allowed: false,
      category: "unsupported",
      reasonCode: "UNSUPPORTED_PAGE",
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  if (input.hasPlayableVideo === false) {
    return {
      allowed: false,
      category: "unsupported",
      reasonCode: "VIDEO_NOT_READY",
      reason: "还没找到可保存的画面，请等视频开始播放后再试"
    }
  }

  return {
    allowed: true,
    category: "public-ugc"
  }
}

export type ClipRangeReasonCode =
  | "INVALID_TIME"
  | "NEGATIVE_TIME"
  | "END_BEFORE_START"
  | "TOO_SHORT"
  | "OVER_MAX_DURATION"
  | "START_OVER_VIDEO"
  | "END_OVER_VIDEO"
  | "SNAPPED_OVER_MAX"

export interface ClipRangeValidation {
  valid: boolean
  durationSec: number
  reason?: string
  reasonCode?: ClipRangeReasonCode
}

export function validateClipRange(
  startSec: number,
  endSec: number,
  videoDurationSec?: number
): ClipRangeValidation {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) {
    return { valid: false, durationSec: 0, reasonCode: "INVALID_TIME", reason: "起止时间格式无效" }
  }
  if (startSec < 0 || endSec < 0) {
    return { valid: false, durationSec: 0, reasonCode: "NEGATIVE_TIME", reason: "起止时间不能为负数" }
  }
  if (endSec <= startSec) {
    return { valid: false, durationSec: 0, reasonCode: "END_BEFORE_START", reason: "结束要晚于开始" }
  }
  const rawDurationSec = endSec - startSec
  const durationSec = Math.round(rawDurationSec * 1000) / 1000
  // Compare minimum 0.5s duration in integer tenths when endpoints are tenths-aligned
  // (fixes IEEE-754 8.2 - 7.7 === 0.4999999999999991 < 0.5) while keeping > 300.0s zero-grace fence untouched!
  const startTenths = Math.round(startSec * 10)
  const endTenths = Math.round(endSec * 10)
  const bothTenthsAligned =
    Math.abs(startSec * 10 - startTenths) < 1e-6 &&
    Math.abs(endSec * 10 - endTenths) < 1e-6
  const isBelowMin = bothTenthsAligned
    ? endTenths - startTenths < Math.round(MIN_CLIP_DURATION_SEC * 10)
    : rawDurationSec < MIN_CLIP_DURATION_SEC - 1e-9
  if (isBelowMin) {
    return {
      valid: false,
      durationSec,
      reasonCode: "TOO_SHORT",
      reason: `片段时长至少需要 ${MIN_CLIP_DURATION_SEC} 秒`
    }
  }
  if (rawDurationSec > MAX_CLIP_DURATION_SEC) {
    return {
      valid: false,
      durationSec,
      reasonCode: "OVER_MAX_DURATION",
      reason: "保存的片段不能超过 5 分钟，请缩短后重试"
    }
  }
  if (
    typeof videoDurationSec === "number" &&
    Number.isFinite(videoDurationSec) &&
    videoDurationSec > 0
  ) {
    if (startSec >= videoDurationSec) {
      return {
        valid: false,
        durationSec,
        reasonCode: "START_OVER_VIDEO",
        reason: "开始时间超出了视频总时长"
      }
    }
    if (endSec > videoDurationSec + DURATION_EPSILON_SEC) {
      return {
        valid: false,
        durationSec,
        reasonCode: "END_OVER_VIDEO",
        reason: "结束时间超出了视频总时长"
      }
    }
  }

  return { valid: true, durationSec }
}

export function validateActualExportDuration(
  actualStartSec: number,
  actualEndSec: number
): ClipRangeValidation {
  if (!Number.isFinite(actualStartSec) || !Number.isFinite(actualEndSec)) {
    return { valid: false, durationSec: 0, reasonCode: "INVALID_TIME", reason: "实际导出时间区间无效" }
  }
  const durationSec = actualEndSec - actualStartSec
  if (durationSec <= 0) {
    return { valid: false, durationSec: 0, reasonCode: "INVALID_TIME", reason: "实际导出时长无效" }
  }
  if (durationSec > MAX_CLIP_DURATION_SEC + 1e-6) {
    return {
      valid: false,
      durationSec,
      reasonCode: "SNAPPED_OVER_MAX",
      reason: `保存时需要多带前后一点，选中的片段超过 5 分钟（300 秒）上限，请稍微缩短`
    }
  }
  return { valid: true, durationSec }
}
