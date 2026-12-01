import { isAllowedCdnHttpsUrl } from "../core/clipper/bridge-protocol"
import { evaluateClipCompliance } from "../core/clipper/compliance"
import { selectBestDashStreams } from "../core/clipper/sidx-parser"
import type { CapturedPlayInfo, DashStreamInfo } from "../core/clipper/types"

const VIEW_API_BASE = "https://api.bilibili.com/x/web-interface/view"
const PLAYURL_API_BASE = "https://api.bilibili.com/x/player/playurl"
const GRANT_TTL_MS = 10 * 60 * 1000 // 10 minutes
const MAX_STORED_GRANTS = 64

export interface PublicPageIdentity {
  bvid: string
  partNumber: number
}

export function parsePublicUgcPageIdentity(pageUrl: string): PublicPageIdentity | null {
  let parsed: URL
  try {
    parsed = new URL(pageUrl)
  } catch {
    return null
  }
  const pathMatch = parsed.pathname.match(/^\/video\/(BV[0-9A-Za-z]{4,20})(?:\/|$)/i)
  const queryBvid = parsed.searchParams.get("bvid") || ""
  const bvid = pathMatch
    ? pathMatch[1]
    : /^BV[0-9A-Za-z]{4,20}$/i.test(queryBvid)
      ? queryBvid
      : ""
  if (!bvid) return null

  const rawP = parsed.searchParams.get("p")
  const pNum = rawP ? Number(rawP) : 1
  const partNumber = Number.isSafeInteger(pNum) && pNum >= 1 ? pNum : 1
  return { bvid, partNumber }
}

interface RawDashTrack {
  id?: number
  baseUrl?: string
  base_url?: string
  codecs?: string
  mimeType?: string
  mime_type?: string
  width?: number
  height?: number
  bandwidth?: number
  frameRate?: string
  frame_rate?: string
  SegmentBase?: {
    Initialization?: string
    indexRange?: string
  }
  segment_base?: {
    initialization?: string
    index_range?: string
  }
}

interface RawViewResponse {
  code?: number
  message?: string
  data?: {
    bvid?: string
    cid?: number
    duration?: number
    redirect_url?: string
    is_upower_exclusive?: boolean
    rights?: {
      pay?: number
      ugc_pay?: number
      ugc_pay_preview?: number
    }
    pages?: Array<{
      page?: number
      cid?: number
      duration?: number
    }>
  }
}

interface RawPlayurlResponse {
  code?: number
  message?: string
  data?: {
    timelength?: number
    is_preview?: number
    is_drm?: boolean
    drm_tech_type?: number
    durl?: unknown[]
    dash?: {
      duration?: number
      video?: RawDashTrack[]
      audio?: RawDashTrack[]
    }
  }
}

function normalizeVerifiedTrack(raw: RawDashTrack): DashStreamInfo | null {
  const baseUrl = raw.baseUrl || raw.base_url || ""
  if (!isAllowedCdnHttpsUrl(baseUrl)) return null
  const seg = raw.SegmentBase || raw.segment_base
  return {
    id: Number(raw.id ?? 0),
    baseUrl,
    codecs: typeof raw.codecs === "string" ? raw.codecs : "",
    mimeType: raw.mimeType || raw.mime_type || "",
    width: typeof raw.width === "number" ? raw.width : undefined,
    height: typeof raw.height === "number" ? raw.height : undefined,
    bandwidth: typeof raw.bandwidth === "number" ? raw.bandwidth : undefined,
    frameRate: raw.frameRate || raw.frame_rate,
    initializationRange:
      seg && "Initialization" in seg
        ? seg.Initialization
        : seg && "initialization" in seg
          ? seg.initialization
          : undefined,
    indexRange:
      seg && "indexRange" in seg
        ? seg.indexRange
        : seg && "index_range" in seg
          ? seg.index_range
          : undefined
  }
}

