import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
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
  it("verifies fixed 3-button capsule, auto-round-trip back-capture, real CC trigger & no-CC disable, collapse badge, workbench confirm+undo, micro-menu contract & compliance banner", async () => {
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

  // 4) Open Capture Mode panel with NO CC -> static message + auto-CC button disabled
  (shadow.querySelector('[data-role="stitch-capture-mode-btn"]') as HTMLButtonElement).click();
  const noCcEmptyText = shadow.querySelector('[data-role="recent-cc-empty"]')?.textContent || "";
  const noCcAutoDisabled = (shadow.querySelector('[data-role="auto-cc-toggle-btn"]') as HTMLButtonElement).disabled;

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

    expect(res.microMenuCount).toBe(6)
    expect(res.stitchMenuText).toContain("继续拼台词长图（1 张）")
    expect(res.stitchMenuKbd).toBe("")

    expect(res.noCcEmptyText).toContain("尚未读到播放器字幕")
    expect(res.noCcAutoDisabled).toBe(true)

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

    // Ensure production dist exists so we test the exact built extension HTML/CSS/JS
    execFileSync("node", [resolve(ROOT, "scripts/build.mjs")], { cwd: ROOT, stdio: "pipe" })
    const distDir = resolve(ROOT, "build/chrome-mv3-prod")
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
  const clipBarRect = shadow.querySelector(".bs-clip-bar")!.getBoundingClientRect();
  const ctrlBarRect = document.querySelector(".bpx-player-control-bottom")!.getBoundingClientRect();
  const moveGripRect = shadow.querySelector('[data-role="clip-move-grip"]')!.getBoundingClientRect();
  const startThumbRect = shadow.querySelector('[data-role="clip-start-thumb"]')!.getBoundingClientRect();
  const endThumbRect = shadow.querySelector('[data-role="clip-end-thumb"]')!.getBoundingClientRect();
  const clipDockedAboveCtrl = clipBarRect.bottom <= ctrlBarRect.top && clipBarRect.top > 200;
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

    execFileSync("node", [resolve(ROOT, "scripts/build.mjs")], { cwd: ROOT, stdio: "pipe" })
    const themeInitCode = readFileSync(resolve(ROOT, "build/chrome-mv3-prod/theme-init.js"), "utf8")
    const popupCss = readFileSync(resolve(ROOT, "build/chrome-mv3-prod/popup.css"), "utf8")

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
})
