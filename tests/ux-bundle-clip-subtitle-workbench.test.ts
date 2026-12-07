import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { describe, expect, it } from "vitest"
import {
  extractEffectiveVisibleSubtitle,
  resolveShotSubtitleCaptureOptions
} from "../src/core/subtitle-adapter"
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
    await new Promise((r) => setTimeout(r, 25))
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
    cdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  ) => Promise<T>,
  windowSize = "1280,860"
): Promise<T> {
  const userData = mkdtempSync(join(tmpdir(), "bilishot-ux-bundle-e2e-"))
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-component-update",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--hide-scrollbars=false",
      "--lang=zh-CN",
      `--window-size=${windowSize}`,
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
    throw new Error("Failed to open Chrome debugging pipe")
  }
  let stderrBuf = ""
  proc.stderr?.on("data", (d) => {
    stderrBuf += d.toString()
  })

  try {
    let nextId = 1
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >()
    let rawBuf: Buffer = Buffer.alloc(0)
    pipeRead.on("data", (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk])
      let nulIdx: number
      while ((nulIdx = rawBuf.indexOf(0)) !== -1) {
        const text = rawBuf.subarray(0, nulIdx).toString("utf8")
        rawBuf = rawBuf.subarray(nulIdx + 1)
        const msg = JSON.parse(text) as {
          id?: number
          result?: unknown
          error?: { message?: string }
        }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!
          pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
          else p.resolve(msg.result)
        }
      }
    })
    proc.once("exit", (code) => {
      for (const p of pending.values()) {
        p.reject(new Error(`Chrome exited early (${String(code)}): ${stderrBuf}`))
      }
      pending.clear()
    })

    const sendCdp = (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string
    ) =>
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

    const targetRes = await sendCdp("Target.createTarget", { url: "about:blank" })
    const targetId = String(targetRes.targetId || "")
    await sendCdp("Target.activateTarget", { targetId }).catch(() => {})
    const attachRes = await sendCdp("Target.attachToTarget", {
      targetId,
      flatten: true
    })
    const sessionId = String(attachRes.sessionId || "")
    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      sendCdp(method, params, sessionId)

    await cdp("Page.enable")
    await cdp("Runtime.enable")
    await cdp("Page.navigate", { url })

    const evalInPage = async <R>(expression: string): Promise<R> => {
      const res = (await cdp("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true
      })) as {
        result?: { value?: R }
        exceptionDetails?: { text?: string; exception?: { description?: string } }
      }
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description ||
            res.exceptionDetails.text ||
            "Runtime.evaluate exception"
        )
      }
      return res.result?.value as R
    }

    await waitForPageReady(evalInPage)
    return await fn(evalInPage, cdp)
  } finally {
    if (proc.exitCode === null) {
      // Cleanly shut down all Chromium child processes via CDP Browser.close before SIGKILL fallback
      try {
        pipeWrite.write(`${JSON.stringify({ id: 999999, method: "Browser.close", params: {} })}\0`)
      } catch {
        // ignore closed pipe
      }
      await new Promise<void>((resolveExit) => {
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null) proc.kill("SIGKILL")
          resolveExit()
        }, 800)
        proc.once("exit", () => {
          clearTimeout(killTimer)
          resolveExit()
        })
      })
    }
    proc.stderr?.destroy()
    ;(pipeRead as { destroy?: () => void }).destroy?.()
    ;(pipeWrite as { destroy?: () => void }).destroy?.()
    try {
      rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
    } catch {
      // ignore transient OS file lock cleanup race
    }
  }
}

describe("Settings migration & subtitle capture mode unit contracts (item 1473 + item 1484)", () => {
  it("defaults fresh installs to subtitleCaptureMode='follow' and clipDockPreference='external', while migrating legacy v1 booleans losslessly", () => {
    expect(DEFAULT_SETTINGS.subtitleCaptureMode).toBe("follow")
    expect(DEFAULT_SETTINGS.includeExternalSubtitle).toBe(true)
    expect(DEFAULT_SETTINGS.clipDockPreference).toBe("external")

    // Fresh empty storage -> follow + external
    const fresh = normalizeSettings({})
    expect(fresh.subtitleCaptureMode).toBe("follow")
    expect(fresh.includeExternalSubtitle).toBe(true)
    expect(fresh.clipDockPreference).toBe("external")

    // Legacy v1 user who had default/explicit `includeExternalSubtitle: false` (without `subtitleCaptureMode`) -> "off"
    const legacyFalse = normalizeSettings({ includeExternalSubtitle: false })
    expect(legacyFalse.subtitleCaptureMode).toBe("off")
    expect(legacyFalse.includeExternalSubtitle).toBe(false)

    // Legacy v1 user who turned ON `includeExternalSubtitle: true` (without `subtitleCaptureMode`) -> "on"
    const legacyTrue = normalizeSettings({ includeExternalSubtitle: true })
    expect(legacyTrue.subtitleCaptureMode).toBe("on")
    expect(legacyTrue.includeExternalSubtitle).toBe(true)

    // Explicit `subtitleCaptureMode` always wins and derives `includeExternalSubtitle = mode !== "off"`
    const explicitFollow = normalizeSettings({
      subtitleCaptureMode: "follow",
      includeExternalSubtitle: false,
      clipDockPreference: "top"
    })
    expect(explicitFollow.subtitleCaptureMode).toBe("follow")
    expect(explicitFollow.includeExternalSubtitle).toBe(true)
    expect(explicitFollow.clipDockPreference).toBe("top")

    const explicitOff = normalizeSettings({
      subtitleCaptureMode: "off",
      includeExternalSubtitle: true,
      clipDockPreference: "invalid-dock" as never
    })
    expect(explicitOff.subtitleCaptureMode).toBe("off")
    expect(explicitOff.includeExternalSubtitle).toBe(false)
    expect(explicitOff.clipDockPreference).toBe("external")
  })

  it("resolves single-frame subtitle overlay options accurately across 'follow', 'on', and 'off'", () => {
    const fakeOffRoot = {
      querySelector(sel: string) {
        if (sel === ".bpx-player-ctrl-subtitle-close-switch") {
          return {
            classList: { contains: (c: string) => c === "bpx-state-active" },
            getAttribute: () => "true"
          }
        }
        return null
      },
      querySelectorAll() {
        return []
      }
    } as unknown as Element

    const fakeOnRoot = {
      querySelector() {
        return null
      },
      querySelectorAll(sel: string) {
        if (sel === ".bpx-player-ctrl-subtitle-language-item.bpx-state-active") {
          return [{ getAttribute: (attr: string) => (attr === "data-lan" ? "ai-zh" : null) }]
        }
        if (sel.includes("bpx-player-subtitle-panel-text")) {
          return [{ textContent: "随播放器开启的字幕" }]
        }
        return []
      }
    } as unknown as Element

    expect(
      resolveShotSubtitleCaptureOptions(
        { subtitleCaptureMode: "follow", includeExternalSubtitle: true },
        fakeOnRoot
      )
    ).toEqual({ overlaySubtitle: true, respectPlayerSwitch: true })

    // When player CC close-switch is active, "follow" MUST NOT overlay lingering DOM text!
    expect(
      resolveShotSubtitleCaptureOptions(
        { subtitleCaptureMode: "follow", includeExternalSubtitle: true },
        fakeOffRoot
      )
    ).toEqual({ overlaySubtitle: false, respectPlayerSwitch: true })
    expect(extractEffectiveVisibleSubtitle(fakeOffRoot)).toBe("")

    // Force ON vs Force OFF
    expect(
      resolveShotSubtitleCaptureOptions(
        { subtitleCaptureMode: "on", includeExternalSubtitle: true },
        fakeOffRoot
      )
    ).toEqual({ overlaySubtitle: true, respectPlayerSwitch: false })
    expect(
      resolveShotSubtitleCaptureOptions(
        { subtitleCaptureMode: "off", includeExternalSubtitle: false },
        fakeOnRoot
      )
    ).toEqual({ overlaySubtitle: false, respectPlayerSwitch: true })
  })
})

describe("Real Headless Chromium E2E: External ClipBar + Live Frame Preview, Subtitle Quick Toggle & 1200x773 Workbench Header", () => {
  it("item 1473: docks ClipBar externally below player in Normal/Widescreen (zero overlap across 960/520/390/295px, Light/Dark, ZH/EN), persists 3-way dock switch, auto-falls back in Web/Native Fullscreen (<=56px micro), and isolates A/B real-time frame preview from Stitch auto-capture", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const iife = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { evaluateClipCompliance } from "./src/core/clipper/compliance.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

const storageState: Record<string, unknown> = {};
const storageListeners: Array<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void> = [];
(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    local: {
      get: (_keys: unknown, cb?: (items: Record<string, unknown>) => void) => {
        const snap = JSON.parse(JSON.stringify(storageState));
        if (cb) cb(snap);
        return Promise.resolve(snap);
      },
      set: (items: Record<string, unknown>, cb?: () => void) => {
        const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: storageState[k], newValue: JSON.parse(JSON.stringify(v)) };
          storageState[k] = JSON.parse(JSON.stringify(v));
        }
        if (cb) cb();
        for (const fn of storageListeners) fn(changes, "local");
        return Promise.resolve();
      }
    },
    onChanged: {
      addListener: (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void) => {
        storageListeners.push(fn);
      },
      removeListener: () => {}
    }
  }
};

(window as unknown as { __storageState: Record<string, unknown> }).__storageState = storageState;

