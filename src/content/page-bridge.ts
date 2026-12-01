import type { CapturedPlayInfo, DashStreamInfo } from "../core/clipper/types"

const BRIDGE_SOURCE = "bilishot-page-bridge"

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

function normalizeTrack(raw: RawDashTrack): DashStreamInfo | null {
  const baseUrl = raw.baseUrl || raw.base_url || ""
  if (!baseUrl) return null
  const backupUrls = (raw.backupUrl || raw.backup_url || []).filter(
    (u): u is string => typeof u === "string" && u.length > 0
  )
  const seg = raw.SegmentBase || raw.segment_base
  return {
    id: Number(raw.id ?? 0),
    baseUrl,
    backupUrls,
    codecs: raw.codecs || "",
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

function extractBvid(): string {
  const m = window.location.href.match(/\/video\/(BV[0-9A-Za-z]+)/i)
  if (m) return m[1]
  const params = new URLSearchParams(window.location.search)
  return params.get("bvid") || ""
}

function parsePlayinfoPayload(raw: RawPlayinfoEnvelope | null | undefined): CapturedPlayInfo | null {
  if (!raw || typeof raw !== "object") return null
  const body = raw.data || raw.result
  if (!body || typeof body !== "object") return null

  const isDrm = Boolean(body.is_drm || (typeof body.drm_tech_type === "number" && body.drm_tech_type > 0))
  const dashRaw = body.dash
  const durationSec =
    typeof dashRaw?.duration === "number" && dashRaw.duration > 0
      ? dashRaw.duration
      : typeof body.timelength === "number" && body.timelength > 0
        ? body.timelength / 1000
        : 0

  if (dashRaw && Array.isArray(dashRaw.video) && dashRaw.video.length > 0) {
    const video = dashRaw.video
      .map(normalizeTrack)
      .filter((t): t is DashStreamInfo => t !== null)
    const audio = (Array.isArray(dashRaw.audio) ? dashRaw.audio : [])
      .map(normalizeTrack)
      .filter((t): t is DashStreamInfo => t !== null)

    if (video.length > 0) {
      return {
        pageUrl: window.location.href,
        bvid: extractBvid(),
        durationSec,
        isDrm,
        dash: {
          durationSec,
          video,
          audio
        },
        capturedAt: Date.now()
      }
    }
  }

  if (Array.isArray(body.durl) && body.durl.length > 0) {
    return {
      pageUrl: window.location.href,
      bvid: extractBvid(),
      durationSec,
      isDrm,
      hasDurlOnly: true,
      capturedAt: Date.now()
    }
  }

  return null
}

let lastPlayInfo: CapturedPlayInfo | null = null

function publishPlayInfo(info: CapturedPlayInfo | null): void {
  if (!info) return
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
    // ignore cross-origin frame restrictions
  }
}

function inspectWindowPlayinfo(): void {
  const win = window as unknown as { __playinfo__?: RawPlayinfoEnvelope }
  if (win.__playinfo__) {
    publishPlayInfo(parsePlayinfoPayload(win.__playinfo__))
  }
}

function isPublicPlayurlEndpoint(urlStr: string): boolean {
  return /\/x\/player\/(?:wbi\/)?playurl\b/i.test(urlStr)
}

function installNetworkObservers(): void {
  // Non-invasively observe Bilibili player's own fetch responses for public UGC playurl
  const origFetch = window.fetch
  if (typeof origFetch === "function") {
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input?.url || ""
      const promise = origFetch.call(this, input, init)
      if (url && isPublicPlayurlEndpoint(url)) {
        promise
          .then((res) => {
            if (!res || !res.ok) return
            return res
              .clone()
              .json()
              .then((json: RawPlayinfoEnvelope) => {
                publishPlayInfo(parsePlayinfoPayload(json))
              })
              .catch(() => {})
          })
          .catch(() => {})
      }
      return promise
    }
  }

  // Non-invasively observe XMLHttpRequest responses for public UGC playurl
  const origOpen = XMLHttpRequest.prototype.open
  const origSend = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest & { __bsUrl?: string },
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    this.__bsUrl = typeof url === "string" ? url : url.toString()
    return (origOpen as (...args: unknown[]) => unknown).call(
      this,
      method,
      url,
      ...rest
    )
  }
  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest & { __bsUrl?: string },
    body?: Document | XMLHttpRequestBodyInit | null
  ) {
    if (this.__bsUrl && isPublicPlayurlEndpoint(this.__bsUrl)) {
      this.addEventListener("load", () => {
        try {
          if (this.status >= 200 && this.status < 300 && this.responseText) {
            const json = JSON.parse(this.responseText) as RawPlayinfoEnvelope
            publishPlayInfo(parsePlayinfoPayload(json))
          }
        } catch {
          // ignore
        }
      })
    }
    return origSend.call(this, body)
  }
}

function installRouteObservers(): void {
  const notifyRoute = () => {
    try {
      window.postMessage(
        {
          source: BRIDGE_SOURCE,
          type: "ROUTE_CHANGE",
          url: window.location.href
        },
        window.location.origin
      )
    } catch {
      // ignore
    }
  }

  const wrapHistory = (method: "pushState" | "replaceState") => {
    const orig = history[method]
    history[method] = function (...args) {
      const result = orig.apply(this, args)
      notifyRoute()
      return result
    }
  }
  wrapHistory("pushState")
  wrapHistory("replaceState")
  window.addEventListener("popstate", notifyRoute)
  window.addEventListener("hashchange", notifyRoute)
}

function bootstrapBridge(): void {
  const win = window as unknown as { __bilishotBridgeInstalled?: boolean }
  if (win.__bilishotBridgeInstalled) return
  win.__bilishotBridgeInstalled = true

  installNetworkObservers()
  installRouteObservers()
  inspectWindowPlayinfo()

  document.addEventListener("DOMContentLoaded", () => {
    inspectWindowPlayinfo()
  })
  window.addEventListener("load", () => {
    inspectWindowPlayinfo()
  })

  window.addEventListener("message", (event) => {
    if (event.source !== window) return
    const data = event.data as { source?: string; type?: string } | null
    if (data?.source === "bilishot-content" && data.type === "REQUEST_PLAYINFO") {
      inspectWindowPlayinfo()
      if (lastPlayInfo) {
        publishPlayInfo(lastPlayInfo)
      }
    }
  })
}

bootstrapBridge()
