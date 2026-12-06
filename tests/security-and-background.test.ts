import { describe, expect, it } from "vitest"
import {
  attachClipFetchPortHandler,
  PORT_ERROR_GRANT_EXPIRED,
  type MinimalPort
} from "../src/background/clip-port-handler"
import {
  GRANT_TTL_MS,
  parsePublicUgcPageIdentity,
  VerifiedMediaGrantStore,
  verifyPublicMediaFromBilibiliApi,
  type SessionStorageAdapter
} from "../src/background/public-media-verifier"
import {
  CdnGuardError,
  fetchValidatedCdnRange,
  isAuthorizedContentSender,
  MAX_SINGLE_RANGE_BYTES,
  validatePartialContentResponse,
  validateRangeRequestParams
} from "../src/background/range-guard"
import { isAllowedCdnHttpsUrl } from "../src/core/clipper/bridge-protocol"
import { ClipPortError } from "../src/core/clipper/dash-clipper"
import {
  cancelWaiterInFlight,
  resolvePerWaiterFlightResult,
  settleWaiterFlight,
  type WaiterFlightState
} from "../src/background/permission-flight"
import { BiliShotPlayerController } from "../src/content/player/player-controller"
import { toFriendlyClipError } from "../src/shared/i18n"
import { ClipBarController } from "../src/ui/clip-bar/clip-controller"

function createMockPort() {
  const posted: Array<Record<string, unknown>> = []
  const msgListeners: Array<(msg: unknown) => void> = []
  const discListeners: Array<() => void> = []
  let disconnected = false

  const port: MinimalPort = {
    postMessage(msg) {
      posted.push(msg as Record<string, unknown>)
    },
    disconnect() {
      if (disconnected) return
      disconnected = true
      for (const cb of discListeners) cb()
    },
    onMessage: {
      addListener(cb) {
        msgListeners.push(cb)
      }
    },
    onDisconnect: {
      addListener(cb) {
        discListeners.push(cb)
      }
    }
  }

  return {
    port,
    posted,
    sendFromClient(msg: unknown) {
      for (const cb of msgListeners) cb(msg)
    },
    triggerDisconnect() {
      port.disconnect()
    },
    async waitForTerminal(requestId: string): Promise<Record<string, unknown>> {
      for (let i = 0; i < 60; i++) {
        const hit = posted.find(
          (m) =>
            m.requestId === requestId && (m.type === "DONE" || m.type === "ERROR")
        )
        if (hit) return hit
        await new Promise((r) => setTimeout(r, 5))
      }
      throw new Error(`Timed out waiting for terminal port message for ${requestId}`)
    }
  }
}

function createInMemorySessionStorage(): SessionStorageAdapter & {
  clear: () => void
  raw: Map<string, unknown>
} {
  const raw = new Map<string, unknown>()
  return {
    raw,
    clear() {
      raw.clear()
    },
    async get(key: string) {
      return raw.has(key) ? { [key]: structuredClone(raw.get(key)) } : {}
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        raw.set(k, structuredClone(v))
      }
    }
  }
}

function createFakeDomNode(tag = "div") {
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
      toggle() {},
      add() {},
      remove() {}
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
    setAttribute() {},
    getAttribute: () => null,
    addEventListener() {},
    removeEventListener() {},
    remove() {
      this.isConnected = false
    }
  }
  return node
}