(window as unknown as { __bootClipSuite: () => Promise<void> }).__bootClipSuite = async () => {
  setLocaleOverride("zh");
  const video = document.querySelector("video") as HTMLVideoElement;
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = 320;
  srcCanvas.height = 180;
  const sctx = srcCanvas.getContext("2d")!;
  const paintVideoAt = (sec: number) => {
    sctx.fillStyle = "#161a24";
    sctx.fillRect(0, 0, 320, 180);
    // Distinct subtitle-band pixels per timestamp so visual detector would fire if not isolated!
    sctx.fillStyle = sec % 2 < 1 ? "#ffffff" : "#f4b860";
    sctx.fillRect(30 + Math.round((sec % 25) * 4), 146, 180, 18);
  };
  paintVideoAt(48);

  let fakeTime = 48.0;
  let fakePaused = false;
  let seekAssignCount = 0;

  Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
  Object.defineProperty(video, "videoWidth", { get: () => 320, configurable: true });
  Object.defineProperty(video, "videoHeight", { get: () => 180, configurable: true });
  Object.defineProperty(video, "duration", { get: () => 180, configurable: true });
  Object.defineProperty(video, "paused", { get: () => fakePaused, configurable: true });
  Object.defineProperty(video, "ended", { get: () => false, configurable: true });
  Object.defineProperty(video, "currentTime", {
    get: () => fakeTime,
    set: (v: number) => {
      seekAssignCount++;
      fakeTime = v;
      paintVideoAt(v);
      video.dispatchEvent(new Event("seeking"));
      setTimeout(() => video.dispatchEvent(new Event("seeked")), 6);
    },
    configurable: true
  });
  video.pause = () => {
    fakePaused = true;
    video.dispatchEvent(new Event("pause"));
  };
  video.play = async () => {
    fakePaused = false;
    video.dispatchEvent(new Event("play"));
  };

  const origDrawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img: CanvasImageSource, ...rest: number[]) {
    if (img === video) {
      return (origDrawImage as (...args: unknown[]) => void).apply(this, [srcCanvas, ...rest]);
    }
    return (origDrawImage as (...args: unknown[]) => void).apply(this, [img, ...rest]);
  };

  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as {
    clipController: {
      getComplianceStatus: () => { allowed: boolean; reasonCode?: string };
      verifyCurrentMediaNow: () => Promise<unknown>;
      refreshQuickSavePermissionHint: () => Promise<void>;
      show: () => void;
      close: (opts?: { restorePreview?: boolean }) => void;
      getCurrentDockEdge: () => string;
      getFramePreviewPoint: () => string | null;
      isControllingVideo: () => boolean;
      dockPreference: string;
    };
    stitchController: {
      addCurrentFrame: (o?: unknown) => Promise<boolean>;
      toggleAutoCapture: () => void;
      isAutoCaptureArmed: () => boolean;
      getFrameCount: () => number;
      getRecentCcEntries: () => unknown[];
      pollAutoCcTick: () => void;
      evaluateHardSubtitleFrame: (ts: number) => Promise<string>;
    };
  };
  priv.clipController.getComplianceStatus = () => ({ allowed: true });
  priv.clipController.verifyCurrentMediaNow = async () => ({
    ok: true,
    grantId: "g-ext",
    bvid: "BV1xx411c7mD",
    cid: 1,
    authoritativeDurationSec: 180,
    isPublicUgc: true,
    hasDash: false,
    rawHadAudio: true,
    playInfo: null
  });
  priv.clipController.refreshQuickSavePermissionHint = async () => {};

  await ctrl.init();
  (window as unknown as Record<string, unknown>).__ctrl = ctrl;
  (window as unknown as Record<string, unknown>).__priv = priv;
  (window as unknown as Record<string, unknown>).__getSeekStats = () => ({
    time: fakeTime,
    paused: fakePaused,
    seekAssignCount
  });
  (window as unknown as Record<string, unknown>).__resetSeekCount = () => {
    seekAssignCount = 0;
  };
};
`,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      platform: "browser",
      write: false,
      logLevel: "silent"
    })

    const html = `<!doctype html><html><head><meta charset="utf-8">
      <style>
        ::-webkit-scrollbar { width: 15px; height: 15px; }
        ::-webkit-scrollbar-thumb { background: #b0b4bb; }
        html, body { margin: 0; padding: 0; overflow-y: scroll; background: #f4f5f7; }
        #pageShell { min-height: 1500px; padding-top: 72px; }
        #playerWrap { width: min(860px, 100%); margin: 0 auto; position: relative; }
        #bilibili-player { position: relative; width: 100%; height: 420px; background: #000; }
        .bpx-player-video-wrap, .bpx-player-video-wrap video { width: 100%; height: 376px; display: block; }
        .bpx-player-subtitle-wrap { position: absolute; left: 0; right: 0; bottom: 52px; display: flex; justify-content: center; pointer-events: none; }
        .bpx-player-subtitle-panel-text { display: block; padding: 2px 10px; color: #fff; font-size: 16px; }
        .bpx-player-control-bottom { position: absolute; left: 0; right: 0; bottom: 0; height: 44px; display: flex; align-items: center; justify-content: flex-end; background: rgba(0,0,0,0.5); }
        .bpx-player-control-bottom-right { display: flex; align-items: center; height: 35px; padding-right: 12px; }
        #belowToolbar { width: min(860px, 100%); height: 46px; margin: 0 auto; background: #fff; border-top: 1px solid #e3e5e7; }
      </style>
    </head><body>
      <div id="pageShell">
        <div id="playerWrap">
          <div id="bilibili-player" class="bpx-player-container">
            <div class="bpx-player-video-wrap"><video></video></div>
            <div class="bpx-player-subtitle-wrap">
              <div class="bpx-player-subtitle-panel-text" id="ccText">初始播放台词字幕</div>
            </div>
            <div class="bpx-player-control-bottom">
              <div class="bpx-player-control-bottom-right">
                <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
              </div>
            </div>
          </div>
        </div>
        <div id="belowToolbar">点赞 · 投币 · 收藏</div>
      </div>
    </body></html>`

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const port = (server.address() as { port: number }).port
    const url = `http://127.0.0.1:${port}/video/BV1xx411c7mD/`

    try {
      await runChromeHarness(chromePath, url, async (evalInPage, cdp) => {
        await evalInPage(`${iife.outputFiles[0].text}; window.__bootClipSuite()`)

        // 1) Add 1 Stitch frame so compact Stitch badge is mounted when ClipBar opens, then open ClipBar across viewports/themes/locales!
        await evalInPage(`window.__priv.stitchController.addCurrentFrame({ silent: true })`)
        // Force 15px vertical scrollbar clientWidth emulation even on macOS headless (matching Linux desktop 15px scrollbar!)
        await evalInPage(`(() => {
          if (document.documentElement.clientWidth === window.innerWidth) {
            Object.defineProperty(document.documentElement, "clientWidth", {
              get: () => Math.max(120, window.innerWidth - 15),
              configurable: true
            });
            document.body.style.paddingRight = "15px";
          }
        })()`)

        for (const vw of [960, 520, 390, 295]) {
          await cdp("Emulation.setDeviceMetricsOverride", {
            width: vw,
            height: 760,
            deviceScaleFactor: 1,
            mobile: false
          })
          for (const locale of ["zh", "en"] as const) {
            for (const theme of ["dark", "light"] as const) {
              const check = await evalInPage<{
                clientWidth: number
                dockEdge: string
                themeAttr: string
                hasSpacer: boolean
                overlapPlayer: number
                overlapSub: number
                overlapCtrl: number
                overlapBelowToolbar: number
                overlapBadge: number
                barLeft: number
                barRight: number
                scrollOverflowX: number
                scrollOverflowY: number
                clippedBtns: string[]
                failedHits: Array<[string, string]>
              }>(`(async () => {
                window.scrollTo(0, 0);
                const player = document.getElementById("bilibili-player");
                player.style.height = ${vw <= 390 ? '"240px"' : '"380px"'};
                const vwWrap = document.querySelector(".bpx-player-video-wrap");
                const vEl = document.querySelector("video");
                vwWrap.style.height = ${vw <= 390 ? '"196px"' : '"336px"'};
                vEl.style.height = ${vw <= 390 ? '"196px"' : '"336px"'};

                await chrome.storage.local.set({
                  bilishot_setting_v2_languageMode: "${locale}",
                  bilishot_setting_v2_themeMode: "${theme}",
                  bilishot_setting_v2_clipDockPreference: "external"
                });
                const priv = window.__priv;
                if (priv.clipController.getCurrentDockEdge) {
                  priv.clipController.close({ restorePreview: false });
                }
                priv.clipController.show();
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

                const host = document.getElementById("bilishot-overlay-host");
                const shadow = host.shadowRoot;
                const bar = shadow.querySelector(".bs-clip-bar");
                const spacer = document.querySelector("[data-bilishot-clip-spacer='1']");
                const cw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);

                const overlap = (a, b) => {
                  const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
                  const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
                  return Math.round(ix * iy);
                };

                const br = bar.getBoundingClientRect();
                const pr = player.getBoundingClientRect();
                const sr = document.getElementById("ccText").getBoundingClientRect();
                const cr = document.querySelector(".bpx-player-control-bottom").getBoundingClientRect();
                const tr = document.getElementById("belowToolbar").getBoundingClientRect();
                const badge = shadow.querySelector('[data-role="stitch-compact-badge"]');
                const bdr = badge ? badge.getBoundingClientRect() : null;

                const scrollBody = bar.querySelector('[data-role="clip-scroll-body"]');
                const clippedBtns = [];
                for (const btn of Array.from(bar.querySelectorAll("button"))) {
                  if (btn.hidden) continue;
                  const cs = getComputedStyle(btn);
                  if (cs.display === "none" || cs.visibility === "hidden") continue;
                  if (btn.scrollWidth > btn.clientWidth + 1) {
                    clippedBtns.push((btn.dataset.role || btn.textContent || "btn") + ":" + btn.scrollWidth + ">" + btn.clientWidth);
                  }
                }

                const hitReport = {};
                for (const sel of [
                  '[data-role="clip-dock-toggle-btn"]',
                  '[data-role="clip-close-btn"]',
                  '[data-role="clip-start-thumb"]',
                  '[data-role="clip-end-thumb"]',
                  '[data-role="clip-preview-btn"]',
                  '[data-role="clip-loop-btn"]',
                  '[data-role="clip-export-btn"]'
                ]) {
                  const el = bar.querySelector(sel);
                  if (!el || el.hidden) {
                    hitReport[sel] = "missing-or-hidden";
                    continue;
                  }
                  const r = el.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0 || r.left < -0.5 || r.right > cw + 0.5 || r.top < 0 || r.bottom > window.innerHeight + 0.5) {
                    hitReport[sel] = "out-of-bounds:" + JSON.stringify({ l: r.left, r: r.right, t: r.top, b: r.bottom, cw, vh: window.innerHeight });
                    continue;
                  }
                  const hit = shadow.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                  hitReport[sel] = Boolean(hit && (hit === el || el.contains(hit)))
                    ? "ok"
                    : "blocked-by:" + (hit ? (hit.dataset?.role || hit.className || hit.tagName) : "null");
                }
                const failedHits = Object.entries(hitReport).filter(([, v]) => v !== "ok");

                return {
                  clientWidth: cw,
                  dockEdge: bar.dataset.dockEdge || "",
                  themeAttr: host.getAttribute("data-theme") || "",
                  hasSpacer: Boolean(spacer && spacer.getBoundingClientRect().height >= br.height),
                  overlapPlayer: overlap(br, pr),
                  overlapSub: overlap(br, sr),
                  overlapCtrl: overlap(br, cr),
                  overlapBelowToolbar: overlap(br, tr),
                  overlapBadge: bdr ? overlap(br, bdr) : 0,
                  barLeft: br.left,
                  barRight: br.right,
                  scrollOverflowX: Math.max(0, scrollBody.scrollWidth - scrollBody.clientWidth),
                  scrollOverflowY: Math.max(0, scrollBody.scrollHeight - scrollBody.clientHeight),
                  clippedBtns,
                  failedHits
                };
              })()`)

              expect(check.clientWidth).toBeLessThan(vw) // proves real scrollbar width is accounted for
              expect(check.dockEdge).toBe("external")
              expect(check.themeAttr).toBe(theme)
              expect(check.hasSpacer).toBe(true)
              expect(check.overlapPlayer).toBe(0)
              expect(check.overlapSub).toBe(0)
              expect(check.overlapCtrl).toBe(0)
              expect(check.overlapBelowToolbar).toBe(0)
              expect(check.overlapBadge).toBe(0)
              expect(check.barLeft).toBeGreaterThanOrEqual(0)
              expect(check.barRight).toBeLessThanOrEqual(check.clientWidth + 0.5)
              expect(check.scrollOverflowX).toBeLessThanOrEqual(1)
              expect(check.scrollOverflowY).toBeLessThanOrEqual(2)
              expect(check.clippedBtns).toEqual([])
              expect(check.failedHits).toEqual([])
            }
          }
        }

        // 2) Widescreen external dock + 3-way dock switcher persistence + Web Fullscreen micro fallback & auto-return!
        await cdp("Emulation.setDeviceMetricsOverride", {
          width: 1200,
          height: 773,
          deviceScaleFactor: 1,
          mobile: false
        })

        const dockAndFsRes = await evalInPage<{
          widescreenDock: string
          widescreenOverlapPlayer: number
          cycleAfterClick1: string
          cycleAfterClick2: string
          storedAfterTop: string
          reopenedDock: string
          cycleBackExternal: string
          webFsShortDock: string
          webFsMicroClass: boolean
          webFsMicroHeight: number
          afterExitWebFsDock: string
        }>(`(async () => {
          await chrome.storage.local.set({
            bilishot_setting_v2_languageMode: "zh",
            bilishot_setting_v2_themeMode: "dark",
            bilishot_setting_v2_clipDockPreference: "external"
          });
          const priv = window.__priv;
          const player = document.getElementById("bilibili-player");
          player.setAttribute("data-screen", "wide");
          player.style.height = "560px";
          document.querySelector(".bpx-player-video-wrap").style.height = "516px";
          document.querySelector("video").style.height = "516px";
          document.getElementById("ccText").style.display = "none";

          priv.clipController.close({ restorePreview: false });
          priv.clipController.show();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

          const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
          let bar = shadow.querySelector(".bs-clip-bar");
          const widescreenDock = bar.dataset.dockEdge || "";
          const br0 = bar.getBoundingClientRect();
          const pr0 = player.getBoundingClientRect();
          const ix0 = Math.max(0, Math.min(br0.right, pr0.right) - Math.max(br0.left, pr0.left));
          const iy0 = Math.max(0, Math.min(br0.bottom, pr0.bottom) - Math.max(br0.top, pr0.top));
          const widescreenOverlapPlayer = Math.round(ix0 * iy0);

          // 3-way dock cycle: external -> bottom -> top -> persist -> close & reopen -> external
          const dockBtn = () => shadow.querySelector('[data-role="clip-dock-toggle-btn"]');
          dockBtn().click();
          await new Promise((r) => requestAnimationFrame(() => r(null)));
          const cycleAfterClick1 = bar.dataset.dockEdge || "";

          dockBtn().click();
          await new Promise((r) => setTimeout(r, 40));
          const cycleAfterClick2 = bar.dataset.dockEdge || "";
          const storedAfterTop = String(window.__storageState.bilishot_setting_v2_clipDockPreference || "");

          // Close & reopen -> remembers explicit "top"
          priv.clipController.close({ restorePreview: false });
          priv.clipController.show();
          await new Promise((r) => requestAnimationFrame(() => r(null)));
          bar = shadow.querySelector(".bs-clip-bar");
          const reopenedDock = bar.dataset.dockEdge || "";

          // Click once more -> back to "external"
          dockBtn().click();
          await new Promise((r) => setTimeout(r, 40));
          const cycleBackExternal = bar.dataset.dockEdge || "";

          // Enter Web Fullscreen on a compact/short player container (height 235px) -> auto-fallback to internal .bs-clip-micro <= 56px!
          player.setAttribute("data-screen", "web");
          player.classList.add("bpx-state-web-fullscreen");
          player.style.position = "fixed";
          player.style.inset = "0";
          player.style.width = "100vw";
          player.style.height = "235px";
          window.dispatchEvent(new Event("resize"));
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const webFsShortDock = bar.dataset.dockEdge || "";
          const webFsMicroClass = bar.classList.contains("bs-clip-micro");
          const webFsMicroHeight = Math.round(bar.getBoundingClientRect().height);

          // Exit Web Fullscreen -> automatically returns to external bottom!
          player.removeAttribute("data-screen");
          player.classList.remove("bpx-state-web-fullscreen");
          player.style.position = "relative";
          player.style.inset = "";
          player.style.width = "100%";
          player.style.height = "440px";
          window.dispatchEvent(new Event("resize"));
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const afterExitWebFsDock = bar.dataset.dockEdge || "";
          priv.clipController.close({ restorePreview: false });

          return {
            widescreenDock,
            widescreenOverlapPlayer,
            cycleAfterClick1,
            cycleAfterClick2,
            storedAfterTop,
            reopenedDock,
            cycleBackExternal,
            webFsShortDock,
            webFsMicroClass,
            webFsMicroHeight,
            afterExitWebFsDock
          };
        })()`)

        expect(dockAndFsRes.widescreenDock).toBe("external")
        expect(dockAndFsRes.widescreenOverlapPlayer).toBe(0)
        expect(dockAndFsRes.cycleAfterClick1).toBe("bottom")
        expect(dockAndFsRes.cycleAfterClick2).toBe("top")
        expect(dockAndFsRes.storedAfterTop).toBe("top")
        expect(dockAndFsRes.reopenedDock).toBe("top")
        expect(dockAndFsRes.cycleBackExternal).toBe("external")
        expect(dockAndFsRes.webFsShortDock).not.toBe("external")
        expect(dockAndFsRes.webFsMicroClass).toBe(true)
        expect(dockAndFsRes.webFsMicroHeight).toBeLessThanOrEqual(56)
        expect(dockAndFsRes.afterExitWebFsDock).toBe("external")

        // Verify restricted Bangumi compliance banner at 295px narrow viewport
        await cdp("Emulation.setDeviceMetricsOverride", {
          width: 295,
          height: 760,
          deviceScaleFactor: 1,
          mobile: false
        })
        const restrictedCheck = await evalInPage<{
          hasBanner: boolean
          hasExportBtn: boolean
          clamped: boolean
          closedCleanly: boolean
        }>(`(async () => {
          const priv = window.__priv;
          const origCompliance = priv.clipController.getComplianceStatus;
          priv.clipController.getComplianceStatus = () => ({ allowed: false, reasonCode: "RESTRICTED_PGC" });
          priv.clipController.show();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
          const banner = shadow.querySelector('[data-role="clip-compliance-banner"]');
          const hasExportBtn = Boolean(shadow.querySelector('[data-role="clip-export-btn"]'));
          const cw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
          const br = banner ? banner.getBoundingClientRect() : null;
          const clamped = Boolean(br && br.left >= -0.5 && br.right <= cw + 0.5);
          const closeBtn = banner ? banner.querySelector('[data-role="clip-close-btn"]') : null;
          if (closeBtn) closeBtn.click();
          const closedCleanly = !shadow.querySelector('[data-role="clip-compliance-banner"]');
          priv.clipController.getComplianceStatus = origCompliance;
          return { hasBanner: Boolean(banner), hasExportBtn, clamped, closedCleanly };
        })()`)
        expect(restrictedCheck.hasBanner).toBe(true)
        expect(restrictedCheck.hasExportBtn).toBe(false)
        expect(restrictedCheck.clamped).toBe(true)
        expect(restrictedCheck.closedCleanly).toBe(true)

        // 3) Real-time A/B Frame Preview (drag, -1s/+1s, presets, keyboard arrows), coalesced seek throttle,
        //    previewRestore restoration + manual-seek abandonment, AND strict isolation from Stitch auto-capture!
        await cdp("Emulation.setDeviceMetricsOverride", {
          width: 1200,
          height: 820,
          deviceScaleFactor: 1,
          mobile: false
        })

        const previewRes = await evalInPage<{
          stitchCountBefore: number
          stitchCountAfterAllScrubs: number
          recentCcRecordedScrubLine: boolean
          pausedDuringScrub: boolean
          seekCountDuring12Moves: number
          timeAfterDragStart: number
          focusPointAfterStartDrag: string | null
          pillVisibleOnStart: boolean
          pillTextOnStart: string
          timeAfterEndPlus1: number
          focusPointAfterEndPlus1: string | null
          pillTextOnEnd: string
          timeAfterArrowLeft: number
          timeAfterPreset30Start: number
          restoredTimeViaBtn: number
          restoredPausedViaBtn: boolean
          restoredTimeOnClose: number
          restoredPausedOnClose: boolean
          preservedManualExternalSeekTime: number
          recaptureAfterClipRestoreSucceeded: boolean
          timeAfterPostClipRecapture: number
        }>(`(async () => {
          const priv = window.__priv;
          const video = document.querySelector("video");
          const ccEl = document.getElementById("ccText");
          ccEl.style.display = "block";
          ccEl.textContent = "正常播放第 48 秒台词";
          await video.play();
          video.currentTime = 48.0;
          await new Promise((r) => setTimeout(r, 25));

          // Arm Stitch auto-capture BEFORE opening ClipBar & scrubbing!
          if (!priv.stitchController.isAutoCaptureArmed()) {
            priv.stitchController.toggleAutoCapture();
          }
          await new Promise((r) => setTimeout(r, 30));
          const stitchCountBefore = priv.stitchController.getFrameCount();

          priv.clipController.show();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
          const track = shadow.querySelector(".bs-range-track");
          const startThumb = shadow.querySelector('[data-role="clip-start-thumb"]');
          const endPlusBtn = shadow.querySelector('[data-role="clip-end-plus"]');
          const preset30Btn = shadow.querySelector('[data-role="clip-preset-30"]');
          const pill = shadow.querySelector('[data-role="clip-frame-preview-pill"]');
          const restoreBtn = shadow.querySelector('[data-role="clip-frame-preview-restore-btn"]');

          const tr = track.getBoundingClientRect();
          window.__resetSeekCount();

          // Dispatch 12 rapid pointermove drag events from 33s down to ~18s (10% of 180s)
          startThumb.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, clientX: tr.left + tr.width * (33 / 180), pointerId: 1 }));
          for (let i = 1; i <= 12; i++) {
            const targetRatio = (33 - (15 * i) / 12) / 180;
            // Mutate CC DOM mid-scrub & invoke both CC tick and hard-subtitle frame evaluator to prove 100% isolation!
            ccEl.textContent = "拖动切片预览途经台词 #" + i;
            startThumb.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, composed: true, clientX: tr.left + tr.width * targetRatio, pointerId: 1 }));
            priv.stitchController.pollAutoCcTick();
            await priv.stitchController.evaluateHardSubtitleFrame(performance.now());
          }
          startThumb.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, composed: true, pointerId: 1 }));
          // Let trailing throttle flush settle
          await new Promise((r) => setTimeout(r, 80));

          const statsAfterDrag = window.__getSeekStats();
          const pausedDuringScrub = statsAfterDrag.paused;
          const seekCountDuring12Moves = statsAfterDrag.seekAssignCount;
          const timeAfterDragStart = Math.round(statsAfterDrag.time * 10) / 10;
          const focusPointAfterStartDrag = priv.clipController.getFramePreviewPoint();
          const pillVisibleOnStart = !pill.hidden && startThumb.classList.contains("is-preview-focus");
          const pillTextOnStart = pill.textContent || "";

          // Click End B +1s stepper -> seeks to 49.0s and switches preview indicator to End B
          endPlusBtn.click();
          ccEl.textContent = "微调终点 B 途经台词";
          priv.stitchController.pollAutoCcTick();
          await new Promise((r) => setTimeout(r, 30));
          const timeAfterEndPlus1 = Math.round(window.__getSeekStats().time * 10) / 10;
          const focusPointAfterEndPlus1 = priv.clipController.getFramePreviewPoint();
          const pillTextOnEnd = pill.textContent || "";

          // Keyboard ArrowLeft on startThumb -> seeks Start A -1.0s (17.0s)
          startThumb.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
          await new Promise((r) => setTimeout(r, 30));
          const timeAfterArrowLeft = Math.round(window.__getSeekStats().time * 10) / 10;

          // Click Last 30s preset -> seeks to new Start A (48 - 30 = 18.0s)
          preset30Btn.click();
          await new Promise((r) => setTimeout(r, 30));
          const timeAfterPreset30Start = Math.round(window.__getSeekStats().time * 10) / 10;

          // Click explicit "回到原位置" button -> restores 48.0s and resumes playback without false Stitch capture!
          ccEl.textContent = "正常播放第 48 秒台词";
          restoreBtn.click();
          await new Promise((r) => setTimeout(r, 40));
          const restoredAfterBtn = window.__getSeekStats();

          // Scrub again via +1s, then close ClipBar -> restores 48.0s and playing state automatically!
          endPlusBtn.click();
          await new Promise((r) => setTimeout(r, 30));
          priv.clipController.close();
          await new Promise((r) => setTimeout(r, 40));
          const restoredOnClose = window.__getSeekStats();

          const stitchCountAfterAllScrubs = priv.stitchController.getFrameCount();
          const recentCc = priv.stitchController.getRecentCcEntries();
          const recentCcRecordedScrubLine = recentCc.some((e) => e.text.includes("途经台词"));

          // Abandonment guard: open ClipBar, scrub Start A, then simulate user manually seeking native player outside ClipBar to 95.0s!
          priv.clipController.show();
          await new Promise((r) => requestAnimationFrame(() => r(null)));
          shadow.querySelector('[data-role="clip-start-plus"]').click();
          await new Promise((r) => setTimeout(r, 30));
          // External manual seek (not issued by ClipBar)
          video.currentTime = 95.0;
          await new Promise((r) => setTimeout(r, 30));
          priv.clipController.close();
          await new Promise((r) => setTimeout(r, 30));
          const preservedManualExternalSeekTime = Math.round(window.__getSeekStats().time * 10) / 10;

          // Verify recaptureFrame works cleanly & restores 95.0s after ClipBar preview lifecycle settles!
          const firstFrame = priv.stitchController.frames[0];
          const revBeforeRecap = priv.stitchController.getEditRevision();
          await priv.stitchController.recaptureFrame(firstFrame.id);
          await new Promise((r) => setTimeout(r, 30));
          const recaptureAfterClipRestoreSucceeded = priv.stitchController.getEditRevision() > revBeforeRecap;
          const timeAfterPostClipRecapture = Math.round(window.__getSeekStats().time * 10) / 10;

          return {
            stitchCountBefore,
            stitchCountAfterAllScrubs,
            recentCcRecordedScrubLine,
            pausedDuringScrub,
            seekCountDuring12Moves,
            timeAfterDragStart,
            focusPointAfterStartDrag,
            pillVisibleOnStart,
            pillTextOnStart,
            timeAfterEndPlus1,
            focusPointAfterEndPlus1,
            pillTextOnEnd,
            timeAfterArrowLeft,
            timeAfterPreset30Start,
            restoredTimeViaBtn: Math.round(restoredAfterBtn.time * 10) / 10,
            restoredPausedViaBtn: restoredAfterBtn.paused,
            restoredTimeOnClose: Math.round(restoredOnClose.time * 10) / 10,
            restoredPausedOnClose: restoredOnClose.paused,
            preservedManualExternalSeekTime,
            recaptureAfterClipRestoreSucceeded,
            timeAfterPostClipRecapture
          };
        })()`)

        expect(previewRes.pausedDuringScrub).toBe(true)
        // 12 rapid pointermoves within one frame window are coalesced (strictly < 12 raw seeks!)
        expect(previewRes.seekCountDuring12Moves).toBeGreaterThanOrEqual(1)
        expect(previewRes.seekCountDuring12Moves).toBeLessThan(10)
        expect(previewRes.timeAfterDragStart).toBeCloseTo(18.0, 0)
        expect(previewRes.focusPointAfterStartDrag).toBe("start")
        expect(previewRes.pillVisibleOnStart).toBe(true)
        expect(previewRes.pillTextOnStart).toContain("起点 A")
        expect(previewRes.timeAfterEndPlus1).toBeCloseTo(49.0, 1)
        expect(previewRes.focusPointAfterEndPlus1).toBe("end")
        expect(previewRes.pillTextOnEnd).toContain("终点 B")
        expect(previewRes.timeAfterArrowLeft).toBeCloseTo(previewRes.timeAfterDragStart - 1.0, 1)
        expect(previewRes.timeAfterPreset30Start).toBeCloseTo(18.0, 1)
        expect(previewRes.restoredTimeViaBtn).toBeCloseTo(48.0, 1)
        expect(previewRes.restoredPausedViaBtn).toBe(false)
        expect(previewRes.restoredTimeOnClose).toBeCloseTo(48.0, 1)
        expect(previewRes.restoredPausedOnClose).toBe(false)
        expect(previewRes.preservedManualExternalSeekTime).toBeCloseTo(95.0, 1)
        expect(previewRes.recaptureAfterClipRestoreSucceeded).toBe(true)
        expect(previewRes.timeAfterPostClipRecapture).toBeCloseTo(95.0, 1)
        // ZERO false auto-captures and ZERO polluted CC history!
        expect(previewRes.stitchCountAfterAllScrubs).toBe(previewRes.stitchCountBefore)
        expect(previewRes.recentCcRecordedScrubLine).toBe(false)
      })
    } finally {
      server.close()
    }
  }, 60_000)

  it("item 1484 + R8 N: verifies Micro-menu one-click subtitle toggle, 3-way sync with Popup & Page-embedded Preferences modal (.bs-settings-modal), real PNG/JPG subtitle pixel burn-in vs clean frame when player CC is off, and 1200x773 Stitch Workbench top bar 100% clear of 64px fixed Bilibili header", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    // Bundle popup.ts in-memory (write: false) so parallel Vitest workers loading build/chrome-mv3-prod never race on disk!
    const popupHtmlRaw = readFileSync(resolve(ROOT, "src/popup/popup.html"), "utf8")
    const popupCss = readFileSync(resolve(ROOT, "src/popup/popup.css"), "utf8")
    const popupJs = esbuild.buildSync({
      absWorkingDir: ROOT,
      entryPoints: [resolve(ROOT, "src/popup/popup.ts")],
      bundle: true,
      format: "iife",
      platform: "browser",
      write: false,
      logLevel: "silent"
    }).outputFiles[0].text

    const playerBundle = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { captureVideoFrameSnapshot, resolvePlayerSubtitleRoot } from "./src/core/frame-capturer.ts";
import { resolveShotSubtitleCaptureOptions } from "./src/core/subtitle-adapter.ts";

(window as unknown as { __bootPlayerAndCaptureHelper: () => Promise<void> }).__bootPlayerAndCaptureHelper = async () => {
  const video = document.querySelector("video") as HTMLVideoElement;
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = 640;
  srcCanvas.height = 360;
  const sctx = srcCanvas.getContext("2d")!;
  // Uniform dark slate background (#141820 = rgb(20, 24, 32)) so bright white subtitle pixels stand out unmistakably!
  sctx.fillStyle = "#141820";
  sctx.fillRect(0, 0, 640, 360);

  Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
  Object.defineProperty(video, "videoWidth", { get: () => 640, configurable: true });
  Object.defineProperty(video, "videoHeight", { get: () => 360, configurable: true });
  Object.defineProperty(video, "duration", { get: () => 120, configurable: true });
  Object.defineProperty(video, "currentTime", { get: () => 15, configurable: true });

  const origDrawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img: CanvasImageSource, ...rest: number[]) {
    if (img === video) {
      return (origDrawImage as (...args: unknown[]) => void).apply(this, [srcCanvas, ...rest]);
    }
    return (origDrawImage as (...args: unknown[]) => void).apply(this, [img, ...rest]);
  };

  let defaultShotTriggeredCount = 0;
  const ctrl = new BiliShotPlayerController();
  const origTrigger = (ctrl as unknown as { triggerDefaultAction: () => void }).triggerDefaultAction.bind(ctrl);
  (ctrl as unknown as { triggerDefaultAction: () => void }).triggerDefaultAction = () => {
    defaultShotTriggeredCount++;
    origTrigger();
  };

  await ctrl.init();
  (window as unknown as Record<string, unknown>).__ctrl = ctrl;
  (window as unknown as Record<string, unknown>).__getDefaultShotCount = () => defaultShotTriggeredCount;

  // Real pixel inspector decoding actual exported PNG/JPEG Blob in Chromium!
  (window as unknown as Record<string, unknown>).__countBrightSubtitlePixels = async (format: "png" | "jpeg") => {
    const settings = (ctrl as unknown as { settings: { subtitleCaptureMode: "follow" | "on" | "off"; includeExternalSubtitle: boolean; subtitleRenderStyle: "outline" | "capsule"; jpegQuality: number } }).settings;
    const subRoot = resolvePlayerSubtitleRoot(video);
    const subOpts = resolveShotSubtitleCaptureOptions(settings, subRoot, video);
    const snap = captureVideoFrameSnapshot(video, format, settings.jpegQuality, {
      overlaySubtitle: subOpts.overlaySubtitle,
      respectPlayerSubtitleSwitch: subOpts.respectPlayerSwitch,
      subtitleStyle: settings.subtitleRenderStyle,
      subtitleRoot: subRoot
    });
    const blob = await snap.blobPromise;
    const bmp = await createImageBitmap(blob);
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const cx = c.getContext("2d")!;
    cx.drawImage(bmp, 0, 0);
    bmp.close();
    // Inspect bottom 22% band where external subtitle is rendered
    const y0 = Math.floor(c.height * 0.78);
    const data = cx.getImageData(0, y0, c.width, c.height - y0).data;
    let brightCount = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 180 && data[i + 1] > 180 && data[i + 2] > 180) {
        brightCount++;
      }
    }
    return brightCount;
  };
};
`,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      platform: "browser",
      write: false,
      logLevel: "silent"
    })

    // Embed Popup inside a same-origin iframe sharing the exact same chrome.storage.local bus so we can
    // test real-time 3-way sync across Popup <-> Player Micro-menu <-> Page-embedded Preferences modal (.bs-settings-modal)!
    const popupInlineDoc = popupHtmlRaw
      .replace('<script src="theme-init.js"></script>', "")
      .replace('<link rel="stylesheet" href="popup.css" />', `<style>${popupCss}</style>`)
      .replace(
        '<script src="popup.js"></script>',
        `<script>window.chrome = window.parent.chrome;</script><script>${popupJs}</script>`
      )

    const mainHtml = `<!doctype html><html><head><meta charset="utf-8">
      <style>
        ::-webkit-scrollbar { width: 15px; height: 15px; }
        ::-webkit-scrollbar-thumb { background: #555; }
        html, body { margin: 0; padding: 0; overflow-y: scroll; background: #111; }
        /* Exact Bilibili 64px fixed top header with higher z-index than #playerWrap stacking context! */
        .bili-header__bar {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          height: 64px;
          z-index: 1002;
          background: #ffffff;
          display: flex;
          align-items: center;
          padding: 0 24px;
          box-shadow: 0 2px 4px rgba(0,0,0,0.08);
        }
        .bili-header__bar a { color: #18191c; margin-right: 16px; font-size: 14px; }
        #pageContent { min-height: 1600px; padding-top: 84px; }
        /* Lower stacking context (z-index: 1) reproducing R8 where fixed children inside #bilishot-overlay-host
           paint below .bili-header__bar (z-index: 1002) if their top < 64px! */
        #playerWrap { position: relative; z-index: 1; width: min(880px, 100%); margin: 0 auto; }
        #bilibili-player { position: relative; width: 100%; height: 495px; background: #000; }
        .bpx-player-video-wrap, .bpx-player-video-wrap video { width: 100%; height: 450px; display: block; }
        .bpx-player-subtitle-wrap { position: absolute; left: 0; right: 0; bottom: 54px; display: flex; justify-content: center; pointer-events: none; }
        .bpx-player-subtitle-panel-text { display: block; padding: 2px 10px; color: #fff; font-size: 18px; }
        .bpx-player-control-bottom { position: absolute; left: 0; right: 0; bottom: 0; height: 44px; display: flex; align-items: center; justify-content: flex-end; }
        .bpx-player-control-bottom-right { display: flex; align-items: center; height: 35px; padding-right: 10px; }
      </style>
      <script>
        const sharedStorage = { bilishot_setting_v2_languageMode: "zh" };
        const listeners = [];
        window.chrome = {
          storage: {
            local: {
              get: (_keys, cb) => {
                const snap = JSON.parse(JSON.stringify(sharedStorage));
                if (cb) cb(snap);
                return Promise.resolve(snap);
              },
              set: (items, cb) => {
                const changes = {};
                for (const [k, v] of Object.entries(items)) {
                  changes[k] = { oldValue: sharedStorage[k], newValue: JSON.parse(JSON.stringify(v)) };
                  sharedStorage[k] = JSON.parse(JSON.stringify(v));
                }
                if (cb) cb();
                for (const fn of listeners) fn(changes, "local");
                return Promise.resolve();
              }
            },
            onChanged: {
              addListener: (fn) => listeners.push(fn),
              removeListener: () => {}
            }
          }
        };
      </script>
    </head><body>
      <header class="bili-header__bar">
        <a href="#home" id="biliNavHome">首页</a>
        <a href="#anime" id="biliNavAnime">番剧</a>
        <a href="#live" id="biliNavLive">直播</a>
      </header>
      <div id="pageContent">
        <div id="playerWrap">
          <div id="bilibili-player" class="bpx-player-container">
            <div class="bpx-player-video-wrap"><video></video></div>
            <div class="bpx-player-subtitle-wrap">
              <div class="bpx-player-subtitle-panel-text" id="ccText">台词字幕像素验证 BiliShot</div>
            </div>
            <div class="bpx-player-ctrl-subtitle">
              <div class="bpx-player-ctrl-subtitle-close-switch" id="ccCloseSwitch"></div>
              <div class="bpx-player-ctrl-subtitle-language-item bpx-state-active" id="ccLangZh" data-lan="ai-zh">中文</div>
            </div>
            <div class="bpx-player-control-bottom">
              <div class="bpx-player-control-bottom-right">
                <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
              </div>
            </div>
          </div>
        </div>
        <iframe id="popupFrame" src="/popup.html" style="width:340px;height:620px;border:none;margin-top:24px"></iframe>
      </div>
    </body></html>`

    const server = createServer((req, res) => {
      if (req.url?.startsWith("/popup.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        res.end(popupInlineDoc)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(mainHtml)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const port = (server.address() as { port: number }).port
    const url = `http://127.0.0.1:${port}/video/BV1xx411c7mD/`

    try {
      await runChromeHarness(
        chromePath,
        url,
        async (evalInPage, cdp) => {
          await evalInPage(`${playerBundle.outputFiles[0].text}; window.__bootPlayerAndCaptureHelper()`)
          await waitForPageReady(
            evalInPage,
            `document.getElementById("popupFrame")?.contentDocument?.documentElement?.dataset?.popupReady === "1"`
          )

          // === A) R8 Short-Viewport (1200x773, scrollY = 0) Stitch Workbench & Inline Settings Header Hit-Test ===
          await cdp("Emulation.setDeviceMetricsOverride", {
            width: 1200,
            height: 773,
            deviceScaleFactor: 1,
            mobile: false
          })

          const r8Check = await evalInPage<{
            scrollY: number
            headerOffsetVar: string
            backBtnTop: number
            backBtnBottom: number
            topEdgeDocHitsOverlay: boolean
            midDocHitsOverlay: boolean
            botEdgeDocHitsOverlay: boolean
            topEdgeShadowHitsBackBtn: boolean
            midShadowHitsBackBtn: boolean
            botEdgeShadowHitsBackBtn: boolean
            saveJpgVisibleAndHit: boolean
            savePngVisibleAndHit: boolean
            copyStitchVisibleAndHit: boolean
            settingsCloseTop: number
            settingsCloseHit: boolean
          }>(`(async () => {
            window.scrollTo(0, 0);
            const ctrl = window.__ctrl;
            await ctrl.stitchController.addCurrentFrame({ silent: true });
            await ctrl.stitchController.addCurrentFrame({ silent: true });
            ctrl.stitchController.openWorkbench();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

            const host = document.getElementById("bilishot-overlay-host");
            const shadow = host.shadowRoot;
            const backBtn = shadow.querySelector('[data-role="modal-close-btn"]');
            const br = backBtn.getBoundingClientRect();
            const cx = Math.round(br.left + br.width / 2);
            const yTop = Math.round(br.top + 3);
            const yMid = Math.round(br.top + br.height / 2);
            const yBot = Math.round(br.bottom - 3);

            const docHitsHost = (x, y) => {
              const h = document.elementFromPoint(x, y);
              return Boolean(h && (h === host || host.contains(h)));
            };
            const shadowHitsEl = (el, x, y) => {
              const h = shadow.elementFromPoint(x, y);
              return Boolean(h && (h === el || el.contains(h)));
            };

            const exportBtns = Array.from(shadow.querySelectorAll(".bs-tb-right button"));
            const checkFooterBtnEl = (btn) => {
              if (!btn) return false;
              const r = btn.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0 || r.bottom > window.innerHeight || r.top < 64) return false;
              const bx = Math.round(r.left + r.width / 2);
              const by = Math.round(r.top + r.height / 2);
              return docHitsHost(bx, by) && shadowHitsEl(btn, bx, by);
            };

            const resWorkbench = {
              scrollY: window.scrollY,
              headerOffsetVar: host.style.getPropertyValue("--bs-site-header-offset"),
              backBtnTop: br.top,
              backBtnBottom: br.bottom,
              topEdgeDocHitsOverlay: docHitsHost(cx, yTop),
              midDocHitsOverlay: docHitsHost(cx, yMid),
              botEdgeDocHitsOverlay: docHitsHost(cx, yBot),
              topEdgeShadowHitsBackBtn: shadowHitsEl(backBtn, cx, yTop),
              midShadowHitsBackBtn: shadowHitsEl(backBtn, cx, yMid),
              botEdgeShadowHitsBackBtn: shadowHitsEl(backBtn, cx, yBot),
              saveJpgVisibleAndHit: checkFooterBtnEl(exportBtns[0]),
              savePngVisibleAndHit: checkFooterBtnEl(exportBtns[1]),
              copyStitchVisibleAndHit: checkFooterBtnEl(shadow.querySelector('.bs-tb-right [data-role="stitch-copy-btn"]'))
            };

            ctrl.stitchController.closeWorkbench();
            ctrl.openInlineSettingsModal();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const settingsClose = shadow.querySelector(".bs-settings-modal .bs-modal-header button");
            const sr = settingsClose.getBoundingClientRect();
            const sx = Math.round(sr.left + sr.width / 2);
            const sy = Math.round(sr.top + 3);
            const settingsCloseHit = docHitsHost(sx, sy) && shadowHitsEl(settingsClose, sx, sy);
            settingsClose.click();

            return {
              ...resWorkbench,
              settingsCloseTop: sr.top,
              settingsCloseHit
            };
          })()`)

          expect(r8Check.scrollY).toBe(0)
          expect(r8Check.headerOffsetVar).toBe("64px")
          expect(r8Check.backBtnTop).toBeGreaterThan(64)
          expect(r8Check.topEdgeDocHitsOverlay).toBe(true)
          expect(r8Check.midDocHitsOverlay).toBe(true)
          expect(r8Check.botEdgeDocHitsOverlay).toBe(true)
          expect(r8Check.topEdgeShadowHitsBackBtn).toBe(true)
          expect(r8Check.midShadowHitsBackBtn).toBe(true)
          expect(r8Check.botEdgeShadowHitsBackBtn).toBe(true)
          expect(r8Check.saveJpgVisibleAndHit).toBe(true)
          expect(r8Check.savePngVisibleAndHit).toBe(true)
          expect(r8Check.copyStitchVisibleAndHit).toBe(true)
          expect(r8Check.settingsCloseTop).toBeGreaterThan(64)
          expect(r8Check.settingsCloseHit).toBe(true)

          // === B) Item 1484: Micro-menu quick toggle + 3-way live sync + 295-960px reachability + Real PNG/JPG pixel proof ===
          const subSuite = await evalInPage<{
            initialMenuBadge: string
            initialPopupActive: string
            initialLegacyCheckbox: boolean
            pixelsFollowCcOnPng: number
            pixelsFollowCcOnJpg: number
            pixelsFollowCcClosedWithLingeringDom: number
            menuStillOpenAfterClick1: boolean
            badgeAfterClick1: string
            popupActiveAfterClick1: string
            inlineActiveAfterClick1: string
            pixelsForcedOnEvenWhenSwitchClosed: number
            badgeAfterClick2: string
            popupActiveAfterClick2: string
            popupLegacyCheckboxOff: boolean
            inlineStyleSelectDisabledWhenOff: boolean
            pixelsForcedOffWhenCcActive: number
            badgeAfterPopupClickFollow: string
            inlineActiveAfterPopupClickFollow: string
            badgeAfterInlineClickOn: string
            popupActiveAfterInlineClickOn: string
            defaultShotTriggeredCount: number
          }>(`(async () => {
            const ctrl = window.__ctrl;
            const host = document.getElementById("bilishot-overlay-host");
            const shadow = host.shadowRoot;
            const popupDoc = document.getElementById("popupFrame").contentDocument;

            const getPopupActiveSubMode = () => {
              const btn = popupDoc.querySelector("button[data-subtitle-mode].active");
              return btn ? btn.dataset.subtitleMode || "" : "";
            };
            const getInlineActiveSubMode = () => {
              const btn = shadow.querySelector('[data-setting-group="subtitleCaptureMode"] button.active');
              return btn ? btn.dataset.val || "" : "";
            };
            const getMenuSubItem = () =>
              shadow.querySelector('[data-menu-item="subtitle-mode"]');

            const getMenuSubBadge = () =>
              getMenuSubItem().querySelector(":scope > span:last-child")?.textContent || "";

            // Open BOTH Page-embedded Preferences modal (.bs-settings-modal) and Micro-menu to observe live 3-way sync simultaneously!
            ctrl.openInlineSettingsModal();
            ctrl.openMicroMenu(ctrl.splitWrapEl, { pinned: true, byKeyboard: false });
            await new Promise((r) => setTimeout(r, 30));

            const initialMenuBadge = getMenuSubBadge();
            const initialPopupActive = getPopupActiveSubMode();
            const initialLegacyCheckbox = popupDoc.getElementById("includeExternalSubtitle").checked;

            // 1) Default "follow" with player CC ON -> PNG & JPG both render crisp bright white subtitle pixels!
            const pixelsFollowCcOnPng = await window.__countBrightSubtitlePixels("png");
            const pixelsFollowCcOnJpg = await window.__countBrightSubtitlePixels("jpeg");

            // Turn player CC switch OFF while leaving lingering subtitle text in #ccText -> "follow" MUST export 100% clean frame!
            const closeSwitch = document.getElementById("ccCloseSwitch");
            const langZh = document.getElementById("ccLangZh");
            closeSwitch.classList.add("bpx-state-active");
            closeSwitch.setAttribute("aria-checked", "true");
            langZh.classList.remove("bpx-state-active");
            const pixelsFollowCcClosedWithLingeringDom = await window.__countBrightSubtitlePixels("png");

            // 2) Click Micro-menu subtitle item once: follow -> on ("含字幕：开")
            getMenuSubItem().click();
            await new Promise((r) => setTimeout(r, 40));
            const menuStillOpenAfterClick1 = Boolean(shadow.querySelector(".bs-micro-menu"));
            const badgeAfterClick1 = getMenuSubBadge();
            const popupActiveAfterClick1 = getPopupActiveSubMode();
            const inlineActiveAfterClick1 = getInlineActiveSubMode();
            // Force "on" burns visible DOM text even when closeSwitch has active class
            const pixelsForcedOnEvenWhenSwitchClosed = await window.__countBrightSubtitlePixels("png");

            // Restore player CC active state, then click Micro-menu subtitle item 2nd time: on -> off ("含字幕：关")
            closeSwitch.classList.remove("bpx-state-active");
            closeSwitch.removeAttribute("aria-checked");
            langZh.classList.add("bpx-state-active");
            getMenuSubItem().click();
            await new Promise((r) => setTimeout(r, 40));
            const badgeAfterClick2 = getMenuSubBadge();
            const popupActiveAfterClick2 = getPopupActiveSubMode();
            const popupLegacyCheckboxOff = popupDoc.getElementById("includeExternalSubtitle").checked;
            const inlineStyleSel = Array.from(shadow.querySelectorAll(".bs-settings-modal select")).at(-1);
            const inlineStyleSelectDisabledWhenOff = inlineStyleSel.disabled;
            const pixelsForcedOffWhenCcActive = await window.__countBrightSubtitlePixels("png");

            // 3) Click "随字幕自动" inside Extension Popup -> syncs back to Micro-menu AND open Page-embedded Preferences modal (.bs-settings-modal)!
            popupDoc.getElementById("subModeFollowBtn").click();
            await new Promise((r) => setTimeout(r, 40));
            const badgeAfterPopupClickFollow = getMenuSubBadge();
            const inlineActiveAfterPopupClickFollow = getInlineActiveSubMode();

            // 4) Click "始终带上" inside Page-embedded Preferences modal (.bs-settings-modal) -> syncs back to Extension Popup AND Micro-menu!
            shadow.querySelector('[data-setting-group="subtitleCaptureMode"] button[data-val="on"]').click();
            await new Promise((r) => setTimeout(r, 40));
            ctrl.openMicroMenu(ctrl.splitWrapEl, { pinned: true, byKeyboard: false });
            await new Promise((r) => setTimeout(r, 20));
            const badgeAfterInlineClickOn = getMenuSubBadge();
            const popupActiveAfterInlineClickOn = getPopupActiveSubMode();

            return {
              initialMenuBadge,
              initialPopupActive,
              initialLegacyCheckbox,
              pixelsFollowCcOnPng,
              pixelsFollowCcOnJpg,
              pixelsFollowCcClosedWithLingeringDom,
              menuStillOpenAfterClick1,
              badgeAfterClick1,
              popupActiveAfterClick1,
              inlineActiveAfterClick1,
              pixelsForcedOnEvenWhenSwitchClosed,
              badgeAfterClick2,
              popupActiveAfterClick2,
              popupLegacyCheckboxOff,
              inlineStyleSelectDisabledWhenOff,
              pixelsForcedOffWhenCcActive,
              badgeAfterPopupClickFollow,
              inlineActiveAfterPopupClickFollow,
              badgeAfterInlineClickOn,
              popupActiveAfterInlineClickOn,
              defaultShotTriggeredCount: window.__getDefaultShotCount()
            };
          })()`)

          expect(subSuite.initialMenuBadge).toBe("随字幕自动")
          expect(subSuite.initialPopupActive).toBe("follow")
          expect(subSuite.initialLegacyCheckbox).toBe(true)
          expect(subSuite.pixelsFollowCcOnPng).toBeGreaterThan(200)
          expect(subSuite.pixelsFollowCcOnJpg).toBeGreaterThan(200)
          expect(subSuite.pixelsFollowCcClosedWithLingeringDom).toBe(0)

          expect(subSuite.menuStillOpenAfterClick1).toBe(true)
          expect(subSuite.badgeAfterClick1).toBe("含字幕：开")
          expect(subSuite.popupActiveAfterClick1).toBe("on")
          expect(subSuite.inlineActiveAfterClick1).toBe("on")
          expect(subSuite.pixelsForcedOnEvenWhenSwitchClosed).toBeGreaterThan(200)

          expect(subSuite.badgeAfterClick2).toBe("含字幕：关")
          expect(subSuite.popupActiveAfterClick2).toBe("off")
          expect(subSuite.popupLegacyCheckboxOff).toBe(false)
          expect(subSuite.inlineStyleSelectDisabledWhenOff).toBe(true)
          expect(subSuite.pixelsForcedOffWhenCcActive).toBe(0)

          expect(subSuite.badgeAfterPopupClickFollow).toBe("随字幕自动")
          expect(subSuite.inlineActiveAfterPopupClickFollow).toBe("follow")
          expect(subSuite.badgeAfterInlineClickOn).toBe("含字幕：开")
          expect(subSuite.popupActiveAfterInlineClickOn).toBe("on")
          // Clicking micro-menu subtitle toggle NEVER accidentally fires camera default screenshot!
          expect(subSuite.defaultShotTriggeredCount).toBe(0)

          // Verify Micro-menu reachability & zero camera overlap across 960 / 520 / 390 / 295px (with 15px scrollbar clientWidth)!
          await evalInPage(`(() => {
            if (document.documentElement.clientWidth === window.innerWidth) {
              Object.defineProperty(document.documentElement, "clientWidth", {
                get: () => Math.max(120, window.innerWidth - 15),
                configurable: true
              });
              document.body.style.paddingRight = "15px";
            }
          })()`)
          for (const vw of [960, 520, 390, 295]) {
            await cdp("Emulation.setDeviceMetricsOverride", {
              width: vw,
              height: 700,
              deviceScaleFactor: 1,
              mobile: false
            })
            const menuLayout = await evalInPage<{
              cw: number
              menuLeft: number
              menuRight: number
              overlapsCam: boolean
              subItemHit: boolean
            }>(`(async () => {
              window.scrollTo(0, 0);
              const ctrl = window.__ctrl;
              const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
              const settingsCloseBtn = shadow.querySelector(".bs-settings-modal .bs-modal-header button");
              if (settingsCloseBtn) settingsCloseBtn.click();
              ctrl.closeMicroMenu();
              ctrl.openMicroMenu(ctrl.splitWrapEl, { pinned: true, byKeyboard: false });
              await new Promise((r) => requestAnimationFrame(() => r(null)));
              const menu = shadow.querySelector(".bs-micro-menu");
              const subBtn = shadow.querySelector('[data-menu-item="subtitle-mode"]');
              const mr = menu.getBoundingClientRect();
              const cr = ctrl.cameraBtnEl.getBoundingClientRect();
              const sr = subBtn.getBoundingClientRect();
              const cw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
              const overlapsCam = !(mr.right <= cr.left || mr.left >= cr.right || mr.bottom <= cr.top || mr.top >= cr.bottom);
              const hit = shadow.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2);
              const subItemHit = Boolean(hit && (hit === subBtn || subBtn.contains(hit)));
              return { cw, menuLeft: mr.left, menuRight: mr.right, overlapsCam, subItemHit };
            })()`)
            expect(menuLayout.menuLeft).toBeGreaterThanOrEqual(0)
            expect(menuLayout.menuRight).toBeLessThanOrEqual(menuLayout.cw + 0.5)
            expect(menuLayout.overlapsCam).toBe(false)
            expect(menuLayout.subItemHit).toBe(true)
          }
        },
        "1200,773"
      )
    } finally {
      server.close()
    }
  }, 60_000)

  it("PR #10 R2 Trusted Browser & Real Native <video> Regressions: closes P1-1 spacer teardown (× / Esc / SPA / pagehide / destroy), P1-2 held-drag Esc & src-reset teardown, P2-1 async-storage keyboard menu focus (Enter/Space), P2-2 recaptureFrame & addCurrentFrame concurrency, and P2-4 native Play after range->still preview", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const tmpDir = mkdtempSync(join(tmpdir(), "bilishot-pr10-r2-native-"))
    const webmPath = join(tmpDir, "real-40s.webm")
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=6:duration=40",
        "-c:v",
        "libvpx",
        "-g",
        "6",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-b:v",
        "120k",
        "-cues_to_front",
        "1",
        "-reserve_index_space",
        "50k",
        "-an",
        webmPath
      ],
      { stdio: "pipe" }
    )
    const webmBuf = readFileSync(webmPath)
    const webmDataUrl = `data:video/webm;base64,${webmBuf.toString("base64")}`

    const bundle = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { evaluateClipCompliance } from "./src/core/clipper/compliance.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

// Track active window-level (type, listener) pointer drag registrations so tests prove 0 orphan listeners!
const activeWindowPointerListeners: Array<{ type: string; listener: EventListenerOrEventListenerObject }> = [];
const origWinAdd = window.addEventListener.bind(window);
const origWinRemove = window.removeEventListener.bind(window);
window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
  if (type === "pointermove" || type === "pointerup" || type === "pointercancel") {
    if (!activeWindowPointerListeners.some((e) => e.type === type && e.listener === listener)) {
      activeWindowPointerListeners.push({ type, listener });
    }
  }
  return origWinAdd(type, listener, options);
}) as typeof window.addEventListener;
window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
  if (type === "pointermove" || type === "pointerup" || type === "pointercancel") {
    const idx = activeWindowPointerListeners.findIndex((e) => e.type === type && e.listener === listener);
    if (idx >= 0) activeWindowPointerListeners.splice(idx, 1);
  }
  return origWinRemove(type, listener, options);
}) as typeof window.removeEventListener;

