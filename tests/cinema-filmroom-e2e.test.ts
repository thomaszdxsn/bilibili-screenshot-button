import { execFileSync, spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { describe, expect, it } from "vitest"
import { normalizeSettings } from "../src/shared/settings"
import { resolveEffectiveTheme } from "../src/shared/theme"
import { toFriendlyClipError } from "../src/shared/i18n"
import { verifyPublicMediaFromBilibiliApi } from "../src/background/public-media-verifier"
import {
  insertRetroFrameChronologically,
  MAX_RECENT_CC_ENTRIES
} from "../src/ui/stitch-drawer/stitch-controller"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/**
 * Builds an isolated production-identical MV3 bundle inside a unique temp directory so parallel
 * Vitest workers never race or clobber a shared `build/chrome-mv3-prod` directory while an
 * unpacked extension is actively loaded in Chromium.
 */
async function buildIsolatedMv3ProdDir(): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), "bilishot-mv3-prod-"))
  cpSync(join(ROOT, "src", "manifest.json"), join(outDir, "manifest.json"))
  cpSync(join(ROOT, "_locales"), join(outDir, "_locales"), { recursive: true })
  mkdirSync(join(outDir, "icons"), { recursive: true })
  cpSync(join(ROOT, "assets", "icons"), join(outDir, "icons"), { recursive: true })
  cpSync(join(ROOT, "src", "popup", "popup.html"), join(outDir, "popup.html"))
  cpSync(join(ROOT, "src", "popup", "popup.css"), join(outDir, "popup.css"))
  cpSync(join(ROOT, "src", "popup", "permission.html"), join(outDir, "permission.html"))

  const commonConfig: esbuild.BuildOptions = {
    bundle: true,
    minify: true,
    sourcemap: false,
    target: ["chrome111"],
    legalComments: "none",
    define: {
      "process.env.NODE_ENV": JSON.stringify("production")
    }
  }

  await Promise.all([
    esbuild.build({
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "content", "index.ts")],
      outfile: join(outDir, "content.js"),
      format: "iife"
    }),
    esbuild.build({
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "background", "index.ts")],
      outfile: join(outDir, "background.js"),
      format: "esm"
    }),
    esbuild.build({
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "popup", "popup.ts")],
      outfile: join(outDir, "popup.js"),
      format: "iife"
    }),
    esbuild.build({
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "popup", "permission.ts")],
      outfile: join(outDir, "permission.js"),
      format: "iife"
    }),
    esbuild.build({
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "popup", "theme-init.ts")],
      outfile: join(outDir, "theme-init.js"),
      format: "iife"
    })
  ])

  return outDir
}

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

async function runChromeHarness<T>(
  chromePath: string,
  url: string,
  fn: (evalInPage: <R>(expr: string) => Promise<R>, cdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>
): Promise<T> {
  const userData = mkdtempSync(join(tmpdir(), "bilishot-filmroom-e2e-"))
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--window-size=1280,860",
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
    proc.once("exit", (code) => {
      for (const p of pending.values()) {
        p.reject(new Error(`Chrome exited early (${String(code)}): ${stderrBuf}`))
      }
      pending.clear()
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
    await cdp("Runtime.evaluate", {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const t0 = Date.now();
        while (document.readyState !== "complete" && Date.now() - t0 < 5000) {
          await new Promise((r) => setTimeout(r, 15));
        }
        return true;
      })()`
    })

    const evalInPage = async <R>(expression: string): Promise<R> => {
      const out = await cdp("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression
      })
      if (out.exceptionDetails) {
        throw new Error(`Eval exception: ${JSON.stringify(out.exceptionDetails)}`)
      }
      return (out.result as { value: R }).value
    }

    return await fn(evalInPage, cdp)
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL")
      await new Promise<void>((r) => proc.once("exit", () => r()))
    }
    try {
      rmSync(userData, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    } catch {
      // ignore
    }
  }
}

describe("Cinema Filmroom dual-theme tokens, retro insertion & zero-emoji contract", () => {
  it("normalizes 3-way themeMode (default system) and resolves Dark / Light / System + host page skin", () => {
    expect(normalizeSettings(undefined).themeMode).toBe("system")
    expect(normalizeSettings({ themeMode: "dark" }).themeMode).toBe("dark")
    expect(normalizeSettings({ themeMode: "light" }).themeMode).toBe("light")
    expect(normalizeSettings({ themeMode: "invalid" as unknown as "system" }).themeMode).toBe("system")

    expect(resolveEffectiveTheme("dark", { systemDark: false })).toBe("dark")
    expect(resolveEffectiveTheme("light", { systemDark: true })).toBe("light")
    expect(resolveEffectiveTheme("system", { systemDark: true })).toBe("dark")
    expect(resolveEffectiveTheme("system", { systemDark: false, considerHostPage: false })).toBe("light")
    expect(
      resolveEffectiveTheme("system", {
        systemDark: false,
        considerHostPage: true,
        hostPageTheme: "dark"
      })
    ).toBe("dark")
    expect(
      resolveEffectiveTheme("system", {
        systemDark: false,
        considerHostPage: true,
        hostPageTheme: "light"
      })
    ).toBe("light")
  })

  it("inserts back-captured frames chronologically without displacing cover or duplicating timestamps", () => {
    const queue = [
      { id: "c", timestampSec: 40, isMain: true },
      { id: "s1", timestampSec: 50, isMain: false },
      { id: "s2", timestampSec: 60, isMain: false }
    ]

    // Insert 55s -> goes between 50s and 60s
    const mid = insertRetroFrameChronologically(queue, { id: "r1", timestampSec: 55, isMain: false })
    expect(mid).toEqual({ inserted: true, earlierThanCover: false, duplicate: false })
    expect(queue.map((f) => f.id)).toEqual(["c", "s1", "r1", "s2"])
    expect(queue[0].isMain).toBe(true)

    // Insert 30s (earlier than cover 40s) -> NEVER steals cover; inserts after cover and flags earlierThanCover!
    const early = insertRetroFrameChronologically(queue, { id: "r2", timestampSec: 30, isMain: false })
    expect(early).toEqual({ inserted: true, earlierThanCover: true, duplicate: false })
    expect(queue[0]).toMatchObject({ id: "c", isMain: true })
    expect(queue[1]).toMatchObject({ id: "r2", isMain: false })

    // Duplicate timestamp within 0.25s -> rejected cleanly
    const dup = insertRetroFrameChronologically(queue, { id: "r3", timestampSec: 55.1, isMain: false })
    expect(dup).toEqual({ inserted: false, earlierThanCover: false, duplicate: true })
    expect(queue.some((f) => f.id === "r3")).toBe(false)
    expect(MAX_RECENT_CC_ENTRIES).toBe(6)
  })

  it("contains zero native UI emoji in player, stitch, clip, popup & permission UI modules", () => {
    const uiFiles = [
      "src/content/player/player-controller.ts",
      "src/ui/stitch-drawer/stitch-controller.ts",
      "src/ui/clip-bar/clip-controller.ts",
      "src/popup/popup.ts",
      "src/popup/permission.ts"
    ]
    const bannedEmoji = /[📋📷🖼🎞✂⚙💾⏸■▶↶]/u
    for (const rel of uiFiles) {
      const content = readFileSync(resolve(ROOT, rel), "utf8")
      expect(bannedEmoji.test(content), `${rel} must not contain native emoji`).toBe(false)
    }
  })

  it("P2-1 & P2-7: enforces WCAG AA >= 4.5:1 contrast on all Dark/Light tokens and zero engineering/QA jargon in user-visible copy", async () => {
    const lum = (hex: string): number => {
      const n = parseInt(hex.slice(1), 16)
      const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
        const s = v / 255
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * r + 0.7152 * g + 0.722 * b
    }
    const cr = (a: string, b: string): number => {
      const l1 = Math.max(lum(a), lum(b))
      const l2 = Math.min(lum(a), lum(b))
      return (l1 + 0.05) / (l2 + 0.05)
    }

    const extractVar = (css: string, blockRe: RegExp, varName: string): string => {
      const m = css.match(blockRe)
      expect(m, `Missing CSS block ${blockRe}`).not.toBeNull()
      const vm = m![0].match(new RegExp(`${varName}:\\s*(#[0-9a-fA-F]{6})`))
      expect(vm, `Missing CSS var ${varName}`).not.toBeNull()
      return vm![1]
    }

    const popupCss = readFileSync(resolve(ROOT, "src/popup/popup.css"), "utf8")
    const permHtml = readFileSync(resolve(ROOT, "src/popup/permission.html"), "utf8")
    const overlayCss = readFileSync(resolve(ROOT, "src/content/player/overlay-styles.ts"), "utf8")

    for (const [label, css, lightBlock, darkBlock] of [
      ["popup.css", popupCss, /:root,\s*html\[data-theme="light"\][\s\S]*?\}/, /html\[data-theme="dark"\][\s\S]*?\}/],
      ["permission.html", permHtml, /:root,\s*html\[data-theme="light"\][\s\S]*?\}/, /html\[data-theme="dark"\][\s\S]*?\}/],
      ["overlay-styles.ts", overlayCss, /:host\(\[data-theme="light"\]\)[\s\S]*?\}/, /:host,\s*:host\(\[data-theme="dark"\]\)[\s\S]*?\}/]
    ] as const) {
      const lightAccent = extractVar(css, lightBlock, "--bs-accent")
      const lightAccentFg = extractVar(css, lightBlock, "--bs-accent-fg")
      const lightMuted = extractVar(css, lightBlock, "--bs-text-muted")
      const lightCanvas = extractVar(css, lightBlock, "--bs-canvas")
      const lightSurface = extractVar(css, lightBlock, "--bs-surface-1")

      expect(cr("#FFFFFF", lightAccent), `${label} light CTA`).toBeGreaterThanOrEqual(4.5)
      expect(cr(lightAccentFg, lightSurface), `${label} light accent fg`).toBeGreaterThanOrEqual(4.5)
      expect(cr(lightAccentFg, "#FCE9EE"), `${label} light pill fg`).toBeGreaterThanOrEqual(4.5)
      expect(cr(lightMuted, lightCanvas), `${label} light muted on canvas`).toBeGreaterThanOrEqual(4.5)
      expect(cr(lightMuted, lightSurface), `${label} light muted on surface`).toBeGreaterThanOrEqual(4.5)

      const darkAccent = extractVar(css, darkBlock, "--bs-accent")
      const darkAccentFg = extractVar(css, darkBlock, "--bs-accent-fg")
      const darkMuted = extractVar(css, darkBlock, "--bs-text-muted")
      const darkCanvas = extractVar(css, darkBlock, "--bs-canvas")
      const darkSurface = extractVar(css, darkBlock, "--bs-surface-1")

      expect(cr("#FFFFFF", darkAccent), `${label} dark CTA`).toBeGreaterThanOrEqual(4.5)
      expect(cr(darkAccentFg, darkSurface), `${label} dark accent fg`).toBeGreaterThanOrEqual(4.5)
      expect(cr(darkAccentFg, "#3A202A"), `${label} dark pill fg`).toBeGreaterThanOrEqual(4.5)
      expect(cr(darkMuted, darkCanvas), `${label} dark muted on canvas`).toBeGreaterThanOrEqual(4.5)
      expect(cr(darkMuted, darkSurface), `${label} dark muted on surface`).toBeGreaterThanOrEqual(4.5)
    }

    // P2-7: Zero engineering/QA jargon in verifier empty-stream error, i18n detail, stitch empty CC, and permission details
    const emptyPlay = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      fetchImpl: async (input) => {
        if (String(input).includes("/x/web-interface/view")) {
          return new Response(
            JSON.stringify({ code: 0, data: { bvid: "BV1xx411c7mD", cid: 101, duration: 120 } }),
            { status: 200 }
          )
        }
        return new Response(JSON.stringify({ code: 0, data: { timelength: 120000 } }), { status: 200 })
      }
    })
    expect(emptyPlay.ok).toBe(false)
    if (!emptyPlay.ok) {
      expect(emptyPlay.reason).not.toMatch(/DASH|sidx|EBML|CDN/i)
      const zhFriendly = toFriendlyClipError(emptyPlay.reason, "zh", emptyPlay.reasonCode)
      expect(zhFriendly.summary).not.toMatch(/DASH|sidx|EBML|CDN/i)
      expect(zhFriendly.detail || "").not.toMatch(/DASH|sidx|EBML|CDN/i)
    }

    const stitchSrc = readFileSync(resolve(ROOT, "src/ui/stitch-drawer/stitch-controller.ts"), "utf8")
    const permSrc = readFileSync(resolve(ROOT, "src/popup/permission.ts"), "utf8")
    expect(stitchSrc).not.toContain("虚假空白字幕列表")
    expect(permSrc).not.toContain("来源请求头")
  })
})