describe("Background independent public UGC verification & strict playurl fail-closed (Item 1)", () => {
  it("verifies public UGC via api.bilibili.com with credentials:omit & redirect:error, resolves ?p=2 CID, and narrows allowedUrls", async () => {
    const calls: Array<{ url: string; credentials?: RequestCredentials; redirect?: RequestRedirect }> = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push({ url, credentials: init?.credentials, redirect: init?.redirect })
      if (url.includes("/x/web-interface/view")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: "BV1xx411c7mD",
              cid: 1001,
              duration: 180,
              rights: { pay: 0, ugc_pay: 0, ugc_pay_preview: 0 },
              is_upower_exclusive: false,
              pages: [
                { page: 1, cid: 1001, duration: 180 },
                { page: 2, cid: 2002, duration: 240 }
              ]
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      }
      if (url.includes("/x/player/playurl")) {
        expect(url).toContain("cid=2002")
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              is_preview: 0,
              is_drm: false,
              dash: {
                duration: 240,
                video: [
                  {
                    id: 80,
                    baseUrl: "https://upos-sz-mirror.bilivideo.com/v1080.m4s",
                    codecs: "avc1.640032",
                    mimeType: "video/mp4",
                    width: 1920,
                    height: 1080,
                    SegmentBase: { Initialization: "0-976", indexRange: "977-1500" }
                  },
                  {
                    id: 64,
                    baseUrl: "https://upos-sz-mirror.bilivideo.com/v720.m4s",
                    codecs: "avc1.64001f",
                    mimeType: "video/mp4",
                    width: 1280,
                    height: 720,
                    SegmentBase: { Initialization: "0-900", indexRange: "901-1400" }
                  },
                  {
                    id: 80,
                    baseUrl: "https://attacker.evil/hijack.m4s",
                    codecs: "avc1.640032",
                    mimeType: "video/mp4",
                    width: 1920,
                    height: 1080
                  }
                ],
                audio: [
                  {
                    id: 30280,
                    baseUrl: "https://upos-sz-mirror.bilivideo.com/a192.m4s",
                    codecs: "mp4a.40.2",
                    mimeType: "audio/mp4",
                    SegmentBase: { Initialization: "0-700", indexRange: "701-1200" }
                  }
                ]
              }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      }
      return new Response("not found", { status: 404 })
    }

    const res = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD/?p=2",
      targetWidth: 1920,
      targetHeight: 1080,
      fetchImpl: mockFetch
    })

    expect(calls.length).toBe(2)
    for (const c of calls) {
      expect(c.credentials).toBe("omit")
      expect(c.redirect).toBe("error")
    }

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.isPublicUgc).toBe(true)
      expect(res.bvid).toBe("BV1xx411c7mD")
      expect(res.cid).toBe(2002)
      expect(res.partNumber).toBe(2)
      expect(res.authoritativeDurationSec).toBe(240)
      expect(res.hasDash).toBe(true)
      expect(res.rawHadAudio).toBe(true)
      expect(res.allowedUrls).toEqual([
        "https://upos-sz-mirror.bilivideo.com/v1080.m4s",
        "https://upos-sz-mirror.bilivideo.com/v720.m4s",
        "https://upos-sz-mirror.bilivideo.com/a192.m4s"
      ])
      expect(res.playInfo?.dash?.video.length).toBe(2)
      expect(res.playInfo?.dash?.video.map((v) => v.id)).toEqual([80, 64])
      expect(res.playInfo?.dash?.audio.length).toBe(1)
    }
  })

  it("strictly fails closed (isPublicUgc:false, hasDash:false) on playurl HTTP 503, business rejection, network timeout, or empty streams; authorizes WebM ONLY on confirmed public non-DASH durl", async () => {
    const okViewResponse = () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: { bvid: "BV1xx411c7mD", cid: 12345, duration: 150 }
        }),
        { status: 200 }
      )

    // 1) view succeeds + playurl HTTP 503 -> MUST fail closed (NEVER authorize WebM!)
    const http503 = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) return okViewResponse()
        return new Response("Service Unavailable", { status: 503 })
      }
    })
    expect(http503.ok).toBe(false)
    expect(http503.isPublicUgc).toBe(false)
    expect(http503.hasDash).toBe(false)

    // 2) view succeeds + playurl business rejection (code -10403 / -404) -> MUST fail closed!
    const bizReject = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) return okViewResponse()
        return new Response(
          JSON.stringify({ code: -10403, message: "大会员专享限制" }),
          { status: 200 }
        )
      }
    })
    expect(bizReject.ok).toBe(false)
    expect(bizReject.isPublicUgc).toBe(false)
    expect(bizReject.hasDash).toBe(false)
    if (!bizReject.ok) expect(bizReject.isComplianceBlock).toBe(true)

    // 3) view succeeds + playurl network throw/timeout -> MUST fail closed!
    const netThrow = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) return okViewResponse()
        throw new Error("ETIMEDOUT")
      }
    })
    expect(netThrow.ok).toBe(false)
    expect(netThrow.isPublicUgc).toBe(false)
    expect(netThrow.hasDash).toBe(false)

    // 4) view + playurl both code 0, but NEITHER dash NOR valid public durl -> MUST fail closed!
    const emptyStreams = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) return okViewResponse()
        return new Response(
          JSON.stringify({ code: 0, data: { is_preview: 0, is_drm: false } }),
          { status: 200 }
        )
      }
    })
    expect(emptyStreams.ok).toBe(false)
    expect(emptyStreams.isPublicUgc).toBe(false)
    expect(emptyStreams.hasDash).toBe(false)

    // 5) view + playurl BOTH succeed (code 0, non-preview, non-DRM) with public Bilibili CDN durl -> authorizes WebM only!
    const publicDurl = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) return okViewResponse()
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              timelength: 150000,
              is_preview: 0,
              is_drm: false,
              durl: [
                {
                  url: "https://upos-sz-mirror.bilivideo.com/legacy-public.mp4",
                  length: 150000
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
    })
    expect(publicDurl.ok).toBe(true)
    if (publicDurl.ok) {
      expect(publicDurl.isPublicUgc).toBe(true)
      expect(publicDurl.hasDash).toBe(false)
      expect(publicDurl.allowedUrls).toEqual([])
      expect(publicDurl.playInfo).toBeNull()
    }
  })

  it("fails closed on bangumi/cheese redirect_url, paid/ugc_pay/upower_exclusive, is_preview/DRM, and API network errors", async () => {
    const redirectRes = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: "BV1xx411c7mD",
              cid: 123,
              redirect_url: "https://www.bilibili.com/bangumi/play/ep12345"
            }
          }),
          { status: 200 }
        )
    })
    expect(redirectRes.ok).toBe(false)
    expect(redirectRes.isPublicUgc).toBe(false)
    if (!redirectRes.ok) expect(redirectRes.isComplianceBlock).toBe(true)

    const paidRes = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: "BV1xx411c7mD",
              cid: 123,
              rights: { ugc_pay: 1 }
            }
          }),
          { status: 200 }
        )
    })
    expect(paidRes.ok).toBe(false)
    if (!paidRes.ok) expect(paidRes.isComplianceBlock).toBe(true)

    const upowerRes = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: "BV1xx411c7mD",
              cid: 123,
              is_upower_exclusive: true
            }
          }),
          { status: 200 }
        )
    })
    expect(upowerRes.ok).toBe(false)
    if (!upowerRes.ok) expect(upowerRes.isComplianceBlock).toBe(true)

    const previewRes = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) {
          return new Response(
            JSON.stringify({ code: 0, data: { bvid: "BV1xx411c7mD", cid: 123, duration: 120 } }),
            { status: 200 }
          )
        }
        return new Response(
          JSON.stringify({ code: 0, data: { is_preview: 1, dash: { video: [] } } }),
          { status: 200 }
        )
      }
    })
    expect(previewRes.ok).toBe(false)
    if (!previewRes.ok) expect(previewRes.isComplianceBlock).toBe(true)

    const netErrRes = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async () => {
        throw new Error("Network offline")
      }
    })
    expect(netErrRes.ok).toBe(false)
    expect(netErrRes.isPublicUgc).toBe(false)
  })

  it("preserves rawHadAudio and disables DASH (no silent export) when declared audio fails CDN allowlist", async () => {
    const res = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) {
          return new Response(
            JSON.stringify({ code: 0, data: { bvid: "BV1xx411c7mD", cid: 123, duration: 120 } }),
            { status: 200 }
          )
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              dash: {
                duration: 120,
                video: [
                  {
                    id: 80,
                    baseUrl: "https://upos-sz-mirror.bilivideo.com/v.m4s",
                    codecs: "avc1.640032",
                    mimeType: "video/mp4",
                    width: 1920,
                    height: 1080
                  }
                ],
                audio: [
                  {
                    id: 30280,
                    baseUrl: "https://attacker.evil/bad-audio.m4s",
                    codecs: "mp4a.40.2",
                    mimeType: "audio/mp4"
                  }
                ]
              }
            }
          }),
          { status: 200 }
        )
      }
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.rawHadAudio).toBe(true)
      expect(res.hasDash).toBe(false)
      expect(res.allowedUrls).toEqual([])
    }
  })

  it("binds VerifiedMediaGrantStore strictly to (tabId, frameId, bvid, partNumber) and persists across MV3 SW restart via storage.session (Item 3)", async () => {
    expect(parsePublicUgcPageIdentity("https://www.bilibili.com/video/BV1xx411c7mD?p=3")).toEqual({
      bvid: "BV1xx411c7mD",
      partNumber: 3
    })
    expect(
      parsePublicUgcPageIdentity("https://www.bilibili.com/list/watchlater?bvid=BV1xx411c7mD")
    ).toEqual({ bvid: "BV1xx411c7mD", partNumber: 1 })
    expect(parsePublicUgcPageIdentity("https://www.bilibili.com/bangumi/play/ep123")).toBeNull()

    let clock = 1_000_000
    const sessionStorage = createInMemorySessionStorage()
    const store1 = new VerifiedMediaGrantStore({
      storage: sessionStorage,
      nowMs: () => clock
    })
    const sender = {
      tabId: 7,
      frameId: 0,
      url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1"
    }
    const grant = await store1.issueAndPersist({
      sender,
      bvid: "BV1xx411c7mD",
      cid: 1001,
      partNumber: 1,
      allowedUrls: ["https://upos.bilivideo.com/v.m4s"]
    })

    // Exact match passes on original SW instance
    expect(store1.resolveForSender(grant.grantId, sender)?.grantId).toBe(grant.grantId)

    // Simulate MV3 Service Worker idle shutdown & restart (brand-new store2 with empty memory Map!)
    const store2 = new VerifiedMediaGrantStore({
      storage: sessionStorage,
      nowMs: () => clock
    })
    // Memory-only sync check misses before hydration, async check hydrates from storage.session!
    const restored = await store2.resolveForSenderAsync(grant.grantId, sender)
    expect(restored?.grantId).toBe(grant.grantId)
    expect(restored?.allowedUrls.has("https://upos.bilivideo.com/v.m4s")).toBe(true)

    // End-to-end Port START_JOB + pipelined FETCH_RANGE on restarted SW succeeds cleanly!
    const mock = createMockPort()
    const store3 = new VerifiedMediaGrantStore({
      storage: sessionStorage,
      nowMs: () => clock
    })
    attachClipFetchPortHandler(mock.port, {
      hasClipPermissions: async () => true,
      resolveGrant: (gid) => store3.resolveForSenderAsync(gid, sender),
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {},
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {},
      fetchImpl: async () =>
        new Response(new Uint8Array(16), {
          status: 206,
          headers: { "Content-Range": "bytes 0-15/1000" }
        })
    })
    mock.sendFromClient({ type: "START_JOB", jobId: "job_restart", grantId: grant.grantId })
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job_restart",
      requestId: "r_after_restart",
      url: "https://upos.bilivideo.com/v.m4s",
      start: 0,
      end: 15
    })
    const restartRes = await mock.waitForTerminal("r_after_restart")
    expect(restartRes.type).toBe("DONE")

    // Wrong tab, wrong frame, wrong BV, wrong partNumber, or missing URL MUST fail closed
    expect(
      await store2.resolveForSenderAsync(grant.grantId, {
        tabId: 99,
        frameId: 0,
        url: sender.url
      })
    ).toBeNull()
    expect(
      await store2.resolveForSenderAsync(grant.grantId, {
        tabId: 7,
        frameId: 2,
        url: sender.url
      })
    ).toBeNull()
    expect(
      await store2.resolveForSenderAsync(grant.grantId, {
        tabId: 7,
        frameId: 0,
        url: "https://www.bilibili.com/video/BV9other99999"
      })
    ).toBeNull()
    expect(
      await store2.resolveForSenderAsync(grant.grantId, {
        tabId: 7,
        frameId: 0,
        url: "https://www.bilibili.com/video/BV1xx411c7mD?p=2"
      })
    ).toBeNull()
    expect(
      await store2.resolveForSenderAsync(grant.grantId, { tabId: 7, frameId: 0 })
    ).toBeNull()

    // Expired TTL after SW restart MUST NOT be restored
    clock += GRANT_TTL_MS + 1000
    const storeExpired = new VerifiedMediaGrantStore({
      storage: sessionStorage,
      nowMs: () => clock
    })
    expect(await storeExpired.resolveForSenderAsync(grant.grantId, sender)).toBeNull()
  })

  it("handles late SPA init, auto re-verifies 1x on GRANT_EXPIRED without degrading to WebM, and blocks WebM on mismatched video duration (Items 1 & 3)", async () => {
    const origWindow = globalThis.window
    const origDocument = globalThis.document
    try {
      Object.defineProperty(globalThis, "window", {
        value: {
          location: {
            href: "https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007",
            search: "?spm_id_from=333.1007"
          }
        },
        configurable: true
      })
      Object.defineProperty(globalThis, "document", {
        value: {
          title: "Test Public Video",
          querySelector: () => null,
          createElement: (tag: string) => createFakeDomNode(tag),
          createTextNode: (text: string) => ({ textContent: text })
        },
        configurable: true
      })

      const fakeVideo = {
        readyState: 4,
        duration: 180,
        currentTime: 30,
        videoWidth: 1920,
        videoHeight: 1080,
        currentSrc: "blob:https://www.bilibili.com/abc",
        isConnected: true
      } as unknown as HTMLVideoElement
      const fakeShadowRoot = createFakeDomNode("shadow-root") as unknown as ShadowRoot

      const makeGrant = (grantId: string) => ({
        ok: true as const,
        grantId,
        bvid: "BV1xx411c7mD",
        cid: 1001,
        authoritativeDurationSec: 180,
        isPublicUgc: true as const,
        hasDash: true,
        rawHadAudio: true,
        playInfo: {
          pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
          bvid: "BV1xx411c7mD",
          cid: 1001,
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

      let verifyCalls = 0
      const seenDashGrants: string[] = []
      const downloads: string[] = []
      const toasts: string[] = []

      const controller = new ClipBarController({
        getVideo: () => fakeVideo,
        getMediaSnapshot: () => ({
          videoEl: fakeVideo,
          videoSrc: fakeVideo.currentSrc,
          href: "https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007",
          videoKey: "/video/BV1xx411c7mD/",
          bvid: "BV1xx411c7mD",
          routeGeneration: 0
        }),
        getOverlayRoot: () => fakeShadowRoot,
        isDrmDetected: () => false,
        showToast: (m) => toasts.push(m),
        verifyPublicMedia: async () => {
          verifyCalls++
          return makeGrant(`gr_v${verifyCalls}`)
        },
        checkPermissions: async () => ({ granted: true }),
        clipDash: async (p) => {
          seenDashGrants.push(p.grantId)
          if (p.grantId === "gr_v1") {
            // Simulate storage.session cleared or TTL expired on first attempt
            throw new ClipPortError("grant expired", PORT_ERROR_GRANT_EXPIRED)
          }
          return {
            blob: new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp4" }),
            ext: "mp4",
            actualStartSec: p.startSec,
            actualEndSec: p.endSec,
            engine: "dash-remux"
          }
        },
        downloadClip: (_blob, filename) => downloads.push(filename)
      })

      // 1) Late init after SPA normalization immediately verifies & selects DASH
      controller.show()
      await new Promise((r) => setTimeout(r, 15))
      expect(verifyCalls).toBe(1)
      expect(controller.getPreferredEngine()).toBe("dash")
      expect(controller.getVerifiedGrant()?.grantId).toBe("gr_v1")

      // 2) Exporting after SW restart/TTL expiry triggers controlled 1x re-verify & succeeds in DASH (never degrades to WebM!)
      await controller.exportClip(false)
      expect(verifyCalls).toBe(2)
      expect(seenDashGrants).toEqual(["gr_v1", "gr_v2"])
      expect(controller.getPreferredEngine()).toBe("dash")
      expect(controller.getVerifiedGrant()?.grantId).toBe("gr_v2")
      expect(downloads.length).toBe(1)
      expect(downloads[0].endsWith(".mp4")).toBe(true)

      // 3) Pre-WebM media source verification blocks mismatched video duration (e.g. 15s ad/preview stub vs 180s authoritative UGC)
      let recorderCalled = false
      const mismatchedVideo = {
        ...fakeVideo,
        duration: 15,
        currentTime: 2
      } as unknown as HTMLVideoElement
      const mismatchToasts: string[] = []
      const webmController = new ClipBarController({
        getVideo: () => mismatchedVideo,
        getMediaSnapshot: () => ({
          videoEl: mismatchedVideo,
          videoSrc: "blob:https://www.bilibili.com/ad-stub",
          href: "https://www.bilibili.com/video/BV1xx411c7mD/",
          videoKey: "/video/BV1xx411c7mD/",
          bvid: "BV1xx411c7mD",
          routeGeneration: 0
        }),
        getOverlayRoot: () => fakeShadowRoot,
        isDrmDetected: () => false,
        showToast: (m) => mismatchToasts.push(m),
        verifyPublicMedia: async () => ({
          ok: true,
          grantId: "gr_durl_only",
          bvid: "BV1xx411c7mD",
          cid: 1001,
          authoritativeDurationSec: 180,
          isPublicUgc: true,
          hasDash: false,
          rawHadAudio: false,
          playInfo: null
        }),
        recordWebm: async () => {
          recorderCalled = true
          throw new Error("should never run")
        }
      })
      webmController.show()
      await new Promise((r) => setTimeout(r, 15))
      await webmController.exportClip(true)
      expect(recorderCalled).toBe(false)
      expect(
        mismatchToasts.some(
          (m) => m.includes("不一致") || m.toLowerCase().includes("does not match")
        )
      ).toBe(true)
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true })
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true })
    }
  })
})

