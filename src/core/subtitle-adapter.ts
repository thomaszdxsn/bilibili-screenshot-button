import type { SubtitleRenderStyle } from "../shared/settings"

const BILINGUAL_GROUP_SELECTORS = [
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-major-group .bpx-player-subtitle-panel-text",
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-major-group span",
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-minor-group .bpx-player-subtitle-panel-text",
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-minor-group span"
]

const FALLBACK_SUBTITLE_SELECTORS = [
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-text",
  ".bpx-player-subtitle-panel-text",
  ".bili-subtitle-x-subtitle-panel-text",
  ".bpx-player-subtitle-wrap .bpx-player-subtitle-panel-group span"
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
