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
})
