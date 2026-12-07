import type { BiliShotSettings, SubtitleRenderStyle } from "../shared/settings"

const BILINGUAL_GROUP_SELECTORS = [
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-major-group .bpx-player-subtitle-panel-text",
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-major-group span",
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-minor-group .bpx-player-subtitle-panel-text",
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-minor-group span",
  ".bili-subtitle-x-subtitle-panel-major-group .bili-subtitle-x-subtitle-panel-text",
  ".bili-subtitle-x-subtitle-panel-major-group span",
  ".bili-subtitle-x-subtitle-panel-minor-group .bili-subtitle-x-subtitle-panel-text",
  ".bili-subtitle-x-subtitle-panel-minor-group span"
]

const FALLBACK_SUBTITLE_SELECTORS = [
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-text",
  ".bpx-player-subtitle-panel-text",
  ".bili-subtitle-x-subtitle-panel-text",
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-group span",
  ".bilibili-player-video-subtitle .subtitle-item-text"
]

function isNodeAndAncestorsVisible(el: Element, stopAt: Document | Element): boolean {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return true
  }

  let current: Element | null = el
  while (current) {
    const style = window.getComputedStyle(current)
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number(style.opacity) === 0
    ) {
      return false
    }
    if (current === stopAt) break
    current = current.parentElement
  }

  if (typeof HTMLElement !== "undefined" && el instanceof HTMLElement) {
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      return false
    }
  }
  return true
}

function appendUniqueLines(
  nodes: Iterable<Element>,
  stopAt: Document | Element,
  seen: Set<string>,
  lines: string[]
): void {
  for (const node of nodes) {
    if (!isNodeAndAncestorsVisible(node, stopAt)) continue
    const raw = (node.textContent ?? "").trim()
    if (!raw) continue
    for (const line of raw.split(/\r?\n/)) {
      const cleaned = line.trim()
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned)
        lines.push(cleaned)
      }
    }
  }
}

/**
 * Extracts visible external CC / AI subtitles scoped strictly to the active player container.
 * Collects BOTH major and minor groups (for bilingual subtitles) in order with deduplication.
 */
export function extractVisibleSubtitle(root: Document | Element = document): string {
  const seen = new Set<string>()
  const lines: string[] = []

  // First collect bilingual major + minor groups together (do NOT stop after major only!)
  for (const selector of BILINGUAL_GROUP_SELECTORS) {
    const nodes = root.querySelectorAll(selector)
    if (nodes.length > 0) {
      appendUniqueLines(Array.from(nodes), root, seen, lines)
    }
  }
  if (lines.length > 0) {
    return lines.join("\n")
  }

  // Fallback for single-group or legacy subtitle DOM structures
  for (const selector of FALLBACK_SUBTITLE_SELECTORS) {
    const nodes = root.querySelectorAll(selector)
    if (!nodes.length) continue
    appendUniqueLines(Array.from(nodes), root, seen, lines)
    if (lines.length > 0) {
      break
    }
  }

  return lines.join("\n")
}

/**
 * Reads explicit Bilibili player `.bpx-player-ctrl-subtitle` switch / active-language state:
 * - Gives explicit player control state FIRST priority over subtitle DOM text presence!
 * - Returns `"off"` immediately when the close-switch is active (even if stale text nodes linger during fade-out).
 * - Returns `"on"` immediately when a language track or subtitle button is active (even before the first CC line mounts).
 * - Returns `"unknown"` when player control bar markup is absent (synthetic/standalone environments).
 */