describe("Real Headless Chromium E2E: Capsule v1.1, Workbench, Theme & Zero-Flash Popup/Permission", () => {
  it("verifies fixed 3-button capsule, auto-round-trip back-capture, real CC trigger & visual subtitle fallback, collapse badge, workbench confirm+undo, micro-menu contract & compliance banner", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const iife = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

(window as unknown as { __runE2E: () => Promise<unknown> }).__runE2E = async () => {
  setLocaleOverride("zh");
  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as {
    settings: { themeMode: "system" | "light" | "dark"; shortcutsEnabled: boolean; onboardingTipSeen: boolean };
    syncOverlayTheme: () => void;
    openMicroMenu: (el: HTMLElement, opts: { pinned: boolean; byKeyboard: boolean }) => void;
    closeMicroMenu: (r?: boolean) => void;
    splitWrapEl: HTMLElement | null;
    stitchController: {
      addCurrentFrame: (o?: unknown) => Promise<boolean>;
      retroCaptureAt: (t: number) => Promise<boolean>;
      toggleAutoCapture: () => void;
      stopAutoCapture: () => void;
      collapseCapsule: () => void;
      openOrStart: () => void;
      openWorkbench: () => void;
      getFrameCount: () => number;
      isAutoCaptureArmed: () => boolean;
      hasObservedReadableCc: () => boolean;
      restoreClearedQueue: () => boolean;
      getFailedReturnTimeSec: () => number | null;
    };
    clipController: {
      show: () => void;
      close: () => void;
    };
  };

  // Paint a real 320x180 canvas stream onto <video> so captureVideoFrame succeeds cleanly
  const video = document.querySelector("video") as HTMLVideoElement;
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = 320;
  srcCanvas.height = 180;
  const sctx = srcCanvas.getContext("2d")!;
  sctx.fillStyle = "#261a24";
  sctx.fillRect(0, 0, 320, 180);
  sctx.fillStyle = "#f4b860";
  sctx.fillRect(20, 140, 280, 26);

  let fakeTime = 42.0;
  let fakePaused = false;
  let failReturnSeek = false;

  Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
  Object.defineProperty(video, "videoWidth", { get: () => 320, configurable: true });
  Object.defineProperty(video, "videoHeight", { get: () => 180, configurable: true });
  Object.defineProperty(video, "duration", { get: () => 240, configurable: true });
  Object.defineProperty(video, "paused", { get: () => fakePaused, configurable: true });
  Object.defineProperty(video, "ended", { get: () => false, configurable: true });
  Object.defineProperty(video, "currentTime", {
    get: () => fakeTime,
    set: (v: number) => {
      if (failReturnSeek && Math.abs(v - 42.0) < 0.2) {
        setTimeout(() => video.dispatchEvent(new Event("error")), 10);
        return;
      }
      fakeTime = v;
      setTimeout(() => video.dispatchEvent(new Event("seeked")), 10);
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

  // Patch CanvasRenderingContext2D.drawImage so fake video element draws our test canvas
  const origDrawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img: CanvasImageSource, ...rest: number[]) {
    if (img === video) {
      return (origDrawImage as (...args: unknown[]) => void).apply(this, [srcCanvas, ...rest]);
    }
    return (origDrawImage as (...args: unknown[]) => void).apply(this, [img, ...rest]);
  };

  await ctrl.init();

  // 1) Add 1st frame -> mounts overlay host & verifies single-frame "复制封面", fixed 3-control main row, no dimensions, no clear button
  await priv.stitchController.addCurrentFrame();
  const host = document.getElementById("bilishot-overlay-host")!;
  const shadow = host.shadowRoot!;

  // 2) Theme switching (Dark / Light / System)
  priv.settings.themeMode = "light";
  priv.syncOverlayTheme();
  const lightAttr = host.getAttribute("data-theme");
  priv.settings.themeMode = "dark";
  priv.syncOverlayTheme();
  const darkAttr = host.getAttribute("data-theme");

  const mainRow1 = shadow.querySelector('[data-role="stitch-main-row"]')!;
  const mainRow1Count = mainRow1.children.length;
  const singleCopyLabel = shadow.querySelector('[data-role="stitch-copy-btn"]')?.textContent?.trim() || "";
  const capsuleText1 = shadow.querySelector('[data-role="stitch-capsule-shell"]')?.textContent || "";
  const hasClearInCapsule = capsuleText1.includes("清空");
  const hasDimInCapsule = /\\d+×\\d+/.test(capsuleText1);

  // 3) Micro-menu contract: when queue > 0 -> "继续拼台词长图（1 张）" with NO Shift+S kbd!
  priv.openMicroMenu(priv.splitWrapEl!, { pinned: true, byKeyboard: false });
  const stitchMenuItem = shadow.querySelector('[data-menu-item="stitch"]')!;
  const stitchMenuText = stitchMenuItem.textContent || "";
  const stitchMenuKbd = stitchMenuItem.querySelector(".bs-menu-kbd")?.textContent || "";
  const microMenuCount = shadow.querySelectorAll(".bs-menu-item").length;
  priv.closeMicroMenu(false);

  // 4) Open Capture Mode panel with NO CC -> static message + auto-capture button enabled for on-screen subtitle fallback (zero tech jargon!)
  (shadow.querySelector('[data-role="stitch-capture-mode-btn"]') as HTMLButtonElement).click();
  const noCcEmptyText = shadow.querySelector('[data-role="recent-cc-empty"]')?.textContent || "";
  const noCcAutoBtn = shadow.querySelector('[data-role="auto-cc-toggle-btn"]') as HTMLButtonElement;
  const noCcAutoDisabled = noCcAutoBtn.disabled;
  const noCcAutoCardText = noCcAutoBtn.textContent || "";

  // 5) Silent auto-round-trip back-capture (5s earlier from 42.0 -> 37.0 -> auto-returns to 42.0 & resumes playing!)
  await priv.stitchController.retroCaptureAt(37.0);
  const afterRetroTime = fakeTime;
  const afterRetroPaused = fakePaused;
  const afterRetroCount = priv.stitchController.getFrameCount();
  const mainRow2Count = shadow.querySelector('[data-role="stitch-main-row"]')!.children.length;
  const multiCopyLabel = shadow.querySelector('[data-role="stitch-copy-btn"]')?.textContent?.trim() || "";
  const hasReturnBtnInMainRow = (shadow.querySelector('[data-role="stitch-main-row"]')?.textContent || "").includes("回到刚才");

  // 6) Simulate failed return seek -> persistent amber fallback bar appears!
  failReturnSeek = true;
  await priv.stitchController.retroCaptureAt(30.0);
  const failedFallbackText = shadow.querySelector('[data-role="return-fallback-slot"]')?.textContent || "";
  failReturnSeek = false;
  await video.play();

  // 7) Real CC subtitle appears -> Capture panel enables auto-CC + lists real CC; arming captures on new CC line!
  const ccEl = document.querySelector(".bpx-player-subtitle-panel-text") as HTMLElement;
  ccEl.style.display = "block";
  ccEl.textContent = "第一句外挂字幕";
  await new Promise((r) => setTimeout(r, 420));
  const ccEnabledNow = !(shadow.querySelector('[data-role="auto-cc-toggle-btn"]') as HTMLButtonElement).disabled;
  const ccRowCount = shadow.querySelectorAll(".bs-cc-row").length;

  priv.stitchController.toggleAutoCapture();
  await new Promise((r) => setTimeout(r, 260));
  const countAfterFirstCc = priv.stitchController.getFrameCount();
  const autoSlotRunningText = shadow.querySelector('[data-role="auto-status-slot"]')?.textContent || "";

  // Pause video -> status slot switches to paused state
  video.pause();
  const autoSlotPausedText = shadow.querySelector('[data-role="auto-status-slot"]')?.textContent || "";
  await video.play();

  // Change CC line -> auto captures new frame!
  ccEl.textContent = "第二句全新外挂字幕";
  await new Promise((r) => setTimeout(r, 320));
  const countAfterSecondCc = priv.stitchController.getFrameCount();

  // 8) Collapse capsule while auto-capturing -> badge has Stop button, frames kept, Shift+S adds silently without popping big card!
  priv.stitchController.collapseCapsule();
  const badgePresent = Boolean(shadow.querySelector('[data-role="stitch-compact-badge"]'));
  const badgeHasStop = Boolean(shadow.querySelector('[data-role="compact-stop-btn"]'));
  const beforeSilentAdd = priv.stitchController.getFrameCount();
  fakeTime = 88.0;
  await priv.stitchController.addCurrentFrame();
  const afterSilentAdd = priv.stitchController.getFrameCount();
  const capsuleStillHidden = !shadow.querySelector('[data-role="stitch-capsule-shell"]');

  // Stop from badge & expand
  (shadow.querySelector('[data-role="compact-stop-btn"]') as HTMLButtonElement).click();
  const autoStoppedFromBadge = !priv.stitchController.isAutoCaptureArmed();
  (shadow.querySelector('[data-role="compact-expand-btn"]') as HTMLButtonElement).click();

  // 9) Open Workbench -> verify single-canvas, red seam left px ruler, Clear confirmation modal default focus on Keep, Clear + Undo!
  priv.stitchController.openWorkbench();
  const pxRulerText = shadow.querySelector('[data-role="seam-px-ruler"]')?.textContent || "";
  (shadow.querySelector('[data-role="workbench-clear-btn"]') as HTMLButtonElement).click();
  const confirmKeepBtn = shadow.querySelector('[data-role="confirm-keep-btn"]') as HTMLButtonElement;
  const confirmDefaultFocusIsKeep = shadow.activeElement === confirmKeepBtn;
  // Cancel keeps all frames
  confirmKeepBtn.click();
  const countAfterKeep = priv.stitchController.getFrameCount();
  // Re-open confirm and click Clear
  (shadow.querySelector('[data-role="workbench-clear-btn"]') as HTMLButtonElement).click();
  (shadow.querySelector('[data-role="confirm-clear-btn"]') as HTMLButtonElement).click();
  const countAfterClear = priv.stitchController.getFrameCount();
  // Undo restores all frames!
  const undoOk = priv.stitchController.restoreClearedQueue();
  const countAfterUndo = priv.stitchController.getFrameCount();

  // 10) Verify Clip compliance banner on restricted route (data: URL is non-UGC)
  priv.clipController.show();
  const complianceBannerText = shadow.querySelector('[data-role="clip-compliance-banner"]')?.textContent || "";
  priv.clipController.close();

  return {
    lightAttr,
    darkAttr,
    mainRow1Count,
    singleCopyLabel,
    hasClearInCapsule,
    hasDimInCapsule,
    microMenuCount,
    stitchMenuText,
    stitchMenuKbd,
    noCcEmptyText,
    noCcAutoDisabled,
    noCcAutoCardText,
    afterRetroTime,
    afterRetroPaused,
    afterRetroCount,
    mainRow2Count,
    multiCopyLabel,
    hasReturnBtnInMainRow,
    failedFallbackText,
    ccEnabledNow,
    ccRowCount,
    countAfterFirstCc,
    autoSlotRunningText,
    autoSlotPausedText,
    countAfterSecondCc,
    badgePresent,
    badgeHasStop,
    beforeSilentAdd,
    afterSilentAdd,
    capsuleStillHidden,
    autoStoppedFromBadge,
    pxRulerText,
    confirmDefaultFocusIsKeep,
    countAfterKeep,
    countAfterClear,
    undoOk,
    countAfterUndo,
    complianceBannerText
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

    const fixtureHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:860px;height:480px;background:#000">
        <div class="bpx-player-video-wrap"><video style="width:100%;height:420px"></video></div>
        <div class="bpx-player-subtitle-wrap">
          <div class="bpx-player-subtitle-panel-text" style="display:none;width:240px;height:24px"></div>
        </div>
        <div class="bpx-player-control-bottom-right" style="display:flex;align-items:center;height:35px">
          <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
        </div>
      </div>
    </body></html>`

    const res = await runChromeHarness(
      chromePath,
      "data:text/html;charset=utf-8," + encodeURIComponent(fixtureHtml),
      async (evalInPage) => {
        await evalInPage(`${iife.outputFiles[0].text}; true`)
        return evalInPage<Record<string, unknown>>("window.__runE2E()")
      }
    )

    expect(res.lightAttr).toBe("light")
    expect(res.darkAttr).toBe("dark")
    expect(res.mainRow1Count).toBe(3)
    expect(res.singleCopyLabel).toBe("复制封面")
    expect(res.hasClearInCapsule).toBe(false)
    expect(res.hasDimInCapsule).toBe(false)

    expect(res.microMenuCount).toBe(7)
    expect(res.stitchMenuText).toContain("继续拼台词长图（1 张）")
    expect(res.stitchMenuKbd).toBe("")

    expect(res.noCcEmptyText).toContain("尚未读到播放器字幕")
    expect(res.noCcAutoDisabled).toBe(false)
    expect(res.noCcAutoCardText).toContain("自动按画面字幕截图")
    expect(res.noCcAutoCardText).not.toMatch(/WebGPU|WGSL|MAD|Shader|rVFC|CPU/i)

    expect(res.afterRetroTime).toBe(42)
    expect(res.afterRetroPaused).toBe(false)
    expect(res.afterRetroCount).toBe(2)
    expect(res.mainRow2Count).toBe(3)
    expect(res.multiCopyLabel).toBe("复制长图")
    expect(res.hasReturnBtnInMainRow).toBe(false)
    expect(res.failedFallbackText).toContain("未回到 00:42")

    expect(res.ccEnabledNow).toBe(true)
    expect(res.ccRowCount).toBeGreaterThanOrEqual(1)
    expect(res.countAfterFirstCc).toBe(4)
    expect(res.autoSlotRunningText).toContain("正在按字幕截图")
    expect(res.autoSlotPausedText).toContain("已暂停，播放后继续")
    expect(res.countAfterSecondCc).toBe(5)

    expect(res.badgePresent).toBe(true)
    expect(res.badgeHasStop).toBe(true)
    expect(res.afterSilentAdd).toBe((res.beforeSilentAdd as number) + 1)
    expect(res.capsuleStillHidden).toBe(true)
    expect(res.autoStoppedFromBadge).toBe(true)

    expect(res.pxRulerText).toMatch(/^\d+ px$/)
    expect(res.confirmDefaultFocusIsKeep).toBe(true)
    expect(res.countAfterKeep).toBe(res.afterSilentAdd)
    expect(res.countAfterClear).toBe(0)
    expect(res.undoOk).toBe(true)
    expect(res.countAfterUndo).toBe(res.afterSilentAdd)
    expect(res.complianceBannerText).toContain("仅支持保存普通公开投稿片段")
    expect(res.complianceBannerText).toContain("原画截图与拼长图")
  }, 45_000)

  it("verifies popup.html and permission.html apply data-theme synchronously before first paint (zero white flash) and render 3 trust promise cards", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    // Build production dist in an isolated temp directory so parallel workers never clobber files mid-test
    const distDir = await buildIsolatedMv3ProdDir()
    const mimeByExt: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".png": "image/png"
    }

    const server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0].replace(/^\/+/, "")
      const fullPath = resolve(distDir, urlPath)
      if (!fullPath.startsWith(distDir) || !existsSync(fullPath)) {
        res.writeHead(404)
        res.end("Not found")
        return
      }
      res.writeHead(200, { "Content-Type": mimeByExt[extname(fullPath)] || "application/octet-stream" })
      res.end(readFileSync(fullPath))
    })

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const result = await runChromeHarness(chromePath, `${baseUrl}/popup.html`, async (evalInPage, cdp) => {
        // Seed localStorage to dark mode, then reload popup.html and verify head script sets data-theme="dark" BEFORE body paints!
        await evalInPage(`localStorage.setItem("bilishot_theme_mode_v1", "dark"); true`)
        await cdp("Page.navigate", { url: `${baseUrl}/popup.html` })
        await evalInPage(`new Promise((r) => {
          const check = () => document.readyState === "complete" ? r(true) : setTimeout(check, 15);
          check();
        })`)
        const popupDark = await evalInPage<{
          theme: string | null
          bg: string
          themeButtons: number
          hasEmoji: boolean
        }>(`({
          theme: document.documentElement.dataset.theme || null,
          bg: getComputedStyle(document.body).backgroundColor,
          themeButtons: document.querySelectorAll("button[data-theme-mode]").length,
          hasEmoji: /[📋📷🖼🎞✂⚙💾]/u.test(document.body.textContent || "")
        })`)

        // Switch cached theme to light and open permission.html with ?theme=light
        await cdp("Page.navigate", { url: `${baseUrl}/permission.html?req=r1&canRecord=1&theme=light` })
        await evalInPage(`new Promise((r) => {
          const check = () => document.readyState === "complete" ? r(true) : setTimeout(check, 15);
          check();
        })`)
        const permLight = await evalInPage<{
          theme: string | null
          bg: string
          promiseCount: number
          grantText: string
          recordText: string
        }>(`({
          theme: document.documentElement.dataset.theme || null,
          bg: getComputedStyle(document.body).backgroundColor,
          promiseCount: document.querySelectorAll(".promise-card").length,
          grantText: document.getElementById("grantBtn")?.textContent || "",
          recordText: document.getElementById("recordBtn")?.textContent || ""
        })`)

        // Open permission.html in dark mode via ?theme=dark
        await cdp("Page.navigate", { url: `${baseUrl}/permission.html?req=r2&canRecord=1&theme=dark` })
        await evalInPage(`new Promise((r) => {
          const check = () => document.readyState === "complete" ? r(true) : setTimeout(check, 15);
          check();
        })`)
        const permDark = await evalInPage<{ theme: string | null; bg: string }>(`({
          theme: document.documentElement.dataset.theme || null,
          bg: getComputedStyle(document.body).backgroundColor
        })`)

        return { popupDark, permLight, permDark }
      })

      // Dark Filmroom canvas = #121013 -> rgb(18, 16, 19)
      expect(result.popupDark.theme).toBe("dark")
      expect(result.popupDark.bg).toBe("rgb(18, 16, 19)")
      expect(result.popupDark.themeButtons).toBe(3)
      expect(result.popupDark.hasEmoji).toBe(false)

      // Light Ivory canvas = #F5F2EC -> rgb(245, 242, 236)
      expect(result.permLight.theme).toBe("light")
      expect(result.permLight.bg).toBe("rgb(245, 242, 236)")
      expect(result.permLight.promiseCount).toBe(3)
      expect(
        result.permLight.grantText.includes("继续并授权") ||
          result.permLight.grantText.includes("Continue & Grant")
      ).toBe(true)
      expect(
        result.permLight.recordText.includes("改用边播边录") ||
          result.permLight.recordText.includes("Record while playing")
      ).toBe(true)

      // Dark permission canvas = #121013 -> rgb(18, 16, 19)
      expect(result.permDark.theme).toBe("dark")
      expect(result.permDark.bg).toBe("rgb(18, 16, 19)")
    } finally {
      server.close()
      rmSync(distDir, { recursive: true, force: true })
    }
  }, 45_000)

  it("P1-1/P1-2/P1-4/P1-5 & P2-2/P2-3/P2-4/P2-5/P2-6 reverse-regression suite in real Headless Chromium", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const iife = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { ClipBarController } from "./src/ui/clip-bar/clip-controller.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

(window as unknown as { __runRegressions: () => Promise<unknown> }).__runRegressions = async () => {
  setLocaleOverride("zh");
  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as {
    showToast: (m: string, v?: "success" | "info" | "error", o?: unknown) => void;
    stitchController: {
      addCurrentFrame: (o?: unknown) => Promise<boolean>;
      retroCaptureAt: (t: number) => Promise<boolean>;
      toggleAutoCapture: () => void;
      stopAutoCapture: () => void;
      collapseCapsule: () => void;
      openOrStart: () => void;
      openWorkbench: () => void;
      closeWorkbench: () => void;
      applyPreset: (id: "standard" | "bilingual" | "vertical") => void;
      undoLastEdit: () => boolean;
      clearQueue: (o?: unknown) => void;
      onVideoRouteChanged: (k: string) => void;
      isCrossVideoLocked: () => boolean;
      getFrameCount: () => number;
      getRecentCcEntries: () => Array<{ timestampSec: number; text: string }>;
      ccPollTimer: number | null;
    };
  };

  const video = document.querySelector("video") as HTMLVideoElement;
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = 320;
  srcCanvas.height = 180;
  const sctx = srcCanvas.getContext("2d")!;
  sctx.fillStyle = "#221a20";
  sctx.fillRect(0, 0, 320, 180);

  let fakeTime = 42.0;
  let fakePaused = false;
  let fakeSrc = "blob:https://www.bilibili.com/v1";
  let seekDelayMs = 12;

  Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
  Object.defineProperty(video, "videoWidth", { get: () => 320, configurable: true });
  Object.defineProperty(video, "videoHeight", { get: () => 180, configurable: true });
  Object.defineProperty(video, "duration", { get: () => 330, configurable: true });
  Object.defineProperty(video, "paused", { get: () => fakePaused, configurable: true });
  Object.defineProperty(video, "ended", { get: () => false, configurable: true });
  Object.defineProperty(video, "currentSrc", { get: () => fakeSrc, configurable: true });
  Object.defineProperty(video, "currentTime", {
    get: () => fakeTime,
    set: (v: number) => {
      fakeTime = v;
      video.dispatchEvent(new Event("seeking"));
      setTimeout(() => video.dispatchEvent(new Event("seeked")), seekDelayMs);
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
    if (img === video) return (origDrawImage as (...args: unknown[]) => void).apply(this, [srcCanvas, ...rest]);
    return (origDrawImage as (...args: unknown[]) => void).apply(this, [img, ...rest]);
  };

  await ctrl.init();
  await priv.stitchController.addCurrentFrame();
  const host = document.getElementById("bilishot-overlay-host")!;
  const shadow = host.shadowRoot!;

  // === P1-1a: User manual seek to 70s mid-retro MUST cancel retro (stay at 70, NEVER jump to 42 or add frame!) ===
  seekDelayMs = 60;
  const retroP1 = priv.stitchController.retroCaptureAt(37.0);
  await new Promise((r) => setTimeout(r, 15));
  // Shift+S / addCurrentFrame MUST be blocked while retroInFlight!
  const blockedAddDuringRetro = await priv.stitchController.addCurrentFrame({ silent: true });
  // User manually scrubs to 70s!
  video.currentTime = 70.0;
  await retroP1;
  await new Promise((r) => setTimeout(r, 80));
  const afterManualSeekTime = fakeTime;
  const afterManualSeekCount = priv.stitchController.getFrameCount();

  // === P1-1b: Same-URL source reset (emptied + new currentSrc) mid-retro MUST cancel (stay at 0, NEVER jump back!) ===
  fakeTime = 42.0;
  fakePaused = false;
  const retroP2 = priv.stitchController.retroCaptureAt(37.0);
  await new Promise((r) => setTimeout(r, 15));
  fakeSrc = "blob:https://www.bilibili.com/v2";
  fakeTime = 0;
  video.dispatchEvent(new Event("emptied"));
  await retroP2;
  await new Promise((r) => setTimeout(r, 80));
  const afterSrcResetTime = fakeTime;

  // === P1-1c: User manual pause mid-retro MUST cancel retro & NEVER resume play! ===
  fakeTime = 42.0;
  fakePaused = false;
  const retroP3 = priv.stitchController.retroCaptureAt(37.0);
  await new Promise((r) => setTimeout(r, 15));
  video.pause();
  await retroP3;
  await new Promise((r) => setTimeout(r, 80));
  const stayedPausedAfterManualPause = fakePaused === true;
  const countAfterManualPause = priv.stitchController.getFrameCount();

  seekDelayMs = 10;
  fakeTime = 42.0;
  fakePaused = false;

  // === P1-2: Workbench edit -> close -> capture new frame -> reopen workbench -> Undo MUST NOT drop newly captured frame! ===
  await priv.stitchController.addCurrentFrame(); // 2 frames
  priv.stitchController.openWorkbench();
  priv.stitchController.applyPreset("bilingual");
  priv.stitchController.closeWorkbench();
  fakeTime = 55.0;
  await priv.stitchController.addCurrentFrame(); // 3 frames
  priv.stitchController.openWorkbench();
  const undoBtnDisabledAfterNewFrame = (shadow.querySelector('[data-role="undo-edit-btn"]') as HTMLButtonElement).disabled;
  // === P2-3: Seam pixel ruler NOT clipped inside overflow:hidden viewport & Clear Confirm Tab focus trap ===
  const pxRulerEl = shadow.querySelector('[data-role="seam-px-ruler"]') as HTMLElement;
  const pxRulerInsideViewport = Boolean(pxRulerEl.closest(".bs-slice-viewport"));
  const sliceRect = pxRulerEl.closest(".bs-wysiwyg-slice")!.getBoundingClientRect();
  const pxRulerRect = pxRulerEl.getBoundingClientRect();
  const pxRulerUnclipped = pxRulerRect.top >= sliceRect.top && pxRulerRect.height >= 16;

  // Open Clear confirm modal & verify Tab focus trap cycles strictly inside modal (never escapes to body!)
  (shadow.querySelector('[data-role="workbench-clear-btn"]') as HTMLButtonElement).click();
  const confirmBackdrop = shadow.querySelector('[data-role="clear-confirm-backdrop"]') as HTMLElement;
  const keepBtn = shadow.querySelector('[data-role="confirm-keep-btn"]') as HTMLButtonElement;
  const clearBtn = shadow.querySelector('[data-role="confirm-clear-btn"]') as HTMLButtonElement;
  const tabEvent1 = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  confirmBackdrop.dispatchEvent(tabEvent1);
  const focusAfterTab1IsClear = shadow.activeElement === clearBtn;
  const tabEvent2 = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  confirmBackdrop.dispatchEvent(tabEvent2);
  const focusAfterTab2IsKeep = shadow.activeElement === keepBtn;
  keepBtn.click();
  priv.stitchController.closeWorkbench();

  // === P2-2: Main row 0px vertical shift when auto-capture turns on + Focus preserved when new CC arrives + 295px 0px overflow ===
  const ccEl = document.querySelector(".bpx-player-subtitle-panel-text") as HTMLElement;
  ccEl.style.display = "block";
  ccEl.textContent = "句一";
  await new Promise((r) => setTimeout(r, 400));
  // P2-6: Blank gap -> same sentence reappears -> recorded as 2nd entry in recentCcEntries!
  ccEl.textContent = "";
  await new Promise((r) => setTimeout(r, 400));
  ccEl.textContent = "句一";
  await new Promise((r) => setTimeout(r, 400));
  const repeatedCcCount = priv.stitchController.getRecentCcEntries().length;

  // Open capture panel, focus a CC row, trigger new CC line -> focus MUST NOT drop to null!
  (shadow.querySelector('[data-role="stitch-capture-mode-btn"]') as HTMLButtonElement).click();
  const firstCcRow = shadow.querySelector(".bs-cc-row") as HTMLButtonElement;
  firstCcRow.focus();
  ccEl.textContent = "句二触发增量刷新";
  await new Promise((r) => setTimeout(r, 420));
  const focusPreservedAfterCc = shadow.activeElement !== null && Boolean((shadow.activeElement as HTMLElement).dataset?.ccKey);
  (shadow.querySelector('[data-role="capture-panel-close-btn"]') as HTMLButtonElement).click();

  const mainRowYBeforeAuto = shadow.querySelector('[data-role="stitch-main-row"]')!.getBoundingClientRect().top;
  priv.stitchController.toggleAutoCapture();
  const mainRowYAfterAuto = shadow.querySelector('[data-role="stitch-main-row"]')!.getBoundingClientRect().top;

  // === P1-4: Stacked interactive Toasts MUST NOT overlap compact badge "停止" button ===
  priv.showToast("截图已保存", "success", { persistent: true, detail: "1920x1080 PNG" });
  priv.showToast("已加 4 张", "success", { persistent: true });
  priv.stitchController.collapseCapsule();
  const stopBtn = shadow.querySelector('[data-role="compact-stop-btn"]') as HTMLButtonElement;
  const stopRect = stopBtn.getBoundingClientRect();
  const toastRect = shadow.querySelector(".bs-toast-stack")!.getBoundingClientRect();
  const toastOverlapsStop = !(
    toastRect.right <= stopRect.left ||
    toastRect.left >= stopRect.right ||
    toastRect.bottom <= stopRect.top ||
    toastRect.top >= stopRect.bottom
  );
  const stopCenterEl = shadow.elementFromPoint(stopRect.left + stopRect.width / 2, stopRect.top + stopRect.height / 2);
  const stopHitDirectly = stopCenterEl === stopBtn || Boolean(stopCenterEl?.closest?.('[data-role="compact-stop-btn"]'));
  priv.stitchController.stopAutoCapture();
  priv.stitchController.openOrStart();

  // === P2-2: 295px ultra-narrow player -> 0px right overflow! ===
  const playerEl = document.getElementById("bilibili-player")!;
  playerEl.style.width = "295px";
  priv.stitchController.openOrStart();
  const shellRect295 = shadow.querySelector('[data-role="stitch-capsule-shell"]')!.getBoundingClientRect();
  const ctaRect295 = shadow.querySelector(".bs-split-cta")!.getBoundingClientRect();
  const playerRect295 = playerEl.getBoundingClientRect();
  const narrowOverflowPx = Math.max(0, ctaRect295.right - shellRect295.right, shellRect295.right - playerRect295.right);
  playerEl.style.width = "900px";

  // === P1-5: Switch to p=2 locks, switch back to original p=1 auto-unlocks! ===
  const origKey = location.pathname;
  history.replaceState(null, "", "/video/BV1xx411c7mD/?p=2");
  priv.stitchController.onVideoRouteChanged("/video/BV1xx411c7mD/|p=2");
  const lockedOnP2 = priv.stitchController.isCrossVideoLocked() && Boolean(shadow.querySelector('[data-role="cross-video-card"]'));
  history.replaceState(null, "", origKey);
  priv.stitchController.onVideoRouteChanged(origKey);
  const unlockedBackOnP1 = !priv.stitchController.isCrossVideoLocked() && Boolean(shadow.querySelector('[data-role="stitch-capsule-shell"]'));

  // === P2-6: Clear queue stops 350ms CC polling timer ===
  priv.stitchController.clearQueue({ allowUndo: false, silent: true });
  const ccTimerNullAfterClear = priv.stitchController.ccPollTimer === null;

  // === P2-4: A-B Clip Bar anchored right above bottom progress bar + 00:15 pill strictly above A/B flags (0 overlap!) ===
  history.replaceState(null, "", "/video/BV1xx411c7mD/");
  const clip = new ClipBarController({
    getVideo: () => video,
    getMediaSnapshot: () => ({
      videoEl: video,
      videoSrc: fakeSrc,
      href: "https://www.bilibili.com/video/BV1xx411c7mD/",
      videoKey: "/video/BV1xx411c7mD/",
      bvid: "BV1xx411c7mD",
      routeGeneration: 0
    }),
    getOverlayRoot: () => shadow,
    isDrmDetected: () => false,
    showToast: () => {},
    checkPermissions: async () => ({ granted: false }),
    verifyPublicMedia: async () => ({
      ok: true,
      grantId: "g1",
      bvid: "BV1xx411c7mD",
      cid: 1,
      authoritativeDurationSec: 330,
      isPublicUgc: true,
      hasDash: false,
      rawHadAudio: true,
      playInfo: null
    })
  });
  clip.getComplianceStatus = () => ({ allowed: true });
  clip.show();
  const barNode = shadow.querySelector(".bs-clip-bar") as HTMLElement;
  const playerRect = document.getElementById("bilibili-player")!.getBoundingClientRect();
  const extBarRect = barNode.getBoundingClientRect();
  const clipDefaultDockedExternalBelowPlayer =
    barNode.dataset.dockEdge === "external" && extBarRect.top >= playerRect.bottom;
  (shadow.querySelector('[data-role="clip-dock-toggle-btn"]') as HTMLButtonElement).click();
  const clipBarRect = barNode.getBoundingClientRect();
  const ctrlBarRect = document.querySelector(".bpx-player-control-bottom")!.getBoundingClientRect();
  const moveGripRect = shadow.querySelector('[data-role="clip-move-grip"]')!.getBoundingClientRect();
  const startThumbRect = shadow.querySelector('[data-role="clip-start-thumb"]')!.getBoundingClientRect();
  const endThumbRect = shadow.querySelector('[data-role="clip-end-thumb"]')!.getBoundingClientRect();
  const clipDockedAboveCtrl =
    clipDefaultDockedExternalBelowPlayer &&
    clipBarRect.bottom <= ctrlBarRect.top &&
    clipBarRect.top > 200;
  const durationClearOfFlags = moveGripRect.bottom <= startThumbRect.top + 1 && moveGripRect.bottom <= endThumbRect.top + 1;
  clip.close();

  return {
    blockedAddDuringRetro,
    afterManualSeekTime,
    afterManualSeekCount,
    afterSrcResetTime,
    stayedPausedAfterManualPause,
    countAfterManualPause,
    undoBtnDisabledAfterNewFrame,
    pxRulerInsideViewport,
    pxRulerUnclipped,
    focusAfterTab1IsClear,
    focusAfterTab2IsKeep,
    repeatedCcCount,
    focusPreservedAfterCc,
    mainRowShiftPx: Math.abs(mainRowYAfterAuto - mainRowYBeforeAuto),
    toastOverlapsStop,
    stopHitDirectly,
    narrowOverflowPx,
    lockedOnP2,
    unlockedBackOnP1,
    ccTimerNullAfterClear,
    clipDockedAboveCtrl,
    durationClearOfFlags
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

    // Serve on localhost so history.replaceState works identically to real Bilibili URLs!
    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
      <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:900px;height:565px;background:#000">
        <div class="bpx-player-video-wrap"><video style="width:100%;height:520px"></video></div>
        <div class="bpx-player-subtitle-wrap">
          <div class="bpx-player-subtitle-panel-text" style="display:none;width:240px;height:24px"></div>
        </div>
        <div class="bpx-player-control-bottom" style="position:absolute;left:0;right:0;bottom:0;height:44px;display:flex;align-items:center;justify-content:flex-end">
          <div class="bpx-player-control-bottom-right" style="display:flex;align-items:center;height:35px">
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
          </div>
        </div>
      </div>
    </body></html>`

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const addr = server.address() as { port: number }
    const url = `http://127.0.0.1:${addr.port}/video/BV1xx411c7mD/`

    try {
      const r = await runChromeHarness(chromePath, url, async (evalInPage) => {
        await evalInPage(`${iife.outputFiles[0].text}; true`)
        return evalInPage<Record<string, unknown>>("window.__runRegressions()")
      })

      expect(r.blockedAddDuringRetro).toBe(false)
      expect(r.afterManualSeekTime).toBe(70)
      expect(r.afterManualSeekCount).toBe(1)
      expect(r.afterSrcResetTime).toBe(0)
      expect(r.stayedPausedAfterManualPause).toBe(true)
      expect(r.countAfterManualPause).toBe(1)
      expect(r.undoBtnDisabledAfterNewFrame).toBe(true)
      expect(r.pxRulerInsideViewport).toBe(false)
      expect(r.pxRulerUnclipped).toBe(true)
      expect(r.focusAfterTab1IsClear).toBe(true)
      expect(r.focusAfterTab2IsKeep).toBe(true)
      expect(r.repeatedCcCount).toBe(2)
      expect(r.focusPreservedAfterCc).toBe(true)
      expect(r.mainRowShiftPx).toBe(0)
      expect(r.toastOverlapsStop).toBe(false)
      expect(r.stopHitDirectly).toBe(true)
      expect(r.narrowOverflowPx).toBe(0)
      expect(r.lockedOnP2).toBe(true)
      expect(r.unlockedBackOnP1).toBe(true)
      expect(r.ccTimerNullAfterClear).toBe(true)
      expect(r.clipDockedAboveCtrl).toBe(true)
      expect(r.durationClearOfFlags).toBe(true)
    } finally {
      server.close()
    }
  }, 45_000)

  it("P2-5: theme-init.js resolves authoritative chrome.storage.local over stale localStorage even if popup.js never executes", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const isolatedDist = await buildIsolatedMv3ProdDir()
    const themeInitCode = readFileSync(join(isolatedDist, "theme-init.js"), "utf8")
    const popupCss = readFileSync(join(isolatedDist, "popup.css"), "utf8")
    rmSync(isolatedDist, { recursive: true, force: true })

    const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${popupCss}</style></head><body><main class="popup">Test</main></body></html>`
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(pageHtml)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const addr = server.address() as { port: number }
    const url = `http://127.0.0.1:${addr.port}/`

    try {
      const res = await runChromeHarness(chromePath, url, async (evalInPage) => {
        return evalInPage<{ theme: string | null; vis: string; bg: string; syncedCache: string | null }>(`(async () => {
          localStorage.setItem("bilishot_theme_mode_v1", "light");
          window.chrome = {
            storage: {
              local: {
                get: async () => ({ bilishot_settings_v1: { themeMode: "dark" } })
              }
            }
          };
          ${themeInitCode}
          await new Promise((r) => setTimeout(r, 30));
          return {
            theme: document.documentElement.dataset.theme || null,
            vis: document.documentElement.style.visibility,
            bg: getComputedStyle(document.body).backgroundColor,
            syncedCache: localStorage.getItem("bilishot_theme_mode_v1")
          };
        })()`)
      })

      expect(res.theme).toBe("dark")
      expect(res.vis).toBe("")
      expect(res.bg).toBe("rgb(18, 16, 19)")
      expect(res.syncedCache).toBe("dark")
    } finally {
      server.close()
    }
  }, 30_000)

  it("P2-D: closed bilingual error details never leak CID, DASH, sidx, 分片, or DRM-restricted stream across all reason codes & p=99", async () => {
    const forbidden = /\b(cid|dash|sidx|ebml|fmp4|byte-range|cdn|referer|grantid|moof|traf)\b|分片|DRM-restricted stream/i

    // 1. Real verifier missing part p=99 MUST return PAGE_NOT_FOUND without jargon
    const p99Res = await verifyPublicMediaFromBilibiliApi({
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD/?p=99",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: { cid: 1001, duration: 120, pages: [{ page: 1, cid: 1001, duration: 120 }] }
          }),
          { status: 200 }
        )
    })
    expect(p99Res.ok).toBe(false)
    if (!p99Res.ok) {
      expect(p99Res.reasonCode).toBe("PAGE_NOT_FOUND")
      expect(p99Res.reason).not.toMatch(forbidden)
      for (const locale of ["zh", "en"] as const) {
        const f = toFriendlyClipError(p99Res.reason, locale, p99Res.reasonCode)
        expect(f.summary).not.toMatch(forbidden)
        expect(f.detail || "").not.toMatch(forbidden)
        if (locale === "en") {
          expect(/[\u4e00-\u9fff]/.test(f.summary)).toBe(false)
          expect(/[\u4e00-\u9fff]/.test(f.detail || "")).toBe(false)
        }
      }
    }

    // 2. Exhaustive reason codes + hostile unknown raw technical errors in both locales
    const codes = [
      "NETWORK_ERROR",
      "PROTECTED_OR_PAID",
      "PAGE_NOT_FOUND",
      "UNSUPPORTED_PAGE",
      "NO_PUBLIC_STREAM",
      "UNKNOWN_CODE_XYZ",
      undefined
    ] as const
    const hostileRaws = [
      "未能解析出公开视频的权威 CID",
      "未找到分 P (99) 对应的公开视频分片信息",
      "公开播放流未包含合法的 B 站 CDN 视频轨",
      "sidx 分片引用表截断不完整 (fMP4 moof/traf)",
      "DRM-restricted stream: missing byte-range Referer grantId",
      "Unexpected raw backend failure: DASH EBML CID=999"
    ]

    for (const locale of ["zh", "en"] as const) {
      for (const code of codes) {
        for (const raw of hostileRaws) {
          const info = toFriendlyClipError(raw, locale, code)
          expect(info.summary).not.toMatch(forbidden)
          expect(info.detail || "").not.toMatch(forbidden)
          if (locale === "en") {
            expect(/[\u4e00-\u9fff]/.test(info.summary)).toBe(false)
            expect(/[\u4e00-\u9fff]/.test(info.detail || "")).toBe(false)
          }
        }
      }
    }
  })

  it("P1-A: real native HTMLVideoElement (FFmpeg WebM, real async media events) verifies playing retro, 0.5s near-target user seek abort & slow toBlob atomic drop", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    // Generate a real 50s 320x180 VP8 WebM so Chromium drives 100% genuine native async pause/seeking/seeked/play/emptied events!
    const tmpDir = mkdtempSync(join(tmpdir(), "bilishot-native-retro-"))
    const webmPath = join(tmpDir, "real-50s.webm")
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=4:duration=50",
        "-c:v",
        "libvpx",
        "-g",
        "4",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-b:v",
        "120k",
        "-an",
        webmPath
      ],
      { stdio: "pipe" }
    )
    const webmBuf = readFileSync(webmPath)

    const iife = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

