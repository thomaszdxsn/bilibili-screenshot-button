import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import * as esbuild from "esbuild"
import {
  computeSplitButtonHorizontalMargins,
  resolveSplitButtonInsertAnchor,
  SPLIT_CAM_INNER_INSET_PX,
  SPLIT_CHEV_INNER_INSET_PX,
  SPLIT_DEFAULT_VOLUME_INNER_INSET_PX,
  SPLIT_INSERT_ANCHOR_SELECTORS,
  SPLIT_MAX_VISUAL_GAP_PX,
  SPLIT_MIN_VISUAL_GAP_PX,
  SPLIT_TARGET_VISUAL_GAP_PX
} from "../src/content/player/split-button-layout"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

type FakeNode = {
  className: string
  parentElement: FakeNode | null
  querySelector: () => null
  getAttribute: () => null
}

function makeEl(className: string): FakeNode {
  return {
    className,
    parentElement: null,
    querySelector: () => null,
    getAttribute: () => null
  }
}

describe("split button insert anchor + visual-gap math", () => {
  it("prefers volume, then setting, then quality, walking aria-label up to the ctrl child", () => {
    const volume = makeEl("bpx-player-ctrl-btn bpx-player-ctrl-volume")
    const setting = makeEl("bpx-player-ctrl-btn bpx-player-ctrl-setting")
    const quality = makeEl("bpx-player-ctrl-btn bpx-player-ctrl-quality")
    const innerVolumeIcon = makeEl("icon")
    const nodes: Record<string, FakeNode | null> = {
      ".bpx-player-ctrl-volume": volume,
      '[aria-label="音量"]': innerVolumeIcon,
      ".bpx-player-ctrl-setting": setting,
      ".bpx-player-ctrl-quality": quality,
      '.bpx-player-ctrl-btn[aria-label="清晰度"]': quality
    }
    const controlRight = {
      querySelector: (sel: string) => (nodes[sel] as unknown as HTMLElement | null) ?? null
    }
    const parent = controlRight as unknown as FakeNode
    volume.parentElement = parent
    setting.parentElement = parent
    quality.parentElement = parent
    innerVolumeIcon.parentElement = volume

    expect(resolveSplitButtonInsertAnchor(controlRight)).toBe(volume as unknown as HTMLElement)

    nodes[".bpx-player-ctrl-volume"] = null
    expect(resolveSplitButtonInsertAnchor(controlRight)).toBe(volume as unknown as HTMLElement)

    nodes['[aria-label="音量"]'] = null
    expect(resolveSplitButtonInsertAnchor(controlRight)).toBe(setting as unknown as HTMLElement)

    nodes[".bpx-player-ctrl-setting"] = null
    expect(resolveSplitButtonInsertAnchor(controlRight)).toBe(quality as unknown as HTMLElement)

    nodes[".bpx-player-ctrl-quality"] = null
    expect(resolveSplitButtonInsertAnchor(controlRight)).toBe(quality as unknown as HTMLElement)

    nodes['.bpx-player-ctrl-btn[aria-label="清晰度"]'] = null
    expect(resolveSplitButtonInsertAnchor(controlRight)).toBeNull()
  })

  it("keeps camera↔text and chevron↔volume visual gaps inside 10–14px for real Bilibili margins", () => {
    expect(SPLIT_INSERT_ANCHOR_SELECTORS[0]).toBe(".bpx-player-ctrl-volume")
    expect(SPLIT_CAM_INNER_INSET_PX).toBe(4)
    expect(SPLIT_CHEV_INNER_INSET_PX).toBe(2)

    const cases = [
      { name: "字幕 5px+0 inset + volume 10px", left: 5, vol: 10, marginLeft: 5, marginRight: 2 },
      { name: "倍速 0+11 inset + volume 10px", left: 11, vol: 10, marginLeft: -1, marginRight: 2 },
      { name: "auto 10px + volume 9px fallback", left: 10, vol: 9, marginLeft: 0, marginRight: 3 },
      { name: "no left sibling + default volume", left: 0, vol: SPLIT_DEFAULT_VOLUME_INNER_INSET_PX, marginLeft: 10, marginRight: 3 }
    ]
    for (const c of cases) {
      const m = computeSplitButtonHorizontalMargins({
        leftSiblingTrailingGapPx: c.left,
        volumeInnerLeftInsetPx: c.vol
      })
      expect(m.marginLeftPx, c.name).toBe(c.marginLeft)
      expect(m.marginRightPx, c.name).toBe(c.marginRight)
      expect(m.leftVisualGapPx, c.name).toBe(SPLIT_TARGET_VISUAL_GAP_PX)
      expect(m.rightVisualGapPx, c.name).toBe(SPLIT_TARGET_VISUAL_GAP_PX)
      expect(m.leftVisualGapPx, c.name).toBeGreaterThanOrEqual(SPLIT_MIN_VISUAL_GAP_PX)
      expect(m.leftVisualGapPx, c.name).toBeLessThanOrEqual(SPLIT_MAX_VISUAL_GAP_PX)
      expect(m.rightVisualGapPx, c.name).toBeGreaterThanOrEqual(SPLIT_MIN_VISUAL_GAP_PX)
      expect(m.rightVisualGapPx, c.name).toBeLessThanOrEqual(SPLIT_MAX_VISUAL_GAP_PX)
    }
  })
})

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