export function getExplicitPlayerCcControlState(
  subtitleRoot: Document | Element,
  video?: HTMLVideoElement | null
): "on" | "off" | "unknown" {
  const isElem = (v: unknown): v is Element =>
    typeof Element !== "undefined" && v instanceof Element
  const hasQuery = (v: unknown): v is ParentNode =>
    Boolean(v && typeof (v as ParentNode).querySelector === "function")

  const playerContainer =
    video?.closest?.("#bilibili-player, .bpx-player-container, .bilibili-player") ??
    (isElem(subtitleRoot)
      ? subtitleRoot.closest?.("#bilibili-player, .bpx-player-container, .bilibili-player") ??
        subtitleRoot
      : hasQuery(subtitleRoot)
        ? subtitleRoot
        : typeof document !== "undefined"
          ? document
          : null)
  const queryScope: ParentNode | null = hasQuery(playerContainer)
    ? playerContainer
    : hasQuery(subtitleRoot)
      ? subtitleRoot
      : typeof document !== "undefined"
        ? document
        : null

  if (!queryScope || typeof queryScope.querySelector !== "function") {
    return "unknown"
  }

  const closeSwitch = queryScope.querySelector(".bpx-player-ctrl-subtitle-close-switch")
  if (
    closeSwitch &&
    (closeSwitch.classList.contains("bpx-state-active") ||
      closeSwitch.getAttribute("aria-checked") === "true")
  ) {
    return "off"
  }

  const activeLangItems = queryScope.querySelectorAll(
    ".bpx-player-ctrl-subtitle-language-item.bpx-state-active"
  )
  for (const item of Array.from(activeLangItems)) {
    const lan = (item.getAttribute("data-lan") || "").trim().toLowerCase()
    if (lan && lan !== "close" && lan !== "off") {
      return "on"
    }
    if (lan === "close" || lan === "off") {
      return "off"
    }
  }

  if (
    queryScope.querySelector(".bpx-player-ctrl-subtitle-language-unlogin-content") &&
    activeLangItems.length === 0
  ) {
    return "off"
  }

  if (queryScope.querySelector(".bilibili-player-iconfont-subtitle-on")) {
    return "on"
  }
  if (queryScope.querySelector(".bilibili-player-iconfont-subtitle-off")) {
    return "off"
  }

  const ctrlBtn = queryScope.querySelector(
    ".bpx-player-ctrl-subtitle, .bilibili-player-video-btn-subtitle"
  )
  if (ctrlBtn) {
    if (
      ctrlBtn.classList.contains("bpx-state-active") ||
      ctrlBtn.getAttribute("aria-pressed") === "true" ||
      ctrlBtn.getAttribute("data-state-subtitle") === "on"
    ) {
      return "on"
    }
    if (
      ctrlBtn.getAttribute("aria-pressed") === "false" ||
      ctrlBtn.getAttribute("data-state-subtitle") === "off"
    ) {
      return "off"
    }
    const allLangItems = queryScope.querySelectorAll(".bpx-player-ctrl-subtitle-language-item")
    if (closeSwitch && allLangItems.length > 0 && activeLangItems.length === 0) {
      return "off"
    }
  }

  return "unknown"
}

/**
 * Extracts currently visible external CC / AI subtitle text while honoring explicit player
 * subtitle off-switch state (never capturing lingering fade-out nodes after CC is turned off).
 */
export function extractEffectiveVisibleSubtitle(
  root: Document | Element = document,
  video?: HTMLVideoElement | null
): string {
  if (getExplicitPlayerCcControlState(root, video) === "off") {
    return ""
  }
  return extractVisibleSubtitle(root)
}

/**
 * Reports whether the player currently has external CC / AI subtitles turned on or visibly showing.
 */
export function isPlayerSubtitleCurrentlyActive(
  subtitleRoot: Document | Element,
  video?: HTMLVideoElement | null
): boolean {
  const explicit = getExplicitPlayerCcControlState(subtitleRoot, video)
  if (explicit === "on") return true
  if (explicit === "off") return false
  return extractVisibleSubtitle(subtitleRoot).trim().length > 0
}

/**
 * Resolves single-frame screenshot subtitle capture behavior under `subtitleCaptureMode`:
 * - `"off"`: never burn external subtitles (clean raw video frame).
 * - `"follow"` (default): follow Bilibili player's active subtitle state (burn when player CC/AI is on & visible; clean frame when player CC is off).
 * - `"on"`: force-enable external subtitle overlay whenever visible subtitle text exists in the player DOM.
 */
export function resolveShotSubtitleCaptureOptions(
  settings: Pick<BiliShotSettings, "subtitleCaptureMode" | "includeExternalSubtitle">,
  subtitleRoot?: Document | Element,
  video?: HTMLVideoElement | null
): { overlaySubtitle: boolean; respectPlayerSwitch: boolean } {
  const mode = settings.subtitleCaptureMode
  if (mode === "off") {
    return { overlaySubtitle: false, respectPlayerSwitch: true }
  }
  if (mode === "on") {
    return { overlaySubtitle: true, respectPlayerSwitch: false }
  }
  if (mode === "follow") {
    if (subtitleRoot && getExplicitPlayerCcControlState(subtitleRoot, video) === "off") {
      return { overlaySubtitle: false, respectPlayerSwitch: true }
    }
    return { overlaySubtitle: true, respectPlayerSwitch: true }
  }
  const fallbackOn = Boolean(settings.includeExternalSubtitle)
  return { overlaySubtitle: fallbackOn, respectPlayerSwitch: !fallbackOn }
}

