import { isAllowedCdnHttpsUrl } from "../core/clipper/bridge-protocol"
import { evaluateClipCompliance } from "../core/clipper/compliance"
import {
  formatDashQualityLabel,
  groupBestDashVideoQualities,
  selectBestDashStreams
} from "../core/clipper/sidx-parser"
import type { CapturedPlayInfo, DashStreamInfo } from "../core/clipper/types"

const VIEW_API_BASE = "https://api.bilibili.com/x/web-interface/view"
const PLAYURL_API_BASE = "https://api.bilibili.com/x/player/playurl"
export const GRANT_TTL_MS = 10 * 60 * 1000 // 10 minutes
const MAX_STORED_GRANTS = 64
const SESSION_STORAGE_KEY = "bilishot_verified_media_grants_v1"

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
  backupUrl?: string[]
  backup_url?: string[]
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

interface RawDurlEntry {
  url?: string
  length?: number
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
    accept_quality?: number[]
    accept_description?: string[]
    durl?: RawDurlEntry[]
    dash?: {
      duration?: number
      video?: RawDashTrack[]
      audio?: RawDashTrack[]
    }
  }
}

/**
 * Ranks allowlisted Bilibili CDN URLs by reliability:
 * Official mirror nodes (`upos-*.bilivideo.com` / `*.hdslb.com`) strongly precede user PCDN
 * (`*.mcdn.bilivideo.cn`) which frequently stalls, times out on non-standard ports, or 403s.
 */
export function rankAllowedCdnUrl(rawUrl: string): number {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    const isMcdn = host.includes(".mcdn.") || host.startsWith("mcdn.")
    if (!isMcdn && host.startsWith("upos-") && host.endsWith(".bilivideo.com")) return 0
    if (!isMcdn && (host === "hdslb.com" || host.endsWith(".hdslb.com"))) return 1
    if (!isMcdn && (host === "bilivideo.com" || host.endsWith(".bilivideo.com"))) return 2
    if (!isMcdn && (host === "bilivideo.cn" || host.endsWith(".bilivideo.cn"))) return 3
    return 4
  } catch {
    return 5
  }
}

function collectAllowedTrackUrls(raw: RawDashTrack): string[] {
  const candidates: unknown[] = [
    raw.baseUrl,
    raw.base_url,
    ...(Array.isArray(raw.backupUrl) ? raw.backupUrl : []),
    ...(Array.isArray(raw.backup_url) ? raw.backup_url : [])
  ]
  const seen = new Set<string>()
  const valid: Array<{ url: string; rank: number; order: number }> = []
  let order = 0
  for (const item of candidates) {
    if (!isAllowedCdnHttpsUrl(item) || seen.has(item)) continue
    seen.add(item)
    valid.push({ url: item, rank: rankAllowedCdnUrl(item), order: order++ })
  }
  valid.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order))
  return valid.map((v) => v.url)
}