(window as unknown as Record<string, unknown>).__getActiveWindowDragListenerCount = () =>
  activeWindowPointerListeners.length;

// Genuine ASYNCHRONOUS chrome.storage.local bus (onChanged & set resolve on distinct macrotasks, never synchronous!)
const asyncStorage: Record<string, unknown> = {
  bilishot_setting_v2_languageMode: "zh",
  bilishot_setting_v2_clipDockPreference: "external"
};
const asyncStorageListeners: Array<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void> = [];
(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    local: {
      get: (_keys: unknown, cb?: (items: Record<string, unknown>) => void) => {
        const snap = JSON.parse(JSON.stringify(asyncStorage));
        return new Promise((resolve) => {
          setTimeout(() => {
            cb?.(snap);
            resolve(snap);
          }, 8);
        });
      },
      set: (items: Record<string, unknown>, cb?: () => void) => {
        const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: asyncStorage[k], newValue: JSON.parse(JSON.stringify(v)) };
          asyncStorage[k] = JSON.parse(JSON.stringify(v));
        }
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            for (const fn of asyncStorageListeners) {
              fn(changes, "local");
            }
          }, 12);
          setTimeout(() => {
            cb?.();
            resolve();
          }, 26);
        });
      }
    },
    onChanged: {
      addListener: (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void) => {
        asyncStorageListeners.push(fn);
      },
      removeListener: () => {}
    }
  }
};

