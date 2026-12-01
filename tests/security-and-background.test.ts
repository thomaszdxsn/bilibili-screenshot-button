import { describe, expect, it } from "vitest"
import {
  attachClipFetchPortHandler,
  type MinimalPort
} from "../src/background/clip-port-handler"
import {
  parsePublicUgcPageIdentity,
  VerifiedMediaGrantStore,
  verifyPublicMediaFromBilibiliApi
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

function createFakeDomNode(tag = "div") {
  const node: Record<string, unknown> = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    value: "",
    type: "",
    title: "",
    disabled: false,
    isConnected: true,
    style: {},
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
    addEventListener() {},
    remove() {
      this.isConnected = false
    }
  }
  return node
}

describe("Background independent public UGC verification & capability grants (Blocking #1 + #3)", () => {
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
      expect(res.bvid).toBe("BV1xx411c7mD")
      expect(res.cid).toBe(2002)
      expect(res.partNumber).toBe(2)
      expect(res.authoritativeDurationSec).toBe(240)
      expect(res.hasDash).toBe(true)
      expect(res.rawHadAudio).toBe(true)
      expect(res.allowedUrls).toEqual([
        "https://upos-sz-mirror.bilivideo.com/v1080.m4s",
        "https://upos-sz-mirror.bilivideo.com/a192.m4s"
      ])
      expect(res.playInfo?.dash?.video.length).toBe(1)
      expect(res.playInfo?.dash?.audio.length).toBe(1)
    }
  })

  it("fails closed on bangumi/cheese redirect_url, paid/ugc_pay/upower_exclusive, is_preview/DRM, and API network errors", async () => {
    // 1) redirect_url to bangumi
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
    if (!redirectRes.ok) expect(redirectRes.isComplianceBlock).toBe(true)

    // 2) paid UGC (ugc_pay / is_upower_exclusive)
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

    // 3) playurl returns is_preview or DRM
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

    // 4) API failure fails closed (never falls back to client/page trust)
    const netErrRes = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async () => {
        throw new Error("Network offline")
      }
    })
    expect(netErrRes.ok).toBe(false)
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

  it("binds VerifiedMediaGrantStore strictly to (tabId, frameId, bvid, partNumber)", () => {
    expect(parsePublicUgcPageIdentity("https://www.bilibili.com/video/BV1xx411c7mD?p=3")).toEqual({
      bvid: "BV1xx411c7mD",
      partNumber: 3
    })
    expect(
      parsePublicUgcPageIdentity("https://www.bilibili.com/list/watchlater?bvid=BV1xx411c7mD")
    ).toEqual({ bvid: "BV1xx411c7mD", partNumber: 1 })
    expect(parsePublicUgcPageIdentity("https://www.bilibili.com/bangumi/play/ep123")).toBeNull()

    const store = new VerifiedMediaGrantStore()
    const grant = store.issue({
      sender: { tabId: 7, frameId: 0, url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1" },
      bvid: "BV1xx411c7mD",
      cid: 1001,
      partNumber: 1,
      allowedUrls: ["https://upos.bilivideo.com/v.m4s"]
    })

    // Exact match passes
    expect(
      store.resolveForSender(grant.grantId, {
        tabId: 7,
        frameId: 0,
        url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1"
      })?.grantId
    ).toBe(grant.grantId)

    // Wrong tab, wrong frame, wrong BV, wrong partNumber, or missing URL MUST fail closed
    expect(
      store.resolveForSender(grant.grantId, {
        tabId: 99,
        frameId: 0,
        url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1"
      })
    ).toBeNull()
    expect(
      store.resolveForSender(grant.grantId, {
        tabId: 7,
        frameId: 2,
        url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1"
      })
    ).toBeNull()
    expect(
      store.resolveForSender(grant.grantId, {
        tabId: 7,
        frameId: 0,
        url: "https://www.bilibili.com/video/BV9other99999"
      })
    ).toBeNull()
    expect(
      store.resolveForSender(grant.grantId, {
        tabId: 7,
        frameId: 0,
        url: "https://www.bilibili.com/video/BV1xx411c7mD?p=2"
      })
    ).toBeNull()
    expect(store.resolveForSender(grant.grantId, { tabId: 7, frameId: 0 })).toBeNull()
  })

  it("handles late initialization after SPA route normalization without missing DASH mode (Blocking #3)", async () => {
    const origWindow = globalThis.window
    const origDocument = globalThis.document
    try {
      Object.defineProperty(globalThis, "window", {
        value: {
          location: {
            href: "https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007"
          }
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

      const fakeVideo = {
        readyState: 4,
        duration: 180,
        currentTime: 30,
        videoWidth: 1920,
        videoHeight: 1080
      } as unknown as HTMLVideoElement
      const fakeShadowRoot = createFakeDomNode("shadow-root") as unknown as ShadowRoot

      let verifyCalled = 0
      const controller = new ClipBarController({
        getVideo: () => fakeVideo,
        getMediaSnapshot: () => ({
          videoEl: fakeVideo,
          href: "https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007",
          videoKey: "BV1xx411c7mD::p=1",
          bvid: "BV1xx411c7mD",
          routeGeneration: 0
        }),
        getOverlayRoot: () => fakeShadowRoot,
        isDrmDetected: () => false,
        showToast: () => {},
        verifyPublicMedia: async (w, h) => {
          verifyCalled++
          expect(w).toBe(1920)
          expect(h).toBe(1080)
          return {
            ok: true,
            grantId: "gr_late_init_test",
            bvid: "BV1xx411c7mD",
            cid: 1001,
            authoritativeDurationSec: 180,
            isPublicUgc: true,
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
          }
        }
      })

      // Opening clip bar after page has already finished initial SPA normalization
      // immediately triggers on-demand Background verification and enters DASH MP4 main engine!
      controller.show()
      await new Promise((r) => setTimeout(r, 15))

      expect(verifyCalled).toBe(1)
      expect(controller.isOpen()).toBe(true)
      expect(controller.getPreferredEngine()).toBe("dash")
      expect(controller.getVerifiedGrant()?.grantId).toBe("gr_late_init_test")
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true })
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true })
    }
  })
})