const FIXTURE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"></head>
<body style="margin:0;background:#111">
<div id="bilibili-player" class="bpx-player-container" style="position:relative;width:800px;height:420px;background:#000">
  <div class="bpx-player-video-wrap"><video style="width:100%;height:360px"></video></div>
  <div class="bpx-player-control-bottom-right" id="bar" style="display:flex;align-items:center;height:35px;padding:0 12px;color:#fff;font:13px sans-serif">
    <div class="bpx-player-ctrl-btn bpx-player-ctrl-quality" style="height:22px;line-height:22px;margin:0 10px 0 0">自动</div>
    <div class="bpx-player-ctrl-btn bpx-player-ctrl-playbackrate" style="width:50px;height:22px;margin:0;display:flex;align-items:center;justify-content:center;font:13px/22px sans-serif"><span style="display:inline-block;width:28px;text-align:center">倍速</span></div>
    <div class="bpx-player-ctrl-btn bpx-player-ctrl-subtitle" style="width:28px;height:22px;line-height:22px;margin:0 5px;text-align:center">字幕</div>
    <div class="bpx-player-ctrl-btn bpx-player-ctrl-eplist" style="width:0;height:22px;overflow:hidden;margin:0;padding:0;flex:0 0 0"></div>
    <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" aria-label="音量" style="width:36px;height:22px;margin:0;position:relative">
      <div class="bpx-player-ctrl-btn-icon bpx-player-ctrl-volume-icon" style="width:36px;height:22px">
        <span class="bpx-common-svg-icon" style="display:block;width:100%;height:100%">
          <svg viewBox="0 0 88 88" style="width:100%;height:100%">
            <defs><clipPath id="volClip"><rect width="88" height="88"></rect></clipPath></defs>
            <path fill="#fff" d="M24.444 22 H63.556 V66 H24.444 Z"></path>
          </svg>
        </span>
      </div>
    </div>
    <div class="bpx-player-ctrl-btn bpx-player-ctrl-setting" style="width:36px;height:22px;display:flex;align-items:center;justify-content:center">⚙</div>
    <div class="bpx-player-ctrl-btn" style="width:36px;height:22px"></div>
  </div>
