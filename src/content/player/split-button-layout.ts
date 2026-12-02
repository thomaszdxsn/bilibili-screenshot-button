/**
 * Split-button placement + horizontal visual-gap math for the Bilibili
 * `.bpx-player-control-bottom-right` bar.
 *
 * Camera glyph sits in a 28×22 cam hit-target (20px SVG → 4px inner inset).
 * Chevron glyph sits in a 16×22 hit-target (12px SVG → 2px inner inset).
 * Native volume is a 36×22 box with ~7px SVG inset.
 *
 * Visual gap = sibling/volume inset that we do not own + wrap margin + our inner inset.
 * Target both sides into 10–14px (12px preferred).
 */

export const SPLIT_CAM_BTN_WIDTH_PX = 28
export const SPLIT_CAM_ICON_PX = 20
export const SPLIT_CHEV_BTN_WIDTH_PX = 16
export const SPLIT_CHEV_ICON_PX = 12
export const SPLIT_MIN_WIDTH_PX = 44
export const SPLIT_TARGET_VISUAL_GAP_PX = 12
export const SPLIT_MIN_VISUAL_GAP_PX = 10
export const SPLIT_MAX_VISUAL_GAP_PX = 14
export const SPLIT_DEFAULT_VOLUME_INNER_INSET_PX = 7

export const SPLIT_CAM_INNER_INSET_PX = (SPLIT_CAM_BTN_WIDTH_PX - SPLIT_CAM_ICON_PX) / 2
export const SPLIT_CHEV_INNER_INSET_PX = (SPLIT_CHEV_BTN_WIDTH_PX - SPLIT_CHEV_ICON_PX) / 2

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
  leftSiblingMarginRightPx: number
  volumeInnerLeftInsetPx: number
}): SplitButtonHorizontalMargins {
  const leftMargin = Number.isFinite(input.leftSiblingMarginRightPx)
    ? Math.max(0, input.leftSiblingMarginRightPx)
    : 0
  const leftExisting = leftMargin + SPLIT_CAM_INNER_INSET_PX
  const volumeInset = Number.isFinite(input.volumeInnerLeftInsetPx)
    ? Math.max(0, input.volumeInnerLeftInsetPx)
    : SPLIT_DEFAULT_VOLUME_INNER_INSET_PX
  const rightExisting = SPLIT_CHEV_INNER_INSET_PX + volumeInset

  // Small negative wrap margin is allowed so a fat native sibling margin (e.g. 10px
  // on 「自动」) still lands the camera-glyph ↔ text visual gap on the 12px target
  // instead of the 14px ceiling.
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

export function measureIconInnerLeftInset(
  el: HTMLElement | null | undefined,
  fallbackPx = SPLIT_DEFAULT_VOLUME_INNER_INSET_PX
): number {
  if (!el) return fallbackPx
  const box =
    typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null
  const inner =
    typeof el.querySelector === "function"
      ? el.querySelector<HTMLElement>("svg, img, i, .bpx-player-ctrl-volume-icon")
      : null
  if (inner && typeof inner.getBoundingClientRect === "function" && box) {
    const inset = inner.getBoundingClientRect().left - box.left
    if (Number.isFinite(inset) && inset >= 0 && inset <= 16) return inset
  }
  const cs =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(el)
      : null
  if (cs) {
    const pad = Number.parseFloat(cs.paddingLeft)
    if (Number.isFinite(pad) && pad > 0 && pad <= 16) return pad
  }
  if (box && box.width >= 30 && box.width <= 44) {
    return (box.width - 22) / 2
  }
  return fallbackPx
}

export function readSplitButtonSpacingContext(wrap: HTMLElement): {
  leftSiblingMarginRightPx: number
  volumeInnerLeftInsetPx: number
} {
  const prev = wrap.previousElementSibling as HTMLElement | null
  let leftSiblingMarginRightPx = 0
  if (prev && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const n = Number.parseFloat(window.getComputedStyle(prev).marginRight)
    leftSiblingMarginRightPx = Number.isFinite(n) ? n : 0
  }

  const next = wrap.nextElementSibling as HTMLElement | null
  return {
    leftSiblingMarginRightPx,
    volumeInnerLeftInsetPx: measureIconInnerLeftInset(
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