(window as unknown as { __bootR2Suite: () => Promise<void> }).__bootR2Suite = async () => {
  setLocaleOverride("zh");
  const ctrl = new BiliShotPlayerController();
  let defaultShotCount = 0;
  const origTrigger = (ctrl as unknown as { triggerDefaultAction: () => void }).triggerDefaultAction.bind(ctrl);
  (ctrl as unknown as { triggerDefaultAction: () => void }).triggerDefaultAction = () => {
    defaultShotCount++;
    origTrigger();
  };

  const priv = ctrl as unknown as {
    clipController: {
      getComplianceStatus: () => unknown;
      verifyCurrentMediaNow: () => Promise<unknown>;
      refreshQuickSavePermissionHint: () => Promise<void>;
    };
  };
  // Evaluate real compliance rules against live pathname & real <video> readyState on localhost fixture
  priv.clipController.getComplianceStatus = function () {
    const v = document.querySelector("video") as HTMLVideoElement | null;
    return evaluateClipCompliance({
      url: "https://www.bilibili.com" + window.location.pathname + window.location.search,
      hasMediaKeys: Boolean(v && (v as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys),
      isDrmFlag: false,
      hasPlayableVideo: Boolean(v && v.readyState >= 1)
    });
  };
  // Deterministic public UGC DASH grant (no external network call needed while keeping 100% real native <video>!)
  priv.clipController.verifyCurrentMediaNow = async function () {
    const snap = (this as unknown as { deps: { getMediaSnapshot: () => { bvid: string } } }).deps.getMediaSnapshot();
    const grant = {
      ok: true,
      grantId: "gr_r2_live",
      bvid: snap.bvid || "BV1xx411c7mD",
      cid: 1001,
      authoritativeDurationSec: 40,
      isPublicUgc: true,
      hasDash: true,
      rawHadAudio: true,
      playInfo: {
        pageUrl: window.location.href,
        bvid: snap.bvid || "BV1xx411c7mD",
        cid: 1001,
        routeGeneration: 0,
        durationSec: 40,
        isDrm: false,
        capturedAt: Date.now(),
        dash: {
          durationSec: 40,
          rawHadAudio: true,
          video: [{ id: 80, baseUrl: "https://upos.bilivideo.com/v.m4s", codecs: "avc1.640032", mimeType: "video/mp4", width: 1280, height: 720 }],
          audio: [{ id: 30280, baseUrl: "https://upos.bilivideo.com/a.m4s", codecs: "mp4a.40.2", mimeType: "audio/mp4" }]
        }
      }
    };
    (this as unknown as { verifiedMedia: unknown; preferredEngine: string }).verifiedMedia = { snapshot: snap, grant };
    (this as unknown as { preferredEngine: string }).preferredEngine = "dash";
    return grant;
  };
  priv.clipController.refreshQuickSavePermissionHint = async function () {
    (this as unknown as { hasQuickSavePerm: boolean }).hasQuickSavePerm = true;
  };

  await ctrl.init();
  (window as unknown as Record<string, unknown>).__ctrl = ctrl;
  (window as unknown as Record<string, unknown>).__getDefaultShotCount = () => defaultShotCount;
};
`,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      platform: "browser",
      write: false,
      logLevel: "silent"
    })

    const html = `<!doctype html><html><head><meta charset="utf-8">
      <style>
        html, body { margin: 0; padding: 0; background: #111; color: #eee; font-family: sans-serif; }
        #pageWrap { width: 960px; margin: 20px auto 600px; }
        #playerWrap { position: relative; width: 760px; }
        #bilibili-player { position: relative; width: 760px; height: 460px; background: #000; }
        .bpx-player-video-wrap, .bpx-player-video-wrap video { width: 760px; height: 416px; display: block; }
        .bpx-player-subtitle-wrap { position: absolute; left: 0; right: 0; bottom: 52px; display: flex; justify-content: center; pointer-events: none; }
        .bpx-player-subtitle-panel-text { display: block; padding: 2px 8px; color: #fff; }
        .bpx-player-control-bottom { position: absolute; left: 0; right: 0; bottom: 0; height: 44px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; }
        .bpx-player-ctrl-play { width: 32px; height: 26px; background: #222; color: #fff; border: 1px solid #555; cursor: pointer; }
        .bpx-player-control-bottom-right { display: flex; align-items: center; height: 35px; }
        .video-toolbar-container { height: 52px; margin-top: 12px; background: #1d2129; display: flex; align-items: center; padding: 0 16px; }
      </style>
    </head><body>
      <div id="pageWrap">
        <div id="playerWrap">
          <div id="bilibili-player" class="bpx-player-container">
            <div class="bpx-player-video-wrap"><video id="nativeVideo" src="${webmDataUrl}" muted preload="auto"></video></div>
            <video id="backupPreloadedVideo" src="${webmDataUrl}" muted preload="auto" hidden></video>
            <div class="bpx-player-subtitle-wrap"><div class="bpx-player-subtitle-panel-text" id="ccText">真实媒体回归字幕</div></div>
            <div class="bpx-player-control-bottom">
              <button type="button" class="bpx-player-ctrl-play" id="nativePlayBtn">Play</button>
              <div class="bpx-player-control-bottom-right">
                <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
              </div>
            </div>
          </div>
        </div>
        <div class="video-toolbar-container" id="likeToolbar">点赞 · 投币 · 收藏</div>
      </div>
      <script>
        document.getElementById("nativePlayBtn").addEventListener("click", () => {
          const v = document.getElementById("nativeVideo");
          if (v.paused) v.play();
          else v.pause();
        });
      </script>
    </body></html>`

    const server = createServer((req, res) => {
      if (req.url?.startsWith("/video.webm")) {
        const range = req.headers.range
        if (range) {
          const m = /bytes=(\d+)-(\d*)/.exec(range)
          if (m) {
            const start = Number(m[1])
            const end = m[2] ? Math.min(webmBuf.length - 1, Number(m[2])) : webmBuf.length - 1
            res.writeHead(206, {
              "Content-Type": "video/webm",
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes ${start}-${end}/${webmBuf.length}`,
              "Content-Length": end - start + 1,
              Connection: "close"
            })
            res.end(webmBuf.subarray(start, end + 1))
            return
          }
        }
        res.writeHead(200, {
          "Content-Type": "video/webm",
          "Accept-Ranges": "bytes",
          "Content-Length": webmBuf.length,
          Connection: "close"
        })
        res.end(webmBuf)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const port = (server.address() as { port: number }).port
    const url = `http://127.0.0.1:${port}/video/BV1xx411c7mD/`

    try {
      await runChromeHarness(
        chromePath,
        url,
        async (evalInPage, cdp) => {
          await cdp("Emulation.setDeviceMetricsOverride", {
            width: 1200,
            height: 773,
            deviceScaleFactor: 1,
            mobile: false
          })
          await waitForPageReady(
            evalInPage,
            `(() => { const v = document.querySelector("video"); return Boolean(v && v.readyState >= 2 && v.duration >= 35); })()`
          )
          await evalInPage(`${bundle.outputFiles[0].text}; window.__bootR2Suite()`)

          const cdpKey = async (
            key: string,
            code: string,
            windowsVirtualKeyCode: number,
            modifiers = 0
          ) => {
            const charText = key === "Enter" ? "\r" : key.length === 1 && modifiers === 0 ? key : undefined
            await cdp("Input.dispatchKeyEvent", {
              type: "keyDown",
              key,
              code,
              windowsVirtualKeyCode,
              nativeVirtualKeyCode: windowsVirtualKeyCode,
              modifiers,
              ...(charText ? { text: charText, unmodifiedText: charText } : {})
            })
            await cdp("Input.dispatchKeyEvent", {
              type: "keyUp",
              key,
              code,
              windowsVirtualKeyCode,
              nativeVirtualKeyCode: windowsVirtualKeyCode,
              modifiers
            })
          }

          const cdpClickCenter = async (inShadow: boolean, selector: string) => {
            const pt = await evalInPage<{ x: number; y: number } | null>(`(() => {
              const root = ${inShadow ? 'document.getElementById("bilishot-overlay-host")?.shadowRoot' : "document"};
              const el = root?.querySelector(${JSON.stringify(selector)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`)
            expect(pt).not.toBeNull()
            await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt!.x, y: pt!.y })
            await cdp("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: pt!.x,
              y: pt!.y,
              button: "left",
              buttons: 1,
              clickCount: 1
            })
            await cdp("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: pt!.x,
              y: pt!.y,
              button: "left",
              buttons: 0,
              clickCount: 1
            })
          }

          const readLayoutMetrics = () =>
            evalInPage<{
              spacerCount: number
              toolbarDocY: number
              clipOpen: boolean
              activeDragListeners: number
            }>(`(() => {
              const tool = document.getElementById("likeToolbar");
              const shadow = document.getElementById("bilishot-overlay-host")?.shadowRoot;
              return {
                spacerCount: document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length,
                toolbarDocY: Math.round(tool.getBoundingClientRect().top + window.scrollY),
                clipOpen: Boolean(shadow?.querySelector(".bs-clip-bar")),
                activeDragListeners: window.__getActiveWindowDragListenerCount()
              };
            })()`)

          // =========================================================================
          // 1) [P2-1] Real keyboard ArrowDown + 3x Enter + Space on "截图含字幕"
          //           with genuine async chrome.storage.onChanged & async saveSettings!
          // =========================================================================
          await evalInPage(`(() => {
            const chev = document.querySelector(".bpx-player-ctrl-bilishot-more");
            chev.focus({ preventScroll: true });
          })()`)
          await cdpKey("ArrowDown", "ArrowDown", 40)
          for (let i = 0; i < 3; i++) {
            await cdpKey("ArrowDown", "ArrowDown", 40)
          }

          const beforeMenuKb = await evalInPage<{
            focusedItem: string | null
            badge: string
          }>(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const btn = shadow.querySelector('[data-menu-item="subtitle-mode"]');
            window.__subBtnRef = btn;
            return {
              focusedItem: shadow.activeElement?.dataset?.menuItem || null,
              badge: btn.querySelector(":scope > span:last-child")?.textContent || ""
            };
          })()`)
          expect(beforeMenuKb.focusedItem).toBe("subtitle-mode")
          expect(beforeMenuKb.badge).toBe("随字幕自动")

          const readSettledMenuKb = async () => {
            // Wait >60ms so BOTH 12ms storage.onChanged AND 26ms saveSettingsStrict.then() have fired!
            await new Promise((r) => setTimeout(r, 75))
            return evalInPage<{
              focusedItem: string | null
              docActiveTag: string
              sameNodePreserved: boolean
              hasSvgIcon: boolean
              labelText: string
              badge: string
              ariaLabel: string
              shotCount: number
              videoPaused: boolean
            }>(`(() => {
              const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
              const btn = shadow.querySelector('[data-menu-item="subtitle-mode"]');
              const v = document.querySelector("video");
              return {
                focusedItem: shadow.activeElement?.dataset?.menuItem || null,
                docActiveTag: document.activeElement?.id || document.activeElement?.tagName || "",
                sameNodePreserved: btn === window.__subBtnRef,
                hasSvgIcon: Boolean(btn?.querySelector(".bs-icon-slot svg")),
                labelText: btn?.querySelector('[data-role="menu-item-label"]')?.textContent || "",
                badge: btn?.querySelector(":scope > span:last-child")?.textContent || "",
                ariaLabel: btn?.getAttribute("aria-label") || "",
                shotCount: window.__getDefaultShotCount(),
                videoPaused: v.paused
              };
            })()`)
          }

          // Enter #1: follow -> on
          await cdpKey("Enter", "Enter", 13)
          const kb1 = await readSettledMenuKb()
          expect(kb1.badge).toBe("含字幕：开")
          expect(kb1.labelText).toBe("截图含字幕")
          expect(kb1.hasSvgIcon).toBe(true)
          expect(kb1.focusedItem).toBe("subtitle-mode")
          expect(kb1.sameNodePreserved).toBe(true)
          expect(kb1.ariaLabel).toBe("截图含字幕：含字幕：开")

          // Enter #2: on -> off
          await cdpKey("Enter", "Enter", 13)
          const kb2 = await readSettledMenuKb()
          expect(kb2.badge).toBe("含字幕：关")
          expect(kb2.labelText).toBe("截图含字幕")
          expect(kb2.hasSvgIcon).toBe(true)
          expect(kb2.focusedItem).toBe("subtitle-mode")
          expect(kb2.sameNodePreserved).toBe(true)
          expect(kb2.ariaLabel).toBe("截图含字幕：含字幕：关")

          // Enter #3: off -> follow
          await cdpKey("Enter", "Enter", 13)
          const kb3 = await readSettledMenuKb()
          expect(kb3.badge).toBe("随字幕自动")
          expect(kb3.labelText).toBe("截图含字幕")
          expect(kb3.hasSvgIcon).toBe(true)
          expect(kb3.focusedItem).toBe("subtitle-mode")
          expect(kb3.sameNodePreserved).toBe(true)

          // Space #4: follow -> on (must NOT leak Space to video or lose focus!)
          await cdpKey(" ", "Space", 32)
          const kb4 = await readSettledMenuKb()
          expect(kb4.badge).toBe("含字幕：开")
          expect(kb4.labelText).toBe("截图含字幕")
          expect(kb4.hasSvgIcon).toBe(true)
          expect(kb4.focusedItem).toBe("subtitle-mode")
          expect(kb4.sameNodePreserved).toBe(true)
          expect(kb4.shotCount).toBe(0)
          expect(kb4.videoPaused).toBe(true)

          // Forced rebuild fallback check: even if DOM is rebuilt completely, focus restores to subtitle-mode!
          const afterForcedRebuildFocus = await evalInPage<string | null>(`(() => {
            const ctrl = window.__ctrl;
            ctrl.renderMicroMenuContent({ forceRebuild: true });
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            return shadow.activeElement?.dataset?.menuItem || null;
          })()`)
          expect(afterForcedRebuildFocus).toBe("subtitle-mode")
          await cdpKey("Escape", "Escape", 27)

          // =========================================================================
          // 2) [P1-1] Zero external spacer leak across ×, handle-Esc, SPA pushState, and pagehide
          // =========================================================================
          const baseline = await readLayoutMetrics()
          expect(baseline.spacerCount).toBe(0)
          expect(baseline.clipOpen).toBe(false)

          // 2a: Open via Alt+X -> external spacer pushes toolbar down; click × -> 0 spacers & exact baseline Y!
          await cdpKey("x", "KeyX", 88, 1)
          await new Promise((r) => setTimeout(r, 80))
          const openMetrics = await readLayoutMetrics()
          expect(openMetrics.clipOpen).toBe(true)
          expect(openMetrics.spacerCount).toBe(1)
          expect(openMetrics.toolbarDocY).toBeGreaterThan(baseline.toolbarDocY + 120)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 80))
          const afterCloseX = await readLayoutMetrics()
          expect(afterCloseX.clipOpen).toBe(false)
          expect(afterCloseX.spacerCount).toBe(0)
          expect(afterCloseX.toolbarDocY).toBe(baseline.toolbarDocY)

          // 2b: Open -> focus End B thumb -> ArrowRight -> Escape -> 0 spacers & exact baseline Y!
          await cdpKey("x", "KeyX", 88, 1)
          await new Promise((r) => setTimeout(r, 80))
          await evalInPage(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            shadow.querySelector('[data-role="clip-end-thumb"]').focus({ preventScroll: true });
          })()`)
          await cdpKey("ArrowRight", "ArrowRight", 39)
          await new Promise((r) => setTimeout(r, 60))
          await cdpKey("Escape", "Escape", 27)
          await new Promise((r) => setTimeout(r, 100))
          const afterCloseEsc = await readLayoutMetrics()
          expect(afterCloseEsc.clipOpen).toBe(false)
          expect(afterCloseEsc.spacerCount).toBe(0)
          expect(afterCloseEsc.toolbarDocY).toBe(baseline.toolbarDocY)

          // 2c: Open -> same-document SPA BV route change via history.pushState -> 0 spacers & exact baseline Y!
          await cdpKey("x", "KeyX", 88, 1)
          await new Promise((r) => setTimeout(r, 80))
          expect((await readLayoutMetrics()).spacerCount).toBe(1)
          await evalInPage(`(() => {
            history.pushState(null, "", "/video/BV1XE411K7Rw/");
          })()`)
          await new Promise((r) => setTimeout(r, 80))
          const afterSpa = await readLayoutMetrics()
          expect(afterSpa.clipOpen).toBe(false)
          expect(afterSpa.spacerCount).toBe(0)
          expect(afterSpa.toolbarDocY).toBe(baseline.toolbarDocY)

          // =========================================================================
          // 3) [P1-2] Held B-handle drag -> press Escape mid-drag -> move mouse -> release mouse
          //           AND video src reset mid-drag -> 0 seeks, 0 pauses, 0 orphan window listeners!
          // =========================================================================
          await evalInPage(`(async () => {
            const v = document.querySelector("video");
            v.pause();
            await new Promise((resolve) => {
              if (Math.abs(v.currentTime - 10.0) < 0.05) { resolve(); return; }
              v.addEventListener("seeked", () => resolve(), { once: true });
              v.currentTime = 10.0;
            });
          })()`)

          await cdpKey("x", "KeyX", 88, 1)
          await new Promise((r) => setTimeout(r, 80))
          const endThumbPt = await evalInPage<{ x: number; y: number }>(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const b = shadow.querySelector('[data-role="clip-end-thumb"]');
            b.focus({ preventScroll: true });
            const r = b.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`)

          // Press and hold left mouse button on End B handle, drag +120px right
          await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: endThumbPt.x, y: endThumbPt.y })
          await cdp("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: endThumbPt.x,
            y: endThumbPt.y,
            button: "left",
            buttons: 1,
            clickCount: 1
          })
          await cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: endThumbPt.x + 120,
            y: endThumbPt.y,
            button: "left",
            buttons: 1
          })
          await new Promise((r) => setTimeout(r, 120))

          const midDragState = await evalInPage<{ time: number; dragListeners: number }>(`(() => ({
            time: document.querySelector("video").currentTime,
            dragListeners: window.__getActiveWindowDragListenerCount()
          }))()`)
          expect(midDragState.time).toBeGreaterThan(13.0)
          expect(midDragState.dragListeners).toBe(3)

          // WITHOUT releasing mouse button, press Escape!
          await cdpKey("Escape", "Escape", 27)
          await new Promise((r) => setTimeout(r, 140))

          const rightAfterEsc = await evalInPage<{
            clipOpen: boolean
            spacerCount: number
            dragListeners: number
            restoredTime: number
            stitchLocked: boolean
          }>(`(() => {
            const v = document.querySelector("video");
            let postEscSeeks = 0;
            let postEscPauses = 0;
            v.addEventListener("seeking", () => { postEscSeeks++; });
            v.addEventListener("pause", () => { postEscPauses++; });
            window.__readPostEscCounters = () => ({
              postEscSeeks,
              postEscPauses,
              time: v.currentTime,
              dragListeners: window.__getActiveWindowDragListenerCount(),
              stitchLocked: window.__ctrl.clipController.isControllingVideo()
            });
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            return {
              clipOpen: Boolean(shadow.querySelector(".bs-clip-bar")),
              spacerCount: document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length,
              dragListeners: window.__getActiveWindowDragListenerCount(),
              restoredTime: v.currentTime,
              stitchLocked: window.__ctrl.clipController.isControllingVideo()
            };
          })()`)
          expect(rightAfterEsc.clipOpen).toBe(false)
          expect(rightAfterEsc.spacerCount).toBe(0)
          expect(rightAfterEsc.dragListeners).toBe(0)
          expect(rightAfterEsc.restoredTime).toBeCloseTo(10.0, 0)
          expect(rightAfterEsc.stitchLocked).toBe(false)

          // Continue moving held mouse +140px further right, then release mouse button!
          await cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: endThumbPt.x + 260,
            y: endThumbPt.y,
            button: "left",
            buttons: 1
          })
          await new Promise((r) => setTimeout(r, 100))
          await cdp("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: endThumbPt.x + 260,
            y: endThumbPt.y,
            button: "left",
            buttons: 0,
            clickCount: 1
          })
          await new Promise((r) => setTimeout(r, 100))

          const afterHeldMoveAndRelease = await evalInPage<{
            postEscSeeks: number
            postEscPauses: number
            time: number
            dragListeners: number
            stitchLocked: boolean
          }>(`window.__readPostEscCounters()`)
          expect(afterHeldMoveAndRelease.postEscSeeks).toBe(0)
          expect(afterHeldMoveAndRelease.postEscPauses).toBe(0)
          expect(afterHeldMoveAndRelease.dragListeners).toBe(0)
          expect(afterHeldMoveAndRelease.time).toBeCloseTo(10.0, 0)
          expect(afterHeldMoveAndRelease.stitchLocked).toBe(false)

          // Also verify pagehide while ClipBar is open & dragging cleans spacer + listeners synchronously inside pagehide!
          await cdpKey("x", "KeyX", 88, 1)
          await new Promise((r) => setTimeout(r, 80))
          const thumbPt2 = await evalInPage<{ x: number; y: number }>(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const b = shadow.querySelector('[data-role="clip-end-thumb"]');
            const r = b.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`)
          await cdp("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: thumbPt2.x,
            y: thumbPt2.y,
            button: "left",
            buttons: 1,
            clickCount: 1
          })
          const pagehideProbe = await evalInPage<{
            barInBubbleObserver: boolean
            spacersInBubbleObserver: number
            dragListenersAfterPagehide: number
            toolbarDocY: number
          }>(`(() => {
            let barInBubbleObserver = true;
            let spacersInBubbleObserver = -1;
            window.addEventListener("pagehide", () => {
              const shadow = document.getElementById("bilishot-overlay-host")?.shadowRoot;
              barInBubbleObserver = Boolean(shadow?.querySelector(".bs-clip-bar"));
              spacersInBubbleObserver = document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length;
            }, { once: true });
            window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
            const tool = document.getElementById("likeToolbar");
            return {
              barInBubbleObserver,
              spacersInBubbleObserver,
              dragListenersAfterPagehide: window.__getActiveWindowDragListenerCount(),
              toolbarDocY: Math.round(tool.getBoundingClientRect().top + window.scrollY)
            };
          })()`)
          await cdp("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: thumbPt2.x,
            y: thumbPt2.y,
            button: "left",
            buttons: 0,
            clickCount: 1
          })
          expect(pagehideProbe.barInBubbleObserver).toBe(false)
          expect(pagehideProbe.spacersInBubbleObserver).toBe(0)
          expect(pagehideProbe.dragListenersAfterPagehide).toBe(0)
          expect(pagehideProbe.toolbarDocY).toBe(baseline.toolbarDocY)

          // =========================================================================
          // 4) [P2-4] Playing <video> -> open ClipBar -> Preview range playback -> B +1s freeze-frame
          //           -> click native Play -> immediately exits freeze-frame & close NEVER rolls back!
          // =========================================================================
          await evalInPage(`(async () => {
            const v = document.querySelector("video");
            await new Promise((resolve, reject) => {
              if (Math.abs(v.currentTime - 16.0) < 0.05) { resolve(); return; }
              const t = setTimeout(() => reject(new Error("timeout: seek 16.0 (time=" + v.currentTime + ")")), 2500);
              v.addEventListener("seeked", () => { clearTimeout(t); resolve(); }, { once: true });
              v.currentTime = 16.0;
            });
            await v.play();
          })()`)
          await new Promise((r) => setTimeout(r, 120))

          await cdpKey("x", "KeyX", 88, 1)
          await new Promise((r) => setTimeout(r, 80))
          // Click Preview on already-playing video!
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          await new Promise((r) => setTimeout(r, 150))
          // Directly nudge B +1s -> converts range playback into freeze-frame preview!
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          await new Promise((r) => setTimeout(r, 120))

          const frozenBeforeNativePlay = await evalInPage<{
            paused: boolean
            framePoint: string | null
            pillHidden: boolean
          }>(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const pill = shadow.querySelector('[data-role="clip-frame-preview-pill"]');
            return {
              paused: document.querySelector("video").paused,
              framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
              pillHidden: pill.hidden
            };
          })()`)
          expect(frozenBeforeNativePlay.paused).toBe(true)
          expect(frozenBeforeNativePlay.framePoint).toBe("end")
          expect(frozenBeforeNativePlay.pillHidden).toBe(false)

          // Real trusted click on native player Play button!
          await cdpClickCenter(false, "#nativePlayBtn")
          await new Promise((r) => setTimeout(r, 100))

          const afterNativePlay = await evalInPage<{
            paused: boolean
            timeAtPlayResume: number
            framePoint: string | null
            pillHidden: boolean
            controllingVideo: boolean
          }>(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const pill = shadow.querySelector('[data-role="clip-frame-preview-pill"]');
            const v = document.querySelector("video");
            return {
              paused: v.paused,
              timeAtPlayResume: v.currentTime,
              framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
              pillHidden: pill.hidden,
              controllingVideo: window.__ctrl.clipController.isControllingVideo()
            };
          })()`)
          expect(afterNativePlay.paused).toBe(false)
          expect(afterNativePlay.framePoint).toBeNull()
          expect(afterNativePlay.pillHidden).toBe(true)
          expect(afterNativePlay.controllingVideo).toBe(false)

          // Let video advance naturally, then close ClipBar -> MUST NOT jump back to 16.0s!
          await new Promise((r) => setTimeout(r, 260))
          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 140))

          const afterCloseFollowingNativePlay = await evalInPage<{
            paused: boolean
            time: number
            spacerCount: number
          }>(`(() => {
            const v = document.querySelector("video");
            return {
              paused: v.paused,
              time: v.currentTime,
              spacerCount: document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length
            };
          })()`)
          expect(afterCloseFollowingNativePlay.paused).toBe(false)
          expect(afterCloseFollowingNativePlay.time).toBeGreaterThanOrEqual(
            afterNativePlay.timeAtPlayResume
          )
          expect(afterCloseFollowingNativePlay.spacerCount).toBe(0)

          // =========================================================================
          // 5) [P2-2] Concurrency:
          //    (A) recaptureFrame in-flight when ClipBar preview triggers -> recapture commits cleanly,
          //        then ClipBar preview applies & restores true pre-recapture origin; while locked, recapture is blocked.
          //    (B) addCurrentFrame async encoding in-flight when ClipBar preview lock toggles -> late frame dropped!
          // =========================================================================
          const concurrencyRes = await evalInPage<{
            recapCommittedDuringConcurrentClipPreview: boolean
            recapFrameTimestampPreserved: number
            clipDeferredPreviewLandedOnEndB: boolean
            clipDeferredPreviewTime: number
            concurrentRecapWhileClipLockedBlocked: boolean
            restoredOriginAfterConcurrentFlow: number
            frameCountBeforeLateEncode: number
            lateAddResultWhenLockedMidEncode: boolean
            frameCountAfterLateEncode: number
          }>(`(async () => {
            const ctrl = window.__ctrl;
            const sc = ctrl.stitchController;
            const cc = ctrl.clipController;
            const v = document.querySelector("video");
            v.pause();

            const seekAndWait = (sec) =>
              new Promise((resolve, reject) => {
                if (Math.abs(v.currentTime - sec) < 0.05) { resolve(); return; }
                const t = setTimeout(() => reject(new Error("timeout: seekAndWait " + sec + " (cur=" + v.currentTime + ")")), 2500);
                v.addEventListener("seeked", () => { clearTimeout(t); resolve(); }, { once: true });
                v.currentTime = sec;
              });

            await seekAndWait(6.0);
            await sc.addCurrentFrame({ silent: true });
            await seekAndWait(14.0);
            await sc.addCurrentFrame({ silent: true });
            await seekAndWait(25.0);

            const frame0 = sc.frames[0];
            const revBefore = sc.getEditRevision();

            const origToBlob = HTMLCanvasElement.prototype.toBlob;
            let blobDelayMs = 200;
            let notifyBlobStarted = null;
            HTMLCanvasElement.prototype.toBlob = function (cb, type, quality) {
              if (blobDelayMs > 0) {
                const fn = notifyBlobStarted;
                notifyBlobStarted = null;
                if (fn) fn();
                setTimeout(() => origToBlob.call(this, cb, type, quality), blobDelayMs);
                return;
              }
              return origToBlob.call(this, cb, type, quality);
            };

            try {
              // (A) Launch recaptureFrame(frame0.id) (seeks to 6.0s, enters 200ms async PNG blob encode)
              const enteredEncode = new Promise((resolve, reject) => {
                const t = setTimeout(() => reject(new Error("timeout: enteredEncode A (inFlight=" + sc.isRecaptureInFlight() + ", frames=" + sc.getFrameCount() + ")")), 2500);
                notifyBlobStarted = () => { clearTimeout(t); resolve(); };
              });
              const recapPromise = sc.recaptureFrame(frame0.id);
              await enteredEncode;

              // While recaptureFrame is actively in-flight at 6.0s, open ClipBar (origin = 25.0s!) & click B +1s (26.0s)!
              cc.show();
              const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
              shadow.querySelector('[data-role="clip-end-plus"]').click();

              await recapPromise;
              // Allow deferred preview promise chain + native seek to 26.0s to settle
              await new Promise((r) => setTimeout(r, 140));

              const recapCommittedDuringConcurrentClipPreview = sc.getEditRevision() > revBefore;
              const recapFrameTimestampPreserved = Math.round(sc.frames[0].timestampSec);
              const clipDeferredPreviewLandedOnEndB = cc.getFramePreviewPoint() === "end";
              const clipDeferredPreviewTime = Math.round(v.currentTime);

              // Reverse direction: while ClipBar holds preview lock at 26.0s, concurrent recaptureFrame MUST be refused!
              const revWhileLocked = sc.getEditRevision();
              await sc.recaptureFrame(frame0.id);
              const concurrentRecapWhileClipLockedBlocked =
                sc.getEditRevision() === revWhileLocked && Math.round(v.currentTime) === 26;

              // Close ClipBar -> restores true pre-recapture origin (25.0s)!
              cc.close();
              await new Promise((r) => setTimeout(r, 120));
              const restoredOriginAfterConcurrentFlow = Math.round(v.currentTime);

              // (B) Start async addCurrentFrame, then engage (and even release!) ClipBar preview lock mid-encode!
              blobDelayMs = 220;
              const enteredAddEncode = new Promise((resolve, reject) => {
                const t = setTimeout(() => reject(new Error("timeout: enteredAddEncode B")), 2500);
                notifyBlobStarted = () => { clearTimeout(t); resolve(); };
              });
              const frameCountBeforeLateEncode = sc.getFrameCount();
              const lateAddPromise = sc.addCurrentFrame({ silent: true });
              await enteredAddEncode;

              // Engage ClipBar preview lock mid-encode AND release it before 220ms finishes -> epoch MUST still reject!
              cc.show();
              document.getElementById("bilishot-overlay-host").shadowRoot.querySelector('[data-role="clip-end-plus"]').click();
              await new Promise((r) => setTimeout(r, 40));
              cc.close();

              const lateAddResultWhenLockedMidEncode = await lateAddPromise;
              const frameCountAfterLateEncode = sc.getFrameCount();

              return {
                recapCommittedDuringConcurrentClipPreview,
                recapFrameTimestampPreserved,
                clipDeferredPreviewLandedOnEndB,
                clipDeferredPreviewTime,
                concurrentRecapWhileClipLockedBlocked,
                restoredOriginAfterConcurrentFlow,
                frameCountBeforeLateEncode,
                lateAddResultWhenLockedMidEncode,
                frameCountAfterLateEncode
              };
            } finally {
              HTMLCanvasElement.prototype.toBlob = origToBlob;
            }
          })()`)

          expect(concurrencyRes.recapCommittedDuringConcurrentClipPreview).toBe(true)
          expect(concurrencyRes.recapFrameTimestampPreserved).toBe(6)
          expect(concurrencyRes.clipDeferredPreviewLandedOnEndB).toBe(true)
          expect(concurrencyRes.clipDeferredPreviewTime).toBe(26)
          expect(concurrencyRes.concurrentRecapWhileClipLockedBlocked).toBe(true)
          expect(concurrencyRes.restoredOriginAfterConcurrentFlow).toBe(25)
          expect(concurrencyRes.frameCountBeforeLateEncode).toBe(2)
          expect(concurrencyRes.lateAddResultWhenLockedMidEncode).toBe(false)
          expect(concurrencyRes.frameCountAfterLateEncode).toBe(2)

          // =========================================================================
          // 6) [P1-2 & P1-1] Video src reset (emptied) mid-drag + final controller.destroy() teardown
          // =========================================================================
          await cdpKey("x", "KeyX", 88, 1)
          await new Promise((r) => setTimeout(r, 80))
          const thumbPtSrc = await evalInPage<{ x: number; y: number }>(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const b = shadow.querySelector('[data-role="clip-end-thumb"]');
            const r = b.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`)
          await cdp("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: thumbPtSrc.x,
            y: thumbPtSrc.y,
            button: "left",
            buttons: 1,
            clickCount: 1
          })
          expect(
            await evalInPage<number>(`window.__getActiveWindowDragListenerCount()`)
          ).toBe(3)
          await evalInPage(`(async () => {
            const v = document.getElementById("nativeVideo");
            await new Promise((resolve) => {
              v.addEventListener("emptied", () => resolve(), { once: true });
              v.src = "/video.webm?v=2";
              v.load();
            });
          })()`)
          await cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: thumbPtSrc.x + 180,
            y: thumbPtSrc.y,
            button: "left",
            buttons: 1
          })
          await cdp("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: thumbPtSrc.x + 180,
            y: thumbPtSrc.y,
            button: "left",
            buttons: 0,
            clickCount: 1
          })
          await new Promise((r) => setTimeout(r, 60))
          const afterSrcResetMidDrag = await evalInPage<{
            clipOpen: boolean
            spacerCount: number
            dragListeners: number
            newVideoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            return {
              clipOpen: Boolean(shadow.querySelector(".bs-clip-bar")),
              spacerCount: document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length,
              dragListeners: window.__getActiveWindowDragListenerCount(),
              newVideoTime: v.currentTime
            };
          })()`)
          expect(afterSrcResetMidDrag.clipOpen).toBe(false)
          expect(afterSrcResetMidDrag.spacerCount).toBe(0)
          expect(afterSrcResetMidDrag.dragListeners).toBe(0)
          expect(afterSrcResetMidDrag.newVideoTime).toBeLessThan(1.0)

          // Swap in preloaded backup <video> (readyState >= 2), open ClipBar externally, and verify controller.destroy()!
          await evalInPage(`(() => {
            const oldV = document.getElementById("nativeVideo");
            const backup = document.getElementById("backupPreloadedVideo");
            backup.hidden = false;
            oldV.replaceWith(backup);
          })()`)
          await new Promise((r) => setTimeout(r, 40))
          await cdpKey("x", "KeyX", 88, 1)
          await new Promise((r) => setTimeout(r, 80))
          expect((await readLayoutMetrics()).spacerCount).toBe(1)
          await evalInPage(`window.__ctrl.destroy()`)
          await new Promise((r) => setTimeout(r, 50))
          const afterDestroy = await readLayoutMetrics()
          expect(afterDestroy.clipOpen).toBe(false)
          expect(afterDestroy.spacerCount).toBe(0)
          expect(afterDestroy.toolbarDocY).toBe(baseline.toolbarDocY)
          expect(afterDestroy.activeDragListeners).toBe(0)
        },
        "1200,773"
      )
    } finally {
      server.closeAllConnections?.()
      server.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 120_000)

  it("PR #10 R3 Real Native <video> Media Ownership & Transaction Handoff Regressions: covers P1-R2-1 queued still/range preview preemption by native seeking/play vs normal recapture internal restore, P2-R2-1 680ms main-thread stall late seeking, rapid consecutive tweaks & per-attempt play() reject isolation, and N-4 instance-scoped spacer cleanup", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) return

    const tmpDir = mkdtempSync(join(tmpdir(), "bilishot-pr10-r3-native-"))
    const webmPath = join(tmpDir, "real-40s-24fps.webm")
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=24:duration=40",
        "-c:v",
        "libvpx",
        "-g",
        "12",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-b:v",
        "160k",
        "-cues_to_front",
        "1",
        "-reserve_index_space",
        "50k",
        "-an",
        webmPath
      ],
      { stdio: "pipe" }
    )
    const webmBuf = readFileSync(webmPath)
    const webmDataUrl = `data:video/webm;base64,${webmBuf.toString("base64")}`

    const bundle = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { evaluateClipCompliance } from "./src/core/clipper/compliance.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