</div>
</body></html>`

type ChromeEvalResult = {
  beforeVolume: boolean
  textContinuous: boolean
  skippedEplist: boolean
  leftGap: number
  rightGap: number
  gapDelta: number
  noSubLeftGap: number
  noSubRightGap: number
  noSubGapDelta: number
  vDelta: number
  wrapHeight: number
  tipPresent: boolean
  menuPresent: boolean
  menuBridgeHeight: string
  menuBridgeBottom: string
  menuItemCount: number
  children: string[]
  afterVolumeRemovedNext: string
  afterSettingRemovedNext: string
}

type HitInfo = {
  id: string
  className: string
  camHit: boolean
  moreHit: boolean
  hostHit: boolean
}

type Box = {
  x: number
  y: number
  top: number
  bottom: number
  left: number
  right: number
}

type MouseProbe = {
  cam: Box
  more: Box
  wrap: Box
  menu: Box | null
  menuOpen: boolean
  menuPinned: boolean
  camClicks: number
  camCenterHit: HitInfo
  moreCenterHit: HitInfo
  gapHit: HitInfo
  bridgeH: string
  bridgeBottom: string
  gapX: number
  gapY: number
}

type ChromeSessionApi = {
  evaluate: <T>(expression: string) => Promise<T>
  mouseMove: (x: number, y: number) => Promise<void>
  mouseClick: (x: number, y: number) => Promise<void>
}

function delay(ms: number): Promise<void> {
  // Real Chromium 220ms hover-open / 260ms mouseleave timers; fake timers cannot drive CDP.
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function withChromeSession<T>(
  chromePath: string,
  fn: (api: ChromeSessionApi) => Promise<T>
): Promise<T> {
  const userData = mkdtempSync(join(tmpdir(), "bilishot-split-e2e-"))
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--window-size=1200,800",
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
    throw new Error("Failed to open Chrome --remote-debugging-pipe streams")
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
    const cdp = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
      new Promise<Record<string, unknown>>((resolveP, reject) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP call timed out: ${method} (${stderrBuf})`))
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

    const targetRes = await cdp("Target.createTarget", { url: "about:blank" })
    const targetId = String(targetRes.targetId || "")
    const attachRes = await cdp("Target.attachToTarget", { targetId, flatten: true })
    const sessionId = String(attachRes.sessionId || "")
    await cdp("Page.enable", {}, sessionId)
    await cdp("Runtime.enable", {}, sessionId)
    await cdp(
      "Page.navigate",
      { url: "data:text/html;charset=utf-8," + encodeURIComponent(FIXTURE_HTML) },
      sessionId
    )
    await cdp(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const start = Date.now();
          while (!document.getElementById("bar") && Date.now() - start < 5000) {
            await new Promise((r) => setTimeout(r, 20));
          }
          if (!document.getElementById("bar")) throw new Error("fixture bar missing");
          return true;
        })()`
      },
      sessionId
    )

    const evaluate = async <T>(expression: string): Promise<T> => {
      const evalOut = await cdp(
        "Runtime.evaluate",
        { awaitPromise: true, returnByValue: true, expression },
        sessionId
      )
      if (evalOut.exceptionDetails) {
        throw new Error(`Chrome evaluate failed: ${JSON.stringify(evalOut.exceptionDetails)}`)
      }
      const remote = evalOut.result as { value?: T }
      if (remote.value === undefined) {
        throw new Error(`Chrome evaluate returned empty: ${JSON.stringify(evalOut)}`)
      }
      return remote.value
    }

    const mouseMove = async (x: number, y: number) => {
      const px = Math.round(x)
      const py = Math.round(y)
      await cdp(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: px, y: py },
        sessionId
      )
    }

    const mouseClick = async (x: number, y: number) => {
      const px = Math.round(x)
      const py = Math.round(y)
      await mouseMove(px, py)
      await cdp(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: px, y: py, button: "left", clickCount: 1 },
        sessionId
      )
      await cdp(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x: px, y: py, button: "left", clickCount: 1 },
        sessionId
      )
    }

    return await fn({ evaluate, mouseMove, mouseClick })
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL")
      await new Promise<void>((r) => proc.once("exit", () => r()))
    }
    try {
      rmSync(userData, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    } catch {
      // profile lock
    }
  }
}

async function runChromeEvaluate(chromePath: string, expression: string): Promise<ChromeEvalResult> {
  return withChromeSession(chromePath, (api) => api.evaluate<ChromeEvalResult>(expression))
}

describe("Real Chromium control-bar insertion, gap, alignment, menu & onboarding", () => {
  it("injects before volume with 12–14.5px painted-glyph gaps, ≤1px vertical center, tip + menu bridge", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const iife = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
type HarnessCtrl = {
  splitWrapEl: HTMLElement | null
  onboardInitialDelayDone: boolean
  maybeShowOnboardingTip: (el: HTMLElement) => void
  openMicroMenu: (el: HTMLElement, opts: { pinned: boolean; byKeyboard: boolean }) => void
  ensureInjected: () => void
};
function textEdge(el: HTMLElement, side: "left" | "right"): number {
  const box = el.getBoundingClientRect();
  let edge = side === "left" ? Infinity : -Infinity;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if (node.textContent && node.textContent.trim()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.width < box.width - 0.5) {
        edge = side === "left" ? Math.min(edge, r.left) : Math.max(edge, r.right);
      }
    }
    node = walker.nextNode();
  }
  if (!Number.isFinite(edge) || edge === -Infinity) return side === "left" ? box.left : box.right;
  return edge;
}
function paintedPathEdge(el: HTMLElement, side: "left" | "right"): number {
  const box = el.getBoundingClientRect();
  let edge = side === "left" ? Infinity : -Infinity;
  for (const shape of Array.from(el.querySelectorAll("path, circle, ellipse, rect, polygon, polyline"))) {
    if (shape.closest("defs, clipPath, mask")) continue;
    const r = shape.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0 && r.width < box.width - 0.5)) continue;
    edge = side === "left" ? Math.min(edge, r.left) : Math.max(edge, r.right);
  }
  if (!Number.isFinite(edge) || edge === -Infinity) return side === "left" ? box.left : box.right;
  return edge;
}
(window as unknown as { __run: () => Promise<unknown> }).__run = async () => {
  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as HarnessCtrl;
  priv.onboardInitialDelayDone = true;
  await ctrl.init();
  if (priv.splitWrapEl) priv.maybeShowOnboardingTip(priv.splitWrapEl);
  const wrap = document.querySelector(".bpx-player-ctrl-bilishot-split") as HTMLElement;
  const camSvg = wrap.querySelector(".bpx-player-ctrl-bilishot-cam svg") as SVGElement;
  const chevSvg = wrap.querySelector(".bpx-player-ctrl-bilishot-more svg") as SVGElement;
  const volume = document.querySelector(".bpx-player-ctrl-volume") as HTMLElement;
  const subtitle = document.querySelector(".bpx-player-ctrl-subtitle") as HTMLElement;
  const quality = document.querySelector(".bpx-player-ctrl-quality") as HTMLElement;
  const setting = document.querySelector(".bpx-player-ctrl-setting") as HTMLElement;
  const eplist = document.querySelector(".bpx-player-ctrl-eplist") as HTMLElement;
  const host = document.getElementById("bilishot-overlay-host");
  const tip = host?.shadowRoot?.querySelector(".bs-onboard-tip") as HTMLElement | null;
  const wrapRect = wrap.getBoundingClientRect();
  const volRect = volume.getBoundingClientRect();
  const camRect = camSvg.getBoundingClientRect();
  const chevRect = chevSvg.getBoundingClientRect();
  const leftGap = camRect.left - textEdge(subtitle, "right");
  const rightGap = paintedPathEdge(volume, "left") - chevRect.right;
  const vDelta = Math.abs((wrapRect.top + wrapRect.height / 2) - (volRect.top + volRect.height / 2));
  const rate = document.querySelector(".bpx-player-ctrl-playbackrate") as HTMLElement;
  const tipPresent = Boolean(tip) && !tip?.hidden;
  priv.openMicroMenu(wrap, { pinned: true, byKeyboard: true });
  const menu = host?.shadowRoot?.querySelector(".bs-micro-menu") as HTMLElement | null;
  const result: Record<string, unknown> = {
    beforeVolume: wrap.nextElementSibling === volume,
    textContinuous: rate.previousElementSibling === quality && subtitle.previousElementSibling === rate,
    skippedEplist: wrap.previousElementSibling === eplist && eplist.getBoundingClientRect().width === 0,
    leftGap,
    rightGap,
    gapDelta: Math.abs(leftGap - rightGap),
    vDelta,
    wrapHeight: wrapRect.height,
    tipPresent,
    menuPresent: Boolean(menu),
    menuBridgeHeight: menu ? getComputedStyle(menu, "::after").height : "",
    menuBridgeBottom: menu ? getComputedStyle(menu, "::after").bottom : "",
    menuItemCount: menu ? menu.querySelectorAll(".bs-menu-item").length : 0,
    children: [...(document.getElementById("bar") as HTMLElement).children].map((el) => el.className)
  };
  subtitle.remove();
  priv.ensureInjected();
  const noSubLeftGap = camSvg.getBoundingClientRect().left - textEdge(rate, "right");
  const noSubRightGap = paintedPathEdge(volume, "left") - chevSvg.getBoundingClientRect().right;
  result.noSubLeftGap = noSubLeftGap;
  result.noSubRightGap = noSubRightGap;
  result.noSubGapDelta = Math.abs(noSubLeftGap - noSubRightGap);
  volume.remove();
  priv.ensureInjected();
  result.afterVolumeRemovedNext = wrap.nextElementSibling ? (wrap.nextElementSibling as HTMLElement).className : "";
  setting.remove();
  priv.ensureInjected();
  result.afterSettingRemovedNext = wrap.nextElementSibling ? (wrap.nextElementSibling as HTMLElement).className : "";
  return result;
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

    const result = await runChromeEvaluate(
      chromePath,
      `${iife.outputFiles[0].text}\nwindow.__run()`
    )

    expect(result.beforeVolume).toBe(true)
    expect(result.textContinuous).toBe(true)
    expect(result.skippedEplist).toBe(true)
    expect(result.leftGap).toBeGreaterThanOrEqual(12)
    expect(result.leftGap).toBeLessThanOrEqual(14.5)
    expect(result.rightGap).toBeGreaterThanOrEqual(12)
    expect(result.rightGap).toBeLessThanOrEqual(14.5)
    expect(result.gapDelta).toBeLessThanOrEqual(2)
    expect(result.noSubLeftGap).toBeGreaterThanOrEqual(12)
    expect(result.noSubLeftGap).toBeLessThanOrEqual(14.5)
    expect(result.noSubRightGap).toBeGreaterThanOrEqual(12)
    expect(result.noSubRightGap).toBeLessThanOrEqual(14.5)
    expect(result.noSubGapDelta).toBeLessThanOrEqual(2)
    expect(result.vDelta).toBeLessThanOrEqual(1)
    expect(result.wrapHeight).toBe(22)
    expect(result.tipPresent).toBe(true)
    expect(result.menuPresent).toBe(true)
    expect(result.menuItemCount).toBeGreaterThanOrEqual(3)
    expect(result.menuBridgeHeight).toBe("6px")
    expect(result.menuBridgeBottom).toBe("-5px")
    expect(result.afterVolumeRemovedNext).toContain("bpx-player-ctrl-setting")
    expect(result.afterSettingRemovedNext).toContain("bpx-player-ctrl-quality")
    expect(result.children.some((c) => c.includes("bpx-player-ctrl-bilishot-split"))).toBe(true)
  }, 45_000)

  it("keeps camera/chevron centers clickable under the hover bridge via real CDP mouse events", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const iife = esbuild.buildSync({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
type HarnessCtrl = {
  triggerDefaultAction: () => void
  openMicroMenu: (el: HTMLElement, opts: { pinned: boolean; byKeyboard: boolean }) => void
  positionMicroMenu: (el: HTMLElement) => void
  menuPinnedOpen: boolean
  splitWrapEl: HTMLElement | null
};
function boxOf(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, bottom: r.bottom, left: r.left, right: r.right };
}
function hitAt(x: number, y: number) {
  const el = document.elementFromPoint(x, y) as Element | null;
  const host = document.getElementById("bilishot-overlay-host");
  return {
    id: el && "id" in el ? String((el as HTMLElement).id || "") : "",
    className: el && typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className : "",
    camHit: Boolean(el?.closest?.(".bpx-player-ctrl-bilishot-cam")),
    moreHit: Boolean(el?.closest?.(".bpx-player-ctrl-bilishot-more")),
    hostHit: el === host || el?.id === "bilishot-overlay-host"
  };
}
(window as unknown as { __setup: () => Promise<boolean>; __state: () => unknown; __clampMenu: () => unknown }).__setup = async () => {
  const ctrl = new BiliShotPlayerController();
  const priv = ctrl as unknown as HarnessCtrl;
  (window as unknown as { __priv: HarnessCtrl; __camClicks: number }).__priv = priv;
  (window as unknown as { __camClicks: number }).__camClicks = 0;
  priv.triggerDefaultAction = () => {
    (window as unknown as { __camClicks: number }).__camClicks += 1;
  };
  await ctrl.init();
  return true;
};
(window as unknown as { __state: () => unknown }).__state = () => {
  const priv = (window as unknown as { __priv: HarnessCtrl }).__priv;
  const cam = document.querySelector(".bpx-player-ctrl-bilishot-cam") as HTMLElement;
  const more = document.querySelector(".bpx-player-ctrl-bilishot-more") as HTMLElement;
  const wrap = document.querySelector(".bpx-player-ctrl-bilishot-split") as HTMLElement;
  const host = document.getElementById("bilishot-overlay-host");
  const menu = host?.shadowRoot?.querySelector(".bs-micro-menu") as HTMLElement | null;
  const camBox = boxOf(cam);
  const moreBox = boxOf(more);
  const wrapBox = boxOf(wrap);
  const menuBox = menu ? boxOf(menu) : null;
  const gapX = wrapBox.x;
  const gapY = menuBox ? (menuBox.bottom + wrapBox.top) / 2 : wrapBox.top - 2;
  return {
    cam: camBox,
    more: moreBox,
    wrap: wrapBox,
    menu: menuBox,
    menuOpen: Boolean(menu),
    menuPinned: Boolean(priv.menuPinnedOpen),
    camClicks: (window as unknown as { __camClicks: number }).__camClicks,
    camCenterHit: hitAt(camBox.x, camBox.y),
    moreCenterHit: hitAt(moreBox.x, moreBox.y),
    gapHit: hitAt(gapX, gapY),
    bridgeH: menu ? getComputedStyle(menu, "::after").height : "",
    bridgeBottom: menu ? getComputedStyle(menu, "::after").bottom : "",
    gapX,
    gapY
  };
};
(window as unknown as { __clampMenu: () => unknown }).__clampMenu = () => {
  const priv = (window as unknown as { __priv: HarnessCtrl }).__priv;
  const wrap = document.querySelector(".bpx-player-ctrl-bilishot-split") as HTMLElement;
  wrap.style.position = "fixed";
  wrap.style.top = "16px";
  wrap.style.left = "80px";
  wrap.style.zIndex = "10";
  priv.openMicroMenu(wrap, { pinned: true, byKeyboard: false });
  return (window as unknown as { __state: () => unknown }).__state();
};
(window as unknown as { __shortViewportMenu: () => unknown }).__shortViewportMenu = () => {
  const priv = (window as unknown as { __priv: HarnessCtrl }).__priv;
  const wrap = document.querySelector(".bpx-player-ctrl-bilishot-split") as HTMLElement;
  wrap.style.position = "fixed";
  wrap.style.top = "168px";
  wrap.style.left = "620px";
  wrap.style.zIndex = "10";
  priv.openMicroMenu(wrap, { pinned: false, byKeyboard: false });
  return (window as unknown as { __state: () => unknown }).__state();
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

    await withChromeSession(chromePath, async (api) => {
      await api.evaluate(`${iife.outputFiles[0].text}\ntrue`)
      await api.evaluate("window.__setup()")

      let probe = await api.evaluate<MouseProbe>("window.__state()")
      await api.mouseMove(probe.cam.x, probe.cam.y)
      await delay(280)
      probe = await api.evaluate<MouseProbe>("window.__state()")
      expect(probe.menuOpen).toBe(true)
      expect(probe.bridgeH).toBe("6px")
      expect(probe.camCenterHit.hostHit).toBe(false)
      expect(probe.camCenterHit.camHit).toBe(true)
      expect(probe.camCenterHit.id).not.toBe("bilishot-overlay-host")

      await api.mouseClick(probe.cam.x, probe.cam.y)
      await delay(40)
      probe = await api.evaluate<MouseProbe>("window.__state()")
      expect(probe.camClicks).toBe(1)

      await api.mouseClick(probe.more.x, probe.more.y)
      await delay(40)
      probe = await api.evaluate<MouseProbe>("window.__state()")
      expect(probe.menuOpen).toBe(true)
      expect(probe.menuPinned).toBe(true)
      expect(probe.moreCenterHit.moreHit).toBe(true)
      expect(probe.moreCenterHit.hostHit).toBe(false)
      expect(probe.camClicks).toBe(1)

      await api.mouseClick(probe.more.x, probe.more.y)
      await delay(40)
      probe = await api.evaluate<MouseProbe>("window.__state()")
      expect(probe.menuOpen).toBe(false)
      expect(probe.camClicks).toBe(1)

      await api.mouseMove(4, 4)
      await delay(40)
      probe = await api.evaluate<MouseProbe>("window.__state()")
      await api.mouseMove(probe.wrap.x, probe.wrap.y)
      await delay(280)
      probe = await api.evaluate<MouseProbe>("window.__state()")
      expect(probe.menuOpen).toBe(true)
      expect(probe.menuPinned).toBe(false)

      await api.mouseMove(probe.gapX, probe.gapY)
      await delay(320)
      probe = await api.evaluate<MouseProbe>("window.__state()")
      expect(probe.menuOpen).toBe(true)

      if (!probe.menu) throw new Error("micro menu missing while crossing the gap")
      await api.mouseMove(probe.menu.x, probe.menu.y)
      await delay(320)
      probe = await api.evaluate<MouseProbe>("window.__state()")
      expect(probe.menuOpen).toBe(true)

      const clamped = await api.evaluate<MouseProbe>("window.__clampMenu()")
      expect(clamped.bridgeH).toBe("0px")
      expect(clamped.camCenterHit.camHit).toBe(true)
      expect(clamped.camCenterHit.hostHit).toBe(false)

      // P1-3 regression: 930x235-like short viewport (button at y=168) -> menu caps maxHeight strictly above button & camera click still fires!
      const shortProbe = await api.evaluate<MouseProbe>("window.__shortViewportMenu()")
      expect(shortProbe.menuOpen).toBe(true)
      expect(shortProbe.menu).not.toBeNull()
      expect(shortProbe.menu!.bottom).toBeLessThanOrEqual(shortProbe.wrap.top - 3)
      expect(shortProbe.camCenterHit.camHit).toBe(true)
      expect(shortProbe.camCenterHit.hostHit).toBe(false)
      const clicksBeforeShort = shortProbe.camClicks
      await api.mouseClick(shortProbe.cam.x, shortProbe.cam.y)
      await delay(40)
      const afterShortClick = await api.evaluate<MouseProbe>("window.__state()")
      expect(afterShortClick.camClicks).toBe(clicksBeforeShort + 1)
    })
  }, 45_000)
})

describe("BiliShot icon assets", () => {
  it("ships exact-size PNGs without the misspelled v0.0.1 wordmark bytes", () => {
    const files: Array<[string, number, number]> = [
      ["assets/icon.png", 512, 512],
      ["assets/icons/icon16.png", 16, 16],
      ["assets/icons/icon32.png", 32, 32],
      ["assets/icons/icon48.png", 48, 48],
      ["assets/icons/icon128.png", 128, 128]
    ]
    for (const [rel, w, h] of files) {
      const buf = readFileSync(resolve(ROOT, rel))
      expect(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true)
      const ihdr = buf.indexOf(Buffer.from("IHDR"))
      expect(ihdr).toBeGreaterThan(0)
      expect(buf.readUInt32BE(ihdr + 4)).toBe(w)
      expect(buf.readUInt32BE(ihdr + 8)).toBe(h)
      const ascii = buf.toString("latin1").toLowerCase()
      expect(ascii).not.toContain("biilll")
      expect(ascii).not.toContain("shieil")
    }
  })
})