describe("Background CDN range guard & grant-bound Port lifecycle (Blocking #1 + Item 3)", () => {
  it("validates sender identity, CDN URLs, range bounds, and strict Content-Range total/EOF rules", () => {
    expect(isAllowedCdnHttpsUrl("https://cn-sh.bilivideo.com/x.m4s")).toBe(true)
    expect(isAllowedCdnHttpsUrl("http://cn-sh.bilivideo.com/x.m4s")).toBe(false)
    expect(isAllowedCdnHttpsUrl("https://bilivideo.com.evil.org/x.m4s")).toBe(false)

    expect(
      isAuthorizedContentSender(
        { id: "ext123", url: "https://www.bilibili.com/video/BV1xx411c7mD" },
        "ext123"
      )
    ).toBe(true)
    expect(
      isAuthorizedContentSender(
        { id: "other", url: "https://www.bilibili.com/video/BV1xx411c7mD" },
        "ext123"
      )
    ).toBe(false)

    expect(validateRangeRequestParams(0, 1023).valid).toBe(true)
    expect(validateRangeRequestParams(1.5, 100).valid).toBe(false)
    expect(validateRangeRequestParams(0, MAX_SINGLE_RANGE_BYTES).valid).toBe(false)

    expect(validatePartialContentResponse(200, null, 0, 1023).valid).toBe(false)
    expect(validatePartialContentResponse(206, "bytes 0-1023/1023", 0, 1023).valid).toBe(false)
    expect(validatePartialContentResponse(206, "bytes 0-1023/1024", 0, 1023).valid).toBe(true)

    expect(
      validatePartialContentResponse(206, "bytes 0-999/1000", 0, 65535, {
        allowEofShortening: false
      }).valid
    ).toBe(false)
    expect(
      validatePartialContentResponse(206, "bytes 0-999/1000", 0, 65535, {
        allowEofShortening: true
      })
    ).toEqual({ valid: true, expectedLength: 1000 })
  })

  it("explicitly rejects Chrome opaqueredirect (status 0) without falsely aborting userSignal", async () => {
    const userCtrl = new AbortController()
    const opaqueRedirectFetch: typeof fetch = async () =>
      ({
        type: "opaqueredirect",
        status: 0,
        headers: new Headers(),
        body: null
      }) as unknown as Response

    await expect(
      fetchValidatedCdnRange(
        "https://upos.bilivideo.com/seg.m4s",
        0,
        15,
        userCtrl.signal,
        { fetchImpl: opaqueRedirectFetch }
      )
    ).rejects.toThrow(CdnGuardError)

    expect(userCtrl.signal.aborted).toBe(false)
  })

  it("rejects client-forged allowedUrls / missing grantId with structured GRANT_EXPIRED code and enforces Background grant binding, 206/overflow/opaqueredirect errors, and clean CANCEL", async () => {
    const validVideoUrl = "https://upos.bilivideo.com/video.m4s"
    const spoofedPaidUrl = "https://upos.bilivideo.com/spoofed-vip-bangumi.m4s"

    const grantStore = new VerifiedMediaGrantStore({ storage: null })
    const sender = {
      tabId: 12,
      frameId: 0,
      url: "https://www.bilibili.com/video/BV1xx411c7mD"
    }
    const issuedGrant = grantStore.issue({
      sender,
      bvid: "BV1xx411c7mD",
      cid: 1001,
      partNumber: 1,
      allowedUrls: [validVideoUrl]
    })

    const activeLeases = new Set<string>()
    const activeAborts = new Map<string, AbortController>()

    let mode: "ok200" | "bad206" | "overflow" | "opaque" | "hang" | "good" = "good"
    const mockFetch: typeof fetch = async (_url, init) => {
      if (mode === "ok200") {
        return new Response(new Uint8Array(16), { status: 200 })
      }
      if (mode === "bad206") {
        return new Response(new Uint8Array(16), {
          status: 206,
          headers: { "Content-Range": "bytes 10-25/1000" }
        })
      }
      if (mode === "overflow") {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(512))
            c.close()
          }
        })
        return new Response(stream, {
          status: 206,
          headers: { "Content-Range": "bytes 0-15/1000" }
        })
      }
      if (mode === "opaque") {
        return {
          type: "opaqueredirect",
          status: 0,
          headers: new Headers(),
          body: null
        } as unknown as Response
      }
      if (mode === "hang") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"))
          })
        })
      }
      return new Response(new Uint8Array(16), {
        status: 206,
        headers: { "Content-Range": "bytes 0-15/1000" }
      })
    }

    const mock = createMockPort()
    attachClipFetchPortHandler(mock.port, {
      hasClipPermissions: async () => true,
      resolveGrant: (grantId) => grantStore.resolveForSender(grantId, sender),
      acquireDnrLease: async (id) => {
        activeLeases.add(id)
      },
      releaseDnrLease: async (id) => {
        activeLeases.delete(id)
      },
      registerActiveAbort: (id, c) => activeAborts.set(id, c),
      unregisterActiveAbort: (id) => activeAborts.delete(id),
      fetchImpl: mockFetch
    })

    // 0a) Spoofed client-supplied allowedUrls without grantId -> rejected with code: GRANT_EXPIRED
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job_spoof",
      allowedUrls: [spoofedPaidUrl]
    })
    expect(
      mock.posted.some(
        (m) =>
          m.type === "ERROR" &&
          m.code === PORT_ERROR_GRANT_EXPIRED &&
          String(m.error).includes("grantId")
      )
    ).toBe(true)

    // 0b) Forged / unknown grantId -> rejected with code: GRANT_EXPIRED
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job_forged",
      grantId: "gr_forged_by_main_world",
      allowedUrls: [spoofedPaidUrl]
    })
    expect(
      mock.posted.some(
        (m) =>
          m.type === "ERROR" &&
          m.code === PORT_ERROR_GRANT_EXPIRED &&
          String(m.error).includes("核验凭证无效")
      )
    ).toBe(true)

    // 0c) Start job with valid Background-issued grantId (client-supplied allowedUrls ignored!)
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job1",
      grantId: issuedGrant.grantId,
      allowedUrls: [spoofedPaidUrl]
    })

    // Duplicate START_JOB rejected
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job2",
      grantId: issuedGrant.grantId
    })
    expect(mock.posted.some((m) => m.type === "ERROR" && String(m.error).includes("重复启动"))).toBe(
      true
    )

    // Spoofed/unbound CDN URL rejected even though it is on bilivideo.com!
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job1",
      requestId: "r_unbound",
      url: spoofedPaidUrl,
      start: 0,
      end: 15
    })
    const unboundRes = await mock.waitForTerminal("r_unbound")
    expect(unboundRes.type).toBe("ERROR")
    expect(String(unboundRes.error)).toContain("白名单")

    // 1) 200 OK -> ERROR
    mode = "ok200"
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job1",
      requestId: "r_200",
      url: validVideoUrl,
      start: 0,
      end: 15
    })
    const res200 = await mock.waitForTerminal("r_200")
    expect(res200.type).toBe("ERROR")
    expect(String(res200.error)).toContain("206")
    expect(activeLeases.size).toBe(0)

    // 2) Mismatched 206 Content-Range -> ERROR
    mode = "bad206"
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job1",
      requestId: "r_bad206",
      url: validVideoUrl,
      start: 0,
      end: 15
    })
    const resBad206 = await mock.waitForTerminal("r_bad206")
    expect(resBad206.type).toBe("ERROR")
    expect(activeLeases.size).toBe(0)

    // 3) Stream byte overflow -> ERROR
    mode = "overflow"
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job1",
      requestId: "r_overflow",
      url: validVideoUrl,
      start: 0,
      end: 15
    })
    const resOverflow = await mock.waitForTerminal("r_overflow")
    expect(resOverflow.type).toBe("ERROR")
    expect(String(resOverflow.error)).toContain("上限")
    expect(activeLeases.size).toBe(0)

    // 4) Chrome opaqueredirect -> ERROR
    mode = "opaque"
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job1",
      requestId: "r_opaque",
      url: validVideoUrl,
      start: 0,
      end: 15
    })
    const resOpaque = await mock.waitForTerminal("r_opaque")
    expect(resOpaque.type).toBe("ERROR")
    expect(String(resOpaque.error)).toContain("重定向")
    expect(activeLeases.size).toBe(0)

    // 5) Genuine user CANCEL + duplicate active requestId rejection
    mode = "hang"
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job1",
      requestId: "r_hang",
      url: validVideoUrl,
      start: 0,
      end: 15
    })
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job1",
      requestId: "r_hang",
      url: validVideoUrl,
      start: 0,
      end: 15
    })
    const dupErr = mock.posted.find(
      (m) => m.requestId === "r_hang" && m.type === "ERROR" && String(m.error).includes("重复")
    )
    expect(dupErr).toBeDefined()

    const beforeCancelCount = mock.posted.length
    mock.sendFromClient({ type: "CANCEL", requestId: "r_hang" })
    await new Promise((r) => setTimeout(r, 25))
    expect(mock.posted.length).toBe(beforeCancelCount)
    expect(activeLeases.size).toBe(0)
    expect(activeAborts.size).toBe(0)
  })
})

