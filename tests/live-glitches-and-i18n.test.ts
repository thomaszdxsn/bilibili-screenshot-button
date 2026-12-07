import { execFileSync, spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { describe, expect, it } from "vitest"
import { attachClipFetchPortHandler, type MinimalPort } from "../src/background/clip-port-handler"
import {
  rankAllowedCdnUrl,
  verifyPublicMediaFromBilibiliApi
} from "../src/background/public-media-verifier"
import { fetchValidatedCdnRange, CdnGuardError } from "../src/background/range-guard"
import { ClipPortError } from "../src/core/clipper/dash-clipper"
import {
  formatDashQualityLabel,
  groupBestDashVideoQualities,
  selectBestDashStreams
} from "../src/core/clipper/sidx-parser"
import type { CapturedPlayInfo } from "../src/core/clipper/types"
import {
  getUiLocale,
  resolveUiLocale,
  setLanguageMode,
  setLocaleOverride,
  toFriendlyClipError
} from "../src/shared/i18n"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter((p): p is string => Boolean(p))
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  for (const cmd of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      const resolved = execFileSync("which", [cmd], { encoding: "utf8" }).trim()
      if (resolved && existsSync(resolved)) return resolved
    } catch {
      // ignore
    }
  }
  return null
}

function createMockPort() {
  const posted: Array<Record<string, unknown>> = []
  const msgListeners: Array<(msg: unknown) => void> = []
  const discListeners: Array<() => void> = []
  const port: MinimalPort = {
    postMessage(msg) {
      posted.push(msg as Record<string, unknown>)
    },
    disconnect() {
      for (const cb of discListeners) cb()
    },
    onMessage: { addListener: (cb) => msgListeners.push(cb) },
    onDisconnect: { addListener: (cb) => discListeners.push(cb) }
  }
  return {
    port,
    posted,
    sendFromClient(msg: unknown) {
      for (const cb of msgListeners) cb(msg)
    },
    async waitForTerminal(requestId: string): Promise<Record<string, unknown>> {
      for (let i = 0; i < 120; i++) {
        const hit = posted.find(
          (m) => m.requestId === requestId && (m.type === "DONE" || m.type === "ERROR")
        )
        if (hit) return hit
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error(`Timed out waiting for terminal message for ${requestId}`)
    }
  }
}

async function waitForPageReady(
  evalInPage: <R>(expr: string) => Promise<R>,
  readyExpr = "true",
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastErr = ""
  while (Date.now() < deadline) {
    try {
      const ready = await evalInPage<boolean>(
        `(() => window.location.href !== "about:blank" && document.readyState === "complete" && Boolean(${readyExpr}))()`
      )
      if (ready) return
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(
    `Timed out waiting for page ready (${readyExpr})${lastErr ? `: ${lastErr}` : ""}`
  )
}

async function runChromeHarness<T>(
  chromePath: string,
  url: string,
  fn: (
    evalInPage: <R>(expr: string) => Promise<R>,
    sendCdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  ) => Promise<T>,
  extraArgs: string[] = [],
  readyExpr = "true"
): Promise<T> {
  const userData = mkdtempSync(join(tmpdir(), "bilishot-live-glitch-e2e-"))
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--window-size=1280,860",
      "--remote-debugging-pipe",
      `--user-data-dir=${userData}`,
      ...extraArgs,
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] }
  )
  const pipeWrite = proc.stdio[3] as NodeJS.WritableStream | null
  const pipeRead = proc.stdio[4] as NodeJS.ReadableStream | null
  if (!pipeWrite || !pipeRead) {
    proc.kill("SIGKILL")
    rmSync(userData, { recursive: true, force: true })
    throw new Error("Failed to open Chrome debugging pipe")
  }
  let stderrBuf = ""
  proc.stderr?.on("data", (d) => {
    stderrBuf += d.toString()
  })

  try {
    let nextId = 1
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
    let rawBuf: Buffer = Buffer.alloc(0)
    pipeRead.on("data", (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk])
      let nulIdx: number
      while ((nulIdx = rawBuf.indexOf(0)) !== -1) {
        const text = rawBuf.subarray(0, nulIdx).toString("utf8")
        rawBuf = rawBuf.subarray(nulIdx + 1)
        const msg = JSON.parse(text) as { id?: number; result?: unknown; error?: { message?: string } }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!
          pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
          else p.resolve(msg.result)
        }
      }
    })

    const sendCdp = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
      new Promise<Record<string, unknown>>((resolveP, reject) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP timeout: ${method} (${stderrBuf})`))
        }, 25_000)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolveP(v as Record<string, unknown>)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          }
        })
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
        pipeWrite.write(`${JSON.stringify(payload)}\0`)
      })

    const targets = (await sendCdp("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string }>
    }
    const pageTarget = targets.targetInfos.find((t) => t.type === "page")
    if (!pageTarget) throw new Error("No page target found")
    const attached = (await sendCdp("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true
    })) as { sessionId: string }
    const sid = attached.sessionId

    const evalInPage = async <R,>(expression: string): Promise<R> => {
      const res = (await sendCdp(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sid
      )) as { result?: { value?: R }; exceptionDetails?: { text?: string; exception?: { description?: string } } }
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error"
        )
      }
      return res.result?.value as R
    }

    await sendCdp("Page.enable", {}, sid)
    await sendCdp("Runtime.enable", {}, sid)
    await sendCdp("Page.navigate", { url }, sid)
    await waitForPageReady(evalInPage, readyExpr)

    return await fn(evalInPage, (m, p) => sendCdp(m, p, sid))
  } finally {
    proc.kill("SIGKILL")
    await new Promise((r) => setTimeout(r, 120))
    try {
      rmSync(userData, { recursive: true, force: true })
    } catch {
      // ignore macOS transient file handle during Chrome teardown
    }
  }
}

describe("Item 3: CDN mirror ranking, failover, multi-quality extraction & accurate error classification", () => {
  it("prioritizes official bilivideo mirrors over PCDN/non-allowlisted baseUrl and preserves all public quality tiers", async () => {
    expect(rankAllowedCdnUrl("https://upos-sz-mirrorcoso1.bilivideo.com/v.m4s")).toBeLessThan(
      rankAllowedCdnUrl("https://cn-hbyc-ct-01-05.bilivideo.com/v.m4s")
    )
    expect(rankAllowedCdnUrl("https://cn-hbyc-ct-01-05.bilivideo.com/v.m4s")).toBeLessThan(
      rankAllowedCdnUrl("https://xy106x117x209x18xy.mcdn.bilivideo.cn:8082/v.m4s")
    )

    const res = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1ezkhzKECA",
      targetWidth: 1920,
      targetHeight: 1080,
      fetchImpl: async (input) => {
        const url = String(input)
        if (url.includes("/x/web-interface/view")) {
          return new Response(
            JSON.stringify({ code: 0, data: { bvid: "BV1ezkhzKECA", cid: 44188, duration: 1912 } }),
            { status: 200 }
          )
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              timelength: 1912000,
              accept_quality: [80, 64, 32, 16],
              dash: {
                duration: 1912,
                video: [
                  {
                    id: 80,
                    baseUrl: "https://mv0bs83m.edge.mountaintoys.cn:4483/v1080.m4s",
                    backupUrl: [
                      "https://xy106.mcdn.bilivideo.cn:8082/v1080.m4s",
                      "https://upos-sz-mirrorcoso1.bilivideo.com/v1080.m4s"
                    ],
                    codecs: "avc1.640032",
                    mimeType: "video/mp4",
                    width: 1920,
                    height: 1080,
                    bandwidth: 2800000
                  },
                  {
                    id: 64,
                    baseUrl: "https://xy58.edge.mountaintoys.cn:8082/v720.m4s",
                    backupUrl: ["https://upos-sz-estgoss.bilivideo.com/v720.m4s"],
                    codecs: "avc1.64001f",
                    mimeType: "video/mp4",
                    width: 1280,
                    height: 720,
                    bandwidth: 1500000
                  },
                  {
                    id: 32,
                    baseUrl: "https://xy115.mcdn.bilivideo.cn:8082/v480.m4s",
                    backupUrl: ["https://upos-sz-mirrorcos.bilivideo.com/v480.m4s"],
                    codecs: "avc1.64001f",
                    mimeType: "video/mp4",
                    width: 852,
                    height: 480,
                    bandwidth: 800000
                  }
                ],
                audio: [
                  {
                    id: 30280,
                    baseUrl: "https://xy120.edge.mountaintoys.cn:8082/a192.m4s",
                    backupUrl: [
                      "https://xy116.mcdn.bilivideo.cn:8082/a192.m4s",
                      "https://upos-sz-estgoss.bilivideo.com/a192.m4s"
                    ],
                    codecs: "mp4a.40.2",
                    mimeType: "audio/mp4",
                    bandwidth: 192000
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
    if (!res.ok) return
    expect(res.hasDash).toBe(true)
    const videos = res.playInfo?.dash?.video ?? []
    expect(videos.map((v) => v.id)).toEqual([80, 64, 32])
    expect(videos.map((v) => formatDashQualityLabel(v))).toEqual(["1080P", "720P", "480P"])
    // Official upos mirror promoted over edge.mountaintoys.cn (filtered out) & mcdn.bilivideo.cn (demoted to backup)
    expect(videos[0].baseUrl).toBe("https://upos-sz-mirrorcoso1.bilivideo.com/v1080.m4s")
    expect(videos[0].backupUrls).toEqual(["https://xy106.mcdn.bilivideo.cn:8082/v1080.m4s"])
    expect(res.playInfo?.dash?.audio[0].baseUrl).toBe("https://upos-sz-estgoss.bilivideo.com/a192.m4s")
    expect(res.allowedUrls).not.toContain("https://mv0bs83m.edge.mountaintoys.cn:4483/v1080.m4s")
    expect(res.allowedUrls).toContain("https://upos-sz-mirrorcoso1.bilivideo.com/v1080.m4s")
    expect(res.allowedUrls).toContain("https://upos-sz-estgoss.bilivideo.com/v720.m4s")

    // Respects explicit user quality selection
    const picked720 = selectBestDashStreams(res.playInfo!, 1920, 1080, 64)
    expect(picked720?.video.id).toBe(64)
    expect(picked720?.video.height).toBe(720)

    // When targetWidth/Height is 0, defaults to highest quality tier (NOT lowest codec match!)
    const pickedDefault = selectBestDashStreams(res.playInfo!, 0, 0)
    expect(pickedDefault?.video.id).toBe(80)
  })

  it("fails over transparently to allowlisted backupUrls on 403/302/timeout/network failure without double-charging budget", async () => {
    const primaryUrl = "https://xy106.mcdn.bilivideo.cn:8082/v.m4s"
    const mirrorUrl = "https://upos-sz-mirrorcoso1.bilivideo.com/v.m4s"
    const forgedUrl = "https://upos-sz-mirrorcoso1.bilivideo.com/forged-other-video.m4s"
    const seenUrls: string[] = []
    const payload = new Uint8Array(64).fill(0x5a)

    const mock = createMockPort()
    attachClipFetchPortHandler(mock.port, {
      hasClipPermissions: async () => true,
      resolveGrant: () => ({ allowedUrls: new Set([primaryUrl, mirrorUrl]) }),
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {},
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {},
      fetchImpl: async (input) => {
        const u = String(input)
        seenUrls.push(u)
        if (u === primaryUrl) {
          return new Response("Forbidden", { status: 403 })
        }
        return new Response(payload, {
          status: 206,
          headers: { "Content-Range": "bytes 0-63/1000" }
        })
      }
    })

    mock.sendFromClient({ type: "START_JOB", jobId: "j_failover", grantId: "gr_1" })
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "j_failover",
      requestId: "r_failover",
      url: primaryUrl,
      fallbackUrls: [forgedUrl, mirrorUrl],
      start: 0,
      end: 63
    })

    const done = await mock.waitForTerminal("r_failover")
    expect(done.type).toBe("DONE")
    expect(done.usedUrl).toBe(mirrorUrl)
    // Forged URL MUST be ignored; only allowlisted primary -> mirror attempted!
    expect(seenUrls).toEqual([primaryUrl, mirrorUrl])

    // Per-node timeout rejects with structured CdnGuardError("TIMEOUT") instead of hanging 30s
    const ctrl = new AbortController()
    await expect(
      fetchValidatedCdnRange(mirrorUrl, 0, 15, ctrl.signal, {
        nodeTimeoutMs: 40,
        fetchImpl: (_u, init) =>
          new Promise((_res, rej) => {
            init?.signal?.addEventListener("abort", () =>
              rej(new DOMException("aborted", "AbortError"))
            )
          })
      })
    ).rejects.toSatisfy((err: unknown) => err instanceof CdnGuardError && err.code === "TIMEOUT")
  })

  it("classifies SIZE_LIMIT_EXCEEDED, OPAQUE_REDIRECT, HTTP_FORBIDDEN, SNAPPED_OVER_MAX & Failed to fetch accurately without jargon", () => {
    const bannedJargon = /\b(dash|sidx|webm|fmp4|byte-range|cdn|referer|grantid|cookie)\b/i
    const hasChinese = (s: string) => /[\u4e00-\u9fff]/.test(s)

    const sizeErr = toFriendlyClipError(
      new ClipPortError("本次切片累计拉取字节超出安全上限，请缩短区间或改用较低清晰度", "SIZE_LIMIT_EXCEEDED"),
      "en"
    )
    expect(sizeErr.summary.toLowerCase()).toContain("too large")
    expect(sizeErr.summary.toLowerCase()).not.toContain("5 minutes")
    expect(hasChinese(sizeErr.summary)).toBe(false)
    expect(bannedJargon.test(sizeErr.summary)).toBe(false)

    const redirectErr = toFriendlyClipError(
      new CdnGuardError("OPAQUE_REDIRECT", "CDN 返回了重定向响应"),
      "en"
    )
    expect(redirectErr.summary.toLowerCase()).toContain("redirected")
    expect(redirectErr.summary.toLowerCase()).not.toContain("only public")
    expect(hasChinese(redirectErr.summary)).toBe(false)

    const forbiddenErr = toFriendlyClipError(
      new CdnGuardError("HTTP_FORBIDDEN", "CDN 未按 Range 返回 206 Partial Content (实际 HTTP 403)"),
      "en"
    )
    expect(forbiddenErr.summary.toLowerCase()).toContain("denied")
    expect(hasChinese(forbiddenErr.summary)).toBe(false)
    expect(bannedJargon.test(forbiddenErr.detail || "")).toBe(false)

    const snappedErr = toFriendlyClipError(
      new ClipPortError("实际导出时长超过 5 分钟上限", "SNAPPED_OVER_MAX"),
      "en"
    )
    expect(snappedErr.detail?.toLowerCase()).toContain("keyframe")
    expect(hasChinese(snappedErr.summary)).toBe(false)

    const failedFetchErr = toFriendlyClipError(new TypeError("Failed to fetch"), "en")
    expect(failedFetchErr.summary.toLowerCase()).toContain("try again")
    expect(hasChinese(failedFetchErr.summary)).toBe(false)
  })

  it("N-5: unregisters active abort controllers with the same leaseId key on CANCEL and port disconnect", async () => {
    const mirrorUrl = "https://upos-sz-mirrorcoso1.bilivideo.com/v.m4s"
    const registered: string[] = []
    const unregistered: string[] = []

    const mock = createMockPort()
    attachClipFetchPortHandler(mock.port, {
      hasClipPermissions: async () => true,
      resolveGrant: () => ({ allowedUrls: new Set([mirrorUrl]) }),
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {},
      registerActiveAbort: (leaseId) => {
        registered.push(leaseId)
      },
      unregisterActiveAbort: (leaseId) => {
        unregistered.push(leaseId)
      },
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"))
          })
        })
    })

    mock.sendFromClient({ type: "START_JOB", jobId: "j_lease", grantId: "gr_lease" })
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "j_lease",
      requestId: "r_cancel",
      url: mirrorUrl,
      start: 0,
      end: 63
    })
    mock.sendFromClient({
      type: "FETCH_RANGE",
      jobId: "j_lease",
      requestId: "r_disc",
      url: mirrorUrl,
      start: 64,
      end: 127
    })

    await new Promise((r) => setTimeout(r, 20))
    expect(registered).toHaveLength(2)
    expect(registered[0]).toMatch(/^lease_\d+_/)
    expect(registered[1]).toMatch(/^lease_\d+_/)
    expect(registered[0]).not.toBe(registered[1])
    expect(registered[0]).not.toContain("j_lease")
    expect(registered[0]).not.toContain("r_cancel")

    mock.sendFromClient({ type: "CANCEL", requestId: "r_cancel" })
    expect(unregistered).toContain(registered[0])
    expect(unregistered).not.toContain("r_cancel")

    mock.port.disconnect()
    await new Promise((r) => setTimeout(r, 20))
    expect(unregistered).toContain(registered[1])
    expect(unregistered).not.toContain("r_disc")
  })
})

describe("Item 4: Language preference setting & locale resolution", () => {
  it("defaults to system, normalizes languageMode, and resolves system/zh/en accurately while keeping setLocaleOverride precedence", () => {
    expect(DEFAULT_SETTINGS.languageMode).toBe("system")
    expect(normalizeSettings({ languageMode: "en" }).languageMode).toBe("en")
    expect(normalizeSettings({ languageMode: "zh" }).languageMode).toBe("zh")
    expect(normalizeSettings({ languageMode: "fr" as never }).languageMode).toBe("system")

    setLocaleOverride(null)
    setLanguageMode("en")
    expect(getUiLocale()).toBe("en")
    expect(resolveUiLocale("zh")).toBe("zh")
    expect(resolveUiLocale("en")).toBe("en")

    setLocaleOverride("zh")
    expect(getUiLocale()).toBe("zh")
    setLocaleOverride(null)
    setLanguageMode("system")
  })
})

describe("Real Headless Chromium E2E: Onboarding Dot, English Capsule Zero-Overflow, Quality Selector & Live i18n Switching", () => {
  it("verifies circular onboarding dot, zero-overflow English stitch capsule across widths/states, clip quality selector, and live zh/en switching", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) throw new Error("Chrome binary required for E2E regression test")

    const bundleResult = await esbuild.build({
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller";
          import { StitchWorkbenchController } from "./src/ui/stitch-drawer/stitch-controller";
          import { ClipBarController } from "./src/ui/clip-bar/clip-controller";
          import { OVERLAY_SHADOW_CSS } from "./src/content/player/overlay-styles";
          import { setLanguageMode, getUiLocale } from "./src/shared/i18n";
          window.__BiliShotTest = {
            BiliShotPlayerController,
            StitchWorkbenchController,
            ClipBarController,
            OVERLAY_SHADOW_CSS,
            setLanguageMode,
            getUiLocale
          };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      write: false,
      format: "iife",
      target: "chrome111"
    })
    const harnessJs = bundleResult.outputFiles[0].text

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      body { margin: 0; background: #121013; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      .bpx-player-container { position: relative; width: 960px; height: 540px; margin: 20px auto; background: #1e1e1e; overflow: hidden; }
      .bpx-player-video-wrap video { width: 100%; height: 100%; display: block; }
      .bpx-player-control-bottom { position: absolute; left: 0; right: 0; bottom: 0; height: 42px; display: flex; align-items: center; justify-content: flex-end; padding: 0 12px; }
      .bpx-player-control-bottom-right { display: flex; align-items: center; gap: 10px; }
      .bpx-player-ctrl-btn { height: 22px; display: inline-flex; align-items: center; color: #fff; font-size: 12px; }
      .bpx-player-subtitle-panel-text { position: absolute; bottom: 60px; left: 50%; transform: translateX(-50%); color: #fff; font-size: 16px; }
    </style></head><body>
      <div class="bpx-player-container" id="player-box">
        <div class="bpx-player-video-wrap"><video id="v"></video></div>
        <div class="bpx-player-subtitle-panel-text" id="cc-line"></div>
        <div class="bpx-player-control-bottom">
          <div class="bpx-player-control-bottom-right">
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-quality">1080P 高清</div>
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume">Vol</div>
          </div>
        </div>
      </div>
      <script>${harnessJs}</script>
    </body></html>`

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const addr = server.address() as { port: number }

    try {
      const results = await runChromeHarness(
        chromePath,
        `http://127.0.0.1:${addr.port}/video/BV1ezkhzKECA/`,
        async (evalInPage) => {
          return await evalInPage<{
            dotChecks: Array<{ label: string; width: number; height: number; ratio: number }>
            capsuleChecks: Array<{
              scenario: string
              shellScrollW: number
              shellClientW: number
              maxChildOverflow: number
              minChildLeftDelta: number
            }>
            clipQualityCheck: {
              options: string[]
              selectedBefore: string
              selectedAfter: string
              exportedVideoId: number | undefined
              capNoteEn: string
              capNoteZh: string
              titleEn: string
              titleZh: string
            }
            liveLangSwitch: {
              enTipHasZh: boolean
              zhTipHasZh: boolean
              enModalTitle: string
              zhModalTitle: string
            }
          }>(`(async () => {
            const {
              BiliShotPlayerController,
              StitchWorkbenchController,
              ClipBarController,
              OVERLAY_SHADOW_CSS,
              setLanguageMode
            } = window.__BiliShotTest;

            // Mock chrome.storage.local in-memory with live onChanged fanout
            const store = { bilishot_setting_v2_themeMode: "light", bilishot_setting_v2_languageMode: "en", bilishot_setting_v2_onboardingTipSeen: false };
            const listeners = new Set();
            window.chrome = {
              i18n: { getUILanguage: () => "en-US" },
              storage: {
                local: {
                  get: async (keys) => {
                    const out = {};
                    for (const k of (Array.isArray(keys) ? keys : [keys])) {
                      if (k in store) out[k] = store[k];
                    }
                    return out;
                  },
                  set: async (items) => {
                    const changes = {};
                    for (const [k, v] of Object.entries(items)) {
                      changes[k] = { oldValue: store[k], newValue: v };
                      store[k] = v;
                    }
                    for (const fn of listeners) fn(changes, "local");
                  }
                },
                onChanged: {
                  addListener: (fn) => listeners.add(fn),
                  removeListener: (fn) => listeners.delete(fn)
                }
              }
            };

            // Prepare a real drawable canvas-backed fake video frame
            const v = document.getElementById("v");
            Object.defineProperty(v, "videoWidth", { value: 1920, configurable: true });
            Object.defineProperty(v, "videoHeight", { value: 1080, configurable: true });
            Object.defineProperty(v, "readyState", { value: 4, configurable: true });
            Object.defineProperty(v, "duration", { value: 1800, configurable: true });
            Object.defineProperty(v, "currentTime", { value: 65, writable: true, configurable: true });
            Object.defineProperty(v, "paused", { value: false, writable: true, configurable: true });

            // 1) Check onboarding dot circularity in Light & Dark, EN & ZH
            const player = new BiliShotPlayerController();
            await player.init();
            await new Promise(r => setTimeout(r, 700));

            const host = document.getElementById("bilishot-overlay-host");
            const shadow = host.shadowRoot;
            const measureDot = (label) => {
              const dot = shadow.querySelector(".bs-onboard-tip .bs-dot");
              const rect = dot.getBoundingClientRect();
              return { label, width: rect.width, height: rect.height, ratio: rect.width / Math.max(0.01, rect.height) };
            };
            const dotChecks = [];
            dotChecks.push(measureDot("light-en"));
            const enTipText = shadow.querySelector('[data-role="onboard-tip-text"]')?.textContent || "";

            // Switch to dark + zh live via settings storage
            await chrome.storage.local.set({ bilishot_setting_v2_themeMode: "dark", bilishot_setting_v2_languageMode: "zh" });
            await new Promise(r => setTimeout(r, 50));
            dotChecks.push(measureDot("dark-zh"));
            const zhTipText = shadow.querySelector('[data-role="onboard-tip-text"]')?.textContent || "";

            // Verify inline settings modal live language switching
            player.openInlineSettingsModal();
            const zhModalTitle = shadow.querySelector(".bs-settings-modal .bs-modal-title")?.textContent || "";
            const enLangRadio = shadow.querySelector('.bs-settings-modal button[role="radio"][data-val="en"]');
            enLangRadio.click();
            await new Promise(r => setTimeout(r, 50));
            const enModalTitle = shadow.querySelector(".bs-settings-modal .bs-modal-title")?.textContent || "";
            player.destroy();

            // 2) Check English Stitch Capsule zero-overflow across container widths & states
            setLanguageMode("en");
            const playerBox = document.getElementById("player-box");
            const ovHost = document.createElement("div");
            ovHost.id = "test-stitch-host";
            ovHost.setAttribute("data-theme", "light");
            ovHost.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:99;";
            const ovShadow = ovHost.attachShadow({ mode: "open" });
            const st = document.createElement("style");
            st.textContent = OVERLAY_SHADOW_CSS;
            ovShadow.appendChild(st);
            playerBox.appendChild(ovHost);

            const makeFakeCanvas = () => {
              const c = document.createElement("canvas");
              c.width = 320;
              c.height = 180;
              const ctx = c.getContext("2d");
              ctx.fillStyle = "#222";
              ctx.fillRect(0, 0, 320, 180);
              return c;
            };

            const stitch = new StitchWorkbenchController({
              getVideo: () => v,
              getOverlayRoot: () => ovShadow,
              getSettings: () => ({
                defaultAction: "save",
                defaultFormat: "png",
                jpegQuality: 90,
                filenameTemplate: "{title}_{time}",
                shortcutsEnabled: true,
                includeExternalSubtitle: false,
                subtitleRenderStyle: "outline",
                stitchSubtitleHeightPct: 18,
                stitchBottomOffsetPct: 0,
                onboardingTipSeen: true,
                themeMode: "light",
                languageMode: "en"
              }),
              showToast: () => {}
            });

            // Seed 3 frames directly so we don't depend on actual video decoding
            stitch.frames = [1, 2, 3].map((i) => ({
              id: "f_" + i,
              canvas: makeFakeCanvas(),
              width: 320,
              height: 180,
              timestampSec: 10 * i,
              isMain: i === 1,
              hidden: false,
              subtitleText: "",
              subtitleEnabled: false,
              customCrop: null
            }));
            stitch.capsuleVisible = true;
            stitch.sourceVideoKey = "/video/BV1ezkhzKECA/";

            const checkCapsuleBounds = (scenario) => {
              const shell = ovShadow.querySelector('[data-role="stitch-capsule-shell"], [data-role="cross-video-card"]');
              const sRect = shell.getBoundingClientRect();
              const children = Array.from(shell.querySelectorAll("button, .bs-split-cta, .bs-capsule-status-slot"));
              let maxChildOverflow = -999;
              let minChildLeftDelta = 999;
              for (const el of children) {
                const r = el.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) continue;
                maxChildOverflow = Math.max(maxChildOverflow, r.right - sRect.right);
                minChildLeftDelta = Math.min(minChildLeftDelta, r.left - sRect.left);
              }
              return {
                scenario,
                shellScrollW: shell.scrollWidth,
                shellClientW: shell.clientWidth,
                maxChildOverflow: Math.round(maxChildOverflow * 100) / 100,
                minChildLeftDelta: Math.round(minChildLeftDelta * 100) / 100
              };
            };

            const capsuleChecks = [];
            for (const w of [960, 520, 390, 295]) {
              playerBox.style.width = w + "px";
              stitch.renderCapsule();
              capsuleChecks.push(checkCapsuleBounds("en-default-" + w + "px"));
            }

            // Extra states at 960px & 390px: auto-capture + return-fallback + limit-reached + export menu
            playerBox.style.width = "960px";
            stitch.autoCaptureArmed = true;
            stitch.failedReturnTimeSec = 42;
            stitch.exportMenuOpen = true;
            stitch.renderCapsule();
            capsuleChecks.push(checkCapsuleBounds("en-auto-and-return-960px"));

            playerBox.style.width = "390px";
            stitch.renderCapsule();
            capsuleChecks.push(checkCapsuleBounds("en-auto-and-return-390px"));

            // Cross-video protection card
            stitch.autoCaptureArmed = false;
            stitch.failedReturnTimeSec = null;
            stitch.sourceVideoKey = "/video/BV1OTHER/";
            playerBox.style.width = "960px";
            stitch.renderCapsule();
            capsuleChecks.push(checkCapsuleBounds("en-cross-video-960px"));

            stitch.destroy();
            ovHost.remove();

            // 3) Check ClipBar quality selector + live language switch + cap explanation
            setLanguageMode("en");
            const clipHost = document.createElement("div");
            clipHost.setAttribute("data-theme", "light");
            clipHost.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:99;";
            const clipShadow = clipHost.attachShadow({ mode: "open" });
            const st2 = document.createElement("style");
            st2.textContent = OVERLAY_SHADOW_CSS;
            clipShadow.appendChild(st2);
            playerBox.style.width = "960px";
            playerBox.appendChild(clipHost);

            // Rewrite URL so evaluateClipCompliance allows public UGC
            window.history.replaceState({}, "", "/video/BV1ezkhzKECA/");
            // Override URL protocol check isn't needed if we inject getComplianceStatus? Wait:
            // localhost is http, so let's verify ClipBarController directly by stubbing getComplianceStatus for http harness
            let exportedVideoId;
            const clipCtrl = new ClipBarController({
              getVideo: () => v,
              getMediaSnapshot: () => ({
                videoEl: v,
                videoSrc: "blob:https://www.bilibili.com/demo",
                href: "https://www.bilibili.com/video/BV1ezkhzKECA/",
                videoKey: "/video/BV1ezkhzKECA/",
                bvid: "BV1ezkhzKECA",
                routeGeneration: 0
              }),
              getOverlayRoot: () => clipShadow,
              isDrmDetected: () => false,
              showToast: () => {},
              checkPermissions: async () => ({ granted: true }),
              verifyPublicMedia: async () => ({
                ok: true,
                grantId: "gr_q",
                bvid: "BV1ezkhzKECA",
                cid: 44188,
                authoritativeDurationSec: 1800,
                isPublicUgc: true,
                hasDash: true,
                rawHadAudio: true,
                playInfo: {
                  pageUrl: "https://www.bilibili.com/video/BV1ezkhzKECA/",
                  bvid: "BV1ezkhzKECA",
                  cid: 44188,
                  routeGeneration: 0,
                  durationSec: 1800,
                  isDrm: false,
                  capturedAt: Date.now(),
                  dash: {
                    durationSec: 1800,
                    rawHadAudio: true,
                    acceptQualities: [80, 64, 32, 16],
                    video: [
                      { id: 32, baseUrl: "https://upos-sz-mirrorcoso1.bilivideo.com/v480.m4s", codecs: "avc1.64001f", mimeType: "video/mp4", width: 852, height: 480, qualityLabel: "480P" },
                      { id: 16, baseUrl: "https://upos-sz-mirrorcoso1.bilivideo.com/v360.m4s", codecs: "avc1.64001e", mimeType: "video/mp4", width: 640, height: 360, qualityLabel: "360P" }
                    ],
                    audio: [
                      { id: 30280, baseUrl: "https://upos-sz-estgoss.bilivideo.com/a.m4s", codecs: "mp4a.40.2", mimeType: "audio/mp4" }
                    ]
                  }
                }
              }),
              clipDash: async (p) => {
                exportedVideoId = p.preferredVideoId;
                return {
                  blob: new Blob([new Uint8Array([0, 0, 0, 8])], { type: "video/mp4" }),
                  ext: "mp4",
                  actualStartSec: p.startSec,
                  actualEndSec: p.endSec,
                  engine: "dash-remux"
                };
              },
              downloadClip: () => {}
            });
            clipCtrl.getComplianceStatus = () => ({ allowed: true, category: "public-ugc" });

            clipCtrl.show();
            await new Promise(r => setTimeout(r, 40));

            const qSel = clipShadow.querySelector('[data-role="clip-quality-select"]');
            const options = Array.from(qSel.options).map(o => o.value + ":" + o.textContent);
            const selectedBefore = qSel.value;
            const capNoteEn = clipShadow.querySelector('[data-role="clip-quality-cap-note"]')?.textContent || "";
            const titleEn = clipShadow.querySelector(".bs-clip-title")?.textContent || "";

            // Switch quality to 360P (id=16) and export
            qSel.value = "16";
            qSel.dispatchEvent(new Event("change", { bubbles: true }));
            const selectedAfter = qSel.value;
            await clipCtrl.exportClip(false);

            // Switch clip bar live to Chinese
            setLanguageMode("zh");
            clipCtrl.refreshLocale();
            const capNoteZh = clipShadow.querySelector('[data-role="clip-quality-cap-note"]')?.textContent || "";
            const titleZh = clipShadow.querySelector(".bs-clip-title")?.textContent || "";
            clipCtrl.destroy();

            return {
              dotChecks,
              capsuleChecks,
              clipQualityCheck: {
                options,
                selectedBefore,
                selectedAfter,
                exportedVideoId,
                capNoteEn,
                capNoteZh,
                titleEn,
                titleZh
              },
              liveLangSwitch: {
                enTipHasZh: /[\\u4e00-\\u9fff]/.test(enTipText),
                zhTipHasZh: /[\\u4e00-\\u9fff]/.test(zhTipText),
                enModalTitle,
                zhModalTitle
              }
            };
          })()`)
        },
        [],
        "Boolean(window.__BiliShotTest)"
      )

      // 1) Onboarding dot must be a true 7x7 circle (ratio ~1.0), NEVER squashed!
      for (const d of results.dotChecks) {
        expect(d.width).toBeGreaterThanOrEqual(6.5)
        expect(d.width).toBeLessThanOrEqual(7.5)
        expect(d.height).toBeGreaterThanOrEqual(6.5)
        expect(d.height).toBeLessThanOrEqual(7.5)
        expect(Math.abs(d.ratio - 1)).toBeLessThan(0.1)
      }

      // 2) English stitch capsule must have ZERO horizontal overflow across all widths & states
      for (const c of results.capsuleChecks) {
        expect(c.shellScrollW, `${c.scenario} scrollWidth`).toBeLessThanOrEqual(c.shellClientW)
        expect(c.maxChildOverflow, `${c.scenario} right overflow`).toBeLessThanOrEqual(0.5)
        expect(c.minChildLeftDelta, `${c.scenario} left underflow`).toBeGreaterThanOrEqual(-0.5)
      }

      // 3) ClipBar quality selector & cap note
      expect(results.clipQualityCheck.options).toEqual(["32:480P", "16:360P"])
      expect(results.clipQualityCheck.selectedBefore).toBe("32")
      expect(results.clipQualityCheck.selectedAfter).toBe("16")
      expect(results.clipQualityCheck.exportedVideoId).toBe(16)
      expect(results.clipQualityCheck.capNoteEn).toContain("480P")
      expect(results.clipQualityCheck.capNoteEn).toContain("1080P")
      expect(results.clipQualityCheck.capNoteEn).toContain("Guest Quick Save caps at")
      expect(results.clipQualityCheck.capNoteEn).toContain("Record while playing →")
      expect(/[\u4e00-\u9fff]/.test(results.clipQualityCheck.capNoteEn)).toBe(false)
      expect(results.clipQualityCheck.capNoteZh).toContain("480P")
      expect(results.clipQualityCheck.capNoteZh).toContain("1080P")
      expect(results.clipQualityCheck.capNoteZh).toContain("游客公开流最高")
      expect(results.clipQualityCheck.capNoteZh).toContain("改用边播边录 →")
      expect(results.clipQualityCheck.titleEn).toContain("Save public clip")
      expect(results.clipQualityCheck.titleZh).toContain("保存公开视频片段")

      // 4) Live language switch in onboarding tip & inline settings modal
      expect(results.liveLangSwitch.enTipHasZh).toBe(false)
      expect(results.liveLangSwitch.zhTipHasZh).toBe(true)
      expect(results.liveLangSwitch.zhModalTitle).toContain("偏好设置")
      expect(results.liveLangSwitch.enModalTitle).toContain("Preferences")
      expect(/[\u4e00-\u9fff]/.test(results.liveLangSwitch.enModalTitle)).toBe(false)
    } finally {
      server.close()
    }
  }, 45_000)

  it("verifies Popup & Permission language auto-detection, manual zh/en switching, and cross-page persistence in real MV3 extension", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) throw new Error("Chrome binary required for E2E test")

    // Build an isolated MV3 bundle inside a temp directory so parallel test files never race on `build/chrome-mv3-prod`!
    const distDir = mkdtempSync(join(tmpdir(), "bilishot-mv3-i18n-dist-"))
    cpSync(resolve(ROOT, "src/manifest.json"), join(distDir, "manifest.json"))
    cpSync(resolve(ROOT, "src/popup/popup.html"), join(distDir, "popup.html"))
    cpSync(resolve(ROOT, "src/popup/popup.css"), join(distDir, "popup.css"))
    cpSync(resolve(ROOT, "src/popup/permission.html"), join(distDir, "permission.html"))
    cpSync(resolve(ROOT, "_locales"), join(distDir, "_locales"), { recursive: true })
    mkdirSync(join(distDir, "icons"), { recursive: true })
    cpSync(resolve(ROOT, "assets/icons"), join(distDir, "icons"), { recursive: true })
    await esbuild.build({
      entryPoints: {
        background: resolve(ROOT, "src/background/index.ts"),
        content: resolve(ROOT, "src/content/index.ts"),
        popup: resolve(ROOT, "src/popup/popup.ts"),
        permission: resolve(ROOT, "src/popup/permission.ts"),
        "theme-init": resolve(ROOT, "src/popup/theme-init.ts")
      },
      outdir: distDir,
      bundle: true,
      format: "iife",
      target: "chrome111"
    })
    const userData = mkdtempSync(join(tmpdir(), "bilishot-mv3-i18n-e2e-"))
    const proc = spawn(
      chromePath,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--lang=en-US",
        "--enable-unsafe-extension-debugging",
        "--remote-debugging-pipe",
        `--user-data-dir=${userData}`,
        "about:blank"
      ],
      { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] }
    )
    const pipeWrite = proc.stdio[3] as NodeJS.WritableStream | null
    const pipeRead = proc.stdio[4] as NodeJS.ReadableStream | null
    if (!pipeWrite || !pipeRead) {
      proc.kill("SIGKILL")
      rmSync(userData, { recursive: true, force: true })
      throw new Error("Failed to open Chrome pipe")
    }

    try {
      let nextId = 1
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
      let rawBuf: Buffer = Buffer.alloc(0)
      pipeRead.on("data", (chunk: Buffer) => {
        rawBuf = Buffer.concat([rawBuf, chunk])
        let nulIdx: number
        while ((nulIdx = rawBuf.indexOf(0)) !== -1) {
          const text = rawBuf.subarray(0, nulIdx).toString("utf8")
          rawBuf = rawBuf.subarray(nulIdx + 1)
          const msg = JSON.parse(text) as { id?: number; result?: unknown; error?: { message?: string } }
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!
            pending.delete(msg.id)
            if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
            else p.resolve(msg.result)
          }
        }
      })

      const sendCdp = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
        new Promise<Record<string, unknown>>((resolveP, reject) => {
          const id = nextId++
          const timer = setTimeout(() => {
            pending.delete(id)
            reject(new Error(`CDP timeout: ${method}`))
          }, 25_000)
          pending.set(id, {
            resolve: (v) => {
              clearTimeout(timer)
              resolveP(v as Record<string, unknown>)
            },
            reject: (e) => {
              clearTimeout(timer)
              reject(e)
            }
          })
          const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
          pipeWrite.write(`${JSON.stringify(payload)}\0`)
        })

      const loaded = (await sendCdp("Extensions.loadUnpacked", { path: distDir })) as { id: string }
      const extId = loaded.id
      const popupUrl = `chrome-extension://${extId}/popup.html`
      const permUrl = `chrome-extension://${extId}/permission.html?req=test1&canRecord=1`

      const evalSid = async <R,>(sid: string, expression: string): Promise<R> => {
        const res = (await sendCdp(
          "Runtime.evaluate",
          { expression, awaitPromise: true, returnByValue: true },
          sid
        )) as { result?: { value?: R }; exceptionDetails?: { text?: string; exception?: { description?: string } } }
        if (res.exceptionDetails) {
          throw new Error(
            res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error"
          )
        }
        return res.result?.value as R
      }

      const openAndAttach = async (url: string, readyExpr: string) => {
        const created = (await sendCdp("Target.createTarget", { url })) as { targetId: string }
        const att = (await sendCdp("Target.attachToTarget", {
          targetId: created.targetId,
          flatten: true
        })) as { sessionId: string }
        await sendCdp("Runtime.enable", {}, att.sessionId)
        await waitForPageReady(
          (expr) => evalSid(att.sessionId, expr),
          `window.location.href.startsWith("chrome-extension://") && (${readyExpr})`
        )
        return att.sessionId
      }

      const popupSid = await openAndAttach(popupUrl, 'document.documentElement.dataset.popupReady === "1"')
      const permSid = await openAndAttach(permUrl, 'Boolean(document.getElementById("permTitle")?.textContent)')

      // 1) Click English in popup -> verify English with zero Chinese leakage (excluding 简体中文 button itself)
      //    AND live propagation to open permission.html!
      const enCheck = await evalSid<{ lang: string; heading: string; hasZhLeak: boolean }>(
        popupSid,
        `(async () => {
          document.getElementById("langEnBtn").click();
          await new Promise(r => setTimeout(r, 150));
          const clone = document.body.cloneNode(true);
          clone.querySelector("#langZhBtn")?.remove();
          return {
            lang: document.documentElement.lang,
            heading: document.getElementById("guideHeading").textContent,
            hasZhLeak: /[\\u4e00-\\u9fff]/.test(clone.textContent || "")
          };
        })()`
      )
      expect(enCheck.lang).toBe("en")
      expect(enCheck.heading).toBe("Quick Start")
      expect(enCheck.hasZhLeak).toBe(false)

      const permEn = await evalSid<{ lang: string; title: string; hasZhLeak: boolean }>(
        permSid,
        `({
          lang: document.documentElement.lang,
          title: document.getElementById("permTitle").textContent,
          hasZhLeak: /[\\u4e00-\\u9fff]/.test(document.body.textContent || "")
        })`
      )
      expect(permEn.lang).toBe("en")
      expect(permEn.title).toContain("Enable Quick Save")
      expect(permEn.hasZhLeak).toBe(false)

      // 2) Click 简体中文 in popup (even inside --lang=en-US Chromium!) -> both popup & permission switch immediately to Chinese!
      const zhCheck = await evalSid<{ lang: string; heading: string }>(
        popupSid,
        `(async () => {
          document.getElementById("langZhBtn").click();
          await new Promise(r => setTimeout(r, 150));
          return {
            lang: document.documentElement.lang,
            heading: document.getElementById("guideHeading").textContent
          };
        })()`
      )
      expect(zhCheck.lang).toBe("zh-CN")
      expect(zhCheck.heading).toBe("快速上手")

      const permZh = await evalSid<{ lang: string; title: string }>(
        permSid,
        `({
          lang: document.documentElement.lang,
          title: document.getElementById("permTitle").textContent
        })`
      )
      expect(permZh.lang).toBe("zh-CN")
      expect(permZh.title).toContain("开启公开片段快速保存")

      // 3) Open a brand-new popup tab -> verifies persistence across reload/reopen without resetting to en-US!
      const popupSid2 = await openAndAttach(popupUrl, 'document.documentElement.dataset.popupReady === "1"')
      const persistedZh = await evalSid<{ lang: string; heading: string; zhActive: boolean }>(
        popupSid2,
        `({
          lang: document.documentElement.lang,
          heading: document.getElementById("guideHeading").textContent,
          zhActive: document.getElementById("langZhBtn").classList.contains("active")
        })`
      )
      expect(persistedZh.lang).toBe("zh-CN")
      expect(persistedZh.heading).toBe("快速上手")
      expect(persistedZh.zhActive).toBe(true)
    } finally {
      proc.kill("SIGKILL")
      await new Promise((r) => setTimeout(r, 120))
      try {
        rmSync(userData, { recursive: true, force: true })
      } catch {
        // ignore
      }
      try {
        rmSync(distDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }, 35_000)

  it("verifies Stitch close/clear button on both expanded capsule and collapsed badge (2-step confirm, Esc focus return, Undo restore, empty-queue auto-close, bilingual & zero-overflow)", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) throw new Error("Chrome binary required for E2E test")

    const bundleResult = await esbuild.build({
      stdin: {
        contents: `
          import { StitchWorkbenchController } from "./src/ui/stitch-drawer/stitch-controller";
          import { OVERLAY_SHADOW_CSS } from "./src/content/player/overlay-styles";
          import { setLanguageMode } from "./src/shared/i18n";
          window.__StitchCloseTest = {
            StitchWorkbenchController,
            OVERLAY_SHADOW_CSS,
            setLanguageMode
          };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      write: false,
      format: "iife",
      target: "chrome111"
    })
    const harnessJs = bundleResult.outputFiles[0].text
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      body { margin: 0; background: #121013; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      .bpx-player-container { position: relative; width: 960px; height: 540px; margin: 20px auto; background: #1e1e1e; overflow: hidden; }
    </style></head><body>
      <div class="bpx-player-container" id="player-box"><video id="v"></video></div>
      <script>${harnessJs}</script>
    </body></html>`

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const addr = server.address() as { port: number }

    try {
      const res = await runChromeHarness(
        chromePath,
        `http://127.0.0.1:${addr.port}/video/BV1ezkhzKECA/`,
        async (evalInPage) => {
          return await evalInPage<{
            enLabels: { capClose: string; capHide: string; badgeClose: string }
            zhLabels: { capClose: string; capHide: string; badgeClose: string }
            boundsChecks: Array<{ label: string; scrollW: number; clientW: number; overflowPx: number }>
            expandedEscCancel: { confirmOpened: boolean; keptFrames: number; focusReturnedToClose: boolean }
            collapsedCancelKeep: { confirmOpened: boolean; keptFrames: number; badgeStillVisible: boolean; focusReturnedToClose: boolean }
            collapsedConfirmClearAndUndo: {
              framesAfterClear: number
              badgeGone: boolean
              capsuleGone: boolean
              undoActionPresent: boolean
              framesAfterUndo: number
            }
            emptyAutoClose: {
              confirmOpened: boolean
              autoArmedAfter: boolean
              badgeGone: boolean
              capsuleGone: boolean
            }
          }>(`(async () => {
            const { StitchWorkbenchController, OVERLAY_SHADOW_CSS, setLanguageMode } = window.__StitchCloseTest;
            const playerBox = document.getElementById("player-box");
            const v = document.getElementById("v");
            Object.defineProperty(v, "videoWidth", { value: 1280, configurable: true });
            Object.defineProperty(v, "videoHeight", { value: 720, configurable: true });
            Object.defineProperty(v, "readyState", { value: 4, configurable: true });
            Object.defineProperty(v, "duration", { value: 600, configurable: true });
            Object.defineProperty(v, "currentTime", { value: 30, writable: true, configurable: true });
            Object.defineProperty(v, "paused", { value: false, writable: true, configurable: true });

            const host = document.createElement("div");
            host.setAttribute("data-theme", "light");
            host.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:99;";
            const shadow = host.attachShadow({ mode: "open" });
            const styleEl = document.createElement("style");
            styleEl.textContent = OVERLAY_SHADOW_CSS;
            shadow.appendChild(styleEl);
            playerBox.appendChild(host);

            let lastToastOptions = null;
            const makeCanvas = () => {
              const c = document.createElement("canvas");
              c.width = 320;
              c.height = 180;
              return c;
            };

            setLanguageMode("en");
            const stitch = new StitchWorkbenchController({
              getVideo: () => v,
              getOverlayRoot: () => shadow,
              getSettings: () => ({
                defaultAction: "save",
                defaultFormat: "png",
                jpegQuality: 90,
                filenameTemplate: "{title}_{time}",
                shortcutsEnabled: true,
                includeExternalSubtitle: false,
                subtitleRenderStyle: "outline",
                stitchSubtitleHeightPct: 18,
                stitchBottomOffsetPct: 0,
                onboardingTipSeen: true,
                themeMode: "light",
                languageMode: "en"
              }),
              showToast: (_msg, _variant, opts) => {
                lastToastOptions = opts || null;
              }
            });

            stitch.frames = [1, 2, 3].map((i) => ({
              id: "f_" + i,
              canvas: makeCanvas(),
              width: 320,
              height: 180,
              timestampSec: 10 * i,
              isMain: i === 1,
              hidden: false,
              subtitleText: "",
              subtitleEnabled: false,
              customCrop: null
            }));
            stitch.capsuleVisible = true;
            stitch.sourceVideoKey = "/video/BV1ezkhzKECA/";
            stitch.renderCapsule();

            const measure = (label, el) => {
              const r = el.getBoundingClientRect();
              const pr = playerBox.getBoundingClientRect();
              let maxChildRight = r.right;
              for (const btn of el.querySelectorAll("button, .bs-split-cta")) {
                const br = btn.getBoundingClientRect();
                if (br.width > 0) maxChildRight = Math.max(maxChildRight, br.right);
              }
              return {
                label,
                scrollW: el.scrollWidth,
                clientW: el.clientWidth,
                overflowPx: Math.round(Math.max(maxChildRight - r.right, r.right - pr.right, pr.left - r.left) * 100) / 100
              };
            };

            const boundsChecks = [];
            for (const w of [960, 390, 295]) {
              playerBox.style.width = w + "px";
              stitch.renderCapsule();
              boundsChecks.push(measure("en-expanded-" + w, shadow.querySelector('[data-role="stitch-capsule-shell"]')));
            }
            playerBox.style.width = "960px";
            stitch.renderCapsule();

            const enCapClose = shadow.querySelector('[data-role="stitch-close-btn"]').getAttribute("aria-label") || "";
            const enCapHide = shadow.querySelector('[data-role="stitch-collapse-btn"]').getAttribute("aria-label") || "";

            // 1) Expanded close -> confirm modal -> Esc cancels & restores focus to stitch-close-btn
            const capCloseBtn = shadow.querySelector('[data-role="stitch-close-btn"]');
            capCloseBtn.click();
            const backdrop1 = shadow.querySelector('[data-role="clear-confirm-backdrop"]');
            const expandedConfirmOpened = Boolean(backdrop1);
            backdrop1.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            const expandedEscCancel = {
              confirmOpened: expandedConfirmOpened,
              keptFrames: stitch.getFrameCount(),
              focusReturnedToClose: shadow.activeElement === capCloseBtn
            };

            // 2) Collapse into badge, check EN & ZH labels + 295px auto+stop+close zero-overflow
            shadow.querySelector('[data-role="stitch-collapse-btn"]').click();
            const enBadgeClose = shadow.querySelector('[data-role="compact-close-btn"]').getAttribute("aria-label") || "";

            stitch.autoCaptureArmed = true;
            for (const w of [960, 295]) {
              playerBox.style.width = w + "px";
              stitch.renderCompactBadge();
              boundsChecks.push(measure("en-badge-auto-" + w, shadow.querySelector('[data-role="stitch-compact-badge"]')));
            }

            // Switch to Chinese live & verify labels + 295px bounds
            setLanguageMode("zh");
            stitch.refreshLocale();
            const zhBadgeClose = shadow.querySelector('[data-role="compact-close-btn"]').getAttribute("aria-label") || "";
            boundsChecks.push(measure("zh-badge-auto-295", shadow.querySelector('[data-role="stitch-compact-badge"]')));
            stitch.autoCaptureArmed = false;
            playerBox.style.width = "960px";
            stitch.renderCompactBadge();

            // Check ZH labels on expanded capsule too, then return to badge
            stitch.openOrStart();
            const zhCapClose = shadow.querySelector('[data-role="stitch-close-btn"]').getAttribute("aria-label") || "";
            const zhCapHide = shadow.querySelector('[data-role="stitch-collapse-btn"]').getAttribute("aria-label") || "";
            shadow.querySelector('[data-role="stitch-collapse-btn"]').click();

            // 3) Collapsed close -> confirm modal -> Keep cancels & preserves frames + badge
            const badgeCloseBtn = shadow.querySelector('[data-role="compact-close-btn"]');
            badgeCloseBtn.click();
            const backdrop2 = shadow.querySelector('[data-role="clear-confirm-backdrop"]');
            const collapsedConfirmOpened = Boolean(backdrop2);
            shadow.querySelector('[data-role="confirm-keep-btn"]').click();
            const collapsedCancelKeep = {
              confirmOpened: collapsedConfirmOpened,
              keptFrames: stitch.getFrameCount(),
              badgeStillVisible: Boolean(shadow.querySelector('[data-role="stitch-compact-badge"]')),
              focusReturnedToClose: shadow.activeElement === badgeCloseBtn
            };

            // 4) Collapsed close -> confirm clear -> hides completely + triggers Undo toast -> Undo restores 3 frames
            lastToastOptions = null;
            badgeCloseBtn.click();
            shadow.querySelector('[data-role="confirm-clear-btn"]').click();
            const framesAfterClear = stitch.getFrameCount();
            const badgeGone = !shadow.querySelector('[data-role="stitch-compact-badge"]');
            const capsuleGone = !shadow.querySelector('[data-role="stitch-capsule-shell"]');
            const undoAction = lastToastOptions?.actions?.[0];
            if (undoAction) undoAction.onClick();
            const collapsedConfirmClearAndUndo = {
              framesAfterClear,
              badgeGone,
              capsuleGone,
              undoActionPresent: Boolean(undoAction),
              framesAfterUndo: stitch.getFrameCount()
            };

            // 5) Empty-queue auto-capture waiting state -> close immediately without confirm modal
            stitch.frames = [];
            stitch.autoCaptureArmed = true;
            stitch.userCollapsed = true;
            stitch.renderCompactBadge();
            shadow.querySelector('[data-role="compact-close-btn"]').click();
            const emptyAutoClose = {
              confirmOpened: Boolean(shadow.querySelector('[data-role="clear-confirm-backdrop"]')),
              autoArmedAfter: stitch.isAutoCaptureArmed(),
              badgeGone: !shadow.querySelector('[data-role="stitch-compact-badge"]'),
              capsuleGone: !shadow.querySelector('[data-role="stitch-capsule-shell"]')
            };

            stitch.destroy();
            return {
              enLabels: { capClose: enCapClose, capHide: enCapHide, badgeClose: enBadgeClose },
              zhLabels: { capClose: zhCapClose, capHide: zhCapHide, badgeClose: zhBadgeClose },
              boundsChecks,
              expandedEscCancel,
              collapsedCancelKeep,
              collapsedConfirmClearAndUndo,
              emptyAutoClose
            };
          })()`)
        },
        [],
        "Boolean(window.__StitchCloseTest)"
      )

      expect(res.enLabels.capClose).toContain("Close and clear")
      expect(res.enLabels.capHide).toContain("Hide")
      expect(res.enLabels.capHide).toContain("keep")
      expect(res.enLabels.badgeClose).toContain("Close and clear")
      expect(/[\u4e00-\u9fff]/.test(res.enLabels.capClose + res.enLabels.capHide + res.enLabels.badgeClose)).toBe(false)

      expect(res.zhLabels.capClose).toContain("关闭并清空")
      expect(res.zhLabels.capHide).toContain("收起")
      expect(res.zhLabels.badgeClose).toContain("关闭并清空")

      for (const b of res.boundsChecks) {
        expect(b.scrollW, `${b.label} scrollW`).toBeLessThanOrEqual(b.clientW)
        expect(b.overflowPx, `${b.label} overflow`).toBeLessThanOrEqual(0.5)
      }

      expect(res.expandedEscCancel).toEqual({
        confirmOpened: true,
        keptFrames: 3,
        focusReturnedToClose: true
      })
      expect(res.collapsedCancelKeep).toEqual({
        confirmOpened: true,
        keptFrames: 3,
        badgeStillVisible: true,
        focusReturnedToClose: true
      })
      expect(res.collapsedConfirmClearAndUndo).toEqual({
        framesAfterClear: 0,
        badgeGone: true,
        capsuleGone: true,
        undoActionPresent: true,
        framesAfterUndo: 3
      })
      expect(res.emptyAutoClose).toEqual({
        confirmOpened: false,
        autoArmedAfter: false,
        badgeGone: true,
        capsuleGone: true
      })
    } finally {
      server.close()
    }
  }, 35_000)

  it("N-1/N-2/N-3 E2E: live ClipBar validation/cancel/error i18n, inline settings Auto focus + Esc return, and auto-CC confirm pause + focus fallback", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) throw new Error("Chrome binary required for E2E regression test")

    const bundleResult = await esbuild.build({
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller";
          import { StitchWorkbenchController } from "./src/ui/stitch-drawer/stitch-controller";
          import { ClipBarController } from "./src/ui/clip-bar/clip-controller";
          import { ClipPortError } from "./src/core/clipper/dash-clipper";
          import { OVERLAY_SHADOW_CSS } from "./src/content/player/overlay-styles";
          import { setLanguageMode, getUiLocale } from "./src/shared/i18n";
          window.__Pr7PolishTest = {
            BiliShotPlayerController,
            StitchWorkbenchController,
            ClipBarController,
            ClipPortError,
            OVERLAY_SHADOW_CSS,
            setLanguageMode,
            getUiLocale
          };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      write: false,
      format: "iife",
      target: "chrome111"
    })
    const harnessJs = bundleResult.outputFiles[0].text

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      body { margin: 0; background: #121013; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      .bpx-player-container { position: relative; width: 960px; height: 540px; margin: 20px auto; background: #1e1e1e; overflow: hidden; }
      .bpx-player-video-wrap video { width: 100%; height: 100%; display: block; }
      .bpx-player-control-bottom { position: absolute; left: 0; right: 0; bottom: 0; height: 42px; display: flex; align-items: center; justify-content: flex-end; padding: 0 12px; }
      .bpx-player-control-bottom-right { display: flex; align-items: center; gap: 10px; }
      .bpx-player-ctrl-btn { height: 22px; display: inline-flex; align-items: center; color: #fff; font-size: 12px; }
      .bpx-player-subtitle-panel-text { position: absolute; bottom: 60px; left: 50%; transform: translateX(-50%); color: #fff; font-size: 16px; }
    </style></head><body>
      <div class="bpx-player-container" id="player-box">
        <div class="bpx-player-video-wrap"><video id="v"></video></div>
        <div class="bpx-player-subtitle-panel-text" id="cc-line">Line 1</div>
        <div class="bpx-player-control-bottom">
          <div class="bpx-player-control-bottom-right">
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-quality">1080P 高清</div>
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume">Vol</div>
          </div>
        </div>
      </div>
      <script>${harnessJs}</script>
    </body></html>`

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const addr = server.address() as { port: number }

    try {
      const res = await runChromeHarness(
        chromePath,
        `http://127.0.0.1:${addr.port}/video/BV1ezkhzKECA/`,
        async (evalInPage) => {
          return await evalInPage<{
            n1: {
              verifyErrEn: string
              verifyErrZh: string
              draftErrAfterSwitchZh: string
              draftErrRetranslatedEn: string
              cancelToastZh: string
              noticeErrZh: string
              noticeErrEn: string
            }
            n2: {
              focusedGroup: string | null
              focusedVal: string | null
              themeGroupExists: boolean
              langGroupExists: boolean
              modalClosedAfterEsc: boolean
              focusReturnedToChevron: boolean
            }
            n3: {
              framesDuringConfirm: number
              originalBadgeBtnConnectedBeforeRefresh: boolean
              originalBadgeBtnConnectedAfterRefresh: boolean
              focusedRoleAfterCompactEsc: string | null
              focusedConnectedAfterCompactEsc: boolean
              focusedRoleAfterCapsuleEsc: string | null
              focusedConnectedAfterCapsuleEsc: boolean
            }
          }>(`(async () => {
            const {
              BiliShotPlayerController,
              StitchWorkbenchController,
              ClipBarController,
              ClipPortError,
              OVERLAY_SHADOW_CSS,
              setLanguageMode
            } = window.__Pr7PolishTest;

            const store = {
              bilishot_setting_v2_themeMode: "system",
              bilishot_setting_v2_languageMode: "zh",
              bilishot_setting_v2_onboardingTipSeen: true
            };
            const listeners = new Set();
            window.chrome = {
              i18n: { getUILanguage: () => "en-US" },
              storage: {
                local: {
                  get: async (keys) => {
                    const out = {};
                    for (const k of (Array.isArray(keys) ? keys : [keys])) {
                      if (k in store) out[k] = store[k];
                    }
                    return out;
                  },
                  set: async (items) => {
                    const changes = {};
                    for (const [k, v] of Object.entries(items)) {
                      changes[k] = { oldValue: store[k], newValue: v };
                      store[k] = v;
                    }
                    for (const fn of listeners) fn(changes, "local");
                  }
                },
                onChanged: {
                  addListener: (fn) => listeners.add(fn),
                  removeListener: (fn) => listeners.delete(fn)
                }
              }
            };

            const playerBox = document.getElementById("player-box");
            const v = document.getElementById("v");
            Object.defineProperty(v, "videoWidth", { value: 1280, configurable: true });
            Object.defineProperty(v, "videoHeight", { value: 720, configurable: true });
            Object.defineProperty(v, "readyState", { value: 4, configurable: true });
            Object.defineProperty(v, "duration", { value: 600, configurable: true });
            Object.defineProperty(v, "currentTime", { value: 45, writable: true, configurable: true });
            Object.defineProperty(v, "paused", { value: false, writable: true, configurable: true });
            Object.defineProperty(v, "ended", { value: false, writable: true, configurable: true });

            // ---- N-2: Inline settings modal Auto focus + Esc returns to chevronBtnEl ----
            const player = new BiliShotPlayerController();
            await player.init();
            const chevronBtn = document.querySelector(".bpx-player-ctrl-bilishot-more");
            chevronBtn.focus();
            player.openInlineSettingsModal();
            const host = document.getElementById("bilishot-overlay-host");
            const shadow = host.shadowRoot;

            const themeGroup = shadow.querySelector('[data-setting-group="themeMode"]');
            const langGroup = shadow.querySelector('[data-setting-group="languageMode"]');
            const langAutoBtn = shadow.querySelector('[data-setting-group="languageMode"] button[role="radio"][data-val="system"]');
            langAutoBtn.click();
            await new Promise((r) => setTimeout(r, 40));

            const activeAfterAuto = shadow.activeElement;
            const focusedGroup = activeAfterAuto?.closest?.("[data-setting-group]")?.dataset.settingGroup || null;
            const focusedVal = activeAfterAuto?.dataset?.val || null;

            const modalBackdrop = shadow.querySelector(".bs-modal-backdrop");
            modalBackdrop.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            const modalClosedAfterEsc = !shadow.querySelector(".bs-settings-modal");
            const focusReturnedToChevron = document.activeElement === chevronBtn;
            player.destroy();

            // ---- N-1: ClipBar open during live locale switch ----
            setLanguageMode("en");
            const clipHost = document.createElement("div");
            clipHost.setAttribute("data-theme", "light");
            clipHost.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:99;";
            const clipShadow = clipHost.attachShadow({ mode: "open" });
            const st1 = document.createElement("style");
            st1.textContent = OVERLAY_SHADOW_CSS;
            clipShadow.appendChild(st1);
            playerBox.appendChild(clipHost);

            const toasts = [];
            let verifyShouldFail = true;
            let dashMode = "hang";
            const clipCtrl = new ClipBarController({
              getVideo: () => v,
              getMediaSnapshot: () => ({
                videoEl: v,
                videoSrc: "blob:https://www.bilibili.com/demo",
                href: "https://www.bilibili.com/video/BV1ezkhzKECA/",
                videoKey: "/video/BV1ezkhzKECA/",
                bvid: "BV1ezkhzKECA",
                routeGeneration: 0
              }),
              getOverlayRoot: () => clipShadow,
              isDrmDetected: () => false,
              showToast: (msg) => {
                toasts.push(msg);
              },
              checkPermissions: async () => ({ granted: true }),
              verifyPublicMedia: async () => {
                if (verifyShouldFail) {
                  return { ok: false, reasonCode: "TIMEOUT", reason: "timed out" };
                }
                return {
                  ok: true,
                  grantId: "gr_n1",
                  bvid: "BV1ezkhzKECA",
                  cid: 44188,
                  authoritativeDurationSec: 600,
                  isPublicUgc: true,
                  hasDash: true,
                  rawHadAudio: true,
                  playInfo: {
                    pageUrl: "https://www.bilibili.com/video/BV1ezkhzKECA/",
                    bvid: "BV1ezkhzKECA",
                    cid: 44188,
                    routeGeneration: 0,
                    durationSec: 600,
                    isDrm: false,
                    capturedAt: Date.now(),
                    dash: {
                      durationSec: 600,
                      rawHadAudio: true,
                      acceptQualities: [32],
                      video: [
                        { id: 32, baseUrl: "https://upos-sz-mirrorcoso1.bilivideo.com/v480.m4s", codecs: "avc1.64001f", mimeType: "video/mp4", width: 852, height: 480, qualityLabel: "480P" }
                      ],
                      audio: [
                        { id: 30280, baseUrl: "https://upos-sz-estgoss.bilivideo.com/a.m4s", codecs: "mp4a.40.2", mimeType: "audio/mp4" }
                      ]
                    }
                  }
                };
              },
              clipDash: async (p) => {
                if (dashMode === "hang") {
                  return await new Promise((_res, rej) => {
                    p.signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
                  });
                }
                throw new ClipPortError("too large", "SIZE_LIMIT_EXCEEDED");
              },
              downloadClip: () => {}
            });
            clipCtrl.getComplianceStatus = () => ({ allowed: true, category: "public-ugc" });

            clipCtrl.show();
            await new Promise((r) => setTimeout(r, 30));
            const verifyErrEn = clipShadow.querySelector(".bs-clip-status .bs-clip-err")?.textContent || "";

            // Switch to ZH while open -> existing verificationError re-translates immediately!
            setLanguageMode("zh");
            clipCtrl.refreshLocale();
            const verifyErrZh = clipShadow.querySelector(".bs-clip-status .bs-clip-err")?.textContent || "";

            // Succeed verification, then type invalid time while open after switching EN -> ZH
            verifyShouldFail = false;
            await clipCtrl.verifyCurrentMediaNow();
            const startInput = clipShadow.getElementById("bs-clip-start");
            startInput.value = "99:99";
            startInput.dispatchEvent(new Event("input", { bubbles: true }));
            startInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
            const draftErrAfterSwitchZh = clipShadow.querySelector(".bs-inline-field-err")?.textContent || "";

            // Switch back to EN while draft error is displayed -> re-translates in place!
            setLanguageMode("en");
            clipCtrl.refreshLocale();
            const draftErrRetranslatedEn = clipShadow.querySelector(".bs-inline-field-err")?.textContent || "";

            // Fix input, start export, switch to ZH mid-export, click Cancel -> Cancel Toast must be ZH!
            startInput.value = "00:10";
            startInput.dispatchEvent(new Event("input", { bubbles: true }));
            startInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
            toasts.length = 0;
            const exportPromise = clipCtrl.exportClip(false);
            await new Promise((r) => setTimeout(r, 30));
            setLanguageMode("zh");
            clipCtrl.refreshLocale();
            const cancelBtn = clipShadow.querySelector(".bs-clip-actions .danger-ghost");
            cancelBtn.click();
            await exportPromise;
            const cancelToastZh = toasts[0] || "";

            // Trigger SIZE_LIMIT_EXCEEDED notice in ZH, then switch to EN -> notice re-translates!
            dashMode = "size-err";
            await clipCtrl.exportClip(false);
            const noticeErrZh = clipShadow.querySelector(".bs-clip-fallback span")?.textContent || "";
            setLanguageMode("en");
            clipCtrl.refreshLocale();
            const noticeErrEn = clipShadow.querySelector(".bs-clip-fallback span")?.textContent || "";

            clipCtrl.destroy();
            clipHost.remove();

            // ---- N-3: Auto-capture pauses during confirm modal & disconnected returnFocusEl falls back by role ----
            setLanguageMode("en");
            const stHost = document.createElement("div");
            stHost.setAttribute("data-theme", "light");
            stHost.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:99;";
            const stShadow = stHost.attachShadow({ mode: "open" });
            const st2 = document.createElement("style");
            st2.textContent = OVERLAY_SHADOW_CSS;
            stShadow.appendChild(st2);
            playerBox.appendChild(stHost);

            const makeCanvas = () => {
              const c = document.createElement("canvas");
              c.width = 320;
              c.height = 180;
              return c;
            };

            const stitch = new StitchWorkbenchController({
              getVideo: () => v,
              getOverlayRoot: () => stShadow,
              getSettings: () => ({
                defaultAction: "save",
                defaultFormat: "png",
                jpegQuality: 90,
                filenameTemplate: "{title}_{time}",
                shortcutsEnabled: true,
                includeExternalSubtitle: false,
                subtitleRenderStyle: "outline",
                stitchSubtitleHeightPct: 18,
                stitchBottomOffsetPct: 0,
                onboardingTipSeen: true,
                themeMode: "light",
                languageMode: "en"
              }),
              showToast: () => {}
            });

            stitch.frames = [1, 2].map((i) => ({
              id: "f_" + i,
              canvas: makeCanvas(),
              width: 320,
              height: 180,
              timestampSec: 10 * i,
              isMain: i === 1,
              hidden: false,
              subtitleText: "Line " + i,
              subtitleEnabled: true,
              customCrop: null
            }));
            stitch.sourceVideoKey = "/video/BV1ezkhzKECA/";
            stitch.userCollapsed = true;
            document.getElementById("cc-line").textContent = "Line 2";
            stitch.startAutoCapture();

            const origCompactCloseBtn = stShadow.querySelector('[data-role="compact-close-btn"]');
            origCompactCloseBtn.click();
            // Subtitle changes while confirm modal is open + wait past 220ms interval
            document.getElementById("cc-line").textContent = "Line 3 brand new subtitle";
            stitch.pollAutoCcTick();
            await new Promise((r) => setTimeout(r, 300));
            const framesDuringConfirm = stitch.getFrameCount();
            const originalBadgeBtnConnectedBeforeRefresh = origCompactCloseBtn.isConnected;

            // External locale switch rebuilds badge behind confirm modal -> origCompactCloseBtn disconnects
            setLanguageMode("zh");
            stitch.refreshLocale();
            const originalBadgeBtnConnectedAfterRefresh = origCompactCloseBtn.isConnected;

            stShadow.querySelector('[data-role="clear-confirm-backdrop"]').dispatchEvent(
              new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
            );
            const focusedAfterCompactEsc = stShadow.activeElement;
            const focusedRoleAfterCompactEsc = focusedAfterCompactEsc?.dataset?.role || null;
            const focusedConnectedAfterCompactEsc = Boolean(focusedAfterCompactEsc?.isConnected);

            // Also verify expanded capsule stitch-close-btn fallback after locale refresh
            stitch.openOrStart();
            const origCapCloseBtn = stShadow.querySelector('[data-role="stitch-close-btn"]');
            origCapCloseBtn.click();
            setLanguageMode("en");
            stitch.refreshLocale();
            stShadow.querySelector('[data-role="clear-confirm-backdrop"]').dispatchEvent(
              new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
            );
            const focusedAfterCapsuleEsc = stShadow.activeElement;
            const focusedRoleAfterCapsuleEsc = focusedAfterCapsuleEsc?.dataset?.role || null;
            const focusedConnectedAfterCapsuleEsc = Boolean(focusedAfterCapsuleEsc?.isConnected);

            stitch.destroy();
            stHost.remove();

            return {
              n1: {
                verifyErrEn,
                verifyErrZh,
                draftErrAfterSwitchZh,
                draftErrRetranslatedEn,
                cancelToastZh,
                noticeErrZh,
                noticeErrEn
              },
              n2: {
                focusedGroup,
                focusedVal,
                themeGroupExists: Boolean(themeGroup),
                langGroupExists: Boolean(langGroup),
                modalClosedAfterEsc,
                focusReturnedToChevron
              },
              n3: {
                framesDuringConfirm,
                originalBadgeBtnConnectedBeforeRefresh,
                originalBadgeBtnConnectedAfterRefresh,
                focusedRoleAfterCompactEsc,
                focusedConnectedAfterCompactEsc,
                focusedRoleAfterCapsuleEsc,
                focusedConnectedAfterCapsuleEsc
              }
            };
          })()`)
        },
        [],
        "Boolean(window.__Pr7PolishTest)"
      )

      // N-1 assertions
      expect(/[\u4e00-\u9fff]/.test(res.n1.verifyErrEn)).toBe(false)
      expect(res.n1.verifyErrEn.length).toBeGreaterThan(0)
      expect(/[\u4e00-\u9fff]/.test(res.n1.verifyErrZh)).toBe(true)
      expect(res.n1.draftErrAfterSwitchZh).toContain("请填写视频以内的时间")
      expect(res.n1.draftErrRetranslatedEn).toContain("Enter valid time")
      expect(/[\u4e00-\u9fff]/.test(res.n1.draftErrRetranslatedEn)).toBe(false)
      expect(res.n1.cancelToastZh).toBe("已取消保存片段")
      expect(/[\u4e00-\u9fff]/.test(res.n1.noticeErrZh)).toBe(true)
      expect(res.n1.noticeErrEn.toLowerCase()).toContain("too large")
      expect(/[\u4e00-\u9fff]/.test(res.n1.noticeErrEn)).toBe(false)

      // N-2 assertions
      expect(res.n2.themeGroupExists).toBe(true)
      expect(res.n2.langGroupExists).toBe(true)
      expect(res.n2.focusedGroup).toBe("languageMode")
      expect(res.n2.focusedVal).toBe("system")
      expect(res.n2.modalClosedAfterEsc).toBe(true)
      expect(res.n2.focusReturnedToChevron).toBe(true)

      // N-3 assertions
      expect(res.n3.framesDuringConfirm).toBe(2)
      expect(res.n3.originalBadgeBtnConnectedBeforeRefresh).toBe(true)
      expect(res.n3.originalBadgeBtnConnectedAfterRefresh).toBe(false)
      expect(res.n3.focusedRoleAfterCompactEsc).toBe("compact-close-btn")
      expect(res.n3.focusedConnectedAfterCompactEsc).toBe(true)
      expect(res.n3.focusedRoleAfterCapsuleEsc).toBe("stitch-close-btn")
      expect(res.n3.focusedConnectedAfterCapsuleEsc).toBe(true)
    } finally {
      server.close()
    }
  }, 45_000)

  it("N-4 E2E: theme-init.ts preserves cachedLang on 240ms timeout/error & popup.ts syncs language cache on language-only onChanged without breaking theme lock", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) throw new Error("Chrome binary required for E2E regression test")

    const [themeInitBuild, popupBuild] = await Promise.all([
      esbuild.build({
        entryPoints: [resolve(ROOT, "src/popup/theme-init.ts")],
        bundle: true,
        write: false,
        format: "iife",
        target: "chrome111"
      }),
      esbuild.build({
        entryPoints: [resolve(ROOT, "src/popup/popup.ts")],
        bundle: true,
        write: false,
        format: "iife",
        target: "chrome111"
      })
    ])
    const themeInitJs = themeInitBuild.outputFiles[0].text
    const popupJs = popupBuild.outputFiles[0].text
    const popupHtmlRaw = readFileSync(resolve(ROOT, "src/popup/popup.html"), "utf8")
    const popupBodyMatch = popupHtmlRaw.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
    const popupBodyClean = (popupBodyMatch?.[1] ?? "").replace(/<script[^>]*><\/script>/gi, "")

    const buildPopupHarnessPage = (mode: "timeout" | "error" | "hydrated") => `<!doctype html>
      <html><head><meta charset="utf-8"><script>
        localStorage.setItem("bilishot_theme_mode_v1", "${mode === "hydrated" ? "light" : "dark"}");
        localStorage.setItem("bilishot_language_mode_cache_v1", "${mode === "hydrated" ? "en" : "zh"}");
        const __listeners = new Set();
        const __store = {
          bilishot_setting_v2_themeMode: "${mode === "hydrated" ? "light" : "light"}",
          bilishot_setting_v2_languageMode: "${mode === "hydrated" ? "en" : "zh"}"
        };
        window.__emitStorageChange = (changes) => {
          for (const [k, c] of Object.entries(changes)) {
            if ("newValue" in c) __store[k] = c.newValue;
          }
          for (const fn of __listeners) fn(changes, "local");
        };
        window.__slowGetResolvers = [];
        window.__resolveSlowGets = () => {
          const batch = window.__slowGetResolvers.splice(0);
          for (const fn of batch) fn();
        };
        window.chrome = {
          i18n: { getUILanguage: () => "en-US" },
          storage: {
            local: {
              get: (keys) => {
                if ("${mode}" === "timeout") {
                  return new Promise((resolve) => {
                    window.__slowGetResolvers.push(() => {
                      const out = {};
                      for (const k of (Array.isArray(keys) ? keys : [keys])) {
                        if (k in __store) out[k] = __store[k];
                      }
                      resolve(out);
                    });
                  });
                }
                if ("${mode}" === "error") {
                  return Promise.reject(new Error("storage offline"));
                }
                const out = {};
                for (const k of (Array.isArray(keys) ? keys : [keys])) {
                  if (k in __store) out[k] = __store[k];
                }
                return Promise.resolve(out);
              },
              set: async (items) => {
                const changes = {};
                for (const [k, v] of Object.entries(items)) {
                  changes[k] = { oldValue: __store[k], newValue: v };
                  __store[k] = v;
                }
                for (const fn of __listeners) fn(changes, "local");
              }
            },
            onChanged: {
              addListener: (fn) => __listeners.add(fn),
              removeListener: (fn) => __listeners.delete(fn)
            }
          }
        };
      </script>
      <script>${themeInitJs}</script>
      </head><body>
      ${popupBodyClean}
      <script>${popupJs}</script>
      </body></html>`

    const server = createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1")
      const mode = (url.searchParams.get("mode") as "timeout" | "error" | "hydrated") || "timeout"
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(buildPopupHarnessPage(mode))
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const addr = server.address() as { port: number }

    try {
      // 1) Timeout fallback preserves cachedLang = "zh", then language-only onChanged updates cache to "en" without breaking theme lock!
      const timeoutRes = await runChromeHarness(
        chromePath,
        `http://127.0.0.1:${addr.port}/popup?mode=timeout`,
        async (evalInPage) => {
          return await evalInPage<{
            bootSource: string
            bootLang: string
            langAfterTimeout: string
            cachedLangAfterTimeout: string | null
            themeAfterTimeout: string | null
            langAfterOnChanged: string
            headingAfterOnChanged: string
            cachedLangAfterOnChanged: string | null
            themeAfterOnChanged: string | null
            cachedThemeAfterOnChanged: string | null
          }>(`(async () => {
            const boot = await window.__bilishotBootstrap.ready;
            const langAfterTimeout = document.documentElement.lang;
            const cachedLangAfterTimeout = localStorage.getItem("bilishot_language_mode_cache_v1");
            const themeAfterTimeout = document.documentElement.getAttribute("data-theme");

            // Simulate Bilibili inline modal changing ONLY languageMode to "en"
            // while this timed-out window still has windowThemeLocked = true,
            // then allow the late initial storage.get() to settle and linearize!
            window.__emitStorageChange({
              bilishot_setting_v2_languageMode: { oldValue: "zh", newValue: "en" }
            });
            window.__resolveSlowGets();
            await new Promise((r) => setTimeout(r, 60));

            return {
              bootSource: boot.source,
              bootLang: boot.settings.languageMode,
              langAfterTimeout,
              cachedLangAfterTimeout,
              themeAfterTimeout,
              langAfterOnChanged: document.documentElement.lang,
              headingAfterOnChanged: document.getElementById("guideHeading")?.textContent || "",
              cachedLangAfterOnChanged: localStorage.getItem("bilishot_language_mode_cache_v1"),
              themeAfterOnChanged: document.documentElement.getAttribute("data-theme"),
              cachedThemeAfterOnChanged: localStorage.getItem("bilishot_theme_mode_v1")
            };
          })()`)
        },
        [],
        'document.documentElement.dataset.popupReady === "1"'
      )

      expect(timeoutRes.bootSource).toBe("timeout")
      expect(timeoutRes.bootLang).toBe("zh")
      expect(timeoutRes.langAfterTimeout).toBe("zh-CN")
      expect(timeoutRes.cachedLangAfterTimeout).toBe("zh")
      expect(timeoutRes.themeAfterTimeout).toBe("dark")
      expect(timeoutRes.langAfterOnChanged).toBe("en")
      expect(timeoutRes.headingAfterOnChanged).toBe("Quick Start")
      expect(timeoutRes.cachedLangAfterOnChanged).toBe("en")
      expect(timeoutRes.themeAfterOnChanged).toBe("dark")
      expect(timeoutRes.cachedThemeAfterOnChanged).toBe("light")

      // 2) Storage rejection cache-fallback preserves cachedLang = "zh"
      const errorRes = await runChromeHarness(
        chromePath,
        `http://127.0.0.1:${addr.port}/popup?mode=error`,
        async (evalInPage) => {
          return await evalInPage<{
            bootSource: string
            bootLang: string
            docLang: string
            cachedLang: string | null
          }>(`(async () => {
            const boot = await window.__bilishotBootstrap.ready;
            return {
              bootSource: boot.source,
              bootLang: boot.settings.languageMode,
              docLang: document.documentElement.lang,
              cachedLang: localStorage.getItem("bilishot_language_mode_cache_v1")
            };
          })()`)
        },
        [],
        'document.documentElement.dataset.popupReady === "1"'
      )

      expect(errorRes.bootSource).toBe("cache-fallback")
      expect(errorRes.bootLang).toBe("zh")
      expect(errorRes.docLang).toBe("zh-CN")
      expect(errorRes.cachedLang).toBe("zh")

      // 3) Normal hydrated popup: language-only onChanged updates localStorage language cache while leaving theme cache untouched
      const hydratedRes = await runChromeHarness(
        chromePath,
        `http://127.0.0.1:${addr.port}/popup?mode=hydrated`,
        async (evalInPage) => {
          return await evalInPage<{
            cachedLangBefore: string | null
            cachedLangAfter: string | null
            docLangAfter: string
            headingAfter: string
            cachedThemeAfter: string | null
          }>(`(async () => {
            await window.__bilishotBootstrap.ready;
            const cachedLangBefore = localStorage.getItem("bilishot_language_mode_cache_v1");
            window.__emitStorageChange({
              bilishot_setting_v2_languageMode: { oldValue: "en", newValue: "zh" }
            });
            await new Promise((r) => setTimeout(r, 40));
            return {
              cachedLangBefore,
              cachedLangAfter: localStorage.getItem("bilishot_language_mode_cache_v1"),
              docLangAfter: document.documentElement.lang,
              headingAfter: document.getElementById("guideHeading")?.textContent || "",
              cachedThemeAfter: localStorage.getItem("bilishot_theme_mode_v1")
            };
          })()`)
        },
        [],
        'document.documentElement.dataset.popupReady === "1"'
      )

      expect(hydratedRes.cachedLangBefore).toBe("en")
      expect(hydratedRes.cachedLangAfter).toBe("zh")
      expect(hydratedRes.docLangAfter).toBe("zh-CN")
      expect(hydratedRes.headingAfter).toBe("快速上手")
      expect(hydratedRes.cachedThemeAfter).toBe("light")
    } finally {
      server.close()
    }
  }, 45_000)
})
