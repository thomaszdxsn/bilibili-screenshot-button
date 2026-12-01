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

export interface ComplianceCheckResult {
  allowed: boolean
  category: ComplianceCategory
  reason?: string
}

export const COMPLIANCE_BLOCK_MESSAGE =
  "为遵守平台版权与商店规范，片段截取仅支持普通公开投稿视频；截屏与字幕叠图仍可正常使用"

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
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  if (/^\/cheese(?:\/|$)/i.test(path)) {
    return {
      allowed: false,
      category: "cheese",
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  if (input.hasMediaKeys || input.isDrmFlag) {
    return {
      allowed: false,
      category: "drm",
      reason: "检测到受版权保护的加密流，已禁用片段截取；截屏与字幕叠图仍可正常使用"
    }
  }

  const isAllowedPath = PUBLIC_UGC_PATH_PATTERNS.some((re) => re.test(path))
  if (!isAllowedPath) {
    return {
      allowed: false,
      category: "unsupported",
      reason: COMPLIANCE_BLOCK_MESSAGE
    }
  }

  if (input.hasPlayableVideo === false) {
    return {
      allowed: false,
      category: "unsupported",
      reason: "当前页面暂无可播放的公开视频流，请等待播放开始后再试"
    }
  }

  return {
    allowed: true,
    category: "public-ugc"
  }
}

export interface ClipRangeValidation {
  valid: boolean
  durationSec: number
  reason?: string
}

export function validateClipRange(
  startSec: number,
  endSec: number,
  videoDurationSec?: number
): ClipRangeValidation {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) {
    return { valid: false, durationSec: 0, reason: "起止时间格式无效" }
  }
  if (startSec < 0 || endSec < 0) {
    return { valid: false, durationSec: 0, reason: "起止时间不能为负数" }
  }
  if (endSec <= startSec) {
    return { valid: false, durationSec: 0, reason: "终点 B 必须大于起点 A" }
  }
  const durationSec = endSec - startSec
  if (durationSec < MIN_CLIP_DURATION_SEC) {
    return {
      valid: false,
      durationSec,
      reason: `片段时长至少需要 ${MIN_CLIP_DURATION_SEC} 秒`
    }
  }
  if (durationSec > MAX_CLIP_DURATION_SEC) {
    return {
      valid: false,
      durationSec,
      reason: "单次片段截取上限为 5 分钟（05:00），请缩短区间"
    }
  }
  if (
    typeof videoDurationSec === "number" &&
    Number.isFinite(videoDurationSec) &&
    videoDurationSec > 0
  ) {
    if (startSec >= videoDurationSec) {
      return { valid: false, durationSec, reason: "起点 A 超出视频总时长" }
    }
    if (endSec > videoDurationSec + DURATION_EPSILON_SEC) {
      return { valid: false, durationSec, reason: "终点 B 超出视频总时长" }
    }
  }

  return { valid: true, durationSec }
}

/**
 * Enforces the 300-second ceiling on the ACTUAL keyframe-aligned / segment-rounded
 * output timeline before downloading media bytes or finalizing export.
 */
export function validateActualExportDuration(
  actualStartSec: number,
  actualEndSec: number
): ClipRangeValidation {
  if (!Number.isFinite(actualStartSec) || !Number.isFinite(actualEndSec)) {
    return { valid: false, durationSec: 0, reason: "实际导出时间区间无效" }
  }
  const durationSec = actualEndSec - actualStartSec
  if (durationSec <= 0) {
    return { valid: false, durationSec: 0, reason: "实际导出时长无效" }
  }
  if (durationSec > MAX_CLIP_DURATION_SEC + 1e-6) {
    return {
      valid: false,
      durationSec,
      reason: `对齐关键帧分片后的实际导出时长为 ${Math.ceil(
        durationSec
      )} 秒，超过单次 5 分钟（300 秒）上限，请适当缩短区间`
    }
  }
  return { valid: true, durationSec }
}