// Track document-level capture listeners registered by ClipBarController to verify 0 leaks on close/destroy
const activeDocCaptureListeners: Array<{ type: string; listener: EventListenerOrEventListenerObject }> = [];
const origDocAdd = document.addEventListener.bind(document);
const origDocRemove = document.removeEventListener.bind(document);
document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
  const isCap = typeof options === "boolean" ? options : Boolean(options?.capture);
  if (isCap && (type === "pointerdown" || type === "keydown")) {
    if (!activeDocCaptureListeners.some((e) => e.type === type && e.listener === listener)) {
      activeDocCaptureListeners.push({ type, listener });
    }
  }
  return origDocAdd(type, listener, options);
}) as typeof document.addEventListener;
document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
  const isCap = typeof options === "boolean" ? options : Boolean(options?.capture);
  if (isCap && (type === "pointerdown" || type === "keydown")) {
    const idx = activeDocCaptureListeners.findIndex((e) => e.type === type && e.listener === listener);
    if (idx >= 0) activeDocCaptureListeners.splice(idx, 1);
  }
  return origDocRemove(type, listener, options);
}) as typeof document.removeEventListener;

(window as unknown as Record<string, unknown>).__getDocCaptureListenerCount = () =>
  activeDocCaptureListeners.length;

(window as unknown as { __bootR3Suite: () => Promise<void> }).__bootR3Suite = async () => {
  setLocaleOverride("zh");
  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as {
    clipController: {
      getComplianceStatus: () => unknown;
      verifyCurrentMediaNow: () => Promise<unknown>;
      refreshQuickSavePermissionHint: () => Promise<void>;
    };
  };
  priv.clipController.getComplianceStatus = function () {
    const v = document.querySelector("video") as HTMLVideoElement | null;
    return evaluateClipCompliance({
      url: "https://www.bilibili.com" + window.location.pathname + window.location.search,
      hasMediaKeys: false,
      isDrmFlag: false,
      hasPlayableVideo: Boolean(v && v.readyState >= 1)
    });
  };
  priv.clipController.verifyCurrentMediaNow = async function () {
    const snap = (this as unknown as { deps: { getMediaSnapshot: () => { bvid: string } } }).deps.getMediaSnapshot();
    const grant = {
      ok: true,
      grantId: "gr_r3_live",
      bvid: snap.bvid || "BV1xx411c7mD",
      cid: 1003,
      authoritativeDurationSec: 40,
      isPublicUgc: true,
      hasDash: true,
      rawHadAudio: true,
      playInfo: {
        pageUrl: window.location.href,
        bvid: snap.bvid || "BV1xx411c7mD",
        cid: 1003,
        routeGeneration: 0,
        durationSec: 40,
        isDrm: false,
        capturedAt: Date.now(),
        dash: {
          durationSec: 40,
          rawHadAudio: true,
          video: [{ id: 80, baseUrl: "https://upos.bilivideo.com/v.m4s", codecs: "avc1.640032", mimeType: "video/mp4", width: 1280, height: 720 }],
          audio: [{ id: 30280, baseUrl: "https://upos.bilivideo.com/a.m4s", codecs: "mp4a.40.2", mimeType: "audio/mp4" }]
        }
      }
    };
    (this as unknown as { verifiedMedia: unknown; preferredEngine: string }).verifiedMedia = { snapshot: snap, grant };
    (this as unknown as { preferredEngine: string }).preferredEngine = "dash";
    return grant;
  };
  priv.clipController.refreshQuickSavePermissionHint = async function () {
    (this as unknown as { hasQuickSavePerm: boolean }).hasQuickSavePerm = true;
  };

  await ctrl.init();
  (window as unknown as Record<string, unknown>).__ctrl = ctrl;
};
`,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      platform: "browser",
      write: false,
      logLevel: "silent"
    })

    const html = `<!doctype html><html><head><meta charset="utf-8">
      <style>
        html, body { margin: 0; padding: 0; background: #111; color: #eee; font-family: sans-serif; }
        #pageWrap { width: 960px; margin: 20px auto 600px; }
        #playerWrap { position: relative; width: 760px; }
        #bilibili-player { position: relative; width: 760px; height: 460px; background: #000; }
        .bpx-player-video-wrap, .bpx-player-video-wrap video { width: 760px; height: 416px; display: block; }
        .bpx-player-control-bottom { position: absolute; left: 0; right: 0; bottom: 0; height: 44px; display: flex; align-items: center; gap: 8px; padding: 0 12px; }
        .bpx-player-ctrl-btn-test { height: 26px; padding: 0 10px; background: #222; color: #fff; border: 1px solid #555; cursor: pointer; }
        .bpx-player-control-bottom-right { margin-left: auto; display: flex; align-items: center; height: 35px; }
        .video-toolbar-container { height: 52px; margin-top: 12px; background: #1d2129; display: flex; align-items: center; padding: 0 16px; }
      </style>
    </head><body>
      <div id="pageWrap">
        <div id="playerWrap">
          <div id="bilibili-player" class="bpx-player-container">
            <div class="bpx-player-video-wrap"><video id="nativeVideo" src="${webmDataUrl}" muted preload="auto"></video></div>
            <div class="bpx-player-control-bottom">
              <button type="button" class="bpx-player-ctrl-btn-test" id="nativePlayBtn">Play</button>
              <button type="button" class="bpx-player-ctrl-btn-test" id="nativeSeek33Btn">Seek 33s</button>
              <button type="button" class="bpx-player-ctrl-btn-test" id="nativeSeek31Btn">Seek 31s</button>
              <div class="bpx-player-control-bottom-right">
                <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
              </div>
            </div>
          </div>
        </div>
        <div class="video-toolbar-container" id="likeToolbar">点赞 · 投币 · 收藏</div>
      </div>
      <script>
        document.getElementById("nativePlayBtn").addEventListener("click", () => {
          const v = document.getElementById("nativeVideo");
          if (v.paused) v.play();
          else v.pause();
        });
        document.getElementById("nativeSeek33Btn").addEventListener("click", () => {
          document.getElementById("nativeVideo").currentTime = 33.0;
        });
        document.getElementById("nativeSeek31Btn").addEventListener("click", () => {
          document.getElementById("nativeVideo").currentTime = 31.0;
        });
      </script>
    </body></html>`

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const port = (server.address() as { port: number }).port
    const url = `http://127.0.0.1:${port}/video/BV1xx411c7mD/`

    try {
      await runChromeHarness(
        chromePath,
        url,
        async (evalInPage, cdp) => {
          await cdp("Emulation.setDeviceMetricsOverride", {
            width: 1200,
            height: 773,
            deviceScaleFactor: 1,
            mobile: false
          })
          await waitForPageReady(
            evalInPage,
            `(() => { const v = document.querySelector("video"); return Boolean(v && v.readyState >= 2 && v.duration >= 35); })()`
          )
          await evalInPage(`${bundle.outputFiles[0].text}; window.__bootR3Suite()`)

          const cdpClickCenter = async (inShadow: boolean, selector: string) => {
            const pt = await evalInPage<{ x: number; y: number } | null>(`(() => {
              const root = ${inShadow ? 'document.getElementById("bilishot-overlay-host")?.shadowRoot' : "document"};
              const el = root?.querySelector(${JSON.stringify(selector)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`)
            expect(pt).not.toBeNull()
            await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt!.x, y: pt!.y })
            await cdp("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: pt!.x,
              y: pt!.y,
              button: "left",
              buttons: 1,
              clickCount: 1
            })
            await cdp("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: pt!.x,
              y: pt!.y,
              button: "left",
              buttons: 0,
              clickCount: 1
            })
          }

          // Install real-media probe + gated toBlob helper for deterministic recapture flight control
          await evalInPage(`(async () => {
            const v = document.getElementById("nativeVideo");
            const sc = window.__ctrl.stitchController;
            window.__seekAndWait = (sec) =>
              new Promise((resolve, reject) => {
                v.pause();
                if (Math.abs(v.currentTime - sec) < 0.02) { resolve(); return; }
                const t = setTimeout(() => reject(new Error("seek timeout " + sec)), 2500);
                v.addEventListener("seeked", () => { clearTimeout(t); resolve(); }, { once: true });
                v.currentTime = sec;
              });
            const origToBlob = HTMLCanvasElement.prototype.toBlob;
            window.__holdNextToBlob = false;
            window.__heldToBlobRelease = null;
            HTMLCanvasElement.prototype.toBlob = function (cb, type, quality) {
              if (window.__holdNextToBlob) {
                window.__holdNextToBlob = false;
                origToBlob.call(this, (blob) => {
                  window.__heldToBlobRelease = () => {
                    window.__heldToBlobRelease = null;
                    cb(blob);
                  };
                }, type, quality);
                return;
              }
              return origToBlob.call(this, cb, type, quality);
            };
            await window.__seekAndWait(6.0);
            await sc.addCurrentFrame({ silent: true });
          })()`)

          const startHeldRecaptureFrom25 = async () => {
            await evalInPage(`(async () => {
              const sc = window.__ctrl.stitchController;
              const cc = window.__ctrl.clipController;
              if (cc.isOpen()) cc.close({ restorePreview: false });
              await window.__seekAndWait(25.0);
              window.__holdNextToBlob = true;
              window.__recapJob = sc.recaptureFrame(sc.frames[0].id);
            })()`)
            await waitForPageReady(evalInPage, `Boolean(window.__heldToBlobRelease)`)
          }

          const releaseHeldRecapture = async () => {
            await evalInPage(`(async () => {
              if (window.__heldToBlobRelease) window.__heldToBlobRelease();
              await window.__recapJob;
            })()`)
            await new Promise((r) => setTimeout(r, 150))
          }

          // =========================================================================
          // 1) [P1-R2-1] Queued STILL preview (B +1s -> 26s):
          //    (a1) Preempted by trusted native seeking (33.0s) mid-recapture -> cancelled immediately, stays at 33.0s
          //    (a2) Preempted by trusted native Play mid-recapture -> cancelled immediately, continues playing
          //    (b)  Normal recapture internal forward & restore seeks (6s -> 25s) -> NOT cancelled, lands at 26s & restores 25s
          // =========================================================================
          // (1.a1) Still queued + native seeking to 33.0s
          await startHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("frame")

          const revBeforeStillSeek = await evalInPage<number>(`window.__ctrl.stitchController.getEditRevision()`)
          await cdpClickCenter(false, "#nativeSeek33Btn")
          await new Promise((r) => setTimeout(r, 90))

          const beforeReleaseStillSeek = await evalInPage<{
            deferredKind: string | null
            txOutcome: string
            videoTime: number
          }>(`(() => ({
            deferredKind: window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null,
            txOutcome: window.__ctrl.stitchController.getLastVideoTxOutcome(),
            videoTime: document.getElementById("nativeVideo").currentTime
          }))()`)
          expect(beforeReleaseStillSeek.deferredKind).toBeNull()
          expect(beforeReleaseStillSeek.txOutcome).toBe("preempted-by-user")
          expect(beforeReleaseStillSeek.videoTime).toBeCloseTo(33.0, 1)

          await releaseHeldRecapture()
          const afterReleaseStillSeek = await evalInPage<{
            rev: number
            framePoint: string | null
            controlling: boolean
            videoTime: number
          }>(`(() => ({
            rev: window.__ctrl.stitchController.getEditRevision(),
            framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
            controlling: window.__ctrl.clipController.isControllingVideo(),
            videoTime: document.getElementById("nativeVideo").currentTime
          }))()`)
          expect(afterReleaseStillSeek.rev).toBe(revBeforeStillSeek)
          expect(afterReleaseStillSeek.framePoint).toBeNull()
          expect(afterReleaseStillSeek.controlling).toBe(false)
          expect(afterReleaseStillSeek.videoTime).toBeCloseTo(33.0, 1)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 100))
          expect(
            await evalInPage<number>(`document.getElementById("nativeVideo").currentTime`)
          ).toBeCloseTo(33.0, 1)

          // (1.a2) Still queued + native Play
          await startHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("frame")

          await cdpClickCenter(false, "#nativePlayBtn")
          await new Promise((r) => setTimeout(r, 90))
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBeNull()
          expect(
            await evalInPage<string>(`window.__ctrl.stitchController.getLastVideoTxOutcome()`)
          ).toBe("preempted-by-user")

          await releaseHeldRecapture()
          const afterReleaseStillPlay = await evalInPage<{
            paused: boolean
            framePoint: string | null
            videoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              paused: v.paused,
              framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
              videoTime: v.currentTime
            };
          })()`)
          expect(afterReleaseStillPlay.paused).toBe(false)
          expect(afterReleaseStillPlay.framePoint).toBeNull()
          expect(afterReleaseStillPlay.videoTime).toBeLessThan(10.0)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 100))
          const afterCloseStillPlay = await evalInPage<{ paused: boolean; videoTime: number }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return { paused: v.paused, videoTime: v.currentTime };
          })()`)
          expect(afterCloseStillPlay.paused).toBe(false)
          expect(afterCloseStillPlay.videoTime).toBeGreaterThanOrEqual(afterReleaseStillPlay.videoTime)

          // (1.b) Still queued + normal recapture completion (6s -> internal restore 25s -> deferred still 26s -> close 25s)
          await startHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          const epochBeforeNormalStill = await evalInPage<number>(`window.__ctrl.clipController.userActionEpoch`)
          const revBeforeNormalStill = await evalInPage<number>(`window.__ctrl.stitchController.getEditRevision()`)
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          await releaseHeldRecapture()

          const normalStillApplied = await evalInPage<{
            rev: number
            txOutcome: string
            epoch: number
            framePoint: string | null
            videoTime: number
          }>(`(() => ({
            rev: window.__ctrl.stitchController.getEditRevision(),
            txOutcome: window.__ctrl.stitchController.getLastVideoTxOutcome(),
            epoch: window.__ctrl.clipController.userActionEpoch,
            framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
            videoTime: document.getElementById("nativeVideo").currentTime
          }))()`)
          expect(normalStillApplied.rev).toBe(revBeforeNormalStill + 1)
          expect(normalStillApplied.txOutcome).toBe("completed-restored")
          expect(normalStillApplied.epoch).toBe(epochBeforeNormalStill)
          expect(normalStillApplied.framePoint).toBe("end")
          expect(normalStillApplied.videoTime).toBeCloseTo(26.0, 1)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 100))
          expect(
            await evalInPage<number>(`document.getElementById("nativeVideo").currentTime`)
          ).toBeCloseTo(25.0, 1)

          // =========================================================================
          // 2) [P1-R2-1] Queued RANGE preview ([10s, 25s]):
          //    (a1) Preempted by trusted native seeking (31.0s) mid-recapture -> cancelled, stays paused at 31.0s
          //    (a2) Preempted by trusted native Play mid-recapture -> cancelled, keeps natural play without jumping to 10s
          //    (b)  Normal recapture internal restore (6s -> 25s) -> range preview starts at 10s & close restores paused 25s
          // =========================================================================
          // (2.a1) Range queued + native seeking to 31.0s
          await startHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("range")

          await cdpClickCenter(false, "#nativeSeek31Btn")
          await new Promise((r) => setTimeout(r, 90))
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBeNull()

          await releaseHeldRecapture()
          const afterReleaseRangeSeek = await evalInPage<{
            previewing: boolean
            paused: boolean
            videoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              previewing: window.__ctrl.clipController.previewing,
              paused: v.paused,
              videoTime: v.currentTime
            };
          })()`)
          expect(afterReleaseRangeSeek.previewing).toBe(false)
          expect(afterReleaseRangeSeek.paused).toBe(true)
          expect(afterReleaseRangeSeek.videoTime).toBeCloseTo(31.0, 1)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 100))
          expect(
            await evalInPage<number>(`document.getElementById("nativeVideo").currentTime`)
          ).toBeCloseTo(31.0, 1)

          // (2.a2) Range queued + native Play
          await startHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("range")

          await cdpClickCenter(false, "#nativePlayBtn")
          await new Promise((r) => setTimeout(r, 90))
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBeNull()

          await releaseHeldRecapture()
          const afterReleaseRangePlay = await evalInPage<{
            previewing: boolean
            paused: boolean
            videoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              previewing: window.__ctrl.clipController.previewing,
              paused: v.paused,
              videoTime: v.currentTime
            };
          })()`)
          expect(afterReleaseRangePlay.previewing).toBe(false)
          expect(afterReleaseRangePlay.paused).toBe(false)
          expect(afterReleaseRangePlay.videoTime).toBeLessThan(9.5)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 100))
          expect(
            await evalInPage<boolean>(`document.getElementById("nativeVideo").paused`)
          ).toBe(false)

          // (2.b) Range queued + normal recapture completion (6s -> internal restore 25s -> range preview at ~10s -> close restores paused 25s)
          await startHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          const epochBeforeNormalRange = await evalInPage<number>(`window.__ctrl.clipController.userActionEpoch`)
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          await releaseHeldRecapture()

          const normalRangeApplied = await evalInPage<{
            txOutcome: string
            epoch: number
            previewing: boolean
            paused: boolean
            videoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              txOutcome: window.__ctrl.stitchController.getLastVideoTxOutcome(),
              epoch: window.__ctrl.clipController.userActionEpoch,
              previewing: window.__ctrl.clipController.previewing,
              paused: v.paused,
              videoTime: v.currentTime
            };
          })()`)
          expect(normalRangeApplied.txOutcome).toBe("completed-restored")
          expect(normalRangeApplied.epoch).toBe(epochBeforeNormalRange)
          expect(normalRangeApplied.previewing).toBe(true)
          expect(normalRangeApplied.paused).toBe(false)
          expect(normalRangeApplied.videoTime).toBeGreaterThanOrEqual(10.0)
          expect(normalRangeApplied.videoTime).toBeLessThan(12.5)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 120))
          const normalRangeRestored = await evalInPage<{ paused: boolean; videoTime: number }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return { paused: v.paused, videoTime: v.currentTime };
          })()`)
          expect(normalRangeRestored.paused).toBe(true)
          expect(normalRangeRestored.videoTime).toBeCloseTo(25.0, 1)

          // =========================================================================
          // 3) [P2-R2-1] Media Action Attempt Ownership:
          //    (a) 680ms (>650ms) synchronous main-thread stall on trusted B +1s click -> late trusted seeking NEVER drops preview/restore!
          //    (b) Two rapid consecutive B +1s tweaks (distinct attemptIds) + near-target (+0.25s) external seek rejection
          //    (c) .play() Promise rejection invalidates ONLY its own attemptId without clobbering sibling play attempt
          // =========================================================================
          // (3.a) 680ms synchronous main-thread block after trusted B +1s click (0 synthetic media events!)
          await evalInPage(`(async () => {
            await window.__seekAndWait(20.0);
            window.__ctrl.clipController.show();
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            window.__stallSeekingEvents = [];
            const v = document.getElementById("nativeVideo");
            const recSeek = (e) => window.__stallSeekingEvents.push({ type: e.type, t: v.currentTime, trusted: e.isTrusted, ms: performance.now() });
            v.addEventListener("seeking", recSeek, { once: true });
            v.addEventListener("seeked", recSeek, { once: true });
            shadow.querySelector('[data-role="clip-end-plus"]').addEventListener("click", () => {
              window.__clickBlockedStartMs = performance.now();
              while (performance.now() - window.__clickBlockedStartMs < 680) {
                // synchronous main-thread stall > 650ms
              }
              window.__clickBlockedEndMs = performance.now();
            }, { once: true });
          })()`)
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          await new Promise((r) => setTimeout(r, 150))

          const afterStalledSeek = await evalInPage<{
            blockedMs: number
            seekingDelayFromClickStartMs: number
            seekingTrusted: boolean
            framePoint: string | null
            pillHidden: boolean
            controlling: boolean
            pendingAttempts: number
            videoTime: number
          }>(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const pill = shadow.querySelector('[data-role="clip-frame-preview-pill"]');
            const seekingEv = window.__stallSeekingEvents.find((e) => e.type === "seeking");
            return {
              blockedMs: window.__clickBlockedEndMs - window.__clickBlockedStartMs,
              seekingDelayFromClickStartMs: seekingEv ? seekingEv.ms - window.__clickBlockedStartMs : -1,
              seekingTrusted: Boolean(seekingEv?.trusted),
              framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
              pillHidden: pill.hidden,
              controlling: window.__ctrl.clipController.isControllingVideo(),
              pendingAttempts: window.__ctrl.clipController.mediaActionAttempts.length,
              videoTime: document.getElementById("nativeVideo").currentTime
            };
          })()`)
          expect(afterStalledSeek.blockedMs).toBeGreaterThanOrEqual(675)
          expect(afterStalledSeek.seekingDelayFromClickStartMs).toBeGreaterThanOrEqual(675)
          expect(afterStalledSeek.seekingTrusted).toBe(true)
          expect(afterStalledSeek.framePoint).toBe("end")
          expect(afterStalledSeek.pillHidden).toBe(false)
          expect(afterStalledSeek.controlling).toBe(true)
          expect(afterStalledSeek.pendingAttempts).toBe(0)
          expect(afterStalledSeek.videoTime).toBeCloseTo(21.0, 1)

          // Closing ClipBar after 680ms-stalled seek MUST restore exact 20.0s origin!
          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 120))
          expect(
            await evalInPage<number>(`document.getElementById("nativeVideo").currentTime`)
          ).toBeCloseTo(20.0, 1)

          // (3.b) Two rapid consecutive fine-tune seeks (20 -> 21 -> 22) get distinct attemptIds & clean consumption,
          //       and a near-target (+0.25s -> 22.25s) external seek is NOT mis-merged (unlike old ±0.45s)!
          await evalInPage(`(async () => {
            await window.__seekAndWait(20.0);
            window.__ctrl.clipController.show();
          })()`)
          const idBeforeRapid = await evalInPage<number>(`window.__ctrl.clipController.nextMediaAttemptId`)
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          await new Promise((r) => setTimeout(r, 150))

          const afterTwoRapidTweaks = await evalInPage<{
            nextId: number
            pendingAttempts: number
            framePoint: string | null
            videoTime: number
          }>(`(() => ({
            nextId: window.__ctrl.clipController.nextMediaAttemptId,
            pendingAttempts: window.__ctrl.clipController.mediaActionAttempts.length,
            framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
            videoTime: document.getElementById("nativeVideo").currentTime
          }))()`)
          expect(afterTwoRapidTweaks.nextId).toBeGreaterThanOrEqual(idBeforeRapid + 2)
          expect(afterTwoRapidTweaks.pendingAttempts).toBe(0)
          expect(afterTwoRapidTweaks.framePoint).toBe("end")
          expect(afterTwoRapidTweaks.videoTime).toBeCloseTo(22.0, 1)

          // Now trigger a near-target (+0.25s) external seek right inside the next B +1s click (23.0 -> external 23.25)!
          await evalInPage(`(() => {
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const v = document.getElementById("nativeVideo");
            shadow.querySelector('[data-role="clip-end-plus"]').addEventListener("click", () => {
              v.currentTime = 23.25;
            }, { once: true });
          })()`)
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          await new Promise((r) => setTimeout(r, 130))

          const afterNearExternalSeek = await evalInPage<{
            framePoint: string | null
            controlling: boolean
            videoTime: number
          }>(`(() => ({
            framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
            controlling: window.__ctrl.clipController.isControllingVideo(),
            videoTime: document.getElementById("nativeVideo").currentTime
          }))()`)
          expect(afterNearExternalSeek.framePoint).toBeNull()
          expect(afterNearExternalSeek.controlling).toBe(false)
          expect(afterNearExternalSeek.videoTime).toBeCloseTo(23.25, 2)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 100))
          expect(
            await evalInPage<number>(`document.getElementById("nativeVideo").currentTime`)
          ).toBeCloseTo(23.25, 2)

          // (3.c) .play() Promise reject invalidates ONLY its own attemptId without clobbering a sibling play attempt
          const playRejectIsolation = await evalInPage<{
            attempt1Id: number
            attempt2Id: number
            remainingAfterRejectBeforePlayEvent: number[]
            remainingAfterRealPlayEvent: number
            epochBefore: number
            epochAfter: number
            pausedAtEnd: boolean
          }>(`(async () => {
            const cc = window.__ctrl.clipController;
            const v = document.getElementById("nativeVideo");
            await window.__seekAndWait(18.0);
            cc.show();
            const epochBefore = cc.userActionEpoch;

            const origPlay = v.play.bind(v);
            let rejectFirstPlay = null;
            let callIdx = 0;
            v.play = () => {
              callIdx++;
              if (callIdx === 1) {
                return new Promise((_, reject) => {
                  rejectFirstPlay = reject;
                });
              }
              return origPlay();
            };

            try {
              // Attempt #1: returns pending promise that will reject asynchronously; v.paused stays true
              cc.performOwnVideoPlay(v);
              const attempt1Id = cc.mediaActionAttempts[cc.mediaActionAttempts.length - 1]?.attemptId ?? -1;

              // Attempt #2: calls real HTMLVideoElement.play() -> queues real native "play" macrotask!
              cc.performOwnVideoPlay(v);
              const attempt2Id = cc.mediaActionAttempts[cc.mediaActionAttempts.length - 1]?.attemptId ?? -1;

              // Reject Attempt #1's promise NOW so its .catch() microtask runs BEFORE Chromium's queued "play" macrotask!
              rejectFirstPlay(new DOMException("Blocked first play", "AbortError"));
              await Promise.resolve();
              await Promise.resolve();

              const remainingAfterRejectBeforePlayEvent = cc.mediaActionAttempts
                .filter((a) => a.kind === "play")
                .map((a) => a.attemptId);

              // Wait for Chromium's real "play" event macrotask from Attempt #2 to fire and be consumed
              await new Promise((r) => setTimeout(r, 90));
              const remainingAfterRealPlayEvent = cc.mediaActionAttempts.filter((a) => a.kind === "play").length;
              const epochAfter = cc.userActionEpoch;
              const pausedAtEnd = v.paused;
              v.pause();
              cc.close({ restorePreview: false });

              return {
                attempt1Id,
                attempt2Id,
                remainingAfterRejectBeforePlayEvent,
                remainingAfterRealPlayEvent,
                epochBefore,
                epochAfter,
                pausedAtEnd
              };
            } finally {
              v.play = origPlay;
            }
          })()`)
          expect(playRejectIsolation.attempt1Id).toBeGreaterThan(0)
          expect(playRejectIsolation.attempt2Id).toBeGreaterThan(playRejectIsolation.attempt1Id)
          expect(playRejectIsolation.remainingAfterRejectBeforePlayEvent).toEqual([
            playRejectIsolation.attempt2Id
          ])
          expect(playRejectIsolation.remainingAfterRealPlayEvent).toBe(0)
          expect(playRejectIsolation.epochAfter).toBe(playRejectIsolation.epochBefore)
          expect(playRejectIsolation.pausedAtEnd).toBe(false)

          // =========================================================================
          // 4) [N-4] Instance-scoped external spacer cleanup + listener symmetry
          // =========================================================================
          const spacerOwnershipRes = await evalInPage<{
            countWithOwnAndForeign: number
            countAfterOwnCloseWithForeignPresent: number
            foreignStillConnected: boolean
            countAfterForeignRemoved: number
            docCaptureListenersAfterClose: number
          }>(`(() => {
            const cc = window.__ctrl.clipController;
            cc.show();
            const foreignSpacer = document.createElement("div");
            foreignSpacer.dataset.bilishotClipSpacer = "1";
            document.body.appendChild(foreignSpacer);

            const countWithOwnAndForeign = document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length;
            cc.close({ restorePreview: false });
            const countAfterOwnCloseWithForeignPresent = document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length;
            const foreignStillConnected = foreignSpacer.isConnected;
            foreignSpacer.remove();
            const countAfterForeignRemoved = document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length;
            const docCaptureListenersAfterClose = window.__getDocCaptureListenerCount();

            return {
              countWithOwnAndForeign,
              countAfterOwnCloseWithForeignPresent,
              foreignStillConnected,
              countAfterForeignRemoved,
              docCaptureListenersAfterClose
            };
          })()`)
          expect(spacerOwnershipRes.countWithOwnAndForeign).toBe(2)
          expect(spacerOwnershipRes.countAfterOwnCloseWithForeignPresent).toBe(1)
          expect(spacerOwnershipRes.foreignStillConnected).toBe(true)
          expect(spacerOwnershipRes.countAfterForeignRemoved).toBe(0)
          expect(spacerOwnershipRes.docCaptureListenersAfterClose).toBe(0)
        },
        "1200,773"
      )
    } finally {
      server.closeAllConnections?.()
      server.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 120_000)

  it("PR #10 R4 Real Native <video> Pause Preemption, Bidirectional Play/Pause Ownership, Retro/Preview-to-Still Controls, Reverse Listener Order & Queued Teardown Regressions", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) return

    const tmpDir = mkdtempSync(join(tmpdir(), "bilishot-pr10-r4-native-"))
    const webmPath = join(tmpDir, "real-40s-24fps-r4.webm")
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=24:duration=40",
        "-c:v",
        "libvpx",
        "-g",
        "12",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-b:v",
        "160k",
        "-cues_to_front",
        "1",
        "-reserve_index_space",
        "50k",
        "-an",
        webmPath
      ],
      { stdio: "pipe" }
    )
    const webmBuf = readFileSync(webmPath)

    const bundle = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { evaluateClipCompliance } from "./src/core/clipper/compliance.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

const activeDocCaptureListeners: Array<{ type: string; listener: EventListenerOrEventListenerObject }> = [];
const origDocAdd = document.addEventListener.bind(document);
const origDocRemove = document.removeEventListener.bind(document);
document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
  const isCap = typeof options === "boolean" ? options : Boolean(options?.capture);
  if (isCap && (type === "pointerdown" || type === "keydown")) {
    if (!activeDocCaptureListeners.some((e) => e.type === type && e.listener === listener)) {
      activeDocCaptureListeners.push({ type, listener });
    }
  }
  return origDocAdd(type, listener, options);
}) as typeof document.addEventListener;
document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
  const isCap = typeof options === "boolean" ? options : Boolean(options?.capture);
  if (isCap && (type === "pointerdown" || type === "keydown")) {
    const idx = activeDocCaptureListeners.findIndex((e) => e.type === type && e.listener === listener);
    if (idx >= 0) activeDocCaptureListeners.splice(idx, 1);
  }
  return origDocRemove(type, listener, options);
}) as typeof document.removeEventListener;

(window as unknown as Record<string, unknown>).__getDocCaptureListenerCount = () =>
  activeDocCaptureListeners.length;

(window as unknown as { __bootR4Suite: () => Promise<void> }).__bootR4Suite = async () => {
  setLocaleOverride("zh");
  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as {
    clipController: {
      getComplianceStatus: () => unknown;
      verifyCurrentMediaNow: () => Promise<unknown>;
      refreshQuickSavePermissionHint: () => Promise<void>;
    };
  };
  priv.clipController.getComplianceStatus = function () {
    const v = document.querySelector("video") as HTMLVideoElement | null;
    return evaluateClipCompliance({
      url: "https://www.bilibili.com" + window.location.pathname + window.location.search,
      hasMediaKeys: false,
      isDrmFlag: false,
      hasPlayableVideo: Boolean(v && v.readyState >= 1)
    });
  };
  priv.clipController.verifyCurrentMediaNow = async function () {
    const snap = (this as unknown as { deps: { getMediaSnapshot: () => { bvid: string } } }).deps.getMediaSnapshot();
    const grant = {
      ok: true,
      grantId: "gr_r4_live",
      bvid: snap.bvid || "BV1xx411c7mD",
      cid: 1004,
      authoritativeDurationSec: 40,
      isPublicUgc: true,
      hasDash: true,
      rawHadAudio: true,
      playInfo: {
        pageUrl: window.location.href,
        bvid: snap.bvid || "BV1xx411c7mD",
        cid: 1004,
        routeGeneration: 0,
        durationSec: 40,
        isDrm: false,
        capturedAt: Date.now(),
        dash: {
          durationSec: 40,
          rawHadAudio: true,
          video: [{ id: 80, baseUrl: "https://upos.bilivideo.com/v.m4s", codecs: "avc1.640032", mimeType: "video/mp4", width: 1280, height: 720 }],
          audio: [{ id: 30280, baseUrl: "https://upos.bilivideo.com/a.m4s", codecs: "mp4a.40.2", mimeType: "audio/mp4" }]
        }
      }
    };
    (this as unknown as { verifiedMedia: unknown; preferredEngine: string }).verifiedMedia = { snapshot: snap, grant };
    (this as unknown as { preferredEngine: string }).preferredEngine = "dash";
    return grant;
  };
  priv.clipController.refreshQuickSavePermissionHint = async function () {
    (this as unknown as { hasQuickSavePerm: boolean }).hasQuickSavePerm = true;
  };

  await ctrl.init();
  (window as unknown as Record<string, unknown>).__ctrl = ctrl;
};
`,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      platform: "browser",
      write: false,
      logLevel: "silent"
    })

    const html = `<!doctype html><html><head><meta charset="utf-8">
      <style>
        html, body { margin: 0; padding: 0; background: #111; color: #eee; font-family: sans-serif; }
        #pageWrap { width: 960px; margin: 20px auto 600px; }
        #playerWrap { position: relative; width: 760px; }
        #bilibili-player { position: relative; width: 760px; height: 460px; background: #000; }
        .bpx-player-video-wrap, .bpx-player-video-wrap video { width: 760px; height: 416px; display: block; }
        .bpx-player-control-bottom { position: absolute; left: 0; right: 0; bottom: 0; height: 44px; display: flex; align-items: center; gap: 8px; padding: 0 12px; }
        .bpx-player-ctrl-btn-test { height: 26px; padding: 0 10px; background: #222; color: #fff; border: 1px solid #555; cursor: pointer; }
        .bpx-player-control-bottom-right { margin-left: auto; display: flex; align-items: center; height: 35px; }
        .video-toolbar-container { height: 52px; margin-top: 12px; background: #1d2129; display: flex; align-items: center; padding: 0 16px; }
      </style>
    </head><body>
      <div id="pageWrap">
        <div id="playerWrap">
          <div id="bilibili-player" class="bpx-player-container">
            <div class="bpx-player-video-wrap"><video id="nativeVideo" src="/media/video.webm?v=1" muted preload="auto"></video></div>
            <div class="bpx-player-control-bottom">
              <button type="button" class="bpx-player-ctrl-btn-test" id="nativePlayBtn">Play/Pause</button>
              <div class="bpx-player-control-bottom-right">
                <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
              </div>
            </div>
          </div>
        </div>
        <div class="video-toolbar-container" id="likeToolbar">点赞 · 投币 · 收藏</div>
      </div>
      <script>
        document.getElementById("nativePlayBtn").addEventListener("click", () => {
          const v = document.getElementById("nativeVideo");
          if (v.paused) v.play();
          else v.pause();
        });
      </script>
    </body></html>`

    const server = createServer((req, res) => {
      const pathname = (req.url || "/").split("?")[0]
      if (pathname === "/media/video.webm") {
        const range = req.headers.range
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range)
          const start = m ? Number(m[1]) : 0
          const end = m && m[2] ? Math.min(webmBuf.length - 1, Number(m[2])) : webmBuf.length - 1
          res.writeHead(206, {
            "Content-Type": "video/webm",
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${webmBuf.length}`,
            "Content-Length": end - start + 1
          })
          res.end(webmBuf.subarray(start, end + 1))
          return
        }
        res.writeHead(200, {
          "Content-Type": "video/webm",
          "Accept-Ranges": "bytes",
          "Content-Length": webmBuf.length
        })
        res.end(webmBuf)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const port = (server.address() as { port: number }).port
    const url = `http://127.0.0.1:${port}/video/BV1xx411c7mD/`

    try {
      await runChromeHarness(
        chromePath,
        url,
        async (evalInPage, cdp) => {
          await cdp("Emulation.setDeviceMetricsOverride", {
            width: 1200,
            height: 773,
            deviceScaleFactor: 1,
            mobile: false
          })
          await waitForPageReady(
            evalInPage,
            `(() => { const v = document.querySelector("video"); return Boolean(v && v.readyState >= 2 && v.duration >= 35); })()`
          )
          await evalInPage(`${bundle.outputFiles[0].text}; window.__bootR4Suite()`)

          const cdpClickCenter = async (inShadow: boolean, selector: string) => {
            const pt = await evalInPage<{ x: number; y: number } | null>(`(() => {
              const root = ${inShadow ? 'document.getElementById("bilishot-overlay-host")?.shadowRoot' : "document"};
              const el = root?.querySelector(${JSON.stringify(selector)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`)
            expect(pt).not.toBeNull()
            await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt!.x, y: pt!.y })
            await cdp("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: pt!.x,
              y: pt!.y,
              button: "left",
              buttons: 1,
              clickCount: 1
            })
            await cdp("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: pt!.x,
              y: pt!.y,
              button: "left",
              buttons: 0,
              clickCount: 1
            })
          }

          const cdpPressEscape = async () => {
            await cdp("Input.dispatchKeyEvent", {
              type: "keyDown",
              key: "Escape",
              code: "Escape",
              windowsVirtualKeyCode: 27,
              nativeVirtualKeyCode: 27
            })
            await cdp("Input.dispatchKeyEvent", {
              type: "keyUp",
              key: "Escape",
              code: "Escape",
              windowsVirtualKeyCode: 27,
              nativeVirtualKeyCode: 27
            })
          }

          await evalInPage(`(async () => {
            const v = document.getElementById("nativeVideo");
            const sc = window.__ctrl.stitchController;
            window.__seekPausedAndWait = (sec) =>
              new Promise((resolve, reject) => {
                v.pause();
                if (Math.abs(v.currentTime - sec) < 0.02) { resolve(); return; }
                const t = setTimeout(() => reject(new Error("seek timeout " + sec)), 2500);
                v.addEventListener("seeked", () => { clearTimeout(t); resolve(); }, { once: true });
                v.currentTime = sec;
              });
            window.__seekPlayingAndWait = async (sec) => {
              await window.__seekPausedAndWait(sec);
              await v.play();
              const t0 = performance.now();
              while ((v.paused || v.currentTime < sec + 0.03) && performance.now() - t0 < 2500) {
                await new Promise((r) => setTimeout(r, 15));
              }
              if (v.paused) throw new Error("failed to enter playing state at " + sec);
            };
            const origToBlob = HTMLCanvasElement.prototype.toBlob;
            window.__holdNextToBlob = false;
            window.__heldToBlobRelease = null;
            HTMLCanvasElement.prototype.toBlob = function (cb, type, quality) {
              if (window.__holdNextToBlob) {
                window.__holdNextToBlob = false;
                origToBlob.call(this, (blob) => {
                  window.__heldToBlobRelease = () => {
                    window.__heldToBlobRelease = null;
                    cb(blob);
                  };
                }, type, quality);
                return;
              }
              return origToBlob.call(this, cb, type, quality);
            };
            await window.__seekPausedAndWait(6.0);
            await sc.addCurrentFrame({ silent: true });
          })()`)

          const startPlayingHeldRecaptureFrom25 = async (openClipFirst = false) => {
            await evalInPage(`(async () => {
              const v = document.getElementById("nativeVideo");
              const sc = window.__ctrl.stitchController;
              const cc = window.__ctrl.clipController;
              if (cc.isOpen()) cc.close({ restorePreview: false });
              await window.__seekPlayingAndWait(25.0);
              if (${openClipFirst ? "true" : "false"}) {
                cc.show();
              }
              window.__holdNextToBlob = true;
              window.__recapJob = sc.recaptureFrame(sc.frames[0].id);
            })()`)
            await waitForPageReady(
              evalInPage,
              `(() => {
                const v = document.getElementById("nativeVideo");
                return Boolean(window.__heldToBlobRelease && !v.paused && v.currentTime >= 6.03 && v.currentTime < 9.5);
              })()`
            )
          }

          const startPausedHeldRecaptureFrom25 = async () => {
            await evalInPage(`(async () => {
              const sc = window.__ctrl.stitchController;
              const cc = window.__ctrl.clipController;
              if (cc.isOpen()) cc.close({ restorePreview: false });
              await window.__seekPausedAndWait(25.0);
              window.__holdNextToBlob = true;
              window.__recapJob = sc.recaptureFrame(sc.frames[0].id);
            })()`)
            await waitForPageReady(evalInPage, `Boolean(window.__heldToBlobRelease)`)
          }

          const releaseHeldRecapture = async () => {
            await evalInPage(`(async () => {
              if (window.__heldToBlobRelease) window.__heldToBlobRelease();
              await window.__recapJob;
            })()`)
            await new Promise((r) => setTimeout(r, 150))
          }

          // =========================================================================
          // (a) [P1-R3-1] Playing-state recaptureFrame + queued STILL (B +1s) & queued RANGE (Preview)
          //     preempted by trusted native Pause (Playing -> Pause):
          //     - immediate deferredPreviewRequest cancellation & userActionEpoch++
          //     - txOutcome === "preempted-by-user"
          //     - 0 pull-back to ~25s and 0 auto-seek/play to 10s or 26s on release or close
          // =========================================================================
          // (a.1) Playing recapture + queued STILL (B +1s) + native Playing -> Pause
          await startPlayingHeldRecaptureFrom25(false)
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("frame")

          const stillPrePauseMeta = await evalInPage<{ epoch: number; rev: number }>(`(() => {
            const v = document.getElementById("nativeVideo");
            window.__pauseAudit = { pauseTrusted: false, pausedAt: -1, seeksAfterPause: 0, playsAfterPause: 0 };
            v.addEventListener("pause", (e) => {
              window.__pauseAudit.pauseTrusted = e.isTrusted;
              window.__pauseAudit.pausedAt = v.currentTime;
            }, { once: true });
            window.__onPostPauseSeek = () => { if (window.__pauseAudit.pausedAt >= 0) window.__pauseAudit.seeksAfterPause++; };
            window.__onPostPausePlay = () => { if (window.__pauseAudit.pausedAt >= 0) window.__pauseAudit.playsAfterPause++; };
            v.addEventListener("seeking", window.__onPostPauseSeek);
            v.addEventListener("play", window.__onPostPausePlay);
            return {
              epoch: window.__ctrl.clipController.userActionEpoch,
              rev: window.__ctrl.stitchController.getEditRevision()
            };
          })()`)

          await cdpClickCenter(false, "#nativePlayBtn")
          await new Promise((r) => setTimeout(r, 90))

          const beforeReleaseStillPause = await evalInPage<{
            pauseTrusted: boolean
            pausedAt: number
            paused: boolean
            deferredKind: string | null
            epoch: number
            txOutcome: string
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              pauseTrusted: window.__pauseAudit.pauseTrusted,
              pausedAt: window.__pauseAudit.pausedAt,
              paused: v.paused,
              deferredKind: window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null,
              epoch: window.__ctrl.clipController.userActionEpoch,
              txOutcome: window.__ctrl.stitchController.getLastVideoTxOutcome()
            };
          })()`)
          expect(beforeReleaseStillPause.pauseTrusted).toBe(true)
          expect(beforeReleaseStillPause.paused).toBe(true)
          expect(beforeReleaseStillPause.pausedAt).toBeGreaterThan(6.0)
          expect(beforeReleaseStillPause.pausedAt).toBeLessThan(9.8)
          expect(beforeReleaseStillPause.deferredKind).toBeNull()
          expect(beforeReleaseStillPause.epoch).toBe(stillPrePauseMeta.epoch + 1)
          expect(beforeReleaseStillPause.txOutcome).toBe("preempted-by-user")

          await releaseHeldRecapture()
          const afterReleaseStillPause = await evalInPage<{
            rev: number
            seeksAfterPause: number
            playsAfterPause: number
            paused: boolean
            framePoint: string | null
            controlling: boolean
            videoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              rev: window.__ctrl.stitchController.getEditRevision(),
              seeksAfterPause: window.__pauseAudit.seeksAfterPause,
              playsAfterPause: window.__pauseAudit.playsAfterPause,
              paused: v.paused,
              framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
              controlling: window.__ctrl.clipController.isControllingVideo(),
              videoTime: v.currentTime
            };
          })()`)
          expect(afterReleaseStillPause.rev).toBe(stillPrePauseMeta.rev)
          expect(afterReleaseStillPause.seeksAfterPause).toBe(0)
          expect(afterReleaseStillPause.playsAfterPause).toBe(0)
          expect(afterReleaseStillPause.paused).toBe(true)
          expect(afterReleaseStillPause.framePoint).toBeNull()
          expect(afterReleaseStillPause.controlling).toBe(false)
          expect(Math.abs(afterReleaseStillPause.videoTime - beforeReleaseStillPause.pausedAt)).toBeLessThan(0.05)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 100))
          const afterCloseStillPause = await evalInPage<{
            paused: boolean
            videoTime: number
            seeksAfterPause: number
            spacers: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            v.removeEventListener("seeking", window.__onPostPauseSeek);
            v.removeEventListener("play", window.__onPostPausePlay);
            return {
              paused: v.paused,
              videoTime: v.currentTime,
              seeksAfterPause: window.__pauseAudit.seeksAfterPause,
              spacers: document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length
            };
          })()`)
          expect(afterCloseStillPause.paused).toBe(true)
          expect(afterCloseStillPause.seeksAfterPause).toBe(0)
          expect(Math.abs(afterCloseStillPause.videoTime - beforeReleaseStillPause.pausedAt)).toBeLessThan(0.05)
          expect(afterCloseStillPause.spacers).toBe(0)

          // (a.2) Playing recapture + queued RANGE (Preview) + native Playing -> Pause
          await startPlayingHeldRecaptureFrom25(false)
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("range")

          const rangePrePauseEpoch = await evalInPage<number>(`(() => {
            const v = document.getElementById("nativeVideo");
            window.__rangePauseAudit = { pauseTrusted: false, pausedAt: -1, seeksAfterPause: 0, playsAfterPause: 0 };
            v.addEventListener("pause", (e) => {
              window.__rangePauseAudit.pauseTrusted = e.isTrusted;
              window.__rangePauseAudit.pausedAt = v.currentTime;
            }, { once: true });
            window.__onRangePostPauseSeek = () => { if (window.__rangePauseAudit.pausedAt >= 0) window.__rangePauseAudit.seeksAfterPause++; };
            window.__onRangePostPausePlay = () => { if (window.__rangePauseAudit.pausedAt >= 0) window.__rangePauseAudit.playsAfterPause++; };
            v.addEventListener("seeking", window.__onRangePostPauseSeek);
            v.addEventListener("play", window.__onRangePostPausePlay);
            return window.__ctrl.clipController.userActionEpoch;
          })()`)

          await cdpClickCenter(false, "#nativePlayBtn")
          await new Promise((r) => setTimeout(r, 90))

          const beforeReleaseRangePause = await evalInPage<{
            pauseTrusted: boolean
            pausedAt: number
            paused: boolean
            deferredKind: string | null
            epoch: number
            txOutcome: string
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              pauseTrusted: window.__rangePauseAudit.pauseTrusted,
              pausedAt: window.__rangePauseAudit.pausedAt,
              paused: v.paused,
              deferredKind: window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null,
              epoch: window.__ctrl.clipController.userActionEpoch,
              txOutcome: window.__ctrl.stitchController.getLastVideoTxOutcome()
            };
          })()`)
          expect(beforeReleaseRangePause.pauseTrusted).toBe(true)
          expect(beforeReleaseRangePause.paused).toBe(true)
          expect(beforeReleaseRangePause.pausedAt).toBeGreaterThan(6.0)
          expect(beforeReleaseRangePause.pausedAt).toBeLessThan(9.8)
          expect(beforeReleaseRangePause.deferredKind).toBeNull()
          expect(beforeReleaseRangePause.epoch).toBe(rangePrePauseEpoch + 1)
          expect(beforeReleaseRangePause.txOutcome).toBe("preempted-by-user")

          await releaseHeldRecapture()
          const afterReleaseRangePause = await evalInPage<{
            seeksAfterPause: number
            playsAfterPause: number
            previewing: boolean
            paused: boolean
            videoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              seeksAfterPause: window.__rangePauseAudit.seeksAfterPause,
              playsAfterPause: window.__rangePauseAudit.playsAfterPause,
              previewing: window.__ctrl.clipController.previewing,
              paused: v.paused,
              videoTime: v.currentTime
            };
          })()`)
          expect(afterReleaseRangePause.seeksAfterPause).toBe(0)
          expect(afterReleaseRangePause.playsAfterPause).toBe(0)
          expect(afterReleaseRangePause.previewing).toBe(false)
          expect(afterReleaseRangePause.paused).toBe(true)
          expect(Math.abs(afterReleaseRangePause.videoTime - beforeReleaseRangePause.pausedAt)).toBeLessThan(0.05)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 100))
          const afterCloseRangePause = await evalInPage<{
            paused: boolean
            videoTime: number
            seeksAfterPause: number
            playsAfterPause: number
            spacers: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            v.removeEventListener("seeking", window.__onRangePostPauseSeek);
            v.removeEventListener("play", window.__onRangePostPausePlay);
            return {
              paused: v.paused,
              videoTime: v.currentTime,
              seeksAfterPause: window.__rangePauseAudit.seeksAfterPause,
              playsAfterPause: window.__rangePauseAudit.playsAfterPause,
              spacers: document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length
            };
          })()`)
          expect(afterCloseRangePause.paused).toBe(true)
          expect(afterCloseRangePause.seeksAfterPause).toBe(0)
          expect(afterCloseRangePause.playsAfterPause).toBe(0)
          expect(Math.abs(afterCloseRangePause.videoTime - beforeReleaseRangePause.pausedAt)).toBeLessThan(0.05)
          expect(afterCloseRangePause.spacers).toBe(0)

          // =========================================================================
          // (b) Both native Play/Pause toggle directions (Paused -> Play AND Playing -> Pause)
          //     on the exact same `#nativePlayBtn` preempt cleanly
          // =========================================================================
          await startPausedHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("range")
          // Direction 1: Paused -> Play via `#nativePlayBtn`
          await cdpClickCenter(false, "#nativePlayBtn")
          await new Promise((r) => setTimeout(r, 90))
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBeNull()
          expect(
            await evalInPage<string>(`window.__ctrl.stitchController.getLastVideoTxOutcome()`)
          ).toBe("preempted-by-user")
          await releaseHeldRecapture()
          const dir1State = await evalInPage<{ paused: boolean; previewing: boolean; t: number }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return { paused: v.paused, previewing: window.__ctrl.clipController.previewing, t: v.currentTime };
          })()`)
          expect(dir1State.paused).toBe(false)
          expect(dir1State.previewing).toBe(false)
          expect(dir1State.t).toBeLessThan(9.5)
          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 80))
          expect(await evalInPage<boolean>(`document.getElementById("nativeVideo").paused`)).toBe(false)

          // =========================================================================
          // (c) Non-regression positive controls:
          //     (c.1) Playing recapture normal completion -> starts deferred range Preview ->
          //           clicking `B +1s` during playing Preview uses ClipBar's OWN pause without self-cancelling ->
          //           closing ClipBar restores ~25s AND resumes playing
          //     (c.2) Playing `retroCaptureAt` internal pause + seek + restore play completes with 0 false preemption
          // =========================================================================
          await startPlayingHeldRecaptureFrom25(false)
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          const epochBeforePlayingPositive = await evalInPage<number>(
            `window.__ctrl.clipController.userActionEpoch`
          )
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          await releaseHeldRecapture()

          const playingRangeStarted = await evalInPage<{
            txOutcome: string
            epoch: number
            previewing: boolean
            paused: boolean
            videoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              txOutcome: window.__ctrl.stitchController.getLastVideoTxOutcome(),
              epoch: window.__ctrl.clipController.userActionEpoch,
              previewing: window.__ctrl.clipController.previewing,
              paused: v.paused,
              videoTime: v.currentTime
            };
          })()`)
          expect(playingRangeStarted.txOutcome).toBe("completed-restored")
          expect(playingRangeStarted.epoch).toBe(epochBeforePlayingPositive)
          expect(playingRangeStarted.previewing).toBe(true)
          expect(playingRangeStarted.paused).toBe(false)
          expect(playingRangeStarted.videoTime).toBeGreaterThanOrEqual(10.0)
          expect(playingRangeStarted.videoTime).toBeLessThan(13.0)

          // Click `B +1s` while range preview is actively playing -> ClipBar's own performOwnVideoPause() MUST NOT self-cancel!
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          await new Promise((r) => setTimeout(r, 140))
          const afterRangeToStill = await evalInPage<{
            epoch: number
            previewing: boolean
            framePoint: string | null
            pillHidden: boolean
            paused: boolean
            videoTime: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const pill = shadow.querySelector('[data-role="clip-frame-preview-pill"]');
            return {
              epoch: window.__ctrl.clipController.userActionEpoch,
              previewing: window.__ctrl.clipController.previewing,
              framePoint: window.__ctrl.clipController.getFramePreviewPoint(),
              pillHidden: pill.hidden,
              paused: v.paused,
              videoTime: v.currentTime
            };
          })()`)
          expect(afterRangeToStill.epoch).toBe(epochBeforePlayingPositive)
          expect(afterRangeToStill.previewing).toBe(false)
          expect(afterRangeToStill.framePoint).toBe("end")
          expect(afterRangeToStill.pillHidden).toBe(false)
          expect(afterRangeToStill.paused).toBe(true)
          expect(afterRangeToStill.videoTime).toBeGreaterThan(25.8)
          expect(afterRangeToStill.videoTime).toBeLessThan(27.0)

          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 140))
          const afterRangeToStillClosed = await evalInPage<{ paused: boolean; videoTime: number }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return { paused: v.paused, videoTime: v.currentTime };
          })()`)
          expect(afterRangeToStillClosed.paused).toBe(false)
          expect(afterRangeToStillClosed.videoTime).toBeGreaterThanOrEqual(24.9)
          expect(afterRangeToStillClosed.videoTime).toBeLessThan(26.5)

          // (c.2) Playing retroCaptureAt(14.0) internal pause -> seek 14.0 -> seek ~22.0 -> internal play
          const retroPositive = await evalInPage<{
            ok: boolean
            txOutcome: string
            framesCount: number
            pausedAfter: boolean
            timeAfter: number
          }>(`(async () => {
            const v = document.getElementById("nativeVideo");
            const sc = window.__ctrl.stitchController;
            await window.__seekPlayingAndWait(22.0);
            const ok = await sc.retroCaptureAt(14.0);
            await new Promise((r) => setTimeout(r, 90));
            return {
              ok,
              txOutcome: sc.getLastVideoTxOutcome(),
              framesCount: sc.frames.length,
              pausedAfter: v.paused,
              timeAfter: v.currentTime
            };
          })()`)
          expect(retroPositive.ok).toBe(true)
          expect(retroPositive.txOutcome).toBe("completed-restored")
          expect(retroPositive.framesCount).toBe(2)
          expect(retroPositive.pausedAfter).toBe(false)
          expect(retroPositive.timeAfter).toBeGreaterThanOrEqual(21.9)
          expect(retroPositive.timeAfter).toBeLessThan(23.5)

          // =========================================================================
          // (d) Reverse listener registration order (`ClipController` mounted BEFORE `StitchController`):
          //     - Shared WeakSet<Event> claims identical Event object across both listeners (`clip -> stitch`)
          //     - Playing retroCaptureAt & playing recaptureFrame + queued still preview both succeed cleanly
          //     - External native Pause in reverse listener order also preempts both controllers cleanly
          // =========================================================================
          const reverseOrderRetro = await evalInPage<{
            ok: boolean
            txOutcome: string
            epochBefore: number
            epochAfter: number
            framesCount: number
            totalClaimedEvents: number
            sharedEventsClaimedTwice: number
            clipRanBeforeStitchCount: number
            pausedAfter: boolean
          }>(`(async () => {
            const v = document.getElementById("nativeVideo");
            const sc = window.__ctrl.stitchController;
            const cc = window.__ctrl.clipController;
            if (cc.isOpen()) cc.close({ restorePreview: false });
            await window.__seekPlayingAndWait(24.0);
            // Mount ClipController's video listeners FIRST!
            cc.show();
            const epochBefore = cc.userActionEpoch;

            const eventIds = new WeakMap();
            let nextEvId = 1;
            const claimsByEv = new Map();
            const origIsInternal = sc.isInternalVideoEvent.bind(sc);
            sc.isInternalVideoEvent = (ev, vid) => {
              let id = eventIds.get(ev);
              if (!id) { id = nextEvId++; eventIds.set(ev, id); }
              const stack = String(new Error().stack || "");
              const caller = stack.includes("handleVideo") ? "clip" : "stitch";
              const res = origIsInternal(ev, vid);
              const list = claimsByEv.get(id) || [];
              list.push({ type: ev.type, caller, res });
              claimsByEv.set(id, list);
              return res;
            };

            try {
              const ok = await sc.retroCaptureAt(16.5);
              await new Promise((r) => setTimeout(r, 90));
              let totalClaimedEvents = 0;
              let sharedEventsClaimedTwice = 0;
              let clipRanBeforeStitchCount = 0;
              for (const entries of claimsByEv.values()) {
                if (entries.length >= 1 && entries.every((e) => e.res === true)) {
                  totalClaimedEvents++;
                }
                if (entries.length >= 2 && entries.every((e) => e.res === true)) {
                  sharedEventsClaimedTwice++;
                  if (entries[0].caller === "clip" && entries[1].caller === "stitch") {
                    clipRanBeforeStitchCount++;
                  }
                }
              }
              const out = {
                ok,
                txOutcome: sc.getLastVideoTxOutcome(),
                epochBefore,
                epochAfter: cc.userActionEpoch,
                framesCount: sc.frames.length,
                totalClaimedEvents,
                sharedEventsClaimedTwice,
                clipRanBeforeStitchCount,
                pausedAfter: v.paused
              };
              cc.close({ restorePreview: false });
              return out;
            } finally {
              sc.isInternalVideoEvent = origIsInternal;
            }
          })()`)
          expect(reverseOrderRetro.ok).toBe(true)
          expect(reverseOrderRetro.txOutcome).toBe("completed-restored")
          expect(reverseOrderRetro.epochAfter).toBe(reverseOrderRetro.epochBefore)
          expect(reverseOrderRetro.framesCount).toBe(3)
          // 3 co-listened in-tx events (pause + forward seek + return seek) claimed by clip -> stitch,
          // plus post-tx async restore `play` claimed by co-listening ClipController = 4 total internal events!
          expect(reverseOrderRetro.totalClaimedEvents).toBe(4)
          expect(reverseOrderRetro.sharedEventsClaimedTwice).toBe(3)
          expect(reverseOrderRetro.clipRanBeforeStitchCount).toBe(3)
          expect(reverseOrderRetro.pausedAfter).toBe(false)

          // Reverse listener order (`clip` mounted BEFORE `recaptureFrame`) + external native Pause preemption
          await startPlayingHeldRecaptureFrom25(true)
          await new Promise((r) => setTimeout(r, 50))
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("range")
          await cdpClickCenter(false, "#nativePlayBtn")
          await new Promise((r) => setTimeout(r, 90))
          const revPauseCheck = await evalInPage<{
            deferredKind: string | null
            txOutcome: string
            paused: boolean
            pausedAt: number
          }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return {
              deferredKind: window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null,
              txOutcome: window.__ctrl.stitchController.getLastVideoTxOutcome(),
              paused: v.paused,
              pausedAt: v.currentTime
            };
          })()`)
          expect(revPauseCheck.deferredKind).toBeNull()
          expect(revPauseCheck.txOutcome).toBe("preempted-by-user")
          expect(revPauseCheck.paused).toBe(true)
          await releaseHeldRecapture()
          expect(
            Math.abs(
              (await evalInPage<number>(`document.getElementById("nativeVideo").currentTime`)) -
                revPauseCheck.pausedAt
            )
          ).toBeLessThan(0.05)
          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 80))

          // =========================================================================
          // (e) Queued `deferredPreviewRequest` teardown:
          //     (e.1) Close button (`×`) while queued -> queue cleared, 0 spacer, 0 late seek on release
          //     (e.2) Trusted `Escape` key while queued -> queue cleared, 0 spacer, 0 late seek on release
          //     (e.3) Real `<video>` source swap (`emptied`) while queued -> queue cleared, `source-changed`, 0 pull-back
          //     (e.4) Standalone post-yield eviction timing + `destroy()` while queued (foreign spacer + capture listeners >0 -> 0)
          // =========================================================================
          // (e.1) Close button (`×`) while range preview is queued
          await startPausedHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("range")
          await cdpClickCenter(true, '[data-role="clip-close-btn"]')
          await new Promise((r) => setTimeout(r, 60))
          const afterQueuedX = await evalInPage<{ open: boolean; deferred: string | null; spacers: number }>(`({
            open: window.__ctrl.clipController.isOpen(),
            deferred: window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null,
            spacers: document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length
          })`)
          expect(afterQueuedX.open).toBe(false)
          expect(afterQueuedX.deferred).toBeNull()
          expect(afterQueuedX.spacers).toBe(0)
          await releaseHeldRecapture()
          const afterQueuedXRelease = await evalInPage<{ paused: boolean; t: number }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return { paused: v.paused, t: v.currentTime };
          })()`)
          expect(afterQueuedXRelease.paused).toBe(true)
          expect(afterQueuedXRelease.t).toBeCloseTo(25.0, 1)

          // (e.2) Trusted `Escape` key while still preview is queued
          await startPausedHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-end-plus"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("frame")
          await cdpPressEscape()
          await new Promise((r) => setTimeout(r, 60))
          const afterQueuedEsc = await evalInPage<{ open: boolean; deferred: string | null; spacers: number }>(`({
            open: window.__ctrl.clipController.isOpen(),
            deferred: window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null,
            spacers: document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length
          })`)
          expect(afterQueuedEsc.open).toBe(false)
          expect(afterQueuedEsc.deferred).toBeNull()
          expect(afterQueuedEsc.spacers).toBe(0)
          await releaseHeldRecapture()
          expect(
            await evalInPage<number>(`document.getElementById("nativeVideo").currentTime`)
          ).toBeCloseTo(25.0, 1)

          // (e.3) Real `<video>.src` swap (`emptied`) while range preview is queued
          await startPausedHeldRecaptureFrom25()
          await evalInPage(`window.__ctrl.clipController.show()`)
          await new Promise((r) => setTimeout(r, 60))
          await cdpClickCenter(true, '[data-role="clip-preview-btn"]')
          expect(
            await evalInPage<string | null>(`window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null`)
          ).toBe("range")
          await evalInPage(`(async () => {
            const v = document.getElementById("nativeVideo");
            const emptiedP = new Promise((r) => v.addEventListener("emptied", r, { once: true }));
            v.src = "/media/video.webm?v=2";
            v.load();
            await emptiedP;
          })()`)
          await waitForPageReady(
            evalInPage,
            `(() => { const v = document.getElementById("nativeVideo"); return Boolean(v && v.readyState >= 2); })()`
          )
          const afterSrcSwapBeforeRelease = await evalInPage<{
            deferred: string | null
            txOutcome: string
            videoTime: number
          }>(`({
            deferred: window.__ctrl.clipController.deferredPreviewRequest?.kind ?? null,
            txOutcome: window.__ctrl.stitchController.getLastVideoTxOutcome(),
            videoTime: document.getElementById("nativeVideo").currentTime
          })`)
          expect(afterSrcSwapBeforeRelease.deferred).toBeNull()
          expect(afterSrcSwapBeforeRelease.txOutcome).toBe("source-changed")
          expect(afterSrcSwapBeforeRelease.videoTime).toBeCloseTo(0, 1)
          await releaseHeldRecapture()
          const afterSrcSwapRelease = await evalInPage<{ paused: boolean; previewing: boolean; t: number }>(`(() => {
            const v = document.getElementById("nativeVideo");
            return { paused: v.paused, previewing: window.__ctrl.clipController.previewing, t: v.currentTime };
          })()`)
          expect(afterSrcSwapRelease.paused).toBe(true)
          expect(afterSrcSwapRelease.previewing).toBe(false)
          expect(afterSrcSwapRelease.t).toBeCloseTo(0, 1)
          await evalInPage(`window.__ctrl.clipController.close({ restorePreview: false })`)

          // (e.4) Standalone post-yield attempt reclamation probe + `destroy()` while queued
          const evictionAndDestroy = await evalInPage<{
            aliveAfterTwoYieldsAnd30ms: number
            evictedAfter130ms: number
            docListenersWhileOpen: number
            spacersWithForeignWhileOpen: number
            deferredWhileOpen: string | null
            deferredAfterDestroy: string | null
            attemptsAfterDestroy: number
            spacersAfterDestroyWithForeign: number
            foreignStillConnected: boolean
            docListenersAfterDestroy: number
            txOutcomeAfterDestroy: string
            timeAfterDestroyRelease: number
          }>(`(async () => {
            const v = document.getElementById("nativeVideo");
            const sc = window.__ctrl.stitchController;
            const cc = window.__ctrl.clipController;

            // Standalone unanswered attempt eviction timing via shared schedulePostYieldMediaAttemptEviction
            cc.registerMediaActionAttempt("pause", v);
            await new Promise((r) => setTimeout(r, 0));
            await new Promise((r) => setTimeout(r, 0));
            await new Promise((r) => setTimeout(r, 30));
            const aliveAfterTwoYieldsAnd30ms = cc.mediaActionAttempts.length;
            await new Promise((r) => setTimeout(r, 110));
            const evictedAfter130ms = cc.mediaActionAttempts.length;

            // Re-seed frame on current source (/media/video.webm?v=2) and start held recapture at 25.0s
            sc.clearQueue({ allowUndo: false, silent: true });
            await window.__seekPausedAndWait(6.0);
            await sc.addCurrentFrame({ silent: true });
            await window.__seekPausedAndWait(25.0);
            window.__holdNextToBlob = true;
            window.__recapJob = sc.recaptureFrame(sc.frames[0].id);
            while (!window.__heldToBlobRelease) {
              await new Promise((r) => setTimeout(r, 15));
            }

            cc.show();
            const docListenersWhileOpen = window.__getDocCaptureListenerCount();
            const foreignSpacer = document.createElement("div");
            foreignSpacer.dataset.bilishotClipSpacer = "1";
            document.body.appendChild(foreignSpacer);
            const spacersWithForeignWhileOpen = document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length;

            cc.togglePreview();
            const deferredWhileOpen = cc.deferredPreviewRequest?.kind ?? null;
            cc.registerMediaActionAttempt("play", v);

            window.__ctrl.destroy();

            const deferredAfterDestroy = cc.deferredPreviewRequest?.kind ?? null;
            const attemptsAfterDestroy = cc.mediaActionAttempts.length;
            const spacersAfterDestroyWithForeign = document.querySelectorAll('[data-bilishot-clip-spacer="1"]').length;
            const foreignStillConnected = foreignSpacer.isConnected;
            foreignSpacer.remove();
            const docListenersAfterDestroy = window.__getDocCaptureListenerCount();
            const txOutcomeAfterDestroy = sc.getLastVideoTxOutcome();

            if (window.__heldToBlobRelease) window.__heldToBlobRelease();
            await window.__recapJob;
            await new Promise((r) => setTimeout(r, 100));
            const timeAfterDestroyRelease = v.currentTime;

            return {
              aliveAfterTwoYieldsAnd30ms,
              evictedAfter130ms,
              docListenersWhileOpen,
              spacersWithForeignWhileOpen,
              deferredWhileOpen,
              deferredAfterDestroy,
              attemptsAfterDestroy,
              spacersAfterDestroyWithForeign,
              foreignStillConnected,
              docListenersAfterDestroy,
              txOutcomeAfterDestroy,
              timeAfterDestroyRelease
            };
          })()`)
          expect(evictionAndDestroy.aliveAfterTwoYieldsAnd30ms).toBe(1)
          expect(evictionAndDestroy.evictedAfter130ms).toBe(0)
          expect(evictionAndDestroy.docListenersWhileOpen).toBeGreaterThan(0)
          expect(evictionAndDestroy.spacersWithForeignWhileOpen).toBe(2)
          expect(evictionAndDestroy.deferredWhileOpen).toBe("range")
          expect(evictionAndDestroy.deferredAfterDestroy).toBeNull()
          expect(evictionAndDestroy.attemptsAfterDestroy).toBe(0)
          expect(evictionAndDestroy.spacersAfterDestroyWithForeign).toBe(1)
          expect(evictionAndDestroy.foreignStillConnected).toBe(true)
          expect(evictionAndDestroy.docListenersAfterDestroy).toBe(0)
          expect(evictionAndDestroy.txOutcomeAfterDestroy).toBe("cancelled")
          expect(evictionAndDestroy.timeAfterDestroyRelease).toBeCloseTo(6.0, 1)
        },
        "1200,773"
      )
    } finally {
      server.closeAllConnections?.()
      server.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 120_000)
})