(window as unknown as { __runNativeRetro: () => Promise<unknown> }).__runNativeRetro = async () => {
  setLocaleOverride("zh");
  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as {
    stitchController: {
      addCurrentFrame: (o?: unknown) => Promise<boolean>;
      retroCaptureAt: (t: number) => Promise<boolean>;
      getFrameCount: () => number;
    };
  };
  const video = document.querySelector("video") as HTMLVideoElement;
  video.muted = true;
  if (video.readyState < 2) {
    await new Promise<void>((resolve) => video.addEventListener("canplay", () => resolve(), { once: true }));
  }

  await ctrl.init();
  const seekTo = (sec: number) =>
    new Promise<void>((resolve) => {
      if (Math.abs(video.currentTime - sec) < 0.05) return resolve();
      video.addEventListener("seeked", () => resolve(), { once: true });
      video.currentTime = sec;
    });

  // Seed 1 initial frame at 42s
  await seekTo(42.0);
  await priv.stitchController.addCurrentFrame({ silent: true });

  // === Scenario 1: NORMAL PLAYING retro capture (native async pause MUST NOT self-cancel!) ===
  await video.play();
  await new Promise((r) => setTimeout(r, 80));
  const wasPlayingBefore = !video.paused;
  const okPlayingRetro = await priv.stitchController.retroCaptureAt(37.0);
  await new Promise((r) => setTimeout(r, 120));
  const playingRetroCount = priv.stitchController.getFrameCount();
  const playingRetroResumed = !video.paused;
  const playingRetroTime = video.currentTime;
  video.pause();
  await new Promise((r) => setTimeout(r, 60));

  // === Scenario 2: User active seek within 0.5s of target (37.0 -> user seeks 37.5) MUST cancel & NEVER jump back to 42! ===
  await seekTo(42.0);
  const countBeforeNear = priv.stitchController.getFrameCount();
  let firedNearSeek = false;
  const onFirstSeeking = () => {
    if (firedNearSeek) return;
    firedNearSeek = true;
    video.currentTime = 37.5;
  };
  video.addEventListener("seeking", onFirstSeeking);
  const okNearSeek = await priv.stitchController.retroCaptureAt(37.0);
  video.removeEventListener("seeking", onFirstSeeking);
  await new Promise((r) => setTimeout(r, 180));
  const nearSeekTime = video.currentTime;
  const nearSeekCount = priv.stitchController.getFrameCount();

  // === Scenario 3: Slow toBlob (260ms) cancelled mid-encode by (a) manual seek to 46s & (b) src swap MUST NOT commit late frame! ===
  const origToBlob = HTMLCanvasElement.prototype.toBlob;
  let delayBlobMs = 0;
  let onBlobStarted: (() => void) | null = null;
  HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback, type?: string, quality?: unknown) {
    if (delayBlobMs > 0) {
      const fn = onBlobStarted;
      onBlobStarted = null;
      fn?.();
      setTimeout(() => origToBlob.call(this, cb, type, quality), delayBlobMs);
      return;
    }
    return origToBlob.call(this, cb, type, quality);
  };

  // 3a: Manual seek to 46s during slow toBlob
  await seekTo(42.0);
  const countBeforeBlobSeek = priv.stitchController.getFrameCount();
  delayBlobMs = 260;
  onBlobStarted = () => {
    setTimeout(() => {
      video.currentTime = 46.0;
    }, 30);
  };
  const okBlobSeek = await priv.stitchController.retroCaptureAt(37.0);
  await new Promise((r) => setTimeout(r, 340));
  const afterBlobSeekCount = priv.stitchController.getFrameCount();
  const afterBlobSeekTime = video.currentTime;

  // 3b: Source swap during slow toBlob
  await seekTo(42.0);
  const countBeforeBlobSwap = priv.stitchController.getFrameCount();
  delayBlobMs = 260;
  onBlobStarted = () => {
    setTimeout(() => {
      video.src = "/video.webm?v=2";
      video.load();
    }, 30);
  };
  const okBlobSwap = await priv.stitchController.retroCaptureAt(37.0);
  await new Promise((r) => setTimeout(r, 360));
  const afterBlobSwapCount = priv.stitchController.getFrameCount();
  HTMLCanvasElement.prototype.toBlob = origToBlob;

  return {
    wasPlayingBefore,
    okPlayingRetro,
    playingRetroCount,
    playingRetroResumed,
    playingRetroTime,
    countBeforeNear,
    okNearSeek,
    nearSeekTime,
    nearSeekCount,
    countBeforeBlobSeek,
    okBlobSeek,
    afterBlobSeekCount,
    afterBlobSeekTime,
    countBeforeBlobSwap,
    okBlobSwap,
    afterBlobSwapCount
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

    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
      <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:900px;height:565px;background:#000">
        <div class="bpx-player-video-wrap"><video src="/video.webm" muted preload="auto" style="width:100%;height:520px"></video></div>
        <div class="bpx-player-control-bottom" style="position:absolute;left:0;right:0;bottom:0;height:44px;display:flex;align-items:center;justify-content:flex-end">
          <div class="bpx-player-control-bottom-right" style="display:flex;align-items:center;height:35px">
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
          </div>
        </div>
      </div>
    </body></html>`

    const server = createServer((req, res) => {
      if (req.url?.startsWith("/video.webm")) {
        const range = req.headers.range
        if (range) {
          const m = /bytes=(\d+)-(\d*)/.exec(range)
          const start = m ? Number(m[1]) : 0
          const end = m && m[2] ? Math.min(Number(m[2]), webmBuf.length - 1) : webmBuf.length - 1
          res.writeHead(206, {
            "Content-Type": "video/webm",
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${webmBuf.length}`,
            "Content-Length": String(end - start + 1)
          })
          res.end(webmBuf.subarray(start, end + 1))
          return
        }
        res.writeHead(200, {
          "Content-Type": "video/webm",
          "Accept-Ranges": "bytes",
          "Content-Length": String(webmBuf.length)
        })
        res.end(webmBuf)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const addr = server.address() as { port: number }
    const url = `http://127.0.0.1:${addr.port}/video/BV1xx411c7mD/`

    try {
      const r = await runChromeHarness(chromePath, url, async (evalInPage) => {
        await evalInPage(`${iife.outputFiles[0].text}; true`)
        return evalInPage<Record<string, unknown>>("window.__runNativeRetro()")
      })

      expect(r.wasPlayingBefore).toBe(true)
      expect(r.okPlayingRetro).toBe(true)
      expect(r.playingRetroCount).toBe(2)
      expect(r.playingRetroResumed).toBe(true)
      expect(Number(r.playingRetroTime)).toBeGreaterThanOrEqual(41.4)

      expect(r.okNearSeek).toBe(false)
      expect(r.nearSeekCount).toBe(r.countBeforeNear)
      expect(Math.abs(Number(r.nearSeekTime) - 37.5)).toBeLessThan(0.6)

      expect(r.okBlobSeek).toBe(false)
      expect(r.afterBlobSeekCount).toBe(r.countBeforeBlobSeek)
      expect(Math.abs(Number(r.afterBlobSeekTime) - 46.0)).toBeLessThan(0.8)

      expect(r.okBlobSwap).toBe(false)
      expect(r.afterBlobSwapCount).toBe(r.countBeforeBlobSwap)
    } finally {
      server.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 45_000)

  it("P1-B/P1-C/P2-A/P2-B: real CDP clicks on 295x365 stacked-toast Stop button, visible crop grip center, CC 7th-row eviction focus & subtitle-aware A-B clip dock", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const iife = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { ClipBarController } from "./src/ui/clip-bar/clip-controller.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

const w = window as unknown as Record<string, unknown>;

w.__setupR2Ui = async () => {
  setLocaleOverride("zh");
  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as {
    showToast: (m: string, v?: "success" | "info" | "error", o?: unknown) => void;
    stitchController: {
      addCurrentFrame: (o?: unknown) => Promise<boolean>;
      toggleAutoCapture: () => void;
      isAutoCaptureArmed: () => boolean;
      collapseCapsule: () => void;
      openOrStart: () => void;
      openWorkbench: () => void;
      closeWorkbench: () => void;
      getFrameCount: () => number;
      clearQueue: (o?: unknown) => void;
    };
  };
  w.__priv = priv;

  const video = document.querySelector("video") as HTMLVideoElement;
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = 320;
  srcCanvas.height = 180;
  const sctx = srcCanvas.getContext("2d")!;
  sctx.fillStyle = "#221a20";
  sctx.fillRect(0, 0, 320, 180);

  let fakeTime = 42.0;
  Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
  Object.defineProperty(video, "videoWidth", { get: () => 320, configurable: true });
  Object.defineProperty(video, "videoHeight", { get: () => 180, configurable: true });
  Object.defineProperty(video, "duration", { get: () => 330, configurable: true });
  Object.defineProperty(video, "paused", { get: () => false, configurable: true });
  Object.defineProperty(video, "ended", { get: () => false, configurable: true });
  Object.defineProperty(video, "currentSrc", { get: () => "blob:https://www.bilibili.com/r2", configurable: true });
  Object.defineProperty(video, "currentTime", { get: () => fakeTime, set: (v: number) => { fakeTime = v; }, configurable: true });
  const origDrawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img: CanvasImageSource, ...rest: number[]) {
    if (img === video) return (origDrawImage as (...args: unknown[]) => void).apply(this, [srcCanvas, ...rest]);
    return (origDrawImage as (...args: unknown[]) => void).apply(this, [img, ...rest]);
  };

  await ctrl.init();
  await priv.stitchController.addCurrentFrame({ silent: true });
  const host = document.getElementById("bilishot-overlay-host")!;
  const shadow = host.shadowRoot!;
  w.__shadow = shadow;
  w.__video = video;

  // === P2-A: 7th CC evicting focused 1st row MUST keep focus inside panel (never null!) ===
  const ccEl = document.querySelector(".bpx-player-subtitle-panel-text") as HTMLElement;
  ccEl.style.display = "block";
  ccEl.textContent = "第1句";
  await new Promise((r) => setTimeout(r, 380));
  (shadow.querySelector('[data-role="stitch-capture-mode-btn"]') as HTMLButtonElement).click();
  const row1 = shadow.querySelector(".bs-cc-row") as HTMLButtonElement;
  row1.focus();
  const initialFocusKey = row1.dataset.ccKey || null;
  for (let i = 2; i <= 7; i++) {
    fakeTime += 1;
    ccEl.textContent = "第" + i + "句";
    await new Promise((r) => setTimeout(r, 380));
  }
  const activeAfterEvict = shadow.activeElement as HTMLElement | null;
  const focusRetainedAfterEviction = Boolean(activeAfterEvict && activeAfterEvict.classList.contains("bs-cc-row"));
  const focusKeyChanged = Boolean(activeAfterEvict?.dataset?.ccKey && activeAfterEvict.dataset.ccKey !== initialFocusKey);

  // === P1-B: Prep 295x365 narrow player + auto badge + 6 rapid interactive toasts ===
  // Clear visible CC before arming auto-capture so slow CI runners don't race an extra auto-frame before CDP Stop click!
  ccEl.textContent = "";
  priv.stitchController.toggleAutoCapture();
  priv.stitchController.collapseCapsule();
  const player = document.getElementById("bilibili-player")!;
  player.style.width = "295px";
  player.style.height = "365px";
  for (let i = 1; i <= 6; i++) {
    priv.showToast("已保存原画截图 #" + i, "success", { detail: "1920x1080 PNG" });
  }
  const toastCountNarrow = shadow.querySelectorAll(".bs-toast").length;
  const stopBtn = shadow.querySelector('[data-role="compact-stop-btn"]') as HTMLButtonElement;
  const stopRect = stopBtn.getBoundingClientRect();
  const toastStackRect = shadow.querySelector(".bs-toast-stack")!.getBoundingClientRect();
  const narrowToastOverlapsStop = !(
    toastStackRect.right <= stopRect.left ||
    toastStackRect.left >= stopRect.right ||
    toastStackRect.bottom <= stopRect.top ||
    toastStackRect.top >= stopRect.bottom
  );

  return {
    focusRetainedAfterEviction,
    focusKeyChanged,
    toastCountNarrow,
    narrowToastOverlapsStop,
    stopX: stopRect.left + stopRect.width / 2,
    stopY: stopRect.top + stopRect.height / 2
  };
};

