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
    const attachRes = await sendCdp("Target.attachToTarget", {
      targetId: String(targetRes.targetId || ""),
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
      await new Promise<void>((resolveExit) => {
        const killTimer = setTimeout(resolveExit, 1500)
        proc.once("exit", () => {
          clearTimeout(killTimer)
          resolveExit()
        })
        proc.kill("SIGKILL")
      })
    }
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

          // Keyboard ArrowLeft on startThumb -> seeks Start A -0.5s (17.5s)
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

  it("item 1484 + R8 N: verifies Micro-menu one-click subtitle toggle, 3-way sync with Popup & Inline Preferences, real PNG/JPG subtitle pixel burn-in vs clean frame when player CC is off, and 1200x773 Stitch Workbench top bar 100% clear of 64px fixed Bilibili header", async () => {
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
    // test real-time 3-way sync across Popup <-> Player Micro-menu <-> Inline Preferences modal!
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

            // Open BOTH Inline Preferences modal and Micro-menu to observe live 3-way sync simultaneously!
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

            // 3) Click "随字幕自动" inside Extension Popup -> syncs back to Micro-menu AND open Inline Preferences!
            popupDoc.getElementById("subModeFollowBtn").click();
            await new Promise((r) => setTimeout(r, 40));
            const badgeAfterPopupClickFollow = getMenuSubBadge();
            const inlineActiveAfterPopupClickFollow = getInlineActiveSubMode();

            // 4) Click "始终带上" inside Inline Preferences -> syncs back to Extension Popup AND Micro-menu!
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
})
