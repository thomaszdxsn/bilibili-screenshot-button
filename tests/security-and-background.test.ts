import { describe, expect, it } from "vitest"
import {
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

describe("P0-1 bridge protocol schema & trust boundary", () => {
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
    // Spoofed attacker domain containing `/x/player/playurl` MUST be rejected
    expect(
      isTrustedPublicPlayurlApi(
        "https://evil.example/x/player/wbi/playurl?bvid=BV1xx411c7mD",
        "https://www.bilibili.com/video/BV1xx411c7mD"
      )
    ).toBe(false)
    // Bangumi PGC endpoint MUST NOT match public UGC playurl
    expect(
      isTrustedPublicPlayurlApi(
        "https://api.bilibili.com/pgc/player/web/v2/playurl",
        "https://www.bilibili.com/bangumi/play/ep123"
      )
    ).toBe(false)
  })

  it("validates bridge messages strictly on origin, CDN allowlist, and bounded schema", () => {
    const validMsg = {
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
              // Malicious non-CDN track with XSS attempt in codecs/url -> stripped!
              id: 80,
              baseUrl: "https://attacker.evil/steal.m4s",
              codecs: "<img src=x onerror=alert(1)>",
              mimeType: "video/mp4",
              width: 999999,
              height: 999999
            }
          ],
          audio: []
        }
      }
    }

    // Wrong origin rejected
    expect(
      validateBridgeMessage(validMsg, "https://evil.example", "https://www.bilibili.com")
    ).toBeNull()

    // Valid origin keeps only allowlisted CDN track and strips malicious track
    const validated = validateBridgeMessage(
      validMsg,
      "https://www.bilibili.com",
      "https://www.bilibili.com"
    )
    expect(validated?.type).toBe("PLAYINFO")
    if (validated?.type === "PLAYINFO") {
      expect(validated.payload.dash?.video.length).toBe(1)
      expect(validated.payload.dash?.video[0].baseUrl).toBe(
        "https://upos-sz-mirror.bilivideo.com/v.m4s"
      )
    }

    // Malicious payload with only non-allowlisted URLs returns null
    const badOnly = {
      ...validMsg,
      payload: {
        ...validMsg.payload,
        dash: {
          durationSec: 10,
          video: [
            {
              id: 80,
              baseUrl: "https://evil.com/fake.m4s",
              codecs: "avc1",
              mimeType: "video/mp4"
            }
          ],
          audio: []
        }
      }
    }
    expect(
      validateBridgeMessage(badOnly, "https://www.bilibili.com", "https://www.bilibili.com")
    ).toBeNull()
  })
})

describe("P0-2 background CDN range guard, redirect defense & bounded stream", () => {
  it("validates sender identity and CDN URLs", () => {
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
        { id: "other-ext", url: "https://www.bilibili.com/video/BV1xx411c7mD" },
        "ext123"
      )
    ).toBe(false)
    expect(
      isAuthorizedContentSender(
        { id: "ext123", url: "https://evil.example/video/BV1xx411c7mD" },
        "ext123"
      )
    ).toBe(false)
  })

  it("rejects unsafe integers, inverted ranges, and oversized chunks", () => {
    expect(validateRangeRequestParams(0, 1023).valid).toBe(true)
    expect(validateRangeRequestParams(1.5, 100).valid).toBe(false)
    expect(validateRangeRequestParams(-1, 100).valid).toBe(false)
    expect(validateRangeRequestParams(200, 100).valid).toBe(false)
    expect(validateRangeRequestParams(0, MAX_SINGLE_RANGE_BYTES).valid).toBe(false)
  })

  it("enforces strict HTTP 206 Partial Content and exact Content-Range", () => {
    // 200 OK full file MUST be rejected!
    expect(validatePartialContentResponse(200, null, 0, 1023).valid).toBe(false)
    // 206 without Content-Range MUST be rejected!
    expect(validatePartialContentResponse(206, null, 0, 1023).valid).toBe(false)
    // Exact match passes
    expect(validatePartialContentResponse(206, "bytes 0-1023/50000", 0, 1023)).toEqual({
      valid: true,
      expectedLength: 1024
    })
    // EOF clamped end passes
    expect(validatePartialContentResponse(206, "bytes 49000-49999/50000", 49000, 50999)).toEqual({
      valid: true,
      expectedLength: 1000
    })
    // Start mismatch or end overshoot rejected
    expect(validatePartialContentResponse(206, "bytes 10-1023/50000", 0, 1023).valid).toBe(false)
    expect(validatePartialContentResponse(206, "bytes 0-2047/50000", 0, 1023).valid).toBe(false)
  })

  it("blocks redirect to non-allowlisted host and aborts over-limit response streams", async () => {
    const ctrl1 = new AbortController()
    const evilRedirectFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://attacker.evil/payload" }
      })

    await expect(
      fetchValidatedCdnRange(
        "https://upos.bilivideo.com/seg.m4s",
        0,
        15,
        ctrl1,
        evilRedirectFetch
      )
    ).rejects.toThrow("非白名单域名")

    // Allows manual redirect to another allowlisted CDN node
    let hops = 0
    const ctrl2 = new AbortController()
    const goodRedirectFetch: typeof fetch = async (url) => {
      hops++
      if (hops === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://mcdn.bilivideo.cn/edge.m4s" }
        })
      }
      expect(String(url)).toBe("https://mcdn.bilivideo.cn/edge.m4s")
      return new Response(new Uint8Array(16), {
        status: 206,
        headers: { "Content-Range": "bytes 0-15/1000" }
      })
    }
    const okData = await fetchValidatedCdnRange(
      "https://upos.bilivideo.com/seg.m4s",
      0,
      15,
      ctrl2,
      goodRedirectFetch
    )
    expect(okData.byteLength).toBe(16)

    // Over-limit stream (server claims bytes 0-15/1000 but streams 1024 bytes) -> aborted immediately!
    const ctrl3 = new AbortController()
    const lyingStreamFetch: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(512))
          controller.enqueue(new Uint8Array(512))
          controller.close()
        }
      })
      return new Response(stream, {
        status: 206,
        headers: { "Content-Range": "bytes 0-15/1000" }
      })
    }
    await expect(
      fetchValidatedCdnRange(
        "https://upos.bilivideo.com/seg.m4s",
        0,
        15,
        ctrl3,
        lyingStreamFetch
      )
    ).rejects.toThrow("超出安全字节上限")
    expect(ctrl3.signal.aborted).toBe(true)
  })
})