function normalizeVerifiedTrack(raw: RawDashTrack): DashStreamInfo | null {
  const urls = collectAllowedTrackUrls(raw)
  if (urls.length === 0) return null
  const [baseUrl, ...backupUrls] = urls
  const seg = raw.SegmentBase || raw.segment_base
  const track: DashStreamInfo = {
    id: Number(raw.id ?? 0),
    baseUrl,
    ...(backupUrls.length > 0 ? { backupUrls } : {}),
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
  track.qualityLabel = formatDashQualityLabel(track)
  return track
}

function hasValidPublicDurl(durl: unknown): boolean {
  if (!Array.isArray(durl) || durl.length === 0) return false
  return durl.some((entry) => {
    if (!entry || typeof entry !== "object") return false
    const url = (entry as RawDurlEntry).url
    return typeof url === "string" && isAllowedCdnHttpsUrl(url)
  })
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

export type PublicVerifyReasonCode =
  | "UNSUPPORTED_PAGE"
  | "PAGE_NOT_FOUND"
  | "NETWORK_ERROR"
  | "PROTECTED_OR_PAID"
  | "NO_PUBLIC_STREAM"

export interface FailedPublicMediaResult {
  ok: false
  isPublicUgc: false
  hasDash: false
  reason: string
  reasonCode?: PublicVerifyReasonCode
  isComplianceBlock?: boolean
}

export type PublicMediaVerificationOutcome =
  | VerifiedPublicMediaResult
  | FailedPublicMediaResult

/**
 * Independently verifies that `pageUrl` corresponds to a public, non-paid, non-DRM UGC
 * Bilibili video by querying `api.bilibili.com` directly from the trusted extension context
 * (with `credentials: "omit"` and `redirect: "error"` — ZERO reliance on MAIN-world data!).
 *
 * Fail-closed invariant:
 * - BOTH `web-interface/view` AND `player/playurl` MUST return HTTP 200 with `code === 0`
 *   and pass all compliance checks (`redirect_url`, `pay`, `ugc_pay`, `is_upower_exclusive`,
 *   `is_preview`, `is_drm`, `drm_tech_type`).
 * - Any `playurl` HTTP error, network failure, JSON error, or business rejection fails closed
 *   (`ok: false, isPublicUgc: false, hasDash: false`) and NEVER authorizes WebM fallback.
 * - Non-DASH WebM fallback (`isPublicUgc: true, hasDash: false`) is granted ONLY when both
 *   APIs succeed with `code === 0`, pass all compliance checks, and return an explicit valid
 *   public Bilibili CDN stream (`dash` or `durl`).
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
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "UNSUPPORTED_PAGE",
      reason: compliance.reason || "当前页面不支持保存片段",
      isComplianceBlock: true
    }
  }

  const identity = parsePublicUgcPageIdentity(params.pageUrl)
  if (!identity) {
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "UNSUPPORTED_PAGE",
      reason: "当前页面不是公开投稿视频页，不支持保存片段",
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
        isPublicUgc: false,
        hasDash: false,
        reasonCode: "NETWORK_ERROR",
        reason: `公开投稿元信息核验失败 (HTTP ${viewRes.status})，无法确认该视频为公开 UGC`
      }
    }
    viewJson = (await viewRes.json()) as RawViewResponse
  } catch {
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "NETWORK_ERROR",
      reason: "无法连接 B 站公开接口核验视频合规状态，已拒绝切片"
    }
  }

  if (viewJson.code !== 0 || !viewJson.data) {
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "UNSUPPORTED_PAGE",
      reason: "当前视频未通过公开投稿核验（可能为私密、下架或受限内容）",
      isComplianceBlock: true
    }
  }

  const vData = viewJson.data
  if (typeof vData.redirect_url === "string" && vData.redirect_url.trim().length > 0) {
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "UNSUPPORTED_PAGE",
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
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "PROTECTED_OR_PAID",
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
        isPublicUgc: false,
        hasDash: false,
        reasonCode: "PAGE_NOT_FOUND",
        reason: "没有找到这一分集的公开播放信息，请切换到有效分集后再试"
      }
    }
    cid = matched.cid
    if (typeof matched.duration === "number" && matched.duration > 0) {
      authoritativeDurationSec = matched.duration
    }
  }

  if (cid <= 0) {
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "NO_PUBLIC_STREAM",
      reason: "暂时无法读取这个视频的公开播放信息，暂不支持保存片段"
    }
  }

  // Step 2: Independently query public unauthenticated playurl using authoritative (bvid, cid)
  // STRICT FAIL-CLOSED: any HTTP error, timeout/network error, JSON error, or non-zero code MUST fail!
  let playJson: RawPlayurlResponse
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
    if (!playRes.ok) {
      return {
        ok: false,
        isPublicUgc: false,
        hasDash: false,
        reasonCode: "NETWORK_ERROR",
        reason: `公开播放流核验失败 (HTTP ${playRes.status})，无法确认该视频不受试看或加密限制`
      }
    }
    playJson = (await playRes.json()) as RawPlayurlResponse
  } catch {
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "NETWORK_ERROR",
      reason: "公开播放流核验请求失败或超时，为遵守合规规范已拒绝切片"
    }
  }

  if (!playJson || playJson.code !== 0 || !playJson.data) {
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "PROTECTED_OR_PAID",
      reason: `公开播放接口拒绝访问 (code ${String(playJson?.code ?? "unknown")})，无法确认该视频可公开截取`,
      isComplianceBlock: true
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
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "PROTECTED_OR_PAID",
      reason: "检测到试看或 DRM 加密视频流，已禁用片段截取",
      isComplianceBlock: true
    }
  }

  const playurlDurationSec =
    typeof pData.timelength === "number" && pData.timelength > 0
      ? pData.timelength / 1000
      : authoritativeDurationSec

  const dashRaw = pData.dash
  const hasPublicDurl = hasValidPublicDurl(pData.durl)

  if (!dashRaw || !Array.isArray(dashRaw.video) || dashRaw.video.length === 0) {
    // Only authorize non-DASH WebM fallback when playurl explicitly returned a valid public CDN durl!
    if (hasPublicDurl) {
      return {
        ok: true,
        pageUrl: params.pageUrl,
        bvid: identity.bvid,
        cid,
        partNumber: identity.partNumber,
        authoritativeDurationSec: playurlDurationSec || authoritativeDurationSec,
        isPublicUgc: true,
        hasDash: false,
        rawHadAudio: false,
        playInfo: null,
        allowedUrls: []
      }
    }
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "NO_PUBLIC_STREAM",
      reason: "暂时无法读取这个视频的公开播放信息，暂不支持保存片段"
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
    if (hasPublicDurl) {
      return {
        ok: true,
        pageUrl: params.pageUrl,
        bvid: identity.bvid,
        cid,
        partNumber: identity.partNumber,
        authoritativeDurationSec: playurlDurationSec || authoritativeDurationSec,
        isPublicUgc: true,
        hasDash: false,
        rawHadAudio,
        playInfo: null,
        allowedUrls: []
      }
    }
    return {
      ok: false,
      isPublicUgc: false,
      hasDash: false,
      reasonCode: "NO_PUBLIC_STREAM",
      reason: "暂时无法读取这个视频的公开播放信息，暂不支持保存片段"
    }
  }

  const dashDuration =
    typeof dashRaw.duration === "number" && dashRaw.duration > 0
      ? dashRaw.duration
      : playurlDurationSec || authoritativeDurationSec

  const acceptQualities = Array.isArray(pData.accept_quality)
    ? pData.accept_quality.filter((q): q is number => typeof q === "number" && Number.isSafeInteger(q) && q > 0)
    : undefined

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
      ...(acceptQualities && acceptQualities.length > 0 ? { acceptQualities } : {}),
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
    // Both view & playurl succeeded with code=0, non-preview, non-DRM, and valid Bilibili CDN video tracks exist,
    // but DASH pair cannot be muxed (e.g. declared audio track missing valid CDN URL) -> allow WebM fallback only (no CDN URLs granted).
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

  // Expose all verified public quality tiers (best codec/bandwidth representative per tier,
  // highest quality first) and authorize their allowlisted primary + backup CDN URLs.
  const qualityVideos = groupBestDashVideoQualities(videoTracks)
  const authorizedVideos = qualityVideos.length > 0 ? qualityVideos : [selected.video]
  const allowedUrlSet = new Set<string>()
  const addTrackUrls = (track: DashStreamInfo) => {
    allowedUrlSet.add(track.baseUrl)
    if (Array.isArray(track.backupUrls)) {
      for (const b of track.backupUrls) {
        if (isAllowedCdnHttpsUrl(b)) allowedUrlSet.add(b)
      }
    }
  }
  for (const v of authorizedVideos) {
    addTrackUrls(v)
  }
  if (selected.audio) {
    addTrackUrls(selected.audio)
  }
  const allowedUrls = Array.from(allowedUrlSet)

  const narrowedPlayInfo: CapturedPlayInfo = {
    ...playInfo,
    dash: {
      durationSec: dashDuration,
      rawHadAudio,
      ...(acceptQualities && acceptQualities.length > 0 ? { acceptQualities } : {}),
      video: authorizedVideos,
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

export interface SessionStorageAdapter {
  get: (key: string) => Promise<Record<string, unknown>>
  set: (items: Record<string, unknown>) => Promise<void>
}

interface SerializedGrant {
  grantId: string
  tabId?: number
  frameId?: number
  bvid: string
  cid: number
  partNumber: number
  allowedUrls: string[]
  createdAtMs: number
}

function getDefaultChromeSessionStorage(): SessionStorageAdapter | null {
  if (
    typeof chrome !== "undefined" &&
    chrome.storage?.session &&
    typeof chrome.storage.session.get === "function" &&
    typeof chrome.storage.session.set === "function"
  ) {
    return {
      get: (key) => chrome.storage.session.get(key),
      set: (items) => chrome.storage.session.set(items)
    }
  }
  return null
}

function deserializeGrant(raw: unknown): VerifiedMediaGrant | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.grantId !== "string" ||
    !r.grantId ||
    typeof r.bvid !== "string" ||
    !r.bvid ||
    typeof r.cid !== "number" ||
    !Number.isSafeInteger(r.cid) ||
    typeof r.partNumber !== "number" ||
    !Number.isSafeInteger(r.partNumber) ||
    typeof r.createdAtMs !== "number" ||
    !Number.isFinite(r.createdAtMs) ||
    !Array.isArray(r.allowedUrls)
  ) {
    return null
  }
  const urls = new Set<string>()
  for (const u of r.allowedUrls) {
    if (typeof u === "string" && isAllowedCdnHttpsUrl(u)) {
      urls.add(u)
    }
  }
  return {
    grantId: r.grantId,
    tabId: typeof r.tabId === "number" ? r.tabId : undefined,
    frameId: typeof r.frameId === "number" ? r.frameId : undefined,
    bvid: r.bvid,
    cid: r.cid,
    partNumber: r.partNumber,
    allowedUrls: urls,
    createdAtMs: r.createdAtMs
  }
}

/**
 * Background-held capability store mapping opaque `grantId`s issued ONLY by
 * `verifyPublicMediaFromBilibiliApi` to their authoritative allowlisted CDN URLs and sender binding.
 *
 * Persists minimal grant records into trusted-context-only `chrome.storage.session` so grants
 * survive MV3 Service Worker idle shutdown/restart while still strictly honoring TTL & sender binding.
 */
export class VerifiedMediaGrantStore {
  private readonly grants = new Map<string, VerifiedMediaGrant>()
  private readonly storage: SessionStorageAdapter | null
  private readonly nowMs: () => number
  private hydrated = false
  private persistQueue: Promise<void> = Promise.resolve()

  constructor(options?: {
    storage?: SessionStorageAdapter | null
    nowMs?: () => number
  }) {
    this.storage =
      options && "storage" in options
        ? (options.storage ?? null)
        : getDefaultChromeSessionStorage()
    this.nowMs = options?.nowMs ?? (() => Date.now())
  }

  public issue(params: {
    sender: GrantSenderInfo
    bvid: string
    cid: number
    partNumber?: number
    allowedUrls: readonly string[]
  }): VerifiedMediaGrant {
    this.pruneExpired()
    const now = this.nowMs()
    const grantId = `gr_${now}_${Math.random().toString(36).slice(2, 10)}`
    const grant: VerifiedMediaGrant = {
      grantId,
      tabId: params.sender.tabId,
      frameId: params.sender.frameId,
      bvid: params.bvid,
      cid: params.cid,
      partNumber: params.partNumber ?? 1,
      allowedUrls: new Set(params.allowedUrls),
      createdAtMs: now
    }
    this.grants.set(grantId, grant)
    while (this.grants.size > MAX_STORED_GRANTS) {
      const oldestKey = this.grants.keys().next().value
      if (!oldestKey) break
      this.grants.delete(oldestKey)
    }
    this.schedulePersist()
    return grant
  }

  public async issueAndPersist(params: {
    sender: GrantSenderInfo
    bvid: string
    cid: number
    partNumber?: number
    allowedUrls: readonly string[]
  }): Promise<VerifiedMediaGrant> {
    await this.ensureHydrated()
    const grant = this.issue(params)
    await this.persistQueue
    return grant
  }

  public resolveForSender(
    grantId: string,
    sender: GrantSenderInfo
  ): VerifiedMediaGrant | null {
    const pruned = this.pruneExpired()
    if (pruned) this.schedulePersist()
    const grant = this.grants.get(grantId)
    if (!grant) return null
    return this.matchesSender(grant, sender) ? grant : null
  }

  public async resolveForSenderAsync(
    grantId: string,
    sender: GrantSenderInfo
  ): Promise<VerifiedMediaGrant | null> {
    const pruned = this.pruneExpired()
    let grant = this.grants.get(grantId)
    if (!grant && this.storage) {
      // Hydrate from trusted-only chrome.storage.session on memory miss (e.g., MV3 SW restart)
      await this.hydrateFromStorage(true)
      grant = this.grants.get(grantId)
    } else if (pruned) {
      this.schedulePersist()
    }
    if (!grant) return null
    return this.matchesSender(grant, sender) ? grant : null
  }

  public async flush(): Promise<void> {
    await this.persistQueue
  }

  private matchesSender(grant: VerifiedMediaGrant, sender: GrantSenderInfo): boolean {
    if (grant.tabId !== undefined && sender.tabId !== grant.tabId) return false
    if (grant.frameId !== undefined && sender.frameId !== grant.frameId) return false
    if (!sender.url) return false
    const currentIdentity = parsePublicUgcPageIdentity(sender.url)
    if (
      !currentIdentity ||
      currentIdentity.bvid.toLowerCase() !== grant.bvid.toLowerCase() ||
      currentIdentity.partNumber !== grant.partNumber
    ) {
      return false
    }
    return true
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated || !this.storage) {
      this.hydrated = true
      return
    }
    await this.hydrateFromStorage(false)
  }

  private async hydrateFromStorage(forceReload: boolean): Promise<void> {
    if (!this.storage) return
    if (this.hydrated && !forceReload) return
    this.hydrated = true
    try {
      const data = await this.storage.get(SESSION_STORAGE_KEY)
      const rawList = data?.[SESSION_STORAGE_KEY]
      if (!Array.isArray(rawList)) return
      const now = this.nowMs()
      let droppedAny = false
      for (const item of rawList) {
        const parsed = deserializeGrant(item)
        if (!parsed || now - parsed.createdAtMs > GRANT_TTL_MS) {
          droppedAny = true
          continue
        }
        if (!this.grants.has(parsed.grantId)) {
          this.grants.set(parsed.grantId, parsed)
        }
      }
      while (this.grants.size > MAX_STORED_GRANTS) {
        const oldestKey = this.grants.keys().next().value
        if (!oldestKey) break
        this.grants.delete(oldestKey)
        droppedAny = true
      }
      if (droppedAny) {
        this.schedulePersist()
      }
    } catch {
      // Ignore transient storage.session read error; fail-closed if grant not in memory
    }
  }

  private schedulePersist(): void {
    if (!this.storage) return
    const storage = this.storage
    const snapshot: SerializedGrant[] = []
    for (const g of this.grants.values()) {
      snapshot.push({
        grantId: g.grantId,
        tabId: g.tabId,
        frameId: g.frameId,
        bvid: g.bvid,
        cid: g.cid,
        partNumber: g.partNumber,
        allowedUrls: Array.from(g.allowedUrls),
        createdAtMs: g.createdAtMs
      })
    }
    this.persistQueue = this.persistQueue
      .then(() => storage.set({ [SESSION_STORAGE_KEY]: snapshot }))
      .catch(() => {
        // Ignore storage write errors so in-memory flow continues cleanly
      })
  }

  private pruneExpired(): boolean {
    const now = this.nowMs()
    let removed = false
    for (const [id, g] of this.grants.entries()) {
      if (now - g.createdAtMs > GRANT_TTL_MS) {
        this.grants.delete(id)
        removed = true
      }
    }
    return removed
  }
}
