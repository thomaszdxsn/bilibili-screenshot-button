import {
  BRIDGE_SOURCE,
  CONTENT_SOURCE,
  isAllowedCdnHttpsUrl,
  isBilibiliOrigin,
  isTrustedPublicPlayurlApi
} from "../core/clipper/bridge-protocol"
import type { CapturedPlayInfo, DashStreamInfo } from "../core/clipper/types"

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

interface RawPlayinfoEnvelope {
  data?: {
    timelength?: number
    durl?: unknown[]
    dash?: {
      duration?: number
      video?: RawDashTrack[]
      audio?: RawDashTrack[]
    }
    drm_tech_type?: number
    is_drm?: boolean
  }
  result?: {
    timelength?: number
    durl?: unknown[]
    dash?: {
      duration?: number
      video?: RawDashTrack[]
      audio?: RawDashTrack[]
    }
    drm_tech_type?: number
    is_drm?: boolean
  }
}

interface RouteContext {
  routeGeneration: number
  href: string
  bvid: string
  cid?: number
}

function extractBvidFromHref(href: string): string {
  const m = href.match(/\/video\/(BV[0-9A-Za-z]+)/i)
  if (m) return m[1]
  try {
    const params = new URL(href).searchParams
    return params.get("bvid") || ""
  } catch {
    return ""
  }
}

function extractQueryIdentity(urlStr: string): { bvid: string; cid?: number } {
  try {
    const parsed = new URL(urlStr, window.location.href)
    const bvid = parsed.searchParams.get("bvid") || ""
    const cidRaw = parsed.searchParams.get("cid")
    const cidNum = cidRaw ? Number(cidRaw) : NaN
    return {
      bvid,
      cid: Number.isSafeInteger(cidNum) && cidNum > 0 ? cidNum : undefined
    }
  } catch {
    return { bvid: "" }
  }
}

function getCurrentInitialStateIdentity(): { bvid: string; cid?: number } {
  const win = window as unknown as {
    __INITIAL_STATE__?: {
      bvid?: string
      videoData?: {
        bvid?: string
        cid?: number
        pages?: Array<{ page?: number; cid?: number }>
      }
    }
  }
  const st = win.__INITIAL_STATE__
  if (!st || typeof st !== "object") {
    return { bvid: extractBvidFromHref(window.location.href) }
  }
  const bvid = st.bvid || st.videoData?.bvid || extractBvidFromHref(window.location.href)
  let cid = st.videoData?.cid
  try {
    const pParam = Number(new URL(window.location.href).searchParams.get("p") || "1")
    const matchedPage = st.videoData?.pages?.find((pg) => pg.page === pParam)
    if (matchedPage?.cid) cid = matchedPage.cid
  } catch {
    // ignore
  }
  return {
    bvid: typeof bvid === "string" ? bvid : "",
    cid: typeof cid === "number" && Number.isSafeInteger(cid) && cid > 0 ? cid : undefined
  }
}