w.__afterStopClickAndPrepWorkbench = async () => {
  const priv = w.__priv as {
    stitchController: {
      isAutoCaptureArmed: () => boolean;
      addCurrentFrame: (o?: unknown) => Promise<boolean>;
      openWorkbench: () => void;
    };
  };
  const shadow = w.__shadow as ShadowRoot;
  const stoppedOnFirstClick = !priv.stitchController.isAutoCaptureArmed();

  // Restore 900x565 & open workbench with 2 frames to test P1-C visible crop grip click + drag!
  const player = document.getElementById("bilibili-player")!;
  player.style.width = "900px";
  player.style.height = "565px";
  await priv.stitchController.addCurrentFrame({ silent: true });
  priv.stitchController.openWorkbench();
  await new Promise((r) => setTimeout(r, 80));

  const grip = shadow.querySelector('[data-role="seam-top-grip"]') as HTMLElement;
  const ruler = shadow.querySelector('[data-role="seam-px-ruler"]') as HTMLElement;
  const gripRect = grip.getBoundingClientRect();
  const pxBefore = parseInt(ruler.textContent || "0", 10);
  return {
    stoppedOnFirstClick,
    gripX: gripRect.left + gripRect.width / 2,
    gripY: gripRect.top + gripRect.height / 2,
    pxBefore
  };
};

w.__checkGripAndClipSubtitleDock = async () => {
  const priv = w.__priv as {
    stitchController: {
      getFrameCount: () => number;
      closeWorkbench: () => void;
      clearQueue: (o?: unknown) => void;
    };
  };
  const shadow = w.__shadow as ShadowRoot;
  const video = w.__video as HTMLVideoElement;
  const framesAfterGripActions = priv.stitchController.getFrameCount();
  const ruler = shadow.querySelector('[data-role="seam-px-ruler"]') as HTMLElement;
  const pxAfterDrag = parseInt(ruler.textContent || "0", 10);
  priv.stitchController.closeWorkbench();
  priv.stitchController.clearQueue({ allowUndo: false, silent: true });

  // === P2-B: Subtitle-aware A-B Clip Bar docking ===
  const ccEl = document.querySelector(".bpx-player-subtitle-panel-text") as HTMLElement;
  ccEl.style.display = "none";
  ccEl.textContent = "";

  const clip = new ClipBarController({
    getVideo: () => video,
    getMediaSnapshot: () => ({
      videoEl: video,
      videoSrc: "blob:https://www.bilibili.com/r2",
      href: "https://www.bilibili.com/video/BV1xx411c7mD/",
      videoKey: "/video/BV1xx411c7mD/",
      bvid: "BV1xx411c7mD",
      routeGeneration: 0
    }),
    getOverlayRoot: () => shadow,
    isDrmDetected: () => false,
    showToast: () => {},
    checkPermissions: async () => ({ granted: false }),
    verifyPublicMedia: async () => ({
      ok: true,
      grantId: "g2",
      bvid: "BV1xx411c7mD",
      cid: 1,
      authoritativeDurationSec: 330,
      isPublicUgc: true,
      hasDash: false,
      rawHadAudio: true,
      playInfo: null
    })
  });
  clip.getComplianceStatus = () => ({ allowed: true });
  clip.show();
  const barEl = shadow.querySelector(".bs-clip-bar") as HTMLElement;
  const defaultExternalDock = barEl.dataset.dockEdge;
  // Switch from default external bottom dock into in-player bottom dock to verify subtitle-aware inner avoidance
  if (defaultExternalDock === "external") {
    (shadow.querySelector('[data-role="clip-dock-toggle-btn"]') as HTMLButtonElement).click();
  }
  const dockEdgeWithoutCc = defaultExternalDock === "external" ? barEl.dataset.dockEdge : defaultExternalDock;

  // Show bottom visible subtitle [bottom:50px, height:28px] -> bar MUST auto-relocate clear of subtitle!
  ccEl.style.display = "block";
  ccEl.textContent = "这是一句正在试看的底部对白字幕";
  await new Promise((r) => setTimeout(r, 80));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const dockEdgeWithCc = barEl.dataset.dockEdge;
  const barRectWithCc = barEl.getBoundingClientRect();
  const subRect = ccEl.getBoundingClientRect();
  const ctrlRect = document.querySelector(".bpx-player-control-bottom")!.getBoundingClientRect();
  const overlapsSubtitle = !(
    barRectWithCc.bottom <= subRect.top ||
    barRectWithCc.top >= subRect.bottom
  );
  const overlapsCtrl = !(
    barRectWithCc.bottom <= ctrlRect.top ||
    barRectWithCc.top >= ctrlRect.bottom
  );
  const moveGripRect = shadow.querySelector('[data-role="clip-move-grip"]')!.getBoundingClientRect();
  const startThumbRect = shadow.querySelector('[data-role="clip-start-thumb"]')!.getBoundingClientRect();
  const endThumbRect = shadow.querySelector('[data-role="clip-end-thumb"]')!.getBoundingClientRect();
  const durationClearOfFlags =
    moveGripRect.bottom <= startThumbRect.top + 1 && moveGripRect.bottom <= endThumbRect.top + 1;

  // Manual "bottom" toggle while bottom subtitle is visible MUST stay safely on top (never bury subtitle!)
  (shadow.querySelector('[data-role="clip-dock-toggle-btn"]') as HTMLButtonElement).click();
  const dockEdgeManualBottomWhileCc = barEl.dataset.dockEdge;
  const barRectManualWhileCc = barEl.getBoundingClientRect();
  const overlapsSubtitleAfterManualBottom = !(
    barRectManualWhileCc.bottom <= subRect.top ||
    barRectManualWhileCc.top >= subRect.bottom
  );

  // Replace entire .bpx-player-subtitle-wrap root DOM with empty wrapper -> MUST auto-return to bottom!
  const oldWrap = document.querySelector(".bpx-player-subtitle-wrap")!;
  const newWrap = document.createElement("div");
  newWrap.className = "bpx-player-subtitle-wrap";
  newWrap.style.cssText = "position:absolute;left:0;right:0;bottom:50px;display:flex;justify-content:center;pointer-events:none";
  const newCc = document.createElement("div");
  newCc.className = "bpx-player-subtitle-panel-text";
  newCc.style.cssText = "display:none;width:320px;height:28px;line-height:28px;text-align:center;color:#fff";
  newWrap.appendChild(newCc);
  oldWrap.replaceWith(newWrap);
  await new Promise((r) => setTimeout(r, 80));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const dockEdgeAfterSubRootReplacedEmpty = barEl.dataset.dockEdge;

  // === P2-R3-2: 505x545 compact clip bar MUST NOT overlap visible subtitle OR native progress bar! ===
  const player = document.getElementById("bilibili-player")!;
  player.style.width = "505px";
  player.style.height = "545px";
  newCc.style.display = "block";
  newCc.textContent = "505px 紧凑态底部字幕测试";
  await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const compactBarRect = barEl.getBoundingClientRect();
  const compactSubRect = newCc.getBoundingClientRect();
  const compactProgRect = document.querySelector(".bpx-player-progress-wrap")!.getBoundingClientRect();
  const compactOverlapsSub = !(
    compactBarRect.bottom <= compactSubRect.top ||
    compactBarRect.top >= compactSubRect.bottom
  );
  const compactOverlapsProg = !(
    compactBarRect.bottom <= compactProgRect.top ||
    compactBarRect.top >= compactProgRect.bottom
  );
  const compactMoveGripRect = shadow.querySelector('[data-role="clip-move-grip"]')!.getBoundingClientRect();
  const compactStartThumbRect = shadow.querySelector('[data-role="clip-start-thumb"]')!.getBoundingClientRect();
  const compactDurationClearOfFlags = compactMoveGripRect.bottom <= compactStartThumbRect.top + 1;

  // === P2-R4-3a: 295x420 narrow player with 15s/330s default range -> A & B flags MUST NOT horizontally overlap! ===
  player.style.width = "295px";
  player.style.height = "420px";
  await new Promise((r) => setTimeout(r, 100));
  const narrowStartRect = shadow.querySelector('[data-role="clip-start-thumb"]')!.getBoundingClientRect();
  const narrowEndRect = shadow.querySelector('[data-role="clip-end-thumb"]')!.getBoundingClientRect();
  const narrowMoveRect = shadow.querySelector('[data-role="clip-move-grip"]')!.getBoundingClientRect();
  const narrowFlagsOverlapX = narrowStartRect.right > narrowEndRect.left + 0.5;
  const narrowDurationClearOfFlags =
    narrowMoveRect.bottom <= narrowStartRect.top + 1 && narrowMoveRect.bottom <= narrowEndRect.top + 1;

  // === P2-R4-3b: Ultra-short 930x235 viewport (shrink while open AND direct open!) MUST NOT overlap bottom subtitle! ===
  w.__activeClip = clip;
  w.__activeCc = newCc;
  player.style.width = "930px";
  player.style.height = "180px";
  player.style.marginTop = "20px";
  newWrap.style.bottom = "50px";
  newCc.style.display = "block";
  newCc.textContent = "极矮视口底部可见字幕测试";

  return {
    framesAfterGripActions,
    pxAfterDrag,
    dockEdgeWithoutCc,
    dockEdgeWithCc,
    overlapsSubtitle,
    overlapsCtrl,
    durationClearOfFlags,
    dockEdgeManualBottomWhileCc,
    overlapsSubtitleAfterManualBottom,
    dockEdgeAfterSubRootReplacedEmpty,
    compactOverlapsSub,
    compactOverlapsProg,
    compactDurationClearOfFlags,
    narrowFlagsOverlapX,
    narrowDurationClearOfFlags
  };
};

w.__checkUltraShort930x235 = async () => {
  const clip = w.__activeClip as { close: () => void; show: () => void };
  const cc = w.__activeCc as HTMLElement;
  const shadow = w.__shadow as ShadowRoot;
  window.dispatchEvent(new Event("resize"));
  await new Promise((r) => setTimeout(r, 100));
  const bar1 = shadow.querySelector(".bs-clip-bar")!.getBoundingClientRect();
  const sub1 = cc.getBoundingClientRect();
  const prog1 = document.querySelector(".bpx-player-progress-wrap")!.getBoundingClientRect();
  const shrinkOverlapsSub = !(bar1.bottom <= sub1.top || bar1.top >= sub1.bottom);
  const shrinkOverlapsProg = !(bar1.bottom <= prog1.top || bar1.top >= prog1.bottom);

  // Path 2: Close & re-open directly inside 930x235 with visible bottom subtitle!
  clip.close();
  await new Promise((r) => setTimeout(r, 40));
  clip.show();
  await new Promise((r) => setTimeout(r, 100));
  const barEl = shadow.querySelector(".bs-clip-bar") as HTMLElement;
  const bar2 = barEl.getBoundingClientRect();
  const sub2 = cc.getBoundingClientRect();
  const prog2 = document.querySelector(".bpx-player-progress-wrap")!.getBoundingClientRect();
  const reopenOverlapsSub = !(bar2.bottom <= sub2.top || bar2.top >= sub2.bottom);
  const reopenOverlapsProg = !(bar2.bottom <= prog2.top || bar2.top >= prog2.bottom);

  // P2-R5-3: First-screen Save & Expand buttons MUST be visible without scrolling inside micro ribbon!
  const exportBtn = shadow.querySelector('[data-role="clip-export-btn"]') as HTMLButtonElement;
  const expandBtn = shadow.querySelector('[data-role="clip-micro-expand-btn"]') as HTMLButtonElement;
  const dockBtn = shadow.querySelector('[data-role="clip-dock-toggle-btn"]') as HTMLButtonElement;
  const expRect = exportBtn.getBoundingClientRect();
  const expandRect = expandBtn.getBoundingClientRect();
  const microCollapsedHeightPx = Math.round(bar2.height);
  const microSaveVisibleFirstScreen =
    expRect.width > 0 && expRect.height > 0 && expRect.top >= bar2.top - 1 && expRect.bottom <= bar2.bottom + 1;
  const microExpandVisibleFirstScreen =
    expandRect.width > 0 && expandRect.height > 0 && expandRect.top >= bar2.top - 1 && expandRect.bottom <= bar2.bottom + 1;

  // Toggle expand & verify zero overlap even when expanded, then collapse
  expandBtn.click();
  await new Promise((r) => setTimeout(r, 60));
  const expandedAttr = expandBtn.getAttribute("aria-expanded");
  const barExp = barEl.getBoundingClientRect();
  const expandedOverlapsSub = !(barExp.bottom <= sub2.top || barExp.top >= sub2.bottom);
  expandBtn.click();
  await new Promise((r) => setTimeout(r, 60));

  // Click "Move bottom" while bottom subtitle is visible -> stays top; then clear subtitle -> MUST auto-return to bottom!
  dockBtn.click();
  await new Promise((r) => setTimeout(r, 60));
  const dockWhileCcInMicro = barEl.dataset.dockEdge;
  cc.style.display = "none";
  cc.textContent = "";
  await new Promise((r) => setTimeout(r, 100));
  const dockAfterCcClearedInMicro = barEl.dataset.dockEdge;
  const barBottomAfterClear = barEl.getBoundingClientRect();
  const bottomClearsProgInMicro = barBottomAfterClear.bottom <= prog2.top - 6;
  const dockLabelAfterReturn = dockBtn.textContent || "";
  clip.close();

  return {
    shrinkOverlapsSub,
    shrinkOverlapsProg,
    reopenOverlapsSub,
    reopenOverlapsProg,
    microCollapsedHeightPx,
    microSaveVisibleFirstScreen,
    microExpandVisibleFirstScreen,
    expandedAttr,
    expandedOverlapsSub,
    dockWhileCcInMicro,
    dockAfterCcClearedInMicro,
    bottomClearsProgInMicro,
    dockLabelAfterReturn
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

    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
      <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:900px;height:565px;background:#000">
        <div class="bpx-player-video-wrap"><video style="width:100%;height:520px"></video></div>
        <div class="bpx-player-subtitle-wrap" style="position:absolute;left:0;right:0;bottom:56px;display:flex;justify-content:center;pointer-events:none">
          <div class="bpx-player-subtitle-panel-text" style="display:none;width:320px;height:28px;line-height:28px;text-align:center;color:#fff"></div>
        </div>
        <div class="bpx-player-progress-wrap" style="position:absolute;left:0;right:0;bottom:44px;height:10px"></div>
        <div class="bpx-player-control-bottom" style="position:absolute;left:0;right:0;bottom:0;height:44px;display:flex;align-items:center;justify-content:flex-end">
          <div class="bpx-player-control-bottom-right" style="display:flex;align-items:center;height:35px">
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
          </div>
        </div>
      </div>
    </body></html>`

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const addr = server.address() as { port: number }
    const url = `http://127.0.0.1:${addr.port}/video/BV1xx411c7mD/`

    try {
      const res = await runChromeHarness(chromePath, url, async (evalInPage, cdp) => {
        await evalInPage(`${iife.outputFiles[0].text}; true`)
        const step1 = await evalInPage<{
          focusRetainedAfterEviction: boolean
          focusKeyChanged: boolean
          toastCountNarrow: number
          narrowToastOverlapsStop: boolean
          stopX: number
          stopY: number
        }>("window.__setupR2Ui()")

        // Real CDP click #1 on compact badge Stop button center!
        await cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: step1.stopX,
          y: step1.stopY,
          button: "left",
          clickCount: 1
        })
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: step1.stopX,
          y: step1.stopY,
          button: "left",
          clickCount: 1
        })

        const step2 = await evalInPage<{
          stoppedOnFirstClick: boolean
          gripX: number
          gripY: number
          pxBefore: number
        }>("window.__afterStopClickAndPrepWorkbench()")

        // P1-C #1: Real CDP click directly at visible crop grip center (MUST NOT delete frame!)
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: step2.gripX,
          y: step2.gripY
        })
        await cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: step2.gripX,
          y: step2.gripY,
          button: "left",
          clickCount: 1
        })
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: step2.gripX,
          y: step2.gripY,
          button: "left",
          clickCount: 1
        })

        // P1-C #2: Real CDP drag from visible crop grip center upward by 22px (MUST resize crop height cleanly!)
        await cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: step2.gripX,
          y: step2.gripY,
          button: "left",
          clickCount: 1
        })
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: step2.gripX,
          y: step2.gripY - 22,
          button: "left",
          buttons: 1
        })
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: step2.gripX,
          y: step2.gripY - 22,
          button: "left",
          clickCount: 1
        })

        const step3 = await evalInPage<{
          framesAfterGripActions: number
          pxAfterDrag: number
          dockEdgeWithoutCc: string
          dockEdgeWithCc: string
          overlapsSubtitle: boolean
          overlapsCtrl: boolean
          durationClearOfFlags: boolean
          dockEdgeManualBottomWhileCc: string
          overlapsSubtitleAfterManualBottom: boolean
          dockEdgeAfterSubRootReplacedEmpty: string
          compactOverlapsSub: boolean
          compactOverlapsProg: boolean
          compactDurationClearOfFlags: boolean
          narrowFlagsOverlapX: boolean
          narrowDurationClearOfFlags: boolean
        }>("window.__checkGripAndClipSubtitleDock()")

        // Shrink real Chromium viewport to 930x235 to verify P2-R4-3 ultra-short subtitle safety!
        await cdp("Emulation.setDeviceMetricsOverride", {
          width: 930,
          height: 235,
          deviceScaleFactor: 1,
          mobile: false
        })
        const step4 = await evalInPage<{
          shrinkOverlapsSub: boolean
          shrinkOverlapsProg: boolean
          reopenOverlapsSub: boolean
          reopenOverlapsProg: boolean
          microCollapsedHeightPx: number
          microSaveVisibleFirstScreen: boolean
          microExpandVisibleFirstScreen: boolean
          expandedAttr: string | null
          expandedOverlapsSub: boolean
          dockWhileCcInMicro: string | undefined
          dockAfterCcClearedInMicro: string | undefined
          bottomClearsProgInMicro: boolean
          dockLabelAfterReturn: string
        }>("window.__checkUltraShort930x235()")

        return { step1, step2, step3, step4 }
      })

      expect(res.step1.focusRetainedAfterEviction).toBe(true)
      expect(res.step1.focusKeyChanged).toBe(true)
      expect(res.step1.toastCountNarrow).toBe(1)
      expect(res.step1.narrowToastOverlapsStop).toBe(false)

      expect(res.step2.stoppedOnFirstClick).toBe(true)

      expect(res.step3.framesAfterGripActions).toBe(2)
      expect(res.step3.pxAfterDrag).toBeGreaterThan(res.step2.pxBefore)
      expect(res.step3.dockEdgeWithoutCc).toBe("bottom")
      expect(res.step3.dockEdgeWithCc).toBe("top")
      expect(res.step3.overlapsSubtitle).toBe(false)
      expect(res.step3.overlapsCtrl).toBe(false)
      expect(res.step3.durationClearOfFlags).toBe(true)
      expect(res.step3.dockEdgeManualBottomWhileCc).toBe("top")
      expect(res.step3.overlapsSubtitleAfterManualBottom).toBe(false)
      expect(res.step3.dockEdgeAfterSubRootReplacedEmpty).toBe("bottom")
      expect(res.step3.compactOverlapsSub).toBe(false)
      expect(res.step3.compactOverlapsProg).toBe(false)
      expect(res.step3.compactDurationClearOfFlags).toBe(true)
      expect(res.step3.narrowFlagsOverlapX).toBe(false)
      expect(res.step3.narrowDurationClearOfFlags).toBe(true)
      expect(res.step4.shrinkOverlapsSub).toBe(false)
      expect(res.step4.shrinkOverlapsProg).toBe(false)
      expect(res.step4.reopenOverlapsSub).toBe(false)
      expect(res.step4.reopenOverlapsProg).toBe(false)
      expect(res.step4.microCollapsedHeightPx).toBeLessThanOrEqual(56)
      expect(res.step4.microSaveVisibleFirstScreen).toBe(true)
      expect(res.step4.microExpandVisibleFirstScreen).toBe(true)
      expect(res.step4.expandedAttr).toBe("true")
      expect(res.step4.expandedOverlapsSub).toBe(false)
      expect(res.step4.dockWhileCcInMicro).toBe("top")
      expect(res.step4.dockAfterCcClearedInMicro).toBe("bottom")
      expect(res.step4.bottomClearsProgInMicro).toBe(true)
      expect(res.step4.dockLabelAfterReturn).toContain("顶部")
    } finally {
      server.close()
    }
  }, 45_000)

  it("P1-R3-1: narrow 505px standalone camera screenshot NEVER evicts protected Undo Clear toast; real CDP undo restores 2 frames; adding new frame invalidates old undo & revokes URLs", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const iife = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
import { setLocaleOverride } from "./src/shared/i18n.ts";

const w = window as unknown as Record<string, unknown>;

w.__setupR3Undo = async () => {
  setLocaleOverride("zh");
  let revokedCount = 0;
  const origRevoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = (url: string) => {
    revokedCount++;
    return origRevoke(url);
  };
  w.__getRevoked = () => revokedCount;

  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as {
    stitchController: {
      addCurrentFrame: (o?: unknown) => Promise<boolean>;
      clearQueue: (o?: unknown) => void;
      getFrameCount: () => number;
    };
  };
  w.__priv = priv;

  const video = document.querySelector("video") as HTMLVideoElement;
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = 320;
  srcCanvas.height = 180;
  const sctx = srcCanvas.getContext("2d")!;
  sctx.fillStyle = "#1f1820";
  sctx.fillRect(0, 0, 320, 180);
  let t = 25;
  Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
  Object.defineProperty(video, "videoWidth", { get: () => 320, configurable: true });
  Object.defineProperty(video, "videoHeight", { get: () => 180, configurable: true });
  Object.defineProperty(video, "duration", { get: () => 300, configurable: true });
  Object.defineProperty(video, "paused", { get: () => true, configurable: true });
  Object.defineProperty(video, "currentSrc", { get: () => "blob:https://www.bilibili.com/r3undo", configurable: true });
  Object.defineProperty(video, "currentTime", { get: () => t, set: (v: number) => { t = v; }, configurable: true });
  const origDraw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img: CanvasImageSource, ...rest: number[]) {
    if (img === video) return (origDraw as (...args: unknown[]) => void).apply(this, [srcCanvas, ...rest]);
    return (origDraw as (...args: unknown[]) => void).apply(this, [img, ...rest]);
  };

  await ctrl.init();
  await priv.stitchController.addCurrentFrame({ silent: true });
  t = 30;
  await priv.stitchController.addCurrentFrame({ silent: true });

  // Clear 2 frames with Undo enabled -> creates protected undo-clear toast
  priv.stitchController.clearQueue({ allowUndo: true });
  await new Promise((r) => setTimeout(r, 40));

  const camBtn = document.querySelector(".bpx-player-ctrl-bilishot-cam") as HTMLButtonElement;
  const camRect = camBtn.getBoundingClientRect();
  return {
    camX: camRect.left + camRect.width / 2,
    camY: camRect.top + camRect.height / 2,
    countAfterClear: priv.stitchController.getFrameCount()
  };
};

