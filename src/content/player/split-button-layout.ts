/**
 * Split-button placement + horizontal visual-gap math for the Bilibili
 * `.bpx-player-control-bottom-right` bar.
 *
 * Camera glyph sits in a 28×22 cam hit-target (20px SVG → 4px inner inset).
 * Chevron glyph sits in a 16×22 hit-target (12px SVG → 2px inner inset).
 * Native volume is a 36×22 box whose full-size <svg> is 36px; the painted
 * speaker path is inset ~10px (fallback 9px = (36-18)/2).
 *
 * Visual gap = sibling trailing occupancy + wrap margin + our inner inset.
 * Target both sides at 14px (inside 10–14, matching Bilibili's 15–16px rhythm).
 */

export const SPLIT_CAM_BTN_WIDTH_PX = 28
export const SPLIT_CAM_ICON_PX = 20
export const SPLIT_CHEV_BTN_WIDTH_PX = 16
export const SPLIT_CHEV_ICON_PX = 12
export const SPLIT_MIN_WIDTH_PX = 44
export const SPLIT_TARGET_VISUAL_GAP_PX = 14
export const SPLIT_MIN_VISUAL_GAP_PX = 10
export const SPLIT_MAX_VISUAL_GAP_PX = 14
export const SPLIT_DEFAULT_VOLUME_INNER_INSET_PX = 9

export const SPLIT_CAM_INNER_INSET_PX = (SPLIT_CAM_BTN_WIDTH_PX - SPLIT_CAM_ICON_PX) / 2
export const SPLIT_CHEV_INNER_INSET_PX = (SPLIT_CHEV_BTN_WIDTH_PX - SPLIT_CHEV_ICON_PX) / 2

const PAINT_SHAPE_SELECTOR = "path, circle, ellipse, rect, polygon, polyline"
const NARROW_CONTENT_SLACK_PX = 0.5

/** Prefer volume, then settings, then quality / first-child fallback at the call site. */
export const SPLIT_INSERT_ANCHOR_SELECTORS = [
  ".bpx-player-ctrl-volume",
  '[aria-label="音量"]',
  ".bpx-player-ctrl-setting",
  ".bpx-player-ctrl-quality",
  '.bpx-player-ctrl-btn[aria-label="清晰度"]'
] as const

type QueryRoot = {
  querySelector: (sel: string) => HTMLElement | null
}

export interface SplitButtonHorizontalMargins {
  marginLeftPx: number
  marginRightPx: number
  leftVisualGapPx: number
  rightVisualGapPx: number
}

/**
 * Walks up from a matched node until it is a direct child of `controlRight`
 * (aria-label may live on an inner SVG/button).
 */
export function resolveSplitButtonInsertAnchor(controlRight: QueryRoot): HTMLElement | null {
  for (const sel of SPLIT_INSERT_ANCHOR_SELECTORS) {
    const found = controlRight.querySelector(sel)
    if (!found) continue
    let el: HTMLElement | null = found
    while (el?.parentElement && el.parentElement !== controlRight) {
      el = el.parentElement
    }
    if (!el) continue
    if (el.parentElement === controlRight || el.parentElement == null) return el
  }
  return null
}

export function computeSplitButtonHorizontalMargins(input: {
  leftSiblingTrailingGapPx: number
  volumeInnerLeftInsetPx: number
}): SplitButtonHorizontalMargins {
  const leftOccupied = Number.isFinite(input.leftSiblingTrailingGapPx)
    ? Math.max(0, input.leftSiblingTrailingGapPx)
    : 0
  const leftExisting = leftOccupied + SPLIT_CAM_INNER_INSET_PX
  const volumeInset = Number.isFinite(input.volumeInnerLeftInsetPx)
    ? Math.max(0, input.volumeInnerLeftInsetPx)
    : SPLIT_DEFAULT_VOLUME_INNER_INSET_PX
  const rightExisting = SPLIT_CHEV_INNER_INSET_PX + volumeInset

  const marginLeftPx = Math.round(
    Math.min(12, Math.max(-6, SPLIT_TARGET_VISUAL_GAP_PX - leftExisting))
  )
  const marginRightPx = Math.round(
    Math.min(12, Math.max(-6, SPLIT_TARGET_VISUAL_GAP_PX - rightExisting))
  )
  return {
    marginLeftPx,
    marginRightPx,
    leftVisualGapPx: leftExisting + marginLeftPx,
    rightVisualGapPx: rightExisting + marginRightPx
  }
}

function isDefsOrMaskDescendant(el: Element): boolean {
  let n: Element | null = el
  while (n) {
    const tag = n.tagName.toLowerCase()
    if (tag === "defs" || tag === "clippath" || tag === "mask") return true
    n = n.parentElement
  }
  return false
}

