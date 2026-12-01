import { describe, expect, it } from "vitest"
import {
  attachClipFetchPortHandler,
  type MinimalPort
} from "../src/background/clip-port-handler"
import {
  CdnGuardError,
  fetchValidatedCdnRange,
  isAuthorizedContentSender,
  MAX_SINGLE_RANGE_BYTES,
  validatePartialContentResponse,
  validateRangeRequestParams
} from "../src/background/range-guard"
import {
  BRIDGE_SOURCE,
  isAllowedCdnHttpsUrl,
  isTrustedPublicPlayurlApi,
  validateBridgeMessage
} from "../src/core/clipper/bridge-protocol"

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

describe("P0-1 & P1-5 bridge protocol schema, trust boundary & rawHadAudio", () => {
  it("accepts only exact https://api.bilibili.com public playurl endpoints", () => {
    expect(
      isTrustedPublicPlayurlApi(
        "https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1xx411c7mD&cid=123",
        "https://www.bilibili.com/video/BV1xx411c7mD"
      )
    ).toBe(true)
    expect(
      isTrustedPublicPlayurlApi(
        "//api.bilibili.com/x/player/playurl?cid=123",
        "https://www.bilibili.com/video/BV1xx411c7mD"
      )
    ).toBe(true)
    expect(
      isTrustedPublicPlayurlApi(
        "https://evil.example/x/player/wbi/playurl?bvid=BV1xx411c7mD",
        "https://www.bilibili.com/video/BV1xx411c7mD"
      )
    ).toBe(false)
    expect(
      isTrustedPublicPlayurlApi(
        "https://api.bilibili.com/pgc/player/web/v2/playurl",
        "https://www.bilibili.com/bangumi/play/ep123"
      )
    ).toBe(false)
  })

  it("validates origin, CDN allowlist, bounded schema, and preserves rawHadAudio when audio tracks are filtered", () => {
    const msg = {
      source: BRIDGE_SOURCE,
      type: "PLAYINFO",
      payload: {
        pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        bvid: "BV1xx411c7mD",
        cid: 123456,
        routeGeneration: 1,
        durationSec: 120,
        isDrm: false,
        capturedAt: Date.now(),
        dash: {
          durationSec: 120,
          rawHadAudio: true,
          video: [
            {
              id: 80,
              baseUrl: "https://upos-sz-mirror.bilivideo.com/v.m4s",
              codecs: "avc1.640032",
              mimeType: "video/mp4",
              width: 1920,
              height: 1080,
              initializationRange: "0-976",
              indexRange: "977-1500"
            },
            {
              id: 80,
              baseUrl: "https://attacker.evil/steal.m4s",
              codecs: "<img src=x onerror=alert(1)>",
              mimeType: "video/mp4",
              width: 999999,
              height: 999999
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
    }

    expect(
      validateBridgeMessage(msg, "https://evil.example", "https://www.bilibili.com")
    ).toBeNull()

    const validated = validateBridgeMessage(
      msg,
      "https://www.bilibili.com",
      "https://www.bilibili.com"
    )
    expect(validated?.type).toBe("PLAYINFO")
    if (validated?.type === "PLAYINFO") {
      expect(validated.payload.dash?.video.length).toBe(1)
      expect(validated.payload.dash?.audio.length).toBe(0)
      // P1-5: rawHadAudio stays true even though invalid audio track was filtered!
      expect(validated.payload.dash?.rawHadAudio).toBe(true)
    }
  })
})

describe("P0-1, P0-2 & P1-1 background CDN range guard & real Port lifecycle", () => {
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

    // P1-1: Normal exact range rejects EOF shortening; probe (allowEofShortening=true) permits exact EOF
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

    // Critical P0-1 invariant: guard abort MUST NOT set userCtrl.signal.aborted!
    expect(userCtrl.signal.aborted).toBe(false)
  })

  it("delivers ERROR terminal messages on Port for 200 OK, bad 206, byte overflow, and opaqueredirect; suppresses ERROR only on user CANCEL (P0-1, P0-2, P1-1)", async () => {
    const validVideoUrl = "https://upos.bilivideo.com/video.m4s"
    const unboundUrl = "https://upos.bilivideo.com/other-video.m4s"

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

    // Start job bound strictly to `validVideoUrl`
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job1",
      allowedUrls: [validVideoUrl]
    })

    // Duplicate START_JOB rejected (cannot reset budget)
    mock.sendFromClient({
      type: "START_JOB",
      jobId: "job2",
      allowedUrls: [validVideoUrl]
    })
    expect(mock.posted.some((m) => m.type === "ERROR" && String(m.error).includes("重复启动"))).toBe(
      true
    )

    // Unbound URL rejected even though it is on bilivideo.com (P0-2)
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "job1",
      requestId: "r_unbound",
      url: unboundUrl,
      start: 0,
      end: 15
    })
    const unboundRes = await mock.waitForTerminal("r_unbound")
    expect(unboundRes.type).toBe("ERROR")
    expect(String(unboundRes.error)).toContain("未绑定")

    // 1) 200 OK -> MUST receive ERROR (never hang!)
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
    // Duplicate active requestId MUST be rejected without overwriting active controller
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