w.__locateUndoAfterStandaloneShot = async () => {
  await new Promise((r) => setTimeout(r, 140));
  const shadow = document.getElementById("bilishot-overlay-host")!.shadowRoot!;
  const undoBtn = shadow.querySelector('[data-protected-id="undo-clear"] .bs-toast-btn') as HTMLButtonElement | null;
  const allToasts = shadow.querySelectorAll(".bs-toast").length;
  if (!undoBtn) return { hasUndoBtn: false, allToasts, undoX: 0, undoY: 0 };
  const r = undoBtn.getBoundingClientRect();
  return {
    hasUndoBtn: true,
    allToasts,
    undoX: r.left + r.width / 2,
    undoY: r.top + r.height / 2
  };
};

w.__verifyUndoAndNewFrameInvalidation = async () => {
  await new Promise((r) => setTimeout(r, 60));
  const priv = w.__priv as {
    stitchController: {
      addCurrentFrame: (o?: unknown) => Promise<boolean>;
      clearQueue: (o?: unknown) => void;
      getFrameCount: () => number;
    };
  };
  const restoredCount = priv.stitchController.getFrameCount();

  // Clear 2 frames again, then genuinely add a NEW frame to stitch -> old undo MUST be dismissed & old URLs revoked!
  const revokedBefore = (w.__getRevoked as () => number)();
  priv.stitchController.clearQueue({ allowUndo: true });
  await priv.stitchController.addCurrentFrame({ silent: true });
  await new Promise((r) => setTimeout(r, 40));
  const shadow = document.getElementById("bilishot-overlay-host")!.shadowRoot!;
  const undoToastAfterNewFrame = Boolean(shadow.querySelector('[data-protected-id="undo-clear"]'));
  const revokedAfter = (w.__getRevoked as () => number)();
  return {
    restoredCount,
    undoToastAfterNewFrame,
    revokedDelta: revokedAfter - revokedBefore,
    finalFrameCount: priv.stitchController.getFrameCount()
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

    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
      <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:505px;height:545px;background:#000">
        <div class="bpx-player-video-wrap"><video style="width:100%;height:500px"></video></div>
        <div class="bpx-player-control-bottom" style="position:absolute;left:0;right:0;bottom:0;height:44px;display:flex;align-items:center;justify-content:flex-end">
          <div class="bpx-player-control-bottom-right" style="display:flex;align-items:center;height:35px">
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
          </div>
        </div>
      </div>
    </body></html>`

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const addr = server.address() as { port: number }
    const url = `http://127.0.0.1:${addr.port}/video/BV1xx411c7mD/`

    try {
      const res = await runChromeHarness(chromePath, url, async (evalInPage, cdp) => {
        await evalInPage(`${iife.outputFiles[0].text}; true`)
        const s1 = await evalInPage<{ camX: number; camY: number; countAfterClear: number }>(
          "window.__setupR3Undo()"
        )
        // Real CDP click on standalone control-bar camera button!
        await cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: s1.camX,
          y: s1.camY,
          button: "left",
          clickCount: 1
        })
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: s1.camX,
          y: s1.camY,
          button: "left",
          clickCount: 1
        })

        const s2 = await evalInPage<{
          hasUndoBtn: boolean
          allToasts: number
          undoX: number
          undoY: number
        }>("window.__locateUndoAfterStandaloneShot()")

        if (s2.hasUndoBtn) {
          // Real CDP click on Undo Clear button!
          await cdp("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: s2.undoX,
            y: s2.undoY,
            button: "left",
            clickCount: 1
          })
          await cdp("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: s2.undoX,
            y: s2.undoY,
            button: "left",
            clickCount: 1
          })
        }

        const s3 = await evalInPage<{
          restoredCount: number
          undoToastAfterNewFrame: boolean
          revokedDelta: number
          finalFrameCount: number
        }>("window.__verifyUndoAndNewFrameInvalidation()")

        return { s1, s2, s3 }
      })

      expect(res.s1.countAfterClear).toBe(0)
      expect(res.s2.hasUndoBtn).toBe(true)
      expect(res.s2.allToasts).toBeLessThanOrEqual(2)
      expect(res.s3.restoredCount).toBe(2)
      expect(res.s3.undoToastAfterNewFrame).toBe(false)
      expect(res.s3.revokedDelta).toBeGreaterThanOrEqual(2)
      expect(res.s3.finalFrameCount).toBe(1)
    } finally {
      server.close()
    }
  }, 45_000)

  it("P2-C: permission.html ?theme=light resists unrelated setting writes; theme-init.js avoids two-stage flash on 160ms slow storage & matches popup fallback on reject", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const isolatedDist = await buildIsolatedMv3ProdDir()
    const themeInitCode = readFileSync(join(isolatedDist, "theme-init.js"), "utf8")
    const permissionHtml = readFileSync(join(isolatedDist, "permission.html"), "utf8")
    const permissionJs = readFileSync(join(isolatedDist, "permission.js"), "utf8")
    const popupHtml = readFileSync(join(isolatedDist, "popup.html"), "utf8")
    const popupCss = readFileSync(join(isolatedDist, "popup.css"), "utf8")
    const popupJs = readFileSync(join(isolatedDist, "popup.js"), "utf8")
    rmSync(isolatedDist, { recursive: true, force: true })

    const server = createServer((req, res) => {
      const path = (req.url || "/").split("?")[0]
      if (path === "/permission.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        res.end(permissionHtml)
        return
      }
      if (path === "/popup.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        res.end(popupHtml)
        return
      }
      if (path === "/popup.css") {
        res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" })
        res.end(popupCss)
        return
      }
      if (path === "/theme-init.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(themeInitCode)
        return
      }
      if (path === "/permission.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(permissionJs)
        return
      }
      if (path === "/popup.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(popupJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><head><meta charset="utf-8"><style>${popupCss}</style></head><body><main class="popup">Test</main></body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const addr = server.address() as { port: number }
    const base = `http://127.0.0.1:${addr.port}`

    try {
      // 1) Slow 160ms storage -> zero visible stale light frame before dark settles
      const slowRes = await runChromeHarness(chromePath, `${base}/blank`, async (evalInPage) => {
        return evalInPage<{ visibleWrongFrames: number; finalTheme: string | null; vis: string }>(`(async () => {
          localStorage.setItem("bilishot_theme_mode_v1", "light");
          let visibleWrongFrames = 0;
          window.chrome = {
            storage: {
              local: {
                get: () => new Promise((resolve) => setTimeout(() => resolve({ bilishot_settings_v1: { themeMode: "dark" } }), 160))
              }
            }
          };
          ${themeInitCode}
          const t0 = performance.now();
          while (performance.now() - t0 < 230) {
            if (document.documentElement.style.visibility !== "hidden" && document.documentElement.dataset.theme === "light") {
              visibleWrongFrames++;
            }
            await new Promise((r) => setTimeout(r, 15));
          }
          return {
            visibleWrongFrames,
            finalTheme: document.documentElement.dataset.theme || null,
            vis: document.documentElement.style.visibility
          };
        })()`)
      })
      expect(slowRes.visibleWrongFrames).toBe(0)
      expect(slowRes.finalTheme).toBe("dark")
      expect(slowRes.vis).toBe("")

      // 2) Storage reject -> theme-init & popup.js agree deterministically on cached theme ("light"), never flipping to "system"
      const rejectRes = await runChromeHarness(chromePath, `${base}/blank`, async (evalInPage) => {
        return evalInPage<{ afterBootstrap: string | null; afterPopup: string | null }>(`(async () => {
          localStorage.setItem("bilishot_theme_mode_v1", "light");
          document.body.innerHTML = ${JSON.stringify(
            popupHtml.slice(popupHtml.indexOf("<body>") + 6, popupHtml.indexOf("<script src=\"popup.js\""))
          )};
          window.chrome = {
            storage: {
              local: {
                get: () => Promise.reject(new Error("storage unavailable")),
                set: () => Promise.reject(new Error("storage unavailable"))
              }
            }
          };
          ${themeInitCode}
          await new Promise((r) => setTimeout(r, 30));
          const afterBootstrap = document.documentElement.dataset.theme || null;
          const s = document.createElement("script");
          s.src = "/popup.js";
          document.body.appendChild(s);
          await new Promise((r) => setTimeout(r, 80));
          const afterPopup = document.documentElement.dataset.theme || null;
          return { afterBootstrap, afterPopup };
        })()`)
      })
      expect(rejectRes.afterBootstrap).toBe("light")
      expect(rejectRes.afterPopup).toBe("light")

      // 3) Permission page with explicit ?theme=light stays light even when unrelated setting (shortcutsEnabled) writes to storage with themeMode:"dark"
      const permRes = await runChromeHarness(
        chromePath,
        `${base}/permission.html?req=r2&canRecord=1&theme=light`,
        async (evalInPage) => {
          return evalInPage<{ before: string | null; after: string | null }>(`(async () => {
            const listeners = [];
            window.chrome = {
              storage: {
                local: {
                  get: async () => ({ bilishot_settings_v1: { themeMode: "dark", shortcutsEnabled: true } })
                },
                onChanged: {
                  addListener: (fn) => listeners.push(fn),
                  removeListener: () => {}
                }
              }
            };
            const s = document.createElement("script");
            s.src = "/permission.js";
            document.body.appendChild(s);
            await new Promise((r) => setTimeout(r, 40));
            const before = document.documentElement.dataset.theme || null;
            for (const fn of listeners) {
              fn(
                {
                  bilishot_settings_v1: {
                    newValue: { themeMode: "dark", shortcutsEnabled: false }
                  }
                },
                "local"
              );
            }
            await new Promise((r) => setTimeout(r, 20));
            const after = document.documentElement.dataset.theme || null;
            return { before, after };
          })()`)
        }
      )
      expect(permRes.before).toBe("light")
      expect(permRes.after).toBe("light")

      // 4) P2-R4-2: 420ms late storage arrival with key-value storage + onChanged({oldValue,newValue}):
      //    - MUST NOT flip already-revealed window theme (0 post-reveal jump)
      //    - Toggling unrelated shortcutsEnabled MUST persist per-field key while preserving ALL 6 other stored prefs
      //      AND MUST NOT break this window's locked light theme via onChanged echo!
      const late420Res = await runChromeHarness(chromePath, `${base}/blank`, async (evalInPage) => {
        return evalInPage<{
          themeAt280: string | null
          themeAt480: string | null
          themeAfterUnrelatedSave: string | null
          lightAriaAfterUnrelatedSave: string | null
          ariaReadyAt280: boolean
          cacheAfter480: string | null
          resolvedAfter: Record<string, unknown>
        }>(`(async () => {
          localStorage.setItem("bilishot_theme_mode_v1", "light");
          document.body.innerHTML = ${JSON.stringify(
            popupHtml.slice(popupHtml.indexOf("<body>") + 6, popupHtml.indexOf("<script src=\"popup.js\""))
          )};
          const waitUntil = async (pred, timeoutMs = 2000, label = "condition") => {
            const t0 = performance.now();
            while (!pred()) {
              if (performance.now() - t0 >= timeoutMs) throw new Error("waitUntil timeout: " + label);
              await new Promise((r) => setTimeout(r, 15));
            }
          };
          const listeners = [];
          const kv = {
            bilishot_settings_v1: {
              themeMode: "dark",
              shortcutsEnabled: true,
              defaultFormat: "jpeg",
              jpegQuality: 73,
              includeExternalSubtitle: true,
              filenameTemplate: "{bvid}_{time}",
              defaultAction: "copy"
            }
          };
          const readKeys = (keys) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (k in kv) out[k] = structuredClone(kv[k]);
            return out;
          };
          let getCalls = 0;
          window.chrome = {
            storage: {
              local: {
                get: (keys) => {
                  getCalls++;
                  if (getCalls === 1) {
                    return new Promise((resolve) => setTimeout(() => resolve(readKeys(keys)), 420));
                  }
                  return Promise.resolve(readKeys(keys));
                },
                set: async (obj) => {
                  const changes = {};
                  for (const [k, v] of Object.entries(obj)) {
                    const oldValue = k in kv ? structuredClone(kv[k]) : undefined;
                    kv[k] = structuredClone(v);
                    changes[k] = { oldValue, newValue: structuredClone(v) };
                  }
                  for (const fn of listeners) fn(changes, "local");
                }
              },
              onChanged: {
                addListener: (fn) => listeners.push(fn),
                removeListener: () => {}
              }
            }
          };
          ${themeInitCode}
          const s = document.createElement("script");
          s.src = "/popup.js";
          document.body.appendChild(s);
          await waitUntil(() => document.documentElement.dataset.popupReady === "1", 1500);
          const themeAt280 = document.documentElement.dataset.theme || null;
          const ariaReadyAt280 = document.querySelector('button[data-theme-mode="light"]')?.getAttribute("aria-checked") === "true";
          await waitUntil(() => localStorage.getItem("bilishot_theme_mode_v1") === "dark", 1500);
          const themeAt480 = document.documentElement.dataset.theme || null;
          const cacheAfter480 = localStorage.getItem("bilishot_theme_mode_v1");
          // Toggle unrelated shortcutsEnabled -> persisted themeMode MUST stay "dark",
          // AND this window MUST stay locked to "light" (never flash dark on unrelated save!)
          const toggle = document.getElementById("shortcutsEnabled");
          toggle.checked = false;
          toggle.dispatchEvent(new Event("change"));
          await waitUntil(() => kv.bilishot_setting_v2_shortcutsEnabled === false, 1500);
          const resolvedAfter = { ...kv.bilishot_settings_v1 };
          for (const [k, v] of Object.entries(kv)) {
            if (k.startsWith("bilishot_setting_v2_")) resolvedAfter[k.slice("bilishot_setting_v2_".length)] = v;
          }
          return {
            themeAt280,
            themeAt480,
            themeAfterUnrelatedSave: document.documentElement.dataset.theme || null,
            lightAriaAfterUnrelatedSave: document.querySelector('button[data-theme-mode="light"]')?.getAttribute("aria-checked") || null,
            ariaReadyAt280,
            cacheAfter480,
            resolvedAfter
          };
        })()`)
      })
      expect(late420Res.themeAt280).toBe("light")
      expect(late420Res.ariaReadyAt280).toBe(true)
      expect(late420Res.themeAt480).toBe("light")
      expect(late420Res.cacheAfter480).toBe("dark")
      expect(late420Res.themeAfterUnrelatedSave).toBe("light")
      expect(late420Res.lightAriaAfterUnrelatedSave).toBe("true")
      expect(late420Res.resolvedAfter.themeMode).toBe("dark")
      expect(late420Res.resolvedAfter.shortcutsEnabled).toBe(false)
      expect(late420Res.resolvedAfter.defaultFormat).toBe("jpeg")
      expect(late420Res.resolvedAfter.jpegQuality).toBe(73)
      expect(late420Res.resolvedAfter.includeExternalSubtitle).toBe(true)
      expect(late420Res.resolvedAfter.filenameTemplate).toBe("{bvid}_{time}")
      expect(late420Res.resolvedAfter.defaultAction).toBe("copy")

      // 5) P1-R4-1 & P2-R4-2: When storage.get REJECTS or HANGS while storage.set() is operational,
      //    clicking "Follow system" OR toggling shortcuts MUST write 0 bytes (preserving all 6 unrelated prefs!),
      //    show persistent error pill, AND roll back controls to confirmed state (no fake optimistic state!)
      for (const failMode of ["reject", "hang"] as const) {
        const atomicRes = await runChromeHarness(chromePath, `${base}/blank`, async (evalInPage) => {
          return evalInPage<{
            visAfterBoot: string
            ariaInitReady: boolean
            setCalls: number
            storedAfter: Record<string, unknown>
            themeAfterFailedClick: string | null
            lightAriaAfterFailedClick: string | null
            shortcutsCheckedAfterFail: boolean
            pillHasError: boolean
            disabledStripOpacity: string
          }>(`(async () => {
            localStorage.setItem("bilishot_theme_mode_v1", "light");
            document.body.innerHTML = ${JSON.stringify(
              popupHtml.slice(popupHtml.indexOf("<body>") + 6, popupHtml.indexOf("<script src=\"popup.js\""))
            )};
            const waitUntil = async (pred, timeoutMs = 2000, label = "condition") => {
              const t0 = performance.now();
              while (!pred()) {
                if (performance.now() - t0 >= timeoutMs) throw new Error("waitUntil timeout: " + label);
                await new Promise((r) => setTimeout(r, 15));
              }
            };
            const listeners = [];
            let setCalls = 0;
            const kv = {
              bilishot_settings_v1: {
                themeMode: "dark",
                shortcutsEnabled: false,
                defaultFormat: "jpeg",
                jpegQuality: 73,
                includeExternalSubtitle: true,
                filenameTemplate: "{bvid}_{time}",
                defaultAction: "copy"
              }
            };
            window.chrome = {
              storage: {
                local: {
                  get: () => ${failMode === "reject" ? 'Promise.reject(new Error("read failed"))' : 'new Promise(() => {})'},
                  set: async (obj) => {
                    setCalls++;
                    const changes = {};
                    for (const [k, v] of Object.entries(obj)) {
                      const oldValue = k in kv ? structuredClone(kv[k]) : undefined;
                      kv[k] = structuredClone(v);
                      changes[k] = { oldValue, newValue: structuredClone(v) };
                    }
                    for (const fn of listeners) fn(changes, "local");
                  }
                },
                onChanged: {
                  addListener: (fn) => listeners.push(fn),
                  removeListener: () => {}
                }
              }
            };
            ${themeInitCode}
            const s = document.createElement("script");
            s.src = "/popup.js";
            document.body.appendChild(s);
            await waitUntil(() => document.documentElement.dataset.popupReady === "1", 1500);
            const visAfterBoot = document.documentElement.style.visibility;
            const ariaInitReady = document.querySelector('button[data-theme-mode="light"]')?.getAttribute("aria-checked") === "true";

            // Click "Follow system" -> MUST fail atomically, write 0 bytes, and roll back to "light"!
            document.querySelector('button[data-theme-mode="system"]').click();
            await waitUntil(() => document.getElementById("saved-pill")?.classList.contains("error"), 1500);
            const themeAfterFailedClick = document.documentElement.dataset.theme || null;
            const lightAriaAfterFailedClick = document.querySelector('button[data-theme-mode="light"]')?.getAttribute("aria-checked") || null;

            // Toggle shortcuts checkbox (starts true in default display) -> MUST fail & roll back to true!
            const toggle = document.getElementById("shortcutsEnabled");
            toggle.checked = false;
            toggle.dispatchEvent(new Event("change"));
            await waitUntil(() => toggle.checked === true, 1500);

            const pill = document.getElementById("saved-pill");
            const strip = document.getElementById("shortcutsGrid");
            strip.classList.add("is-disabled");
            return {
              visAfterBoot,
              ariaInitReady,
              setCalls,
              storedAfter: kv.bilishot_settings_v1,
              themeAfterFailedClick,
              lightAriaAfterFailedClick,
              shortcutsCheckedAfterFail: toggle.checked,
              pillHasError: pill.classList.contains("error"),
              disabledStripOpacity: getComputedStyle(strip).opacity
            };
          })()`)
        })
        expect(atomicRes.visAfterBoot).toBe("")
        expect(atomicRes.ariaInitReady).toBe(true)
        expect(atomicRes.setCalls).toBe(0)
        expect(atomicRes.storedAfter.themeMode).toBe("dark")
        expect(atomicRes.storedAfter.shortcutsEnabled).toBe(false)
        expect(atomicRes.storedAfter.defaultFormat).toBe("jpeg")
        expect(atomicRes.storedAfter.jpegQuality).toBe(73)
        expect(atomicRes.storedAfter.includeExternalSubtitle).toBe(true)
        expect(atomicRes.storedAfter.filenameTemplate).toBe("{bvid}_{time}")
        expect(atomicRes.storedAfter.defaultAction).toBe("copy")
        expect(atomicRes.themeAfterFailedClick).toBe("light")
        expect(atomicRes.lightAriaAfterFailedClick).toBe("true")
        expect(atomicRes.shortcutsCheckedAfterFail).toBe(true)
        expect(atomicRes.pillHasError).toBe(true)
        expect(atomicRes.disabledStripOpacity).toBe("1")
      }

      // 6) P1-R5-1: Rapid consecutive edits to 3 distinct settings with deterministic readiness & settle wait (0 blind sleeps!)
      const rapidRes = await runChromeHarness(chromePath, `${base}/blank`, async (evalInPage) => {
        return evalInPage<{ resolvedAfter: Record<string, unknown> }>(`(async () => {
          localStorage.setItem("bilishot_theme_mode_v1", "dark");
          document.body.innerHTML = ${JSON.stringify(
            popupHtml.slice(popupHtml.indexOf("<body>") + 6, popupHtml.indexOf("<script src=\"popup.js\""))
          )};
          const waitUntil = async (pred, timeoutMs = 3000, label = "condition") => {
            const t0 = performance.now();
            while (!pred()) {
              if (performance.now() - t0 >= timeoutMs) throw new Error("waitUntil timeout: " + label);
              await new Promise((r) => setTimeout(r, 15));
            }
          };
          const listeners = [];
          const kv = {
            bilishot_settings_v1: {
              themeMode: "dark",
              shortcutsEnabled: true,
              defaultFormat: "png",
              jpegQuality: 90,
              includeExternalSubtitle: false,
              filenameTemplate: "{title}_{time}",
              defaultAction: "save"
            }
          };
          const readKeys = (keys) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (k in kv) out[k] = structuredClone(kv[k]);
            return out;
          };
          window.chrome = {
            storage: {
              local: {
                get: (keys) => new Promise((resolve) => setTimeout(() => resolve(readKeys(keys)), 12)),
                set: (obj) => new Promise((resolve) => setTimeout(() => {
                  const changes = {};
                  for (const [k, v] of Object.entries(obj)) {
                    const oldValue = k in kv ? structuredClone(kv[k]) : undefined;
                    kv[k] = structuredClone(v);
                    changes[k] = { oldValue, newValue: structuredClone(v) };
                  }
                  for (const fn of listeners) fn(changes, "local");
                  resolve();
                }, 12))
              },
              onChanged: {
                addListener: (fn) => listeners.push(fn),
                removeListener: () => {}
              }
            }
          };
          ${themeInitCode}
          const s = document.createElement("script");
          s.src = "/popup.js";
          document.body.appendChild(s);
          await waitUntil(() => document.documentElement.dataset.popupReady === "1", 2500);
          const fmt = document.getElementById("defaultFormat");
          fmt.value = "jpeg";
          fmt.dispatchEvent(new Event("change"));
          const toggle = document.getElementById("shortcutsEnabled");
          toggle.checked = false;
          toggle.dispatchEvent(new Event("change"));
          document.getElementById("actCopyBtn").click();
          await waitUntil(
            () =>
              kv.bilishot_setting_v2_defaultFormat === "jpeg" &&
              kv.bilishot_setting_v2_shortcutsEnabled === false &&
              kv.bilishot_setting_v2_defaultAction === "copy",
            2500
          );
          const resolvedAfter = { ...kv.bilishot_settings_v1 };
          for (const [k, v] of Object.entries(kv)) {
            if (k.startsWith("bilishot_setting_v2_")) resolvedAfter[k.slice("bilishot_setting_v2_".length)] = v;
          }
          return { resolvedAfter };
        })()`)
      })
      expect(rapidRes.resolvedAfter.defaultFormat).toBe("jpeg")
      expect(rapidRes.resolvedAfter.shortcutsEnabled).toBe(false)
      expect(rapidRes.resolvedAfter.defaultAction).toBe("copy")
      expect(rapidRes.resolvedAfter.themeMode).toBe("dark")
    } finally {
      server.close()
    }
  }, 60_000)

  it("P1-R5-1 & P2-R5-2 (REAL MV3 extension loaded via CDP Extensions.loadUnpacked): dual popup.html concurrent writes, 1500ms late-timeout write isolation, repeat-failure rollback & persistent error pill (>3s)", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const extDir = await buildIsolatedMv3ProdDir()
    const userData = mkdtempSync(join(tmpdir(), "bilishot-real-mv3-"))
    const proc = spawn(
      chromePath,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--no-first-run",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--enable-unsafe-extension-debugging",
        `--user-data-dir=${userData}`,
        "--remote-debugging-pipe",
        "about:blank"
      ],
      { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] }
    )

    try {
      const pipeWrite = proc.stdio[3] as NodeJS.WritableStream
      const pipeRead = proc.stdio[4] as NodeJS.ReadableStream
      let nextId = 1
      let buf = ""
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
      pipeRead.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8")
        while (true) {
          const idx = buf.indexOf("\0")
          if (idx === -1) break
          const raw = buf.slice(0, idx)
          buf = buf.slice(idx + 1)
          if (!raw) continue
          const msg = JSON.parse(raw) as { id?: number; result?: unknown; error?: { message: string } }
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!
            pending.delete(msg.id)
            if (msg.error) p.reject(new Error(msg.error.message))
            else p.resolve(msg.result)
          }
        }
      })
      const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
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

      const loaded = await send("Extensions.loadUnpacked", { path: extDir })
      const extId = String(loaded.id || "")
      expect(extId.length).toBeGreaterThan(10)

      const openPopupSession = async (
        beforeNavigateScript?: string,
        options?: { emulateDarkScheme?: boolean; waitForReady?: boolean }
      ) => {
        const target = await send("Target.createTarget", { url: "about:blank" })
        const att = await send("Target.attachToTarget", {
          targetId: String(target.targetId),
          flatten: true
        })
        const sid = String(att.sessionId)
        await send("Page.enable", {}, sid)
        await send("Runtime.enable", {}, sid)
        if (options?.emulateDarkScheme) {
          await send(
            "Emulation.setEmulatedMedia",
            { features: [{ name: "prefers-color-scheme", value: "dark" }] },
            sid
          )
        }
        if (beforeNavigateScript) {
          await send(
            "Page.addScriptToEvaluateOnNewDocument",
            { source: beforeNavigateScript },
            sid
          )
        }
        await send("Page.navigate", { url: `chrome-extension://${extId}/popup.html` }, sid)
        const evalS = async <R>(expression: string): Promise<R> => {
          const out = await send(
            "Runtime.evaluate",
            { awaitPromise: true, returnByValue: true, expression },
            sid
          )
          if (out.exceptionDetails) {
            throw new Error(`MV3 Eval error: ${JSON.stringify(out.exceptionDetails)}`)
          }
          return (out.result as { value: R }).value
        }
        if (options?.waitForReady !== false) {
          const t0 = Date.now()
          while (Date.now() - t0 < 5000) {
            try {
              const ok = await evalS<boolean>(
                `location.protocol === "chrome-extension:" && document.documentElement.dataset.popupReady === "1"`
              )
              if (ok) break
            } catch {
              // Navigation context swap in flight; retry cleanly
            }
            await new Promise((r) => setTimeout(r, 25))
          }
        }
        return { sid, targetId: String(target.targetId), evalS }
      }

      // === 1) Dual real popup.html windows concurrent writes (NO fake set / NO fake onChanged!) ===
      const win1 = await openPopupSession()
      const win2 = await openPopupSession()

      // Pause ONLY win1's next read response so win2 commits shortcutsEnabled=false natively before win1 writes defaultAction="copy"
      await win1.evalS(`(() => {
        const origGet = chrome.storage.local.get.bind(chrome.storage.local);
        let held = false;
        window.__releaseWin1Get = null;
        chrome.storage.local.get = (...args) => {
          if (!held) {
            held = true;
            return new Promise((resolve, reject) => {
              origGet(...args).then((val) => {
                window.__releaseWin1Get = () => resolve(val);
              }, reject);
            });
          }
          return origGet(...args);
        };
        document.getElementById("actCopyBtn").click();
        return true;
      })()`)

      // Wait until win1 is actually holding its native get result
      await win1.evalS(`(async () => {
        const t0 = performance.now();
        while (!window.__releaseWin1Get && performance.now() - t0 < 2000) {
          await new Promise((r) => setTimeout(r, 10));
        }
        return Boolean(window.__releaseWin1Get);
      })()`)

      // Win2 toggles shortcutsEnabled OFF natively & persists to real Chrome StorageArea
      await win2.evalS(`(async () => {
        const el = document.getElementById("shortcutsEnabled");
        el.checked = false;
        el.dispatchEvent(new Event("change"));
        const t0 = performance.now();
        while (performance.now() - t0 < 2000) {
          const r = await chrome.storage.local.get("bilishot_setting_v2_shortcutsEnabled");
          if (r.bilishot_setting_v2_shortcutsEnabled === false) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        return true;
      })()`)

      // Release win1's stale get response so win1 completes its native write AFTER win2!
      await win1.evalS(`(async () => {
        window.__releaseWin1Get?.();
        const t0 = performance.now();
        while (true) {
          const r = await chrome.storage.local.get("bilishot_setting_v2_defaultAction");
          if (r.bilishot_setting_v2_defaultAction === "copy") break;
          if (performance.now() - t0 >= 2500) throw new Error("timeout waiting for win1 copy commit");
          await new Promise((r) => setTimeout(r, 15));
        }
        // Let onChanged & persist completion microtasks settle in both open windows
        await new Promise((r) => setTimeout(r, 80));
        return true;
      })()`)

      // P2-R6-1: Verify BOTH STILL-OPEN windows (win1 AND win2) WITHOUT closing/reopening!
      const liveWin1 = await win1.evalS<{ copyActive: boolean; shortcutsChecked: boolean }>(`({
        copyActive: document.getElementById("actCopyBtn").getAttribute("aria-checked") === "true",
        shortcutsChecked: document.getElementById("shortcutsEnabled").checked
      })`)
      const liveWin2 = await win2.evalS<{ copyActive: boolean; shortcutsChecked: boolean }>(`({
        copyActive: document.getElementById("actCopyBtn").getAttribute("aria-checked") === "true",
        shortcutsChecked: document.getElementById("shortcutsEnabled").checked
      })`)
      expect(liveWin1.copyActive).toBe(true)
      expect(liveWin1.shortcutsChecked).toBe(false)
      expect(liveWin2.copyActive).toBe(true)
      expect(liveWin2.shortcutsChecked).toBe(false)

      // Verify in fresh win3 (re-open persistence check): BOTH copy AND shortcutsEnabled=false survived!
      const win3 = await openPopupSession()
      const dualResult = await win3.evalS<{
        action: unknown
        shortcuts: unknown
        domCopyActive: boolean
        domShortcutsChecked: boolean
      }>(`(async () => {
        const all = await chrome.storage.local.get(["bilishot_setting_v2_defaultAction", "bilishot_setting_v2_shortcutsEnabled"]);
        return {
          action: all.bilishot_setting_v2_defaultAction,
          shortcuts: all.bilishot_setting_v2_shortcutsEnabled,
          domCopyActive: document.getElementById("actCopyBtn").getAttribute("aria-checked") === "true",
          domShortcutsChecked: document.getElementById("shortcutsEnabled").checked
        };
      })()`)
      expect(dualResult.action).toBe("copy")
      expect(dualResult.shortcuts).toBe(false)
      expect(dualResult.domCopyActive).toBe(true)
      expect(dualResult.domShortcutsChecked).toBe(false)

      // === 1.5) P2-R6-1: Same-window 650ms slow write (below 1.2s timeout) MUST NOT revert faster unrelated commit in live UI! ===
      const slow650Res = await win3.evalS<{
        domShortcutsAfterSlowResolve: boolean
        domSaveActiveAfterSlowResolve: boolean
        storedShortcuts: unknown
        storedAction: unknown
      }>(`(async () => {
        // Seed shortcutsEnabled=true & defaultAction="copy" first cleanly
        const el = document.getElementById("shortcutsEnabled");
        el.checked = true;
        el.dispatchEvent(new Event("change"));
        const tInit = performance.now();
        while (true) {
          const r = await chrome.storage.local.get("bilishot_setting_v2_shortcutsEnabled");
          if (r.bilishot_setting_v2_shortcutsEnabled === true) break;
          if (performance.now() - tInit >= 2000) throw new Error("timeout seeding shortcutsEnabled=true");
          await new Promise((r) => setTimeout(r, 15));
        }

        // Delay ONLY the next set() (defaultAction="save") by 650ms (below 1200ms UI timeout)
        const origSet = chrome.storage.local.set.bind(chrome.storage.local);
        let delayed650 = false;
        chrome.storage.local.set = (obj) => {
          if (!delayed650 && "bilishot_setting_v2_defaultAction" in obj) {
            delayed650 = true;
            return new Promise((resolve, reject) => {
              setTimeout(() => origSet(obj).then(resolve, reject), 650);
            });
          }
          return origSet(obj);
        };

        // Start 650ms slow Save click, then immediately toggle shortcutsEnabled OFF (commits first!)
        document.getElementById("actSaveBtn").click();
        await new Promise((r) => setTimeout(r, 40));
        el.checked = false;
        el.dispatchEvent(new Event("change"));

        // Wait until shortcutsEnabled=false commits first
        const tFast = performance.now();
        while (true) {
          const r = await chrome.storage.local.get("bilishot_setting_v2_shortcutsEnabled");
          if (r.bilishot_setting_v2_shortcutsEnabled === false) break;
          if (performance.now() - tFast >= 2000) throw new Error("timeout waiting fast shortcutsEnabled=false");
          await new Promise((r) => setTimeout(r, 15));
        }

        // Now wait until 650ms slow defaultAction="save" also finishes & resolves its persist() handler!
        const tSlow = performance.now();
        while (true) {
          const r = await chrome.storage.local.get("bilishot_setting_v2_defaultAction");
          if (r.bilishot_setting_v2_defaultAction === "save") break;
          if (performance.now() - tSlow >= 2500) throw new Error("timeout waiting 650ms slow save");
          await new Promise((r) => setTimeout(r, 20));
        }
        await new Promise((r) => setTimeout(r, 80));
        chrome.storage.local.set = origSet;

        const finalAll = await chrome.storage.local.get(["bilishot_setting_v2_defaultAction", "bilishot_setting_v2_shortcutsEnabled"]);
        return {
          domShortcutsAfterSlowResolve: el.checked,
          domSaveActiveAfterSlowResolve: document.getElementById("actSaveBtn").getAttribute("aria-checked") === "true",
          storedShortcuts: finalAll.bilishot_setting_v2_shortcutsEnabled,
          storedAction: finalAll.bilishot_setting_v2_defaultAction
        };
      })()`)
      expect(slow650Res.storedAction).toBe("save")
      expect(slow650Res.storedShortcuts).toBe(false)
      expect(slow650Res.domSaveActiveAfterSlowResolve).toBe(true)
      expect(slow650Res.domShortcutsAfterSlowResolve).toBe(false)

      // === 1.8) P2-R6-2: Live mixed-storage v2 precedence — legacy bilishot_settings_v1 write MUST NOT override v2_themeMode="light" in open Popup or on reopen! ===
      const v2PrecRes = await win3.evalS<{
        themeBeforeLegacyWrite: string | null
        themeAfterLegacyWrite: string | null
        themeAfterV2Delete: string | null
      }>(`(async () => {
        // Set authoritative v2_themeMode = "light" via real click
        document.querySelector('button[data-theme-mode="light"]').click();
        const t0 = performance.now();
        while (true) {
          const r = await chrome.storage.local.get("bilishot_setting_v2_themeMode");
          if (r.bilishot_setting_v2_themeMode === "light" && document.documentElement.dataset.theme === "light") break;
          if (performance.now() - t0 >= 2000) throw new Error("timeout setting v2 light");
          await new Promise((r) => setTimeout(r, 15));
        }
        const themeBeforeLegacyWrite = document.documentElement.dataset.theme || null;

        // Write conflicting themeMode="dark" ONLY to legacy aggregate key bilishot_settings_v1!
        await chrome.storage.local.set({ bilishot_settings_v1: { themeMode: "dark" } });
        await new Promise((r) => setTimeout(r, 100));
        const themeAfterLegacyWrite = document.documentElement.dataset.theme || null;

        // Removing v2_themeMode MUST gracefully fall back to legacy "dark"!
        await chrome.storage.local.remove("bilishot_setting_v2_themeMode");
        const t1 = performance.now();
        while (document.documentElement.dataset.theme !== "dark") {
          if (performance.now() - t1 >= 2000) throw new Error("timeout waiting v2 deletion fallback to legacy dark");
          await new Promise((r) => setTimeout(r, 15));
        }
        const themeAfterV2Delete = document.documentElement.dataset.theme || null;

        // Restore v2_themeMode="light" for subsequent checks
        await chrome.storage.local.set({ bilishot_setting_v2_themeMode: "light" });
        await new Promise((r) => setTimeout(r, 60));
        return { themeBeforeLegacyWrite, themeAfterLegacyWrite, themeAfterV2Delete };
      })()`)
      expect(v2PrecRes.themeBeforeLegacyWrite).toBe("light")
      expect(v2PrecRes.themeAfterLegacyWrite).toBe("light")
      expect(v2PrecRes.themeAfterV2Delete).toBe("dark")

      // Re-open fresh popup to verify v2="light" still wins over legacy="dark" on cold boot
      const win3b = await openPopupSession()
      const reopenV2Theme = await win3b.evalS<string | null>(`document.documentElement.dataset.theme || null`)
      expect(reopenV2Theme).toBe("light")
      // Close win3b and re-focus win3 so win3 does not run subsequent 1450ms timer checks as an occluded background tab
      await send("Target.closeTarget", { targetId: win3b.targetId }).catch(() => undefined)
      await send("Target.activateTarget", { targetId: win3.targetId }).catch(() => undefined)

      // === 2) Same-window 1450ms late timed-out write MUST NOT overwrite newer unrelated setting! ===
      const lateWriteResult = await win3.evalS<{
        delayedCopyArmed: boolean
        actionAfter: unknown
        shortcutsAfter: unknown
      }>(`(async () => {
        const origSet = chrome.storage.local.set.bind(chrome.storage.local);
        let delayedOnce = false;
        let delayedCopyArmed = false;
        chrome.storage.local.set = (obj) => {
          if (!delayedOnce && "bilishot_setting_v2_defaultAction" in obj) {
            delayedOnce = true;
            delayedCopyArmed = true;
            return new Promise((resolve, reject) => {
              setTimeout(() => origSet(obj).then(resolve, reject), 1450);
            });
          }
          return origSet(obj);
        };
        try {
          // Click Copy (triggers 1450ms delayed set -> 1200ms UI timeout)
          document.getElementById("actCopyBtn").click();
          const t0 = performance.now();
          while (!document.getElementById("saved-pill").classList.contains("error")) {
            if (performance.now() - t0 >= 3000) throw new Error("timeout waiting 1200ms write timeout error pill");
            await new Promise((r) => setTimeout(r, 20));
          }
          // Immediately re-enable shortcuts (native fast write) BEFORE first write finishes at 1450ms!
          const el = document.getElementById("shortcutsEnabled");
          el.checked = true;
          el.dispatchEvent(new Event("change"));
          const t1 = performance.now();
          while (true) {
            const cur = await chrome.storage.local.get(["bilishot_setting_v2_defaultAction", "bilishot_setting_v2_shortcutsEnabled"]);
            if (cur.bilishot_setting_v2_defaultAction === "copy" && cur.bilishot_setting_v2_shortcutsEnabled === true) {
              break;
            }
            if (performance.now() - t1 >= 4000) throw new Error("timeout waiting late copy & fast shortcuts=true");
            await new Promise((r) => setTimeout(r, 25));
          }
          // Wait an extra beat to confirm late write never reverted shortcuts back to false!
          await new Promise((r) => setTimeout(r, 150));
          const finalAll = await chrome.storage.local.get(["bilishot_setting_v2_defaultAction", "bilishot_setting_v2_shortcutsEnabled"]);
          return {
            delayedCopyArmed,
            actionAfter: finalAll.bilishot_setting_v2_defaultAction,
            shortcutsAfter: finalAll.bilishot_setting_v2_shortcutsEnabled
          };
        } finally {
          chrome.storage.local.set = origSet;
        }
      })()`)
      expect(lateWriteResult.delayedCopyArmed).toBe(true)
      expect(lateWriteResult.actionAfter).toBe("copy")
      expect(lateWriteResult.shortcutsAfter).toBe(true)

      // === 3) P2-R5-2: Repeat rapid failures (true -> false -> true) roll back to confirmed `true` AND error pill stays red > 3.0s! ===
      const win4 = await openPopupSession()
      const repeatFailResult = await win4.evalS<{
        checkedAfterBothFail: boolean
        pillErrorImmediately: boolean
        pillErrorAfter3s: boolean
        pillTextAfter3s: string
      }>(`(async () => {
        // Now hang chrome.storage.local.get so both rapid clicks fail after 240ms each (serialized on same field!)
        chrome.storage.local.get = () => new Promise(() => {});
        const el = document.getElementById("shortcutsEnabled");
        // Click 1: true -> false
        el.checked = false;
        el.dispatchEvent(new Event("change"));
        await new Promise((r) => setTimeout(r, 40));
        // Click 2 (before click 1 times out!): false -> true
        el.checked = true;
        el.dispatchEvent(new Event("change"));
        // Wait deterministically for BOTH serialized 240ms reads to fail and clear in-flight state
        const tFail = performance.now();
        while (
          Number(document.documentElement.dataset.saveFailures || "0") < 2 ||
          Number(document.documentElement.dataset.inFlightSaves || "0") !== 0
        ) {
          if (performance.now() - tFail >= 3000) {
            throw new Error(
              "timeout waiting both serialized failures to settle: failures=" +
                document.documentElement.dataset.saveFailures +
                " inFlight=" +
                document.documentElement.dataset.inFlightSaves
            );
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        const checkedAfterBothFail = el.checked;
        const pill = document.getElementById("saved-pill");
        const pillErrorImmediately = pill.classList.contains("error");
        // Wait > 3.0s (past old 2.6s timer!) -> error pill MUST NOT flip back to green "Auto-saved"!
        await new Promise((r) => setTimeout(r, 3050));
        return {
          checkedAfterBothFail,
          pillErrorImmediately,
          pillErrorAfter3s: pill.classList.contains("error"),
          pillTextAfter3s: pill.textContent || ""
        };
      })()`)
      expect(repeatFailResult.checkedAfterBothFail).toBe(true)
      expect(repeatFailResult.pillErrorImmediately).toBe(true)
      expect(repeatFailResult.pillErrorAfter3s).toBe(true)
      expect(repeatFailResult.pillTextAfter3s).not.toContain("已自动保存")
      expect(repeatFailResult.pillTextAfter3s).not.toContain("Auto-saved")

      // Close earlier popup windows so their `onChanged` handlers don't race `localStorage` during slow-start tests
      for (const oldWin of [win1, win2, win3, win3b, win4]) {
        await send("Target.closeTarget", { targetId: oldWin.targetId }).catch(() => undefined)
      }

      type SecondGetMode =
        | { mode: "normal" }
        | { mode: "delay"; delayMs: number }
        | { mode: "reject-once" }
        | { mode: "hang" }

      // P2-R8-1: Sample native `origGet(...args)` IMMEDIATELY so real pre-mutation snapshots compete
      // with subsequent mutations when delivered after `delayMs` (matching real Chromium IPC races!).
      const makeSlowStartInitScript = (
        cachedTheme: "light" | "dark",
        delayMs: number,
        secondGet: SecondGetMode = { mode: "normal" }
      ) => `(() => {
        if (location.protocol !== "chrome-extension:") return;
        try {
          window.localStorage.setItem("bilishot_theme_mode_v1", ${JSON.stringify(cachedTheme)});
        } catch {}
        window.__bilishotTestGetStats = { started: 0, resolved: 0, rejected: 0 };
        window.__bilishotInitialGetSampled = false;
        if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
          const origGet = chrome.storage.local.get.bind(chrome.storage.local);
          const secondCfg = ${JSON.stringify(secondGet)};
          let callIndex = 0;
          chrome.storage.local.get = (...args) => {
            callIndex += 1;
            const idx = callIndex;
            window.__bilishotTestGetStats.started += 1;
            if (idx === 1) {
              const nativeP = origGet(...args);
              return new Promise((resolve, reject) => {
                nativeP.then(
                  (val) => {
                    window.__bilishotInitialGetSampled = true;
                    setTimeout(() => {
                      window.__bilishotTestGetStats.resolved += 1;
                      resolve(val);
                    }, ${delayMs});
                  },
                  (err) => {
                    window.__bilishotInitialGetSampled = true;
                    setTimeout(() => {
                      window.__bilishotTestGetStats.rejected += 1;
                      reject(err);
                    }, ${delayMs});
                  }
                );
              });
            }
            if (idx === 2) {
              if (secondCfg.mode === "delay") {
                const nativeP = origGet(...args);
                return new Promise((resolve, reject) => {
                  nativeP.then(
                    (val) => setTimeout(() => {
                      window.__bilishotTestGetStats.resolved += 1;
                      resolve(val);
                    }, secondCfg.delayMs),
                    (err) => setTimeout(() => {
                      window.__bilishotTestGetStats.rejected += 1;
                      reject(err);
                    }, secondCfg.delayMs)
                  );
                });
              }
              if (secondCfg.mode === "reject-once") {
                window.__bilishotTestGetStats.rejected += 1;
                return Promise.reject(new Error("Injected supplemental get rejection"));
              }
              if (secondCfg.mode === "hang") {
                return new Promise(() => {});
              }
            }
            return origGet(...args).then(
              (val) => {
                window.__bilishotTestGetStats.resolved += 1;
                return val;
              },
              (err) => {
                window.__bilishotTestGetStats.rejected += 1;
                throw err;
              }
            );
          };
        }
      })();`

      // Helper popup used strictly to seed real chrome.storage.local cleanly between slow-start cases
      const seedStorage = async (
        toSet: Record<string, unknown>,
        toRemove: string[] = []
      ) => {
        const helper = await openPopupSession()
        await helper.evalS(`(async () => {
          await chrome.storage.local.clear();
          ${toRemove.length > 0 ? `await chrome.storage.local.remove(${JSON.stringify(toRemove)});` : ""}
          await chrome.storage.local.set(${JSON.stringify(toSet)});
          return true;
        })()`)
        await send("Target.closeTarget", { targetId: helper.targetId }).catch(() => undefined)
      }

      // === 4) P2-R7-1 Case 1 (420ms slow-start timeout + late settle + unrelated legacy v1 write):
      // Unrelated v1.includeExternalSubtitle mutation MUST NOT unlock locked "light" Popup theme! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "dark", includeExternalSubtitle: true }
      })
      const win5 = await openPopupSession(makeSlowStartInitScript("light", 420))
      const r7Case1 = await win5.evalS<{
        source: string
        themeAtReveal: string | null
        themeAfterLateSettle: string | null
        themeAfterV1False: string | null
        subCheckedAfterV1False: boolean
        themeAfterV1True: string | null
        subCheckedAfterV1True: boolean
      }>(`(async () => {
        const boot = await window.__bilishotBootstrap.ready;
        const themeAtReveal = document.documentElement.dataset.theme || null;
        const tLate = performance.now();
        while (!window.__bilishotBootstrap.lateSettled || document.documentElement.dataset.settingsHydrated !== "1") {
          if (performance.now() - tLate >= 2500) throw new Error("timeout waiting 420ms lateSettled & hydration");
          await new Promise((r) => setTimeout(r, 15));
        }
        const themeAfterLateSettle = document.documentElement.dataset.theme || null;

        // Native unrelated v1 write: true -> false (themeMode unchanged as "dark")
        const syncBeforeFalse = Number(document.documentElement.dataset.liveSyncCount || "0");
        await chrome.storage.local.set({
          bilishot_settings_v1: { themeMode: "dark", includeExternalSubtitle: false }
        });
        const tFalse = performance.now();
        while (Number(document.documentElement.dataset.liveSyncCount || "0") <= syncBeforeFalse) {
          if (performance.now() - tFalse >= 2000) throw new Error("timeout waiting liveSyncCount after v1 includeExternalSubtitle=false");
          await new Promise((r) => setTimeout(r, 15));
        }
        const themeAfterV1False = document.documentElement.dataset.theme || null;
        const subCheckedAfterV1False = document.getElementById("includeExternalSubtitle").checked;

        // Native unrelated v1 write: false -> true (proves live v1 delta reaches DOM while theme stays locked!)
        await chrome.storage.local.set({
          bilishot_settings_v1: { themeMode: "dark", includeExternalSubtitle: true }
        });
        const tSub = performance.now();
        while (!document.getElementById("includeExternalSubtitle").checked) {
          if (performance.now() - tSub >= 2000) throw new Error("timeout waiting v1 includeExternalSubtitle=true");
          await new Promise((r) => setTimeout(r, 15));
        }
        return {
          source: boot.source,
          themeAtReveal,
          themeAfterLateSettle,
          themeAfterV1False,
          subCheckedAfterV1False,
          themeAfterV1True: document.documentElement.dataset.theme || null,
          subCheckedAfterV1True: document.getElementById("includeExternalSubtitle").checked
        };
      })()`)
      expect(r7Case1.source).toBe("timeout")
      expect(r7Case1.themeAtReveal).toBe("light")
      expect(r7Case1.themeAfterLateSettle).toBe("light")
      expect(r7Case1.themeAfterV1False).toBe("light")
      expect(r7Case1.subCheckedAfterV1False).toBe(false)
      expect(r7Case1.themeAfterV1True).toBe("light")
      expect(r7Case1.subCheckedAfterV1True).toBe(true)
      await send("Target.closeTarget", { targetId: win5.targetId }).catch(() => undefined)

      // === 5) P2-R7-1 Case 2 (420ms slow-start timeout + late settle + remove("bilishot_setting_v2_themeMode")):
      // Open Popup MUST live-fall back from "dark" to legacy "light" without reopening! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "light" }
      })
      const win6 = await openPopupSession(makeSlowStartInitScript("dark", 420))
      const r7Case2 = await win6.evalS<{
        source: string
        themeBeforeRemove: string | null
        themeAfterRemove: string | null
        themeModeAfterRemove: string | null
      }>(`(async () => {
        const boot = await window.__bilishotBootstrap.ready;
        const tLate = performance.now();
        while (!window.__bilishotBootstrap.lateSettled || document.documentElement.dataset.settingsHydrated !== "1") {
          if (performance.now() - tLate >= 2500) throw new Error("timeout waiting 420ms lateSettled in case 2");
          await new Promise((r) => setTimeout(r, 15));
        }
        const themeBeforeRemove = document.documentElement.dataset.theme || null;

        await chrome.storage.local.remove("bilishot_setting_v2_themeMode");
        const tFall = performance.now();
        while (document.documentElement.dataset.theme !== "light") {
          if (performance.now() - tFall >= 2000) {
            throw new Error("timeout waiting live fallback to light after v2 delete; current=" + document.documentElement.dataset.theme);
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        return {
          source: boot.source,
          themeBeforeRemove,
          themeAfterRemove: document.documentElement.dataset.theme || null,
          themeModeAfterRemove: document.documentElement.dataset.themeMode || null
        };
      })()`)
      expect(r7Case2.source).toBe("timeout")
      expect(r7Case2.themeBeforeRemove).toBe("dark")
      expect(r7Case2.themeAfterRemove).toBe("light")
      expect(r7Case2.themeModeAfterRemove).toBe("light")
      await send("Target.closeTarget", { targetId: win6.targetId }).catch(() => undefined)

      // === 6) P2-R7-1 Case 3 (Cold path BEFORE 650ms pre-mutation snapshot delivers + unrelated v1 write):
      // Even when onChanged fires BEFORE the 650ms pre-mutation snapshot delivers, locked "light" stays locked
      // AND stale pre-mutation snapshot NEVER overwrites fresher hydrated state! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "dark", includeExternalSubtitle: false }
      })
      const win7 = await openPopupSession(makeSlowStartInitScript("light", 650))
      const r7Case3 = await win7.evalS<{
        lateWasNullBeforeWrite: boolean
        themeAfterColdV1Write: string | null
        subCheckedAfterColdV1Write: boolean
        themeAfterLateGetSettles: string | null
        subCheckedAfterLateGetSettles: boolean
      }>(`(async () => {
        const lateWasNullBeforeWrite = window.__bilishotBootstrap.lateSettings === null;
        await chrome.storage.local.set({
          bilishot_settings_v1: { themeMode: "dark", includeExternalSubtitle: true }
        });
        const tSub = performance.now();
        while (!document.getElementById("includeExternalSubtitle").checked) {
          if (performance.now() - tSub >= 2000) throw new Error("timeout waiting cold-path v1 includeExternalSubtitle=true");
          await new Promise((r) => setTimeout(r, 15));
        }
        const themeAfterColdV1Write = document.documentElement.dataset.theme || null;
        const subCheckedAfterColdV1Write = document.getElementById("includeExternalSubtitle").checked;

        // Wait deterministically until the 650ms pre-mutation snapshot finishes settling + 2 animation frames
        const tLate = performance.now();
        while (!window.__bilishotBootstrap.lateSettled) {
          if (performance.now() - tLate >= 2500) throw new Error("timeout waiting 650ms lateSettled in case 3");
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return {
          lateWasNullBeforeWrite,
          themeAfterColdV1Write,
          subCheckedAfterColdV1Write,
          themeAfterLateGetSettles: document.documentElement.dataset.theme || null,
          subCheckedAfterLateGetSettles: document.getElementById("includeExternalSubtitle").checked
        };
      })()`)
      expect(r7Case3.lateWasNullBeforeWrite).toBe(true)
      expect(r7Case3.themeAfterColdV1Write).toBe("light")
      expect(r7Case3.subCheckedAfterColdV1Write).toBe(true)
      expect(r7Case3.themeAfterLateGetSettles).toBe("light")
      expect(r7Case3.subCheckedAfterLateGetSettles).toBe(true)
      await send("Target.closeTarget", { targetId: win7.targetId }).catch(() => undefined)

      // === 7) P2-R7-1 Case 4 (Cold path BEFORE 650ms pre-mutation snapshot delivers + v2_themeMode deletion):
      // Deleting v2_themeMode while 650ms pre-mutation snapshot is STILL pending MUST live-fall back to "light"
      // AND stale pre-mutation snapshot MUST NOT revert localStorage cache back to "dark"! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "light" }
      })
      const win8 = await openPopupSession(makeSlowStartInitScript("dark", 650))
      const r7Case4 = await win8.evalS<{
        lateWasNullBeforeRemove: boolean
        themeAfterColdRemove: string | null
        themeAfterLateGetSettles: string | null
        cachedThemeAfterLateGetSettles: string | null
      }>(`(async () => {
        const lateWasNullBeforeRemove = window.__bilishotBootstrap.lateSettings === null;
        await chrome.storage.local.remove("bilishot_setting_v2_themeMode");
        const tFall = performance.now();
        while (document.documentElement.dataset.theme !== "light") {
          if (performance.now() - tFall >= 2000) {
            throw new Error("timeout waiting cold-path live fallback to light; current=" + document.documentElement.dataset.theme);
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        const themeAfterColdRemove = document.documentElement.dataset.theme || null;

        const tLate = performance.now();
        while (!window.__bilishotBootstrap.lateSettled) {
          if (performance.now() - tLate >= 2500) throw new Error("timeout waiting 650ms lateSettled in case 4");
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return {
          lateWasNullBeforeRemove,
          themeAfterColdRemove,
          themeAfterLateGetSettles: document.documentElement.dataset.theme || null,
          cachedThemeAfterLateGetSettles: window.localStorage.getItem("bilishot_theme_mode_v1")
        };
      })()`)
      expect(r7Case4.lateWasNullBeforeRemove).toBe(true)
      expect(r7Case4.themeAfterColdRemove).toBe("light")
      expect(r7Case4.themeAfterLateGetSettles).toBe("light")
      expect(r7Case4.cachedThemeAfterLateGetSettles).toBe("light")
      await send("Target.closeTarget", { targetId: win8.targetId }).catch(() => undefined)

      // === 8) P2-R8-1 Case A (Double-slow: 650ms initial pre-mutation snapshot + 410ms supplemental read, BOTH > 240ms & BOTH succeed):
      // Under OS dark scheme, removing v2_themeMode MUST NEVER emit fake "system" or poison cache,
      // and MUST self-heal the open Popup live to "light" once the first authoritative snapshot lands! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "light" }
      })
      const win9 = await openPopupSession(
        makeSlowStartInitScript("dark", 650, { mode: "delay", delayMs: 410 }),
        { emulateDarkScheme: true }
      )
      const r8DoubleSlow = await win9.evalS<{
        source: string
        everSawSystemMode: boolean
        everCachedSystem: boolean
        themeAfter: string | null
        themeModeAfter: string | null
        lightRadioChecked: boolean
        systemRadioChecked: boolean
        darkRadioChecked: boolean
        cachedThemeAfter: string | null
        resolvedReads: number
      }>(`(async () => {
        const boot = await window.__bilishotBootstrap.ready;
        let everSawSystemMode = document.documentElement.dataset.themeMode === "system";
        let everCachedSystem = window.localStorage.getItem("bilishot_theme_mode_v1") === "system";
        const obs = new MutationObserver(() => {
          if (document.documentElement.dataset.themeMode === "system") everSawSystemMode = true;
          if (window.localStorage.getItem("bilishot_theme_mode_v1") === "system") everCachedSystem = true;
        });
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-theme-mode"] });

        await chrome.storage.local.remove("bilishot_setting_v2_themeMode");

        // Wait deterministically until BOTH slow reads (650ms initial + 410ms supplemental) finish resolving!
        const tBoth = performance.now();
        while (
          !window.__bilishotBootstrap.lateSettled ||
          window.__bilishotTestGetStats.resolved < 2 ||
          document.documentElement.dataset.themeMode !== "light"
        ) {
          if (document.documentElement.dataset.themeMode === "system") everSawSystemMode = true;
          if (window.localStorage.getItem("bilishot_theme_mode_v1") === "system") everCachedSystem = true;
          if (performance.now() - tBoth >= 3000) {
            throw new Error(
              "timeout in double-slow self-heal: lateSettled=" +
                window.__bilishotBootstrap.lateSettled +
                " resolved=" +
                window.__bilishotTestGetStats.resolved +
                " themeMode=" +
                document.documentElement.dataset.themeMode
            );
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        obs.disconnect();
        return {
          source: boot.source,
          everSawSystemMode,
          everCachedSystem,
          themeAfter: document.documentElement.dataset.theme || null,
          themeModeAfter: document.documentElement.dataset.themeMode || null,
          lightRadioChecked: document.querySelector('button[data-theme-mode="light"]').getAttribute("aria-checked") === "true",
          systemRadioChecked: document.querySelector('button[data-theme-mode="system"]').getAttribute("aria-checked") === "true",
          darkRadioChecked: document.querySelector('button[data-theme-mode="dark"]').getAttribute("aria-checked") === "true",
          cachedThemeAfter: window.localStorage.getItem("bilishot_theme_mode_v1"),
          resolvedReads: window.__bilishotTestGetStats.resolved
        };
      })()`)
      expect(r8DoubleSlow.source).toBe("timeout")
      expect(r8DoubleSlow.everSawSystemMode).toBe(false)
      expect(r8DoubleSlow.everCachedSystem).toBe(false)
      expect(r8DoubleSlow.themeAfter).toBe("light")
      expect(r8DoubleSlow.themeModeAfter).toBe("light")
      expect(r8DoubleSlow.lightRadioChecked).toBe(true)
      expect(r8DoubleSlow.systemRadioChecked).toBe(false)
      expect(r8DoubleSlow.darkRadioChecked).toBe(false)
      expect(r8DoubleSlow.cachedThemeAfter).toBe("light")
      expect(r8DoubleSlow.resolvedReads).toBeGreaterThanOrEqual(2)
      await send("Target.closeTarget", { targetId: win9.targetId }).catch(() => undefined)

      // Re-open fresh popup to verify persisted light state cleanly
      const win9b = await openPopupSession()
      const reopenR8 = await win9b.evalS<{ theme: string | null; themeMode: string | null }>(`({
        theme: document.documentElement.dataset.theme || null,
        themeMode: document.documentElement.dataset.themeMode || null
      })`)
      expect(reopenR8.theme).toBe("light")
      expect(reopenR8.themeMode).toBe("light")
      await send("Target.closeTarget", { targetId: win9b.targetId }).catch(() => undefined)

      // === 9) P2-R8-1 Case B (650ms slow initial pre-mutation snapshot + supplemental get() single rejection):
      // Rejection MUST NOT fabricate "system"; late initial snapshot self-heals open Popup live to "light"! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "light" }
      })
      const win10 = await openPopupSession(
        makeSlowStartInitScript("dark", 650, { mode: "reject-once" }),
        { emulateDarkScheme: true }
      )
      const r8Reject = await win10.evalS<{
        everSawSystemMode: boolean
        everCachedSystem: boolean
        rejectedReads: number
        themeAfter: string | null
        themeModeAfter: string | null
        lightRadioChecked: boolean
        cachedThemeAfter: string | null
      }>(`(async () => {
        await window.__bilishotBootstrap.ready;
        let everSawSystemMode = document.documentElement.dataset.themeMode === "system";
        let everCachedSystem = window.localStorage.getItem("bilishot_theme_mode_v1") === "system";
        const obs = new MutationObserver(() => {
          if (document.documentElement.dataset.themeMode === "system") everSawSystemMode = true;
          if (window.localStorage.getItem("bilishot_theme_mode_v1") === "system") everCachedSystem = true;
        });
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-theme-mode"] });

        await chrome.storage.local.remove("bilishot_setting_v2_themeMode");

        const tHeal = performance.now();
        while (
          !window.__bilishotBootstrap.lateSettled ||
          window.__bilishotTestGetStats.rejected < 1 ||
          document.documentElement.dataset.themeMode !== "light"
        ) {
          if (document.documentElement.dataset.themeMode === "system") everSawSystemMode = true;
          if (window.localStorage.getItem("bilishot_theme_mode_v1") === "system") everCachedSystem = true;
          if (performance.now() - tHeal >= 3000) {
            throw new Error(
              "timeout in reject-once self-heal: lateSettled=" +
                window.__bilishotBootstrap.lateSettled +
                " rejected=" +
                window.__bilishotTestGetStats.rejected +
                " themeMode=" +
                document.documentElement.dataset.themeMode
            );
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        obs.disconnect();
        return {
          everSawSystemMode,
          everCachedSystem,
          rejectedReads: window.__bilishotTestGetStats.rejected,
          themeAfter: document.documentElement.dataset.theme || null,
          themeModeAfter: document.documentElement.dataset.themeMode || null,
          lightRadioChecked: document.querySelector('button[data-theme-mode="light"]').getAttribute("aria-checked") === "true",
          cachedThemeAfter: window.localStorage.getItem("bilishot_theme_mode_v1")
        };
      })()`)
      expect(r8Reject.everSawSystemMode).toBe(false)
      expect(r8Reject.everCachedSystem).toBe(false)
      expect(r8Reject.rejectedReads).toBeGreaterThanOrEqual(1)
      expect(r8Reject.themeAfter).toBe("light")
      expect(r8Reject.themeModeAfter).toBe("light")
      expect(r8Reject.lightRadioChecked).toBe(true)
      expect(r8Reject.cachedThemeAfter).toBe("light")
      await send("Target.closeTarget", { targetId: win10.targetId }).catch(() => undefined)

      // === 10) P2-R8-1 Case C (650ms slow initial pre-mutation snapshot + supplemental get() hangs forever):
      // Hung supplemental read MUST NOT fabricate "system" OR jam future live updates; late initial snapshot self-heals live to "light"! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "light", includeExternalSubtitle: false }
      })
      const win11 = await openPopupSession(
        makeSlowStartInitScript("dark", 650, { mode: "hang" }),
        { emulateDarkScheme: true }
      )
      const r8Hang = await win11.evalS<{
        everSawSystemMode: boolean
        everCachedSystem: boolean
        themeAfter: string | null
        themeModeAfter: string | null
        lightRadioChecked: boolean
        cachedThemeAfter: string | null
        subsequentLiveUpdateWorked: boolean
      }>(`(async () => {
        await window.__bilishotBootstrap.ready;
        let everSawSystemMode = document.documentElement.dataset.themeMode === "system";
        let everCachedSystem = window.localStorage.getItem("bilishot_theme_mode_v1") === "system";
        const obs = new MutationObserver(() => {
          if (document.documentElement.dataset.themeMode === "system") everSawSystemMode = true;
          if (window.localStorage.getItem("bilishot_theme_mode_v1") === "system") everCachedSystem = true;
        });
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-theme-mode"] });

        await chrome.storage.local.remove("bilishot_setting_v2_themeMode");

        const tHeal = performance.now();
        while (
          !window.__bilishotBootstrap.lateSettled ||
          document.documentElement.dataset.themeMode !== "light"
        ) {
          if (document.documentElement.dataset.themeMode === "system") everSawSystemMode = true;
          if (window.localStorage.getItem("bilishot_theme_mode_v1") === "system") everCachedSystem = true;
          if (performance.now() - tHeal >= 3000) {
            throw new Error(
              "timeout in hang self-heal: lateSettled=" +
                window.__bilishotBootstrap.lateSettled +
                " themeMode=" +
                document.documentElement.dataset.themeMode
            );
          }
          await new Promise((r) => setTimeout(r, 15));
        }

        // Confirm subsequent live mutations are NOT blocked by the forever-hung supplemental get!
        await chrome.storage.local.set({
          bilishot_settings_v1: { themeMode: "light", includeExternalSubtitle: true }
        });
        const tSub = performance.now();
        while (!document.getElementById("includeExternalSubtitle").checked) {
          if (performance.now() - tSub >= 2000) throw new Error("timeout waiting post-hang live v1 update");
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        obs.disconnect();
        return {
          everSawSystemMode,
          everCachedSystem,
          themeAfter: document.documentElement.dataset.theme || null,
          themeModeAfter: document.documentElement.dataset.themeMode || null,
          lightRadioChecked: document.querySelector('button[data-theme-mode="light"]').getAttribute("aria-checked") === "true",
          cachedThemeAfter: window.localStorage.getItem("bilishot_theme_mode_v1"),
          subsequentLiveUpdateWorked: document.getElementById("includeExternalSubtitle").checked
        };
      })()`)
      expect(r8Hang.everSawSystemMode).toBe(false)
      expect(r8Hang.everCachedSystem).toBe(false)
      expect(r8Hang.themeAfter).toBe("light")
      expect(r8Hang.themeModeAfter).toBe("light")
      expect(r8Hang.lightRadioChecked).toBe(true)
      expect(r8Hang.cachedThemeAfter).toBe("light")
      expect(r8Hang.subsequentLiveUpdateWorked).toBe(true)
      await send("Target.closeTarget", { targetId: win11.targetId }).catch(() => undefined)

      // Helper to wait until a newly opened popup has sampled its native initial get() while STILL hidden (pre-reveal)
      const waitUntilSampledPreReveal = async (
        win: Awaited<ReturnType<typeof openPopupSession>>
      ): Promise<boolean> => {
        const t0 = Date.now()
        while (Date.now() - t0 < 5000) {
          try {
            const state = await win.evalS<{ sampled: boolean; revealed: boolean }>(
              `({
                sampled: location.protocol === "chrome-extension:" && window.__bilishotInitialGetSampled === true,
                revealed: Boolean(window.__bilishotBootstrap && window.__bilishotBootstrap.revealed)
              })`
            )
            if (state.sampled) return state.revealed
          } catch {
            // navigation context swap
          }
          await new Promise((r) => setTimeout(r, 10))
        }
        throw new Error("timeout waiting for Window B initial get() sampling")
      }

      const waitUntilPopupReady = async (
        win: Awaited<ReturnType<typeof openPopupSession>>
      ): Promise<void> => {
        const t0 = Date.now()
        while (Date.now() - t0 < 5000) {
          try {
            const ok = await win.evalS<boolean>(
              `location.protocol === "chrome-extension:" && document.documentElement.dataset.popupReady === "1"`
            )
            if (ok) return
          } catch {
            // retry
          }
          await new Promise((r) => setTimeout(r, 15))
        }
        throw new Error("timeout waiting for popupReady=1")
      }

      // === 11) P2-R9-1 Case 1 (Dual-window pre-reveal, 180ms hidden wait < 240ms watchdog):
      // Window A clicks Light AFTER Window B sampled S0=Dark and BEFORE Window B reveals!
      // Window B MUST reveal as Light, NEVER overwrite shared localStorage back to Dark, and match A + reopen! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "dark" }
      })
      const winA1 = await openPopupSession()
      const winB1 = await openPopupSession(makeSlowStartInitScript("dark", 180), {
        waitForReady: false
      })
      const revealedBeforeClick1 = await waitUntilSampledPreReveal(winB1)
      expect(revealedBeforeClick1).toBe(false)

      // Real user click on Light button in Window A while Window B is hidden with stale S0=Dark in flight!
      await winA1.evalS(`(async () => {
        document.querySelector('button[data-theme-mode="light"]').click();
        const t0 = performance.now();
        while (true) {
          const r = await chrome.storage.local.get("bilishot_setting_v2_themeMode");
          if (r.bilishot_setting_v2_themeMode === "light" && document.documentElement.dataset.themeMode === "light") break;
          if (performance.now() - t0 >= 2000) throw new Error("timeout waiting Window A light save");
          await new Promise((r) => setTimeout(r, 10));
        }
        return true;
      })()`)

      await waitUntilPopupReady(winB1)
      const r9Case1B = await winB1.evalS<{
        source: string
        theme: string | null
        themeMode: string | null
        lightRadioChecked: boolean
        darkRadioChecked: boolean
        cachedTheme: string | null
      }>(`(async () => {
        const boot = await window.__bilishotBootstrap.ready;
        const t0 = performance.now();
        while (!window.__bilishotBootstrap.lateSettled || document.documentElement.dataset.settingsHydrated !== "1") {
          if (performance.now() - t0 >= 2500) throw new Error("timeout waiting winB1 hydration");
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return {
          source: boot.source,
          theme: document.documentElement.dataset.theme || null,
          themeMode: document.documentElement.dataset.themeMode || null,
          lightRadioChecked: document.querySelector('button[data-theme-mode="light"]').getAttribute("aria-checked") === "true",
          darkRadioChecked: document.querySelector('button[data-theme-mode="dark"]').getAttribute("aria-checked") === "true",
          cachedTheme: window.localStorage.getItem("bilishot_theme_mode_v1")
        };
      })()`)
      const r9Case1A = await winA1.evalS<{ themeMode: string | null }>(`({
        themeMode: document.documentElement.dataset.themeMode || null
      })`)
      expect(r9Case1B.source).toBe("storage")
      expect(r9Case1A.themeMode).toBe("light")
      expect(r9Case1B.theme).toBe("light")
      expect(r9Case1B.themeMode).toBe("light")
      expect(r9Case1B.lightRadioChecked).toBe(true)
      expect(r9Case1B.darkRadioChecked).toBe(false)
      expect(r9Case1B.cachedTheme).toBe("light")
      await send("Target.closeTarget", { targetId: winA1.targetId }).catch(() => undefined)
      await send("Target.closeTarget", { targetId: winB1.targetId }).catch(() => undefined)

      const winC1 = await openPopupSession()
      const reopenR9_1 = await winC1.evalS<string | null>(`document.documentElement.dataset.themeMode || null`)
      expect(reopenR9_1).toBe("light")
      await send("Target.closeTarget", { targetId: winC1.targetId }).catch(() => undefined)

      // === 12) P2-R9-1 Case 2 (Dual-window pre-reveal, 650ms slow initial read > 240ms watchdog):
      // Window A clicks Light while Window B is pre-reveal; Window B MUST reveal as Light at 240ms AND stay Light after 650ms stale Dark snapshot lands! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "dark" }
      })
      const winA2 = await openPopupSession()
      const winB2 = await openPopupSession(makeSlowStartInitScript("dark", 650), {
        waitForReady: false
      })
      const revealedBeforeClick2 = await waitUntilSampledPreReveal(winB2)
      expect(revealedBeforeClick2).toBe(false)

      await winA2.evalS(`(async () => {
        document.querySelector('button[data-theme-mode="light"]').click();
        const t0 = performance.now();
        while (true) {
          const r = await chrome.storage.local.get("bilishot_setting_v2_themeMode");
          if (r.bilishot_setting_v2_themeMode === "light" && document.documentElement.dataset.themeMode === "light") break;
          if (performance.now() - t0 >= 2000) throw new Error("timeout waiting Window A2 light save");
          await new Promise((r) => setTimeout(r, 10));
        }
        return true;
      })()`)

      await waitUntilPopupReady(winB2)
      const r9Case2B = await winB2.evalS<{
        source: string
        themeAtReveal: string | null
        themeModeAtReveal: string | null
        themeAfterLateSettle: string | null
        themeModeAfterLateSettle: string | null
        lightRadioChecked: boolean
        cachedTheme: string | null
      }>(`(async () => {
        const boot = await window.__bilishotBootstrap.ready;
        const themeAtReveal = document.documentElement.dataset.theme || null;
        const themeModeAtReveal = document.documentElement.dataset.themeMode || null;
        const t0 = performance.now();
        while (!window.__bilishotBootstrap.lateSettled || document.documentElement.dataset.settingsHydrated !== "1") {
          if (performance.now() - t0 >= 3000) throw new Error("timeout waiting winB2 650ms lateSettled");
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return {
          source: boot.source,
          themeAtReveal,
          themeModeAtReveal,
          themeAfterLateSettle: document.documentElement.dataset.theme || null,
          themeModeAfterLateSettle: document.documentElement.dataset.themeMode || null,
          lightRadioChecked: document.querySelector('button[data-theme-mode="light"]').getAttribute("aria-checked") === "true",
          cachedTheme: window.localStorage.getItem("bilishot_theme_mode_v1")
        };
      })()`)
      expect(r9Case2B.source).toBe("timeout")
      expect(r9Case2B.themeAtReveal).toBe("light")
      expect(r9Case2B.themeModeAtReveal).toBe("light")
      expect(r9Case2B.themeAfterLateSettle).toBe("light")
      expect(r9Case2B.themeModeAfterLateSettle).toBe("light")
      expect(r9Case2B.lightRadioChecked).toBe(true)
      expect(r9Case2B.cachedTheme).toBe("light")
      await send("Target.closeTarget", { targetId: winA2.targetId }).catch(() => undefined)
      await send("Target.closeTarget", { targetId: winB2.targetId }).catch(() => undefined)

      const winC2 = await openPopupSession()
      const reopenR9_2 = await winC2.evalS<string | null>(`document.documentElement.dataset.themeMode || null`)
      expect(reopenR9_2).toBe("light")
      await send("Target.closeTarget", { targetId: winC2.targetId }).catch(() => undefined)

      // === 13) P2-R9-1 Case 3 (Pre-reveal 650ms + native remove("bilishot_setting_v2_themeMode") with v1=Light, OS dark + 410ms slow supplemental read):
      // Pre-reveal v2 deletion MUST NEVER be lost and MUST self-heal Window B live to Light (never stuck on Dark or "system")! ===
      await seedStorage({
        bilishot_setting_v2_themeMode: "dark",
        bilishot_settings_v1: { themeMode: "light" }
      })
      const winA3 = await openPopupSession()
      const winB3 = await openPopupSession(
        makeSlowStartInitScript("dark", 650, { mode: "delay", delayMs: 410 }),
        { emulateDarkScheme: true, waitForReady: false }
      )
      const revealedBeforeRemove3 = await waitUntilSampledPreReveal(winB3)
      expect(revealedBeforeRemove3).toBe(false)

      await winA3.evalS(`(async () => {
        await chrome.storage.local.remove("bilishot_setting_v2_themeMode");
        return true;
      })()`)

      await waitUntilPopupReady(winB3)
      const r9Case3B = await winB3.evalS<{
        source: string
        themeAfter: string | null
        themeModeAfter: string | null
        lightRadioChecked: boolean
        systemRadioChecked: boolean
        cachedTheme: string | null
      }>(`(async () => {
        const boot = await window.__bilishotBootstrap.ready;
        const t0 = performance.now();
        while (
          !window.__bilishotBootstrap.lateSettled ||
          window.__bilishotTestGetStats.resolved < 2 ||
          document.documentElement.dataset.themeMode !== "light"
        ) {
          if (performance.now() - t0 >= 3000) {
            throw new Error(
              "timeout waiting pre-reveal remove(v2) self-heal: lateSettled=" +
                window.__bilishotBootstrap.lateSettled +
                " resolved=" +
                window.__bilishotTestGetStats.resolved +
                " themeMode=" +
                document.documentElement.dataset.themeMode
            );
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return {
          source: boot.source,
          themeAfter: document.documentElement.dataset.theme || null,
          themeModeAfter: document.documentElement.dataset.themeMode || null,
          lightRadioChecked: document.querySelector('button[data-theme-mode="light"]').getAttribute("aria-checked") === "true",
          systemRadioChecked: document.querySelector('button[data-theme-mode="system"]').getAttribute("aria-checked") === "true",
          cachedTheme: window.localStorage.getItem("bilishot_theme_mode_v1")
        };
      })()`)
      expect(r9Case3B.source).toBe("timeout")
      expect(r9Case3B.themeAfter).toBe("light")
      expect(r9Case3B.themeModeAfter).toBe("light")
      expect(r9Case3B.lightRadioChecked).toBe(true)
      expect(r9Case3B.systemRadioChecked).toBe(false)
      expect(r9Case3B.cachedTheme).toBe("light")
      await send("Target.closeTarget", { targetId: winA3.targetId }).catch(() => undefined)
      await send("Target.closeTarget", { targetId: winB3.targetId }).catch(() => undefined)

      const winC3 = await openPopupSession()
      const reopenR9_3 = await winC3.evalS<string | null>(`document.documentElement.dataset.themeMode || null`)
      expect(reopenR9_3).toBe("light")
      await send("Target.closeTarget", { targetId: winC3.targetId }).catch(() => undefined)
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL")
        await new Promise<void>((r) => proc.once("exit", () => r()))
      }
      try {
        rmSync(userData, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
      } catch {
        // ignore
      }
      try {
        rmSync(extDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }, 120_000)
})
