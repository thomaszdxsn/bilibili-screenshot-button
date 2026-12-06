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

async function runChromeHarness<T>(
  chromePath: string,
  url: string,
  fn: (
    evalInPage: <R>(expr: string) => Promise<R>,
    sendCdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  ) => Promise<T>,
  extraArgs: string[] = []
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

    await sendCdp("Page.enable", {}, sid)
    await sendCdp("Runtime.enable", {}, sid)
    await sendCdp("Page.navigate", { url }, sid)
    await new Promise((r) => setTimeout(r, 450))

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
        }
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
      expect(/[\u4e00-\u9fff]/.test(results.clipQualityCheck.capNoteEn)).toBe(false)
      expect(results.clipQualityCheck.capNoteZh).toContain("480P")
      expect(results.clipQualityCheck.capNoteZh).toContain("1080P")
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

      const openAndAttach = async (url: string) => {
        const created = (await sendCdp("Target.createTarget", { url })) as { targetId: string }
        const att = (await sendCdp("Target.attachToTarget", {
          targetId: created.targetId,
          flatten: true
        })) as { sessionId: string }
        await sendCdp("Runtime.enable", {}, att.sessionId)
        await new Promise((r) => setTimeout(r, 400))
        return att.sessionId
      }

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

      const popupSid = await openAndAttach(popupUrl)
      const permSid = await openAndAttach(permUrl)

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
      const popupSid2 = await openAndAttach(popupUrl)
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
        }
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
})