function normalizeTrack(raw: RawDashTrack): DashStreamInfo | null {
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

function parsePlayinfoPayload(
  raw: RawPlayinfoEnvelope | null | undefined,
  ctx: RouteContext
): CapturedPlayInfo | null {
  if (!raw || typeof raw !== "object") return null
  const body = raw.data || raw.result
  if (!body || typeof body !== "object") return null

  const isDrm = Boolean(
    body.is_drm || (typeof body.drm_tech_type === "number" && body.drm_tech_type > 0)
  )
  const dashRaw = body.dash
  const durationSec =
    typeof dashRaw?.duration === "number" && dashRaw.duration > 0
      ? dashRaw.duration
      : typeof body.timelength === "number" && body.timelength > 0
        ? body.timelength / 1000
        : 0

  if (dashRaw && Array.isArray(dashRaw.video) && dashRaw.video.length > 0) {
    // Preserve whether raw media declared audio tracks BEFORE filtering invalid/unsupported entries (P1-5)
    const rawHadAudio = Array.isArray(dashRaw.audio) && dashRaw.audio.length > 0
    const video = dashRaw.video
      .slice(0, 32)
      .map(normalizeTrack)
      .filter((t): t is DashStreamInfo => t !== null)
    const audio = (Array.isArray(dashRaw.audio) ? dashRaw.audio.slice(0, 32) : [])
      .map(normalizeTrack)
      .filter((t): t is DashStreamInfo => t !== null)

    if (video.length > 0) {
      return {
        pageUrl: ctx.href,
        bvid: ctx.bvid,
        cid: ctx.cid,
        routeGeneration: ctx.routeGeneration,
        durationSec,
        isDrm,
        dash: {
          durationSec,
          rawHadAudio,
          video,
          audio
        },
        capturedAt: Date.now()
      }
    }
  }

  if (Array.isArray(body.durl) && body.durl.length > 0) {
    return {
      pageUrl: ctx.href,
      bvid: ctx.bvid,
      cid: ctx.cid,
      routeGeneration: ctx.routeGeneration,
      durationSec,
      isDrm,
      hasDurlOnly: true,
      capturedAt: Date.now()
    }
  }

  return null
}

let routeGeneration = 0
let lastKnownHref = window.location.href
let lastPlayInfo: CapturedPlayInfo | null = null
let initialPlayinfoConsumedForGen0 = false

function publishPlayInfo(info: CapturedPlayInfo | null): void {
  if (!info) return
  if (!isBilibiliOrigin(window.location.origin)) return
  if (info.routeGeneration !== routeGeneration) return
  const currentBvid = extractBvidFromHref(window.location.href)
  if (currentBvid && (!info.bvid || currentBvid.toLowerCase() !== info.bvid.toLowerCase())) {
    return
  }

  lastPlayInfo = info
  try {
    window.postMessage(
      {
        source: BRIDGE_SOURCE,
        type: "PLAYINFO",
        payload: info
      },
      window.location.origin
    )
  } catch {
    // ignore
  }
}

function inspectInitialWindowPlayinfo(): void {
  if (routeGeneration !== 0) return
  const win = window as unknown as { __playinfo__?: RawPlayinfoEnvelope }
  if (!win.__playinfo__) return
  const id = getCurrentInitialStateIdentity()
  const parsed = parsePlayinfoPayload(win.__playinfo__, {
    routeGeneration: 0,
    href: window.location.href,
    bvid: id.bvid || extractBvidFromHref(window.location.href),
    cid: id.cid
  })
  if (parsed) {
    initialPlayinfoConsumedForGen0 = true
    publishPlayInfo(parsed)
  }
}

function handleRouteTransition(): void {
  const nextHref = window.location.href
  if (nextHref === lastKnownHref) return
  lastKnownHref = nextHref
  routeGeneration++
  lastPlayInfo = null

  if (!isBilibiliOrigin(window.location.origin)) return
  try {
    window.postMessage(
      {
        source: BRIDGE_SOURCE,
        type: "ROUTE_CHANGE",
        url: nextHref,
        routeGeneration
      },
      window.location.origin
    )
  } catch {
    // ignore
  }
}

function installNetworkObservers(): void {
  const origFetch = window.fetch
  if (typeof origFetch === "function") {
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      const reqUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input?.url || ""
      const isTarget = Boolean(reqUrl && isTrustedPublicPlayurlApi(reqUrl, window.location.href))
      const snapshotCtx: RouteContext | null = isTarget
        ? (() => {
            const q = extractQueryIdentity(reqUrl)
            return {
              routeGeneration,
              href: window.location.href,
              bvid: q.bvid || extractBvidFromHref(window.location.href),
              cid: q.cid
            }
          })()
        : null

      const promise = origFetch.call(this, input, init)
      if (snapshotCtx) {
        promise
          .then((res) => {
            if (!res || !res.ok) return
            // P1-2: Also verify final response URL after any redirect is exact trusted Bilibili playurl API
            if (res.url && !isTrustedPublicPlayurlApi(res.url, window.location.href)) {
              return
            }
            return res
              .clone()
              .json()
              .then((json: RawPlayinfoEnvelope) => {
                publishPlayInfo(parsePlayinfoPayload(json, snapshotCtx))
              })
              .catch(() => {})
          })
          .catch(() => {})
      }
      return promise
    }
  }

  const origOpen = XMLHttpRequest.prototype.open
  const origSend = XMLHttpRequest.prototype.send

  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest & { __bsCtx?: RouteContext | null },
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    const urlStr = typeof url === "string" ? url : url.toString()
    if (isTrustedPublicPlayurlApi(urlStr, window.location.href)) {
      const q = extractQueryIdentity(urlStr)
      this.__bsCtx = {
        routeGeneration,
        href: window.location.href,
        bvid: q.bvid || extractBvidFromHref(window.location.href),
        cid: q.cid
      }
    } else {
      this.__bsCtx = null
    }
    return (origOpen as (...args: unknown[]) => unknown).call(
      this,
      method,
      url,
      ...rest
    )
  }

  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest & { __bsCtx?: RouteContext | null },
    body?: Document | XMLHttpRequestBodyInit | null
  ) {
    const snapshotCtx = this.__bsCtx
    if (snapshotCtx) {
      // P1-2: Use `{ once: true }` so reused XHR instances never replay stale snapshotCtx,
      // and verify final `this.responseURL` is also trusted Bilibili playurl API!
      this.addEventListener(
        "load",
        () => {
          try {
            if (
              this.responseURL &&
              !isTrustedPublicPlayurlApi(this.responseURL, window.location.href)
            ) {
              return
            }
            if (this.status >= 200 && this.status < 300 && this.responseText) {
              const json = JSON.parse(this.responseText) as RawPlayinfoEnvelope
              publishPlayInfo(parsePlayinfoPayload(json, snapshotCtx))
            }
          } catch {
            // ignore
          }
        },
        { once: true }
      )
    }
    return origSend.call(this, body)
  }
}

function installRouteObservers(): void {
  const wrapHistory = (method: "pushState" | "replaceState") => {
    const orig = history[method]
    history[method] = function (...args) {
      const result = orig.apply(this, args)
      handleRouteTransition()
      return result
    }
  }
  wrapHistory("pushState")
  wrapHistory("replaceState")
  window.addEventListener("popstate", handleRouteTransition)
  window.addEventListener("hashchange", handleRouteTransition)
}

function bootstrapBridge(): void {
  const win = window as unknown as { __bilishotBridgeInstalled?: boolean }
  if (win.__bilishotBridgeInstalled) return
  win.__bilishotBridgeInstalled = true

  installNetworkObservers()
  installRouteObservers()
  inspectInitialWindowPlayinfo()

  document.addEventListener("DOMContentLoaded", () => {
    inspectInitialWindowPlayinfo()
  })
  window.addEventListener("load", () => {
    inspectInitialWindowPlayinfo()
  })

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return
    const data = event.data as { source?: string; type?: string } | null
    if (data?.source === CONTENT_SOURCE && data.type === "REQUEST_PLAYINFO") {
      if (routeGeneration === 0 && !initialPlayinfoConsumedForGen0) {
        inspectInitialWindowPlayinfo()
      }
      if (lastPlayInfo && lastPlayInfo.routeGeneration === routeGeneration) {
        publishPlayInfo(lastPlayInfo)
      }
    }
  })
}

bootstrapBridge()
