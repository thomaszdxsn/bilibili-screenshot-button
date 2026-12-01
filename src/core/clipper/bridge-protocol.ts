import type { CapturedPlayInfo, DashStreamInfo } from "./types"

export const BRIDGE_SOURCE = "bilishot-page-bridge"
export const CONTENT_SOURCE = "bilishot-content"

const ALLOWED_CDN_SUFFIXES = [".bilivideo.com", ".bilivideo.cn", ".hdslb.com"] as const
const MAX_TRACKS_PER_TYPE = 32
const MAX_URL_LENGTH = 4096
const MAX_CODEC_LENGTH = 64
const RANGE_PATTERN = /^\d{1,12}-\d{1,12}$/
const BVID_PATTERN = /^BV[0-9A-Za-z]{4,20}$/i
const CODEC_PATTERN = /^[A-Za-z0-9._-]+$/

export function isAllowedCdnHttpsUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    return false
  }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_CDN_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix)
    )
  } catch {
    return false
  }
}

export function isBilibiliOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase()
    return host === "bilibili.com" || host.endsWith(".bilibili.com")
  } catch {
    return false
  }
}

export function isTrustedPublicPlayurlApi(rawUrl: string, baseHref: string): boolean {
  try {
    const parsed = new URL(rawUrl, baseHref)
    if (parsed.protocol !== "https:") return false
    if (parsed.hostname.toLowerCase() !== "api.bilibili.com") return false
    return (
      parsed.pathname === "/x/player/wbi/playurl" ||
      parsed.pathname === "/x/player/playurl"
    )
  } catch {
    return false
  }
}

function validateDashTrack(raw: unknown): DashStreamInfo | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (!isAllowedCdnHttpsUrl(r.baseUrl)) return null

  const id = typeof r.id === "number" && Number.isSafeInteger(r.id) && r.id >= 0 ? r.id : 0
  const codecs =
    typeof r.codecs === "string" &&
    r.codecs.length <= MAX_CODEC_LENGTH &&
    CODEC_PATTERN.test(r.codecs)
      ? r.codecs
      : ""
  const mimeType =
    typeof r.mimeType === "string" && r.mimeType.length <= 64
      ? r.mimeType.replace(/[^A-Za-z0-9/.;=+ -]/g, "")
      : ""

  const width =
    typeof r.width === "number" &&
    Number.isSafeInteger(r.width) &&
    r.width > 0 &&
    r.width <= 16384
      ? r.width
      : undefined
  const height =
    typeof r.height === "number" &&
    Number.isSafeInteger(r.height) &&
    r.height > 0 &&
    r.height <= 16384
      ? r.height
      : undefined
  const bandwidth =
    typeof r.bandwidth === "number" &&
    Number.isFinite(r.bandwidth) &&
    r.bandwidth >= 0 &&
    r.bandwidth <= 1_000_000_000
      ? Math.round(r.bandwidth)
      : undefined

  const initializationRange =
    typeof r.initializationRange === "string" && RANGE_PATTERN.test(r.initializationRange)
      ? r.initializationRange
      : undefined
  const indexRange =
    typeof r.indexRange === "string" && RANGE_PATTERN.test(r.indexRange)
      ? r.indexRange
      : undefined

  return {
    id,
    baseUrl: r.baseUrl,
    codecs,
    mimeType,
    width,
    height,
    bandwidth,
    initializationRange,
    indexRange
  }
}

export type ValidatedBridgeEvent =
  | { type: "PLAYINFO"; payload: CapturedPlayInfo }
  | { type: "ROUTE_CHANGE"; url: string; routeGeneration: number }

/**
 * Strictly validates messages arriving from the untrusted MAIN-world page bridge.
 * Even when valid, the isolated content script treats this data purely as untrusted
 * candidate stream metadata — never as compliance authorization or raw HTML.
 */
export function validateBridgeMessage(
  data: unknown,
  eventOrigin: string,
  expectedOrigin: string
): ValidatedBridgeEvent | null {
  if (!eventOrigin || eventOrigin !== expectedOrigin || !isBilibiliOrigin(eventOrigin)) {
    return null
  }
  if (!data || typeof data !== "object") return null
  const msg = data as Record<string, unknown>
  if (msg.source !== BRIDGE_SOURCE) return null

  if (msg.type === "ROUTE_CHANGE") {
    if (typeof msg.url !== "string" || msg.url.length > MAX_URL_LENGTH) return null
    try {
      const parsed = new URL(msg.url)
      if (parsed.origin !== expectedOrigin) return null
    } catch {
      return null
    }
    const gen =
      typeof msg.routeGeneration === "number" &&
      Number.isSafeInteger(msg.routeGeneration) &&
      msg.routeGeneration >= 0
        ? msg.routeGeneration
        : 0
    return { type: "ROUTE_CHANGE", url: msg.url, routeGeneration: gen }
  }

  if (msg.type !== "PLAYINFO") return null
  if (!msg.payload || typeof msg.payload !== "object") return null
  const p = msg.payload as Record<string, unknown>

  if (typeof p.pageUrl !== "string" || p.pageUrl.length > MAX_URL_LENGTH) return null
  try {
    const parsedPage = new URL(p.pageUrl)
    if (parsedPage.origin !== expectedOrigin) return null
  } catch {
    return null
  }

  const bvid =
    typeof p.bvid === "string" && BVID_PATTERN.test(p.bvid) ? p.bvid : ""
  const cid =
    typeof p.cid === "number" && Number.isSafeInteger(p.cid) && p.cid > 0
      ? p.cid
      : undefined
  const routeGeneration =
    typeof p.routeGeneration === "number" &&
    Number.isSafeInteger(p.routeGeneration) &&
    p.routeGeneration >= 0
      ? p.routeGeneration
      : 0
  const durationSec =
    typeof p.durationSec === "number" &&
    Number.isFinite(p.durationSec) &&
    p.durationSec >= 0 &&
    p.durationSec <= 86400 * 7
      ? p.durationSec
      : 0
  const isDrm = p.isDrm === true
  const capturedAt =
    typeof p.capturedAt === "number" && Number.isSafeInteger(p.capturedAt)
      ? p.capturedAt
      : Date.now()

  let dash: CapturedPlayInfo["dash"]
  if (p.dash && typeof p.dash === "object") {
    const d = p.dash as Record<string, unknown>
    const rawVideo = Array.isArray(d.video) ? d.video.slice(0, MAX_TRACKS_PER_TYPE) : []
    const rawAudio = Array.isArray(d.audio) ? d.audio.slice(0, MAX_TRACKS_PER_TYPE) : []
    const video = rawVideo
      .map(validateDashTrack)
      .filter((t): t is DashStreamInfo => t !== null)
    const audio = rawAudio
      .map(validateDashTrack)
      .filter((t): t is DashStreamInfo => t !== null)

    if (video.length > 0) {
      const rawHadAudio = d.rawHadAudio === true || audio.length > 0
      dash = {
        durationSec:
          typeof d.durationSec === "number" && Number.isFinite(d.durationSec) && d.durationSec >= 0
            ? d.durationSec
            : durationSec,
        rawHadAudio,
        video,
        audio
      }
    }
  }

  const hasDurlOnly = p.hasDurlOnly === true && !dash
  if (!dash && !hasDurlOnly && !isDrm) return null

  return {
    type: "PLAYINFO",
    payload: {
      pageUrl: p.pageUrl,
      bvid,
      cid,
      routeGeneration,
      durationSec,
      isDrm,
      dash,
      hasDurlOnly,
      capturedAt
    }
  }
}