export interface VerifiedPublicMediaResult {
  ok: true
  pageUrl: string
  bvid: string
  cid: number
  partNumber: number
  authoritativeDurationSec: number
  isPublicUgc: true
  hasDash: boolean
  rawHadAudio: boolean
  playInfo: CapturedPlayInfo | null
  allowedUrls: string[]
}

export interface FailedPublicMediaResult {
  ok: false
  reason: string
  isComplianceBlock?: boolean
}

export type PublicMediaVerificationOutcome =
  | VerifiedPublicMediaResult
  | FailedPublicMediaResult

/**
 * Independently verifies that `pageUrl` corresponds to a public, non-paid, non-DRM UGC
 * Bilibili video by querying `api.bilibili.com` directly from the trusted extension context
 * (with `credentials: "omit"` and `redirect: "error"` — ZERO reliance on MAIN-world data!).
 */
export async function verifyPublicMediaFromBilibiliApi(params: {
  pageUrl: string
  targetWidth?: number
  targetHeight?: number
  fetchImpl?: typeof fetch
}): Promise<PublicMediaVerificationOutcome> {
  const compliance = evaluateClipCompliance({ url: params.pageUrl })
  if (!compliance.allowed) {
    return {
      ok: false,
      reason: compliance.reason || "当前页面不支持片段截取",
      isComplianceBlock: true
    }
  }

  const identity = parsePublicUgcPageIdentity(params.pageUrl)
  if (!identity) {
    return {
      ok: false,
      reason: "无法从当前公开投稿页面解析有效的 BV 号",
      isComplianceBlock: true
    }
  }

  const fetchImpl = params.fetchImpl ?? fetch

  // Step 1: Independently query public UGC metadata via `web-interface/view` (unauthenticated!)
  let viewJson: RawViewResponse
  try {
    const viewRes = await fetchImpl(
      `${VIEW_API_BASE}?bvid=${encodeURIComponent(identity.bvid)}`,
      {
        method: "GET",
        credentials: "omit",
        redirect: "error"
      }
    )
    if (!viewRes.ok) {
      return {
        ok: false,
        reason: `公开投稿元信息核验失败 (HTTP ${viewRes.status})，无法确认该视频为公开 UGC`
      }
    }
    viewJson = (await viewRes.json()) as RawViewResponse
  } catch {
    return {
      ok: false,
      reason: "无法连接 B 站公开接口核验视频合规状态，已拒绝切片"
    }
  }

  if (viewJson.code !== 0 || !viewJson.data) {
    return {
      ok: false,
      reason: "当前视频未通过公开投稿核验（可能为私密、下架或受限内容）",
      isComplianceBlock: true
    }
  }

  const vData = viewJson.data
  if (typeof vData.redirect_url === "string" && vData.redirect_url.trim().length > 0) {
    return {
      ok: false,
      reason: "该页面重定向至番剧/影视或课程内容，为遵守合规规范已禁用片段截取",
      isComplianceBlock: true
    }
  }

  if (
    vData.rights?.pay === 1 ||
    vData.rights?.ugc_pay === 1 ||
    vData.rights?.ugc_pay_preview === 1 ||
    vData.is_upower_exclusive === true
  ) {
    return {
      ok: false,
      reason: "检测到付费/充电专属内容，为遵守平台版权与商店规范已禁用片段截取",
      isComplianceBlock: true
    }
  }

  // Resolve authoritative CID & duration for requested part number
  let cid = typeof vData.cid === "number" && Number.isSafeInteger(vData.cid) ? vData.cid : 0
  let authoritativeDurationSec =
    typeof vData.duration === "number" && vData.duration > 0 ? vData.duration : 0

  if (Array.isArray(vData.pages) && vData.pages.length > 0) {
    const matched = vData.pages.find((pg) => pg.page === identity.partNumber)
    if (!matched || typeof matched.cid !== "number" || !Number.isSafeInteger(matched.cid)) {
      return {
        ok: false,
        reason: `未找到分 P (${identity.partNumber}) 对应的公开视频分片信息`
      }
    }
    cid = matched.cid
    if (typeof matched.duration === "number" && matched.duration > 0) {
      authoritativeDurationSec = matched.duration
    }
  }

  if (cid <= 0) {
    return { ok: false, reason: "未能解析出公开视频的权威 CID" }
  }

  // Step 2: Independently query public unauthenticated DASH playurl using authoritative (bvid, cid)
  let playJson: RawPlayurlResponse | null = null
  try {
    const playRes = await fetchImpl(
      `${PLAYURL_API_BASE}?bvid=${encodeURIComponent(
        identity.bvid
      )}&cid=${cid}&fnval=16&fourk=0&qn=80`,
      {
        method: "GET",
        credentials: "omit",
        redirect: "error"
      }
    )
    if (playRes.ok) {
      playJson = (await playRes.json()) as RawPlayurlResponse
    }
  } catch {
    playJson = null
  }

  if (!playJson || playJson.code !== 0 || !playJson.data) {
    // Public UGC was confirmed by `view`, but DASH playurl unavailable -> allow WebM fallback only (no CDN URLs granted!)
    return {
      ok: true,
      pageUrl: params.pageUrl,
      bvid: identity.bvid,
      cid,
      partNumber: identity.partNumber,
      authoritativeDurationSec,
      isPublicUgc: true,
      hasDash: false,
      rawHadAudio: false,
      playInfo: null,
      allowedUrls: []
    }
  }

  const pData = playJson.data
  if (
    pData.is_preview === 1 ||
    pData.is_drm === true ||
    (typeof pData.drm_tech_type === "number" && pData.drm_tech_type > 0)
  ) {
    return {
      ok: false,
      reason: "检测到试看或 DRM 加密视频流，已禁用片段截取",
      isComplianceBlock: true
    }
  }

  const dashRaw = pData.dash
  if (!dashRaw || !Array.isArray(dashRaw.video) || dashRaw.video.length === 0) {
    return {
      ok: true,
      pageUrl: params.pageUrl,
      bvid: identity.bvid,
      cid,
      partNumber: identity.partNumber,
      authoritativeDurationSec,
      isPublicUgc: true,
      hasDash: false,
      rawHadAudio: false,
      playInfo: null,
      allowedUrls: []
    }
  }

  const rawHadAudio = Array.isArray(dashRaw.audio) && dashRaw.audio.length > 0
  const videoTracks = dashRaw.video
    .slice(0, 32)
    .map(normalizeVerifiedTrack)
    .filter((t): t is DashStreamInfo => t !== null)
  const audioTracks = (Array.isArray(dashRaw.audio) ? dashRaw.audio.slice(0, 32) : [])
    .map(normalizeVerifiedTrack)
    .filter((t): t is DashStreamInfo => t !== null)

  if (videoTracks.length === 0) {
    return {
      ok: true,
      pageUrl: params.pageUrl,
      bvid: identity.bvid,
      cid,
      partNumber: identity.partNumber,
      authoritativeDurationSec,
      isPublicUgc: true,
      hasDash: false,
      rawHadAudio,
      playInfo: null,
      allowedUrls: []
    }
  }

  const dashDuration =
    typeof dashRaw.duration === "number" && dashRaw.duration > 0
      ? dashRaw.duration
      : authoritativeDurationSec

  const playInfo: CapturedPlayInfo = {
    pageUrl: params.pageUrl,
    bvid: identity.bvid,
    cid,
    routeGeneration: 0,
    durationSec: dashDuration,
    isDrm: false,
    dash: {
      durationSec: dashDuration,
      rawHadAudio,
      video: videoTracks,
      audio: audioTracks
    },
    capturedAt: Date.now()
  }

  const selected = selectBestDashStreams(
    playInfo,
    params.targetWidth ?? 0,
    params.targetHeight ?? 0
  )

  if (!selected || (selected.hasDeclaredAudio && !selected.audio)) {
    return {
      ok: true,
      pageUrl: params.pageUrl,
      bvid: identity.bvid,
      cid,
      partNumber: identity.partNumber,
      authoritativeDurationSec: dashDuration || authoritativeDurationSec,
      isPublicUgc: true,
      hasDash: false,
      rawHadAudio,
      playInfo: null,
      allowedUrls: []
    }
  }

  const allowedUrls = selected.audio
    ? [selected.video.baseUrl, selected.audio.baseUrl]
    : [selected.video.baseUrl]

  // Narrow `playInfo.dash` to the exact background-authorized representation(s) so client & background match 1:1
  const narrowedPlayInfo: CapturedPlayInfo = {
    ...playInfo,
    dash: {
      durationSec: dashDuration,
      rawHadAudio,
      video: [selected.video],
      audio: selected.audio ? [selected.audio] : []
    }
  }

  return {
    ok: true,
    pageUrl: params.pageUrl,
    bvid: identity.bvid,
    cid,
    partNumber: identity.partNumber,
    authoritativeDurationSec: dashDuration || authoritativeDurationSec,
    isPublicUgc: true,
    hasDash: true,
    rawHadAudio,
    playInfo: narrowedPlayInfo,
    allowedUrls
  }
}