function isUsablePaintRect(box: DOMRect, content: DOMRect): boolean {
  return (
    content.width > 0 &&
    content.height > 0 &&
    content.width < box.width - NARROW_CONTENT_SLACK_PX
  )
}

function collectPaintedUnion(el: HTMLElement, box: DOMRect): { left: number; right: number } | null {
  let left = Infinity
  let right = -Infinity

  const doc = el.ownerDocument
  if (doc && typeof doc.createTreeWalker === "function" && typeof doc.createRange === "function") {
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      if (node.textContent && node.textContent.trim()) {
        const range = doc.createRange()
        range.selectNodeContents(node)
        const r = range.getBoundingClientRect()
        if (isUsablePaintRect(box, r)) {
          left = Math.min(left, r.left)
          right = Math.max(right, r.right)
        }
      }
      node = walker.nextNode()
    }
  }

  if (typeof el.querySelectorAll === "function") {
    for (const shape of Array.from(el.querySelectorAll(PAINT_SHAPE_SELECTOR))) {
      if (isDefsOrMaskDescendant(shape)) continue
      if (typeof shape.getBoundingClientRect !== "function") continue
      const r = shape.getBoundingClientRect()
      if (!isUsablePaintRect(box, r)) continue
      left = Math.min(left, r.left)
      right = Math.max(right, r.right)
    }
    for (const extra of Array.from(el.querySelectorAll("img, i"))) {
      if (typeof extra.getBoundingClientRect !== "function") continue
      const r = extra.getBoundingClientRect()
      if (!isUsablePaintRect(box, r)) continue
      left = Math.min(left, r.left)
      right = Math.max(right, r.right)
    }
  }

  if (!Number.isFinite(left) || right <= left) return null
  return { left, right }
}

function iconBoxFallbackInset(box: DOMRect | null, fallbackPx: number): number {
  if (box && box.width >= 30 && box.width <= 44) {
    return (box.width - 18) / 2
  }
  return fallbackPx
}

function measureVisualInset(
  el: HTMLElement | null | undefined,
  side: "leading" | "trailing",
  fallbackPx: number
): number {
  if (!el) return fallbackPx
  const hasBox = typeof el.getBoundingClientRect === "function"
  if (!hasBox) return fallbackPx
  const box = el.getBoundingClientRect()
  if (!box || box.width <= 0) return fallbackPx

  const painted = collectPaintedUnion(el, box)
  if (painted) {
    const inset = side === "leading" ? painted.left - box.left : box.right - painted.right
    if (Number.isFinite(inset) && inset >= 0) return inset
  }
  return iconBoxFallbackInset(box, fallbackPx)
}

/** Distance from the host box's left edge to the first painted glyph (text / SVG path / img). */
export function measureLeadingVisualInsetPx(
  el: HTMLElement | null | undefined,
  fallbackPx = SPLIT_DEFAULT_VOLUME_INNER_INSET_PX
): number {
  return measureVisualInset(el, "leading", fallbackPx)
}

/** Distance from the last painted glyph to the host box's right edge. */
export function measureTrailingVisualInsetPx(
  el: HTMLElement | null | undefined,
  fallbackPx = 0
): number {
  return measureVisualInset(el, "trailing", fallbackPx)
}

function visiblePreviousElementSibling(wrap: HTMLElement): HTMLElement | null {
  let prev = wrap.previousElementSibling as HTMLElement | null
  while (prev) {
    if (typeof prev.getBoundingClientRect !== "function") return prev
    if (prev.getBoundingClientRect().width > 0) return prev
    prev = prev.previousElementSibling as HTMLElement | null
  }
  return null
}

export function readSplitButtonSpacingContext(wrap: HTMLElement): {
  leftSiblingTrailingGapPx: number
  volumeInnerLeftInsetPx: number
} {
  const prev = visiblePreviousElementSibling(wrap)
  let leftSiblingTrailingGapPx = 0
  if (prev) {
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const n = Number.parseFloat(window.getComputedStyle(prev).marginRight)
      leftSiblingTrailingGapPx += Number.isFinite(n) ? n : 0
    }
    if (typeof prev.getBoundingClientRect === "function") {
      leftSiblingTrailingGapPx += measureTrailingVisualInsetPx(prev, 0)
    }
  }

  const next = wrap.nextElementSibling as HTMLElement | null
  return {
    leftSiblingTrailingGapPx,
    volumeInnerLeftInsetPx: measureLeadingVisualInsetPx(
      next,
      SPLIT_DEFAULT_VOLUME_INNER_INSET_PX
    )
  }
}

export function applySplitButtonHorizontalMargins(wrap: HTMLElement): SplitButtonHorizontalMargins {
  const margins = computeSplitButtonHorizontalMargins(readSplitButtonSpacingContext(wrap))
  wrap.style.marginLeft = `${margins.marginLeftPx}px`
  wrap.style.marginRight = `${margins.marginRightPx}px`
  return margins
}