export function shouldOverlaySubtitleForShot(
  settings: Pick<BiliShotSettings, "subtitleCaptureMode" | "includeExternalSubtitle">,
  subtitleRoot?: Document | Element,
  video?: HTMLVideoElement | null
): boolean {
  return resolveShotSubtitleCaptureOptions(settings, subtitleRoot, video).overlaySubtitle
}

export type SubtitleCanvasContext2D =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D

function wrapTextLines(
  ctx: SubtitleCanvasContext2D,
  text: string,
  maxWidth: number
): string[] {
  const paragraphs = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const wrapped: string[] = []
  for (const para of paragraphs) {
    if (ctx.measureText(para).width <= maxWidth) {
      wrapped.push(para)
      continue
    }
    let current = ""
    for (const ch of Array.from(para)) {
      const next = current + ch
      if (current && ctx.measureText(next).width > maxWidth) {
        wrapped.push(current)
        current = ch
      } else {
        current = next
      }
    }
    if (current) wrapped.push(current)
  }
  return wrapped
}

export function drawSubtitleOverlay(
  ctx: SubtitleCanvasContext2D,
  canvasWidth: number,
  canvasHeight: number,
  text: string,
  style: SubtitleRenderStyle = "outline"
): void {
  const cleaned = text.trim()
  if (!cleaned) return

  const fontSize = Math.max(18, Math.round(canvasHeight * 0.042))
  const lineHeight = Math.round(fontSize * 1.32)
  const bottomMargin = Math.max(14, Math.round(canvasHeight * 0.042))
  const maxTextWidth = Math.round(canvasWidth * 0.88)

  ctx.save()
  ctx.font = `600 ${fontSize}px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif`
  ctx.textAlign = "center"
  ctx.textBaseline = "middle"

  const lines = wrapTextLines(ctx, cleaned, maxTextWidth)
  if (lines.length === 0) {
    ctx.restore()
    return
  }

  const totalTextHeight = lines.length * lineHeight
  const centerX = canvasWidth / 2
  const firstLineY =
    canvasHeight - bottomMargin - totalTextHeight + lineHeight / 2

  if (style === "capsule") {
    let maxLineWidth = 0
    for (const line of lines) {
      maxLineWidth = Math.max(maxLineWidth, ctx.measureText(line).width)
    }
    const padX = Math.round(fontSize * 0.7)
    const padY = Math.round(fontSize * 0.35)
    const boxW = Math.min(canvasWidth - 24, maxLineWidth + padX * 2)
    const boxH = totalTextHeight + padY * 2
    const boxX = centerX - boxW / 2
    const boxY = firstLineY - lineHeight / 2 - padY
    const radius = Math.min(14, Math.round(fontSize * 0.35))

    ctx.fillStyle = "rgba(10, 12, 16, 0.76)"
    ctx.beginPath()
    if (typeof ctx.roundRect === "function") {
      ctx.roundRect(boxX, boxY, boxW, boxH, radius)
    } else {
      ctx.rect(boxX, boxY, boxW, boxH)
    }
    ctx.fill()

    ctx.fillStyle = "#ffffff"
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], centerX, firstLineY + i * lineHeight)
    }
  } else {
    ctx.lineJoin = "round"
    ctx.lineWidth = Math.max(4, Math.round(fontSize * 0.16))
    ctx.strokeStyle = "rgba(0, 0, 0, 0.88)"
    ctx.shadowColor = "rgba(0, 0, 0, 0.65)"
    ctx.shadowBlur = Math.max(4, Math.round(fontSize * 0.14))
    ctx.shadowOffsetY = 2
    ctx.fillStyle = "#ffffff"

    for (let i = 0; i < lines.length; i++) {
      const y = firstLineY + i * lineHeight
      ctx.strokeText(lines[i], centerX, y)
      ctx.fillText(lines[i], centerX, y)
    }
  }

  ctx.restore()
}