describe("Background CDN range guard & grant-bound Port lifecycle (Blocking #1 + P0/P1)", () => {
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

    // Strict 206 & total > respEnd checks
    expect(validatePartialContentResponse(200, null, 0, 1023).valid).toBe(false)
    expect(validatePartialContentResponse(206, "bytes 0-1023/1023", 0, 1023).valid).toBe(false)
    expect(validatePartialContentResponse(206, "bytes 0-1023/1024", 0, 1023).valid).toBe(true)

    // Normal exact range rejects EOF shortening; probe (allowEofShortening=true) permits exact EOF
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

  it("rejects client-forged allowedUrls / missing grantId and enforces Background grant binding, 206/overflow/opaqueredirect errors, and clean CANCEL", async () => {
    const validVideoUrl = "https://upos.bilivideo.com/video.m4s"
    const spoofedPaidUrl = "https://upos.bilivideo.com/spoofed-vip-bangumi.m4s"

    const grantStore = new VerifiedMediaGrantStore()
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

    // 0a) Spoofed client-supplied allowedUrls without grantId MUST be rejected!
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job_spoof",
      allowedUrls: [spoofedPaidUrl]
    })
    expect(
      mock.posted.some((m) => m.type === "ERROR" && String(m.error).includes("grantId"))
    ).toBe(true)

    // 0b) Forged / unknown grantId MUST be rejected!
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job_forged",
      grantId: "gr_forged_by_main_world",
      allowedUrls: [spoofedPaidUrl]
    })
    expect(
      mock.posted.some((m) => m.type === "ERROR" && String(m.error).includes("核验凭证无效"))
    ).toBe(true)

    // 0c) Start job with valid Background-issued grantId (even if client tries to sneak allowedUrls, Background ignores it!)
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job1",
      grantId: issuedGrant.grantId,
      allowedUrls: [spoofedPaidUrl]
    })

    // Duplicate START_JOB rejected (cannot reset budget)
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

    // 1) 200 OK -> MUST receive ERROR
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

    // 2) Mismatched 206 Content-Range -> MUST receive ERROR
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

    // 3) Stream byte overflow -> MUST receive ERROR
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

    // 4) Chrome opaqueredirect -> MUST receive ERROR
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