describe("Round 8 security & lifecycle regressions (T1, T2, T3, U8)", () => {
  it("T1: blocks untrusted synthetic clicks on ToastOptions.actions while permitting trusted user clicks", () => {
    const origWindow = globalThis.window
    const origDocument = globalThis.document
    try {
      const clickListeners = new Map<unknown, Array<(e: { isTrusted: boolean; stopPropagation: () => void }) => void>>()
      const makeInteractiveNode = (tag = "div") => {
        const n = createFakeDomNode(tag)
        n.addEventListener = (type: string, cb: (e: { isTrusted: boolean; stopPropagation: () => void }) => void) => {
          if (type === "click") {
            const list = clickListeners.get(n) ?? []
            list.push(cb)
            clickListeners.set(n, list)
          }
        }
        n.attachShadow = () => {
          const sr = makeInteractiveNode("shadow-root")
          return sr
        }
        return n
      }

      const body = makeInteractiveNode("body")
      Object.defineProperty(globalThis, "window", {
        value: {
          location: { href: "https://www.bilibili.com/video/BV1xx411c7mD/", search: "" },
          getComputedStyle: () => ({ position: "relative" }),
          requestAnimationFrame: (fn: () => void) => {
            fn()
            return 1
          },
          setTimeout: globalThis.setTimeout.bind(globalThis),
          clearTimeout: globalThis.clearTimeout.bind(globalThis)
        },
        configurable: true
      })
      Object.defineProperty(globalThis, "document", {
        value: {
          body,
          fullscreenElement: null,
          querySelector: () => null,
          createElement: (tag: string) => makeInteractiveNode(tag)
        },
        configurable: true
      })

      const player = new BiliShotPlayerController()
      let actionCalls = 0
      player.showToast("Copy failed", "error", {
        persistent: true,
        actions: [{ label: "Retry", primary: true, onClick: () => actionCalls++ }]
      })

      // Find the action button (.bs-toast-btn) among registered click listeners
      const actionEntry = Array.from(clickListeners.entries()).find(
        ([node]) => String((node as { className?: string }).className).includes("bs-toast-btn")
      )
      expect(actionEntry).toBeDefined()
      const [, listeners] = actionEntry!

      // Untrusted synthetic click MUST be ignored
      for (const cb of listeners) {
        cb({ isTrusted: false, stopPropagation: () => {} })
      }
      expect(actionCalls).toBe(0)

      // Trusted user click MUST fire action
      for (const cb of listeners) {
        cb({ isTrusted: true, stopPropagation: () => {} })
      }
      expect(actionCalls).toBe(1)
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true })
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true })
    }
  })

  it("T2: same-<video> src swap or route invalidation during preview MUST NOT write old time/rate/muted/paused back to reused <video>", () => {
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

      const reusedVideo = {
        readyState: 4,
        duration: 180,
        currentTime: 50,
        paused: true,
        muted: true,
        playbackRate: 1.75,
        videoWidth: 1920,
        videoHeight: 1080,
        currentSrc: "blob:https://www.bilibili.com/video-A",
        isConnected: true,
        addEventListener() {},
        removeEventListener() {},
        play: async () => {
          reusedVideo.paused = false
        },
        pause: () => {
          reusedVideo.paused = true
        }
      }

      let currentBvid = "BV1xx411c7mD"
      let routeGen = 0
      const shadowRoot = createFakeDomNode("shadow-root") as unknown as ShadowRoot

      const ctrl = new ClipBarController({
        getVideo: () => reusedVideo as unknown as HTMLVideoElement,
        getMediaSnapshot: () => ({
          videoEl: reusedVideo as unknown as HTMLVideoElement,
          videoSrc: reusedVideo.currentSrc,
          href: `https://www.bilibili.com/video/${currentBvid}/`,
          videoKey: `/video/${currentBvid}/`,
          bvid: currentBvid,
          routeGeneration: routeGen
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

      ctrl.show()
      ctrl.togglePreview()
      expect(reusedVideo.currentTime).toBe(35)

      // Simulate Bilibili reusing the EXACT SAME <video> element for Video B!
      reusedVideo.currentSrc = "blob:https://www.bilibili.com/video-B"
      reusedVideo.currentTime = 12
      reusedVideo.paused = false
      reusedVideo.muted = false
      reusedVideo.playbackRate = 1.0
      currentBvid = "BV2yyyyyyyyy"
      routeGen = 1

      // Even if close() or stopPreview(true) or onVideoRouteChanged() runs, Video B's state MUST NOT be clobbered!
      ctrl.onVideoRouteChanged()
      expect(reusedVideo.currentTime).toBe(12)
      expect(reusedVideo.paused).toBe(false)
      expect(reusedVideo.muted).toBe(false)
      expect(reusedVideo.playbackRate).toBe(1.0)
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true })
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true })
    }
  })

  it("T3: isolates preferRecorder exclusively to originatorWaiterId across concurrent tabs and clears ownership on originator cancel", () => {
    // Case A: Tab A (originator) + Tab B (concurrent waiter) settle with preferRecorder=true
    const resultsA: Array<{ granted: boolean; preferRecorder?: boolean }> = []
    const resultsB: Array<{ granted: boolean; preferRecorder?: boolean }> = []
    const flight1: WaiterFlightState = {
      originatorWaiterId: "tabA",
      waiters: new Map([
        ["tabA", (res) => resultsA.push(res)],
        ["tabB", (res) => resultsB.push(res)]
      ])
    }
    expect(resolvePerWaiterFlightResult("tabA", "tabA", { granted: false, preferRecorder: true })).toEqual({
      granted: false,
      preferRecorder: true
    })
    expect(resolvePerWaiterFlightResult("tabB", "tabA", { granted: false, preferRecorder: true })).toEqual({
      granted: false,
      preferRecorder: false
    })
    settleWaiterFlight(flight1, { granted: false, preferRecorder: true })
    expect(resultsA).toEqual([{ granted: false, preferRecorder: true }])
    expect(resultsB).toEqual([{ granted: false, preferRecorder: false }])

    // Case B: Tab A cancels before popup settles -> Tab B MUST NOT inherit originator or preferRecorder!
    const resCancelA: Array<{ granted: boolean; preferRecorder?: boolean }> = []
    const resCancelB: Array<{ granted: boolean; preferRecorder?: boolean }> = []
    const flight2: WaiterFlightState = {
      originatorWaiterId: "tabA",
      waiters: new Map([
        ["tabA", (res) => resCancelA.push(res)],
        ["tabB", (res) => resCancelB.push(res)]
      ])
    }
    const cancelled = cancelWaiterInFlight(flight2, "tabA")
    expect(cancelled).toBe(true)
    expect(flight2.waiters.size).toBe(1)
    expect(flight2.originatorWaiterId).toBeNull()
    expect(resCancelA[0]).toMatchObject({ granted: false, preferRecorder: false })

    settleWaiterFlight(flight2, { granted: false, preferRecorder: true })
    expect(resCancelB).toEqual([{ granted: false, preferRecorder: false }])
  })

  it("U8: HTTP 503 verification failure returns NETWORK_ERROR and maps cleanly to English retry copy with zero Chinese", async () => {
    const http503 = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) {
          return new Response(
            JSON.stringify({ code: 0, data: { bvid: "BV1xx411c7mD", cid: 123, duration: 120 } }),
            { status: 200 }
          )
        }
        return new Response("Service Unavailable", { status: 503 })
      }
    })
    expect(http503.ok).toBe(false)
    if (!http503.ok) {
      expect(http503.reasonCode).toBe("NETWORK_ERROR")
      const friendlyEn = toFriendlyClipError(http503.reason, "en", http503.reasonCode)
      expect(/[\u4e00-\u9fff]/.test(friendlyEn.summary)).toBe(false)
      expect(friendlyEn.summary.toLowerCase()).toContain("try again")
      expect(friendlyEn.summary.toLowerCase()).not.toContain("cannot be clipped")
    }
  })
})