export interface VerifiedMediaGrant {
  grantId: string
  tabId?: number
  frameId?: number
  bvid: string
  cid: number
  partNumber: number
  allowedUrls: ReadonlySet<string>
  createdAtMs: number
}

export interface GrantSenderInfo {
  tabId?: number
  frameId?: number
  url?: string
}

/**
 * Background-held capability store mapping opaque `grantId`s issued ONLY by
 * `verifyPublicMediaFromBilibiliApi` to their authoritative allowlisted CDN URLs and sender binding.
 */
export class VerifiedMediaGrantStore {
  private readonly grants = new Map<string, VerifiedMediaGrant>()

  public issue(params: {
    sender: GrantSenderInfo
    bvid: string
    cid: number
    partNumber?: number
    allowedUrls: readonly string[]
  }): VerifiedMediaGrant {
    this.pruneExpired()
    const grantId = `gr_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    const grant: VerifiedMediaGrant = {
      grantId,
      tabId: params.sender.tabId,
      frameId: params.sender.frameId,
      bvid: params.bvid,
      cid: params.cid,
      partNumber: params.partNumber ?? 1,
      allowedUrls: new Set(params.allowedUrls),
      createdAtMs: Date.now()
    }
    this.grants.set(grantId, grant)
    if (this.grants.size > MAX_STORED_GRANTS) {
      const oldestKey = this.grants.keys().next().value
      if (oldestKey) this.grants.delete(oldestKey)
    }
    return grant
  }

  public resolveForSender(
    grantId: string,
    sender: GrantSenderInfo
  ): VerifiedMediaGrant | null {
    this.pruneExpired()
    const grant = this.grants.get(grantId)
    if (!grant) return null
    if (grant.tabId !== undefined && sender.tabId !== grant.tabId) return null
    if (grant.frameId !== undefined && sender.frameId !== grant.frameId) return null
    if (!sender.url) return null
    const currentIdentity = parsePublicUgcPageIdentity(sender.url)
    if (
      !currentIdentity ||
      currentIdentity.bvid.toLowerCase() !== grant.bvid.toLowerCase() ||
      currentIdentity.partNumber !== grant.partNumber
    ) {
      return null
    }
    return grant
  }

  private pruneExpired(): void {
    const now = Date.now()
    for (const [id, g] of this.grants.entries()) {
      if (now - g.createdAtMs > GRANT_TTL_MS) {
        this.grants.delete(id)
      }
    }
  }
}
