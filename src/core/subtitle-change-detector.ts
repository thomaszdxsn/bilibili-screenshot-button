export const SUBTITLE_SAMPLE_WIDTH = 64
export const SUBTITLE_SAMPLE_HEIGHT = 16
export const SUBTITLE_SAMPLE_COUNT = SUBTITLE_SAMPLE_WIDTH * SUBTITLE_SAMPLE_HEIGHT
export const SUBTITLE_FINE_SAMPLE_WIDTH = SUBTITLE_SAMPLE_WIDTH * 2
export const SUBTITLE_FINE_SAMPLE_HEIGHT = SUBTITLE_SAMPLE_HEIGHT * 2
export const SUBTITLE_FINE_SAMPLE_COUNT =
  SUBTITLE_FINE_SAMPLE_WIDTH * SUBTITLE_FINE_SAMPLE_HEIGHT
export const WEBGPU_STATS_BYTE_LENGTH = 32

const GLYPH_MIN_ACTIVE_CELLS = 30
const GLYPH_SAME_CUE_DICE_PCT = 65
const GLYPH_STEADY_PEND_DICE_PCT = 72
const GLYPH_PEND_MAX_TILE_SWAP = 3
const GLYPH_SWAP_STABILITY_PCT = 72

export interface LumaDiffMetrics {
  /** Mean Absolute Difference across pixels (0..255) */
  mad: number
  /** Mean Squared Error across pixels (0..65025) */
  mse: number
  /** Ratio of pixels whose intensity changed by more than `pixelDeltaThreshold` (0..1) */
  changedRatio: number
}

export interface SubtitleGeometryMetrics {
  edgeEnergy: number
  maxRowEdge: number
  peakBandEdge: number
  bgRowEdge: number
  prominenceRatio: number
  bestBandY: number
  topBorderEdge: number
  bottomBorderEdge: number
  activeStrokeRows: number
  strokeCols: number
  colSpan: number
  totalPosSharp: number
  totalNegSharp: number
  brightRatio: number
  isSubtitleLike: boolean
}

export interface SubtitleChangeDetectorOptions {
  /** Minimum MAD vs last captured frame to treat as a new subtitle line (default 12) */
  changeMadThreshold?: number
  /** Minimum fraction of changed pixels vs last captured frame (default 0.08) */
  changeRatioThreshold?: number
  /** Maximum MAD between consecutive polls while waiting for subtitle to stabilize (default 5.5) */
  settleMadThreshold?: number
  /** Minimum stable duration in ms before auto-capturing (default 300ms) */
  settleDurationMs?: number
  /** Minimum interval in ms between consecutive auto-captures (default 450ms) */
  minCaptureIntervalMs?: number
  /** Minimum horizontal edge energy to consider the region as containing subtitle strokes (default 6) */
  minTextEdgeEnergy?: number
  /** Per-pixel luma delta threshold for changedRatio (default 18) */
  pixelDeltaThreshold?: number
}

/**
 * Converts a single 8-bit RGB triple into an 8-bit Rec.709 luminance sample using exact integer
 * fixed-point rounding (`(2126*R + 7152*G + 722*B + 5000) / 10000`), matching `SUBTITLE_DIFF_WGSL`
 * bit-for-bit across all 16,777,216 RGB combinations (`R6-P2-1`).
 */
export function rgbToRec709LumaByte(r: number, g: number, b: number): number {
  return ((2126 * r + 7152 * g + 722 * b + 5000) / 10000) | 0
}

/**
 * Converts RGBA pixel buffer into an 8-bit grayscale luminance array (Rec.709).
 */
export function rgbaToGrayscaleLuma(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const count = width * height
  const out = new Uint8Array(count)
  for (let i = 0; i < count; i++) {
    const off = i * 4
    out[i] = ((2126 * rgba[off] + 7152 * rgba[off + 1] + 722 * rgba[off + 2] + 5000) / 10000) | 0
  }
  return out
}

/**
 * Downsamples a `(outWidth*2) x (outHeight*2)` 8-bit fine luminance grid to `outWidth x outHeight`
 * using the exact `(l00 + l10 + l01 + l11 + 2) >>> 2` integer box average from `SUBTITLE_DIFF_WGSL`.
 */
export function downsampleFineLuma2xBox(
  fineLuma: Uint8Array,
  outWidth = SUBTITLE_SAMPLE_WIDTH,
  outHeight = SUBTITLE_SAMPLE_HEIGHT,
  srcRowOffset = 0
): Uint8Array {
  const srcStride = outWidth * 2
  const out = new Uint8Array(outWidth * outHeight)
  for (let gy = 0; gy < outHeight; gy++) {
    const r0 = (srcRowOffset + gy * 2) * srcStride
    const r1 = r0 + srcStride
    for (let gx = 0; gx < outWidth; gx++) {
      const sx0 = gx * 2
      out[gy * outWidth + gx] =
        (fineLuma[r0 + sx0] + fineLuma[r0 + sx0 + 1] + fineLuma[r1 + sx0] + fineLuma[r1 + sx0 + 1] + 2) >>> 2
    }
  }
  return out
}

/**
 * Downsamples a 2x-oversampled `(outWidth*2) x (outHeight*2)` RGBA buffer using the exact same
 * per-texel Rec.709 integer rounding followed by `(l00 + l10 + l01 + l11 + 2) >>> 2` 4-tap box
 * quantization as `SUBTITLE_DIFF_WGSL` Stage 1 + Stage 2 (`R6-P2-1`).
 */
export function rgba2xBoxToGrayscaleLuma(
  rgba2x: Uint8ClampedArray | Uint8Array,
  outWidth: number,
  outHeight: number,
  srcRowOffset = 0
): Uint8Array {
  const srcStride = outWidth * 2
  const out = new Uint8Array(outWidth * outHeight)
  for (let gy = 0; gy < outHeight; gy++) {
    const sy0 = srcRowOffset + gy * 2
    const sy1 = sy0 + 1
    for (let gx = 0; gx < outWidth; gx++) {
      const sx0 = gx * 2
      const sx1 = sx0 + 1
      const o00 = (sy0 * srcStride + sx0) * 4
      const o10 = (sy0 * srcStride + sx1) * 4
      const o01 = (sy1 * srcStride + sx0) * 4
      const o11 = (sy1 * srcStride + sx1) * 4
      const l00 = ((2126 * rgba2x[o00] + 7152 * rgba2x[o00 + 1] + 722 * rgba2x[o00 + 2] + 5000) / 10000) | 0
      const l10 = ((2126 * rgba2x[o10] + 7152 * rgba2x[o10 + 1] + 722 * rgba2x[o10 + 2] + 5000) / 10000) | 0
      const l01 = ((2126 * rgba2x[o01] + 7152 * rgba2x[o01 + 1] + 722 * rgba2x[o01 + 2] + 5000) / 10000) | 0
      const l11 = ((2126 * rgba2x[o11] + 7152 * rgba2x[o11 + 1] + 722 * rgba2x[o11 + 2] + 5000) / 10000) | 0
      out[gy * outWidth + gx] = (l00 + l10 + l01 + l11 + 2) >>> 2
    }
  }
  return out
}

/**
 * Gathers a `128x32` fine luma grid and `64x16` box-averaged luma grid from an unscaled `sw x sh`
 * RGBA strip at the exact integer point coordinates used by `samplePointLuma128` in `SUBTITLE_DIFF_WGSL`.
 */
export function sampleRgbaStripToFineAndCoarseLuma(
  rgbaStrip: Uint8ClampedArray | Uint8Array,
  sw: number,
  sh: number
): { fineLuma: Uint8Array; subtitleLuma: Uint8Array } {
  const safeW = Math.max(1, sw | 0)
  const safeH = Math.max(1, sh | 0)
  const halfW = safeW >>> 1
  const halfH = safeH >>> 1
  const fineLuma = new Uint8Array(SUBTITLE_FINE_SAMPLE_COUNT)
  for (let gy = 0; gy < SUBTITLE_FINE_SAMPLE_HEIGHT; gy++) {
    const ly = Math.min(safeH - 1, (gy * safeH + halfH) >>> 5)
    const rowBase = ly * safeW
    const outRow = gy * SUBTITLE_FINE_SAMPLE_WIDTH
    for (let gx = 0; gx < SUBTITLE_FINE_SAMPLE_WIDTH; gx++) {
      const lx = Math.min(safeW - 1, (gx * safeW + halfW) >>> 7)
      const off = (rowBase + lx) * 4
      fineLuma[outRow + gx] =
        ((2126 * rgbaStrip[off] + 7152 * rgbaStrip[off + 1] + 722 * rgbaStrip[off + 2] + 5000) / 10000) | 0
    }
  }
  return {
    fineLuma,
    subtitleLuma: downsampleFineLuma2xBox(fineLuma)
  }
}

/**
 * Computes MAD, MSE, and changed-pixel ratio between two equal-sized grayscale buffers.
 */
export function computeLumaDiff(
  a: Uint8Array,
  b: Uint8Array,
  pixelDeltaThreshold = 18
): LumaDiffMetrics {
  const len = Math.min(a.length, b.length)
  if (len === 0) return { mad: 0, mse: 0, changedRatio: 0 }

  let absSum = 0
  let sqSum = 0
  let changed = 0

  for (let i = 0; i < len; i++) {
    const d = Math.abs(a[i] - b[i])
    absSum += d
    sqSum += d * d
    if (d >= pixelDeltaThreshold) changed++
  }

  return {
    mad: absSum / len,
    mse: sqSum / len,
    changedRatio: changed / len
  }
}

/**
 * Measures average local horizontal contrast energy to distinguish text strokes from
 * blank black bars or flat solid backgrounds without running OCR.
 */
export function computeHorizontalEdgeEnergy(
  luma: Uint8Array,
  width = SUBTITLE_SAMPLE_WIDTH,
  height = SUBTITLE_SAMPLE_HEIGHT
): number {
  if (width < 2 || height < 1 || luma.length < width * height) return 0
  let edgeSum = 0
  let count = 0
  for (let y = 0; y < height; y++) {
    const rowStart = y * width
    for (let x = 1; x < width; x++) {
      edgeSum += Math.abs(luma[rowStart + x] - luma[rowStart + x - 1])
      count++
    }
  }
  return count > 0 ? edgeSum / count : 0
}

/**
 * Builds a high-pass signed horizontal stroke map (`0..255`, neutral = `128`) on a `width x height`
 * luminance grid:
 * - Suppresses smooth background gradients / camera pans / lighting shifts (`|d| < 16` -> `128`)
 * - Preserves sharp glyph outline-to-core stroke transitions (`128 + clamp(d, -120, 120)`),
 *   which remain spatially pinned while background motion occurs behind burned-in subtitles.
 */
export function buildSubtitleStrokeMap(
  luma: Uint8Array,
  width = SUBTITLE_SAMPLE_WIDTH,
  height = SUBTITLE_SAMPLE_HEIGHT
): Uint8Array {
  const total = width * height
  const out = new Uint8Array(total)
  if (width < 2 || height < 1 || luma.length < total) {
    out.fill(128)
    return out
  }
  for (let y = 0; y < height; y++) {
    const rs = y * width
    out[rs] = 128
    for (let x = 1; x < width; x++) {
      const d = luma[rs + x] - luma[rs + x - 1]
      const ad = d < 0 ? -d : d
      if (ad < 16) {
        out[rs + x] = 128
      } else {
        const clamped = d < -120 ? -120 : d > 120 ? 120 : d
        out[rs + x] = 128 + clamped
      }
    }
  }
  return out
}

function computeSubtitleBandStrokeDiff(
  strokeA: Uint8Array,
  strokeB: Uint8Array,
  bestBandY: number,
  width = SUBTITLE_SAMPLE_WIDTH,
  height = SUBTITLE_SAMPLE_HEIGHT,
  pixelDeltaThreshold = 18
): LumaDiffMetrics {
  if (width < 16 || height < 8) {
    return computeLumaDiff(strokeA, strokeB, pixelDeltaThreshold)
  }
  const y0 = Math.max(0, bestBandY)
  const y1 = Math.min(height - 1, bestBandY + 3)
  const xMargin = Math.floor(width / 8)
  const x0 = xMargin
  const x1 = Math.max(x0 + 1, width - xMargin)
  let absSum = 0
  let sqSum = 0
  let changed = 0
  let count = 0
  for (let y = y0; y <= y1; y++) {
    const rs = y * width
    for (let x = x0; x < x1; x++) {
      const d = Math.abs(strokeA[rs + x] - strokeB[rs + x])
      absSum += d
      sqSum += d * d
      if (d >= pixelDeltaThreshold) changed++
      count++
    }
  }
  if (count === 0) return { mad: 0, mse: 0, changedRatio: 0 }
  return {
    mad: absSum / count,
    mse: sqSum / count,
    changedRatio: changed / count
  }
}

/**
 * Evaluates subtitle-specific stroke & horizontal row-band prominence metrics on a `64x16`
 * luminance grid (calibrated on real Bilibili Chinese/Japanese hard-subtitle streams & mirrored in WGSL):
 * - Locates the peak 3-row horizontal text band `[bestBandY .. bestBandY+2]` and measures its
 *   prominence (`prominenceRatio = peakBandEdge / max(2.5, bgRowEdge)`) against non-band rows,
 *   cleanly separating concentrated horizontal text lines from textured cutting boards, hands,
 *   pot lids, bookshelves, and full-frame scene motion (`R2-P1-3`).
 * - Requires balanced positive/negative sharp glyph stroke transitions (`|d| >= 18`) distributed
 *   across `>= 6` columns and `>= 9` column span (rejecting isolated corner icons/snowflakes).
 */
export function analyzeSubtitleStripGeometry(
  luma: Uint8Array,
  width = SUBTITLE_SAMPLE_WIDTH,
  height = SUBTITLE_SAMPLE_HEIGHT
): SubtitleGeometryMetrics {
  const totalPixels = width * height
  if (width < 16 || height < 8 || luma.length < totalPixels) {
    const e = computeHorizontalEdgeEnergy(luma, width, height)
    return {
      edgeEnergy: e,
      maxRowEdge: e,
      peakBandEdge: e,
      bgRowEdge: 0,
      prominenceRatio: e > 0 ? 4 : 0,
      bestBandY: 0,
      topBorderEdge: 0,
      bottomBorderEdge: 0,
      activeStrokeRows: e > 0 ? 1 : 0,
      strokeCols: e > 0 ? 8 : 0,
      colSpan: e > 0 ? 12 : 0,
      totalPosSharp: e > 0 ? 8 : 0,
      totalNegSharp: e > 0 ? 8 : 0,
      brightRatio: 0,
      isSubtitleLike: true
    }
  }

  let totalEdgeSum = 0
  let maxRowEdge = 0
  let brightCount = 0
  const rowEdges = new Float32Array(height)
  const rowPosArr = new Uint16Array(height)
  const rowNegArr = new Uint16Array(height)

  for (let y = 0; y < height; y++) {
    const rowStart = y * width
    let rowAbs = 0
    let rPos = 0
    let rNeg = 0
    if (luma[rowStart] >= 200) brightCount++
    for (let x = 1; x < width; x++) {
      const cur = luma[rowStart + x]
      if (cur >= 200) brightCount++
      const d = cur - luma[rowStart + x - 1]
      const ad = d < 0 ? -d : d
      rowAbs += ad
      if (d >= 18) rPos++
      else if (d <= -18) rNeg++
    }
    totalEdgeSum += rowAbs
    const re = rowAbs / (width - 1)
    rowEdges[y] = re
    rowPosArr[y] = rPos
    rowNegArr[y] = rNeg
    if (re > maxRowEdge) maxRowEdge = re
  }

  let bestBandY = 0
  let bestBandSum = -1
  for (let y = 0; y <= height - 3; y++) {
    const s = rowEdges[y] + rowEdges[y + 1] + rowEdges[y + 2]
    if (s > bestBandSum) {
      bestBandSum = s
      bestBandY = y
    }
  }
  const peakBandEdge = bestBandSum / 3

  let bgSum = 0
  let bgRows = 0
  for (let y = 0; y < height; y++) {
    if (y < bestBandY - 2 || y > bestBandY + 4) {
      bgSum += rowEdges[y]
      bgRows++
    }
  }
  const bgRowEdge = bgRows > 0 ? bgSum / bgRows : 0

  let activeStrokeRows = 0
  const promRowFloor = Math.max(8.0, bgRowEdge * 1.35)
  for (let y = 0; y < height; y++) {
    if (rowEdges[y] >= promRowFloor && rowPosArr[y] >= 2 && rowNegArr[y] >= 2) {
      activeStrokeRows++
    }
  }

  const y0 = Math.max(0, bestBandY - 1)
  const y1 = Math.min(height - 1, bestBandY + 3)
  let totalPosSharp = 0
  let totalNegSharp = 0
  let strokeCols = 0
  let firstCol = -1
  let lastCol = -1
  for (let x = 1; x < width; x++) {
    let colHasSharp = false
    for (let y = y0; y <= y1; y++) {
      const d = luma[y * width + x] - luma[y * width + x - 1]
      if (d >= 18) {
        totalPosSharp++
        colHasSharp = true
      } else if (d <= -18) {
        totalNegSharp++
        colHasSharp = true
      }
    }
    if (colHasSharp) {
      strokeCols++
      if (firstCol === -1) firstCol = x
      lastCol = x
    }
  }

  const colSpan = firstCol >= 0 ? lastCol - firstCol + 1 : 0
  const edgeEnergy = totalEdgeSum / ((width - 1) * height)
  const topBorderEdge = Math.min(rowEdges[0], rowEdges[1])
  const bottomBorderEdge = Math.min(rowEdges[height - 2], rowEdges[height - 1])
  const minBorderEdge = Math.min(topBorderEdge, bottomBorderEdge)
  const brightRatio = brightCount / totalPixels
  const minSharp = Math.min(totalPosSharp, totalNegSharp)
  const maxSharp = Math.max(totalPosSharp, totalNegSharp)
  const prominenceRatio = peakBandEdge / Math.max(2.5, bgRowEdge)
  const prominenceDelta = maxRowEdge - bgRowEdge

  const isSubtitleLike =
    maxRowEdge >= 11.5 &&
    prominenceDelta >= 6.5 &&
    prominenceRatio >= 1.8 &&
    minBorderEdge <= maxRowEdge * 0.48 &&
    topBorderEdge <= maxRowEdge * 0.68 &&
    totalPosSharp >= 6 &&
    totalNegSharp >= 6 &&
    minSharp >= maxSharp * 0.4 &&
    strokeCols >= 6 &&
    colSpan >= 9 &&
    brightRatio <= 0.65

  return {
    edgeEnergy,
    maxRowEdge,
    peakBandEdge,
    bgRowEdge,
    prominenceRatio,
    bestBandY,
    topBorderEdge,
    bottomBorderEdge,
    activeStrokeRows,
    strokeCols,
    colSpan,
    totalPosSharp,
    totalNegSharp,
    brightRatio,
    isSubtitleLike
  }
}

export type AutoCaptureDecision = "capture" | "pending" | "idle"

export interface SubtitleStripBounds {
  sx: number
  sy: number
  sw: number
  sh: number
}

export function computeSubtitleStripBounds(
  sourceWidth: number,
  sourceHeight: number
): SubtitleStripBounds | null {
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight)) return null
  const w = Math.floor(sourceWidth)
  const h = Math.floor(sourceHeight)
  if (w <= 0 || h <= 0) return null

  const sx = Math.min(w - 1, Math.max(0, Math.round(w * 0.1)))
  const sw = Math.max(1, Math.min(w - sx, Math.round(w * 0.8)))
  const sy = Math.min(h - 1, Math.max(0, Math.round(h * 0.78)))
  const sh = Math.max(1, Math.min(h - sy, Math.round(h * 0.2)))
  return { sx, sy, sw, sh }
}

export interface SampledVideoBands {
  subtitleLuma: Uint8Array
  upperLuma: Uint8Array | null
  fineLuma?: Uint8Array | null
}

/**
 * Extracts a ternary foreground glyph + dark-outline mask (`128x32` default) to separate
 * spatially pinned burned-in CJK characters from moving background textures behind them (`R3-P2-5`):
 * - `1`: bright glyph stroke core (`luma >= 185` paired with local dark outline `minL <= 95`, `luma - minL >= 95`)
 * - `2`: dark glyph outline (`luma <= 80` paired with local bright glyph core `maxL >= 185`, `maxL - luma >= 105`)
 * - `0`: background (smooth highlights, fruit flesh, wood grain, hands, game terrain)
 */
export function buildSubtitleGlyphMask(
  luma: Uint8Array,
  width = SUBTITLE_FINE_SAMPLE_WIDTH,
  height = SUBTITLE_FINE_SAMPLE_HEIGHT
): Uint8Array {
  const total = Math.max(0, width * height)
  const out = new Uint8Array(total)
  if (width < 16 || height < 8 || luma.length < total) {
    return out
  }
  const dxMax = width >= 96 ? 2 : 1
  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * width
    for (let x = dxMax; x < width - dxMax; x++) {
      const l = luma[rowOff + x]
      if (l > 80 && l < 185) continue
      let minL = 255
      let maxL = 0
      for (let dy = -1; dy <= 1; dy++) {
        const rs = (y + dy) * width
        for (let dx = -dxMax; dx <= dxMax; dx++) {
          const v = luma[rs + x + dx]
          if (v < minL) minL = v
          if (v > maxL) maxL = v
        }
      }
      if (l >= 185 && minL <= 95 && l - minL >= 95) {
        out[rowOff + x] = 1
      } else if (l <= 80 && maxL >= 185 && maxL - l >= 105) {
        out[rowOff + x] = 2
      }
    }
  }
  return out
}

export interface GlyphMaskSimilarity {
  dice: number
  activeA: number
  activeB: number
  matched: number
  maxTileSwap12: number
  maxTileCoreXor: number
  mutatedTileCount: number
  totalSwap12: number
}

/**
 * Evaluates whether a single 8px-wide horizontal subtitle tile exhibits a genuine foreground
 * character mutation (`R4-P2-1` & `R5-P2-1`), mirrored identically in `SUBTITLE_DIFF_WGSL`:
 * - `swap12 >= 4`, or `swap12 >= 3` with `>= 11.1%` core turnover (`9 * coreXor >= coreA + coreB`):
 *   strong direct core-to-outline (`1 <-> 2`) reversal;
 * - `swap12 >= 2` inside an outlined character tile (`outlineSum >= 10`) with `> 12.5%` core turnover
 *   (`8 * coreXor > coreA + coreB`, recovers small-font `12px LEVEL 10 -> LEVEL 18` & thin CJK strokes
 *   while rejecting `<= 12.5%` boundary jitter over moving fruit);
 * - `swap12 >= 1 && coreA >= 1 && coreB >= 1 && coreXor >= 3` inside an outlined character tile
 *   (`outlineSum >= 12`) with `>= 30%` normalized core turnover (`10 * coreXor >= 3 * (coreA + coreB)`,
 *   e.g. `12px Track 3 -> Track 8`, `14px 三 -> 五`);
 * - `coreXor >= 18` inside an outlined character tile (`outlineSum >= 10`) with `>= 60%` normalized core
 *   turnover (`5 * coreXor >= 3 * (coreA + coreB)`, e.g. `18px 三 -> 五` vertical stems appearing across
 *   open stroke counters without triggering on background specular glare entering an empty tile).
 */
export function isTileGlyphMutated(
  swap12: number,
  coreXor: number,
  coreA: number,
  coreB: number,
  outlineA: number,
  outlineB?: number
): boolean {
  const oA = outlineB === undefined ? outlineA >>> 1 : outlineA
  const oB = outlineB === undefined ? outlineA - oA : outlineB
  const coreSum = coreA + coreB
  const outlineSum = oA + oB
  if (swap12 >= 6 && outlineSum >= 16 && 2 * coreXor >= coreSum) return true
  if (swap12 >= 4 && oA >= 6 && oB >= 6 && outlineSum >= 14) return true
  if (swap12 >= 2 && oA >= 6 && oB >= 6 && outlineSum >= 14 && 9 * coreXor >= coreSum) return true
  const hasBidirStrokeExchange =
    coreXor + coreA >= coreB + 4 && coreXor + coreB >= coreA + 4
  const hasOutlinedLoopAddition =
    (coreA >= coreB + 4 && oA >= oB + 3) || (coreB >= coreA + 4 && oB >= oA + 3)
  if (
    swap12 >= 1 &&
    coreA >= 2 &&
    coreB >= 2 &&
    coreXor >= 3 &&
    oA >= 14 &&
    oB >= 14 &&
    outlineSum >= 30 &&
    10 * coreXor >= 3 * coreSum &&
    (coreSum <= 12 || hasBidirStrokeExchange || hasOutlinedLoopAddition)
  ) {
    return true
  }
  if (coreXor >= 18 && outlineSum >= 10 && 4 * coreXor >= 3 * coreSum) return true
  return false
}

function resolveFineBandRows(
  height: number,
  yPad: number,
  bestBandY?: number
): { y0: number; y1: number } {
  if (typeof bestBandY !== "number" || !Number.isFinite(bestBandY)) {
    return { y0: yPad, y1: height - yPad }
  }
  const scaleY = height / 32
  const y0 = Math.max(yPad, Math.floor(bestBandY * 2 * scaleY))
  const y1 = Math.min(height - yPad, Math.ceil(((bestBandY + 3) * 2 + 2) * scaleY))
  return y1 > y0 ? { y0, y1 } : { y0: yPad, y1: height - yPad }
}

/**
 * Computes exact ternary Sørensen–Dice overlap (`1` vs `1` and `2` vs `2`) plus 16-tile local
 * foreground core-to-outline (`1 <-> 2`) mutation counts inside the subtitle band (`R3-P2-5` & `R4-P2-1`),
 * matching `SUBTITLE_DIFF_WGSL`.
 */
export function computeGlyphMaskDice(
  maskA: Uint8Array,
  maskB: Uint8Array,
  width = SUBTITLE_FINE_SAMPLE_WIDTH,
  height = SUBTITLE_FINE_SAMPLE_HEIGHT,
  bestBandY?: number
): GlyphMaskSimilarity {
  const total = width * height
  if (width < 16 || height < 8 || maskA.length < total || maskB.length < total) {
    return {
      dice: 0,
      activeA: 0,
      activeB: 0,
      matched: 0,
      maxTileSwap12: 0,
      maxTileCoreXor: 0,
      mutatedTileCount: 0,
      totalSwap12: 0
    }
  }
  const xPad = Math.max(1, Math.floor((width * 12) / 128))
  const yPad = Math.max(1, Math.floor((height * 4) / 32))
  const { y0, y1 } = resolveFineBandRows(height, yPad, bestBandY)
  const tileSwaps = new Uint16Array(16)
  const tileCoreXor = new Uint16Array(16)
  const tileCoreA = new Uint16Array(16)
  const tileCoreB = new Uint16Array(16)
  const tileOutlineA = new Uint16Array(16)
  const tileOutlineB = new Uint16Array(16)
  let activeA = 0
  let activeB = 0
  let matched = 0
  let totalSwap12 = 0
  for (let y = y0; y < y1; y++) {
    const rs = y * width
    for (let x = xPad; x < width - xPad; x++) {
      const a = maskA[rs + x]
      const b = maskB[rs + x]
      const t = Math.min(15, Math.floor((x * 16) / width))
      if (a !== 0) activeA++
      if (b !== 0) activeB++
      if (a !== 0 && a === b) matched++
      if (a === 1) tileCoreA[t]++
      if (b === 1) tileCoreB[t]++
      if (a === 2) tileOutlineA[t]++
      if (b === 2) tileOutlineB[t]++
      if ((a === 1) !== (b === 1)) {
        tileCoreXor[t]++
      }
      if ((a === 1 && b === 2) || (a === 2 && b === 1)) {
        tileSwaps[t]++
        totalSwap12++
      }
    }
  }
  let maxTileSwap12 = 0
  let maxTileCoreXor = 0
  let mutatedTileCount = 0
  for (let t = 0; t < 16; t++) {
    if (tileSwaps[t] > maxTileSwap12) maxTileSwap12 = tileSwaps[t]
    if (tileCoreXor[t] > maxTileCoreXor) maxTileCoreXor = tileCoreXor[t]
    if (
      isTileGlyphMutated(
        tileSwaps[t],
        tileCoreXor[t],
        tileCoreA[t],
        tileCoreB[t],
        tileOutlineA[t],
        tileOutlineB[t]
      )
    ) {
      mutatedTileCount++
    }
  }
  const denom = activeA + activeB
  return {
    dice: denom > 0 ? (2 * matched) / denom : 0,
    activeA,
    activeB,
    matched,
    maxTileSwap12,
    maxTileCoreXor,
    mutatedTileCount,
    totalSwap12
  }
}

export function computeGlyphSwapTemporalCounts(
  curMask: Uint8Array,
  lastMask: Uint8Array,
  pendMask: Uint8Array,
  width: number,
  height: number,
  bestBandY: number
): { agree: number; total: number } {
  const xPad = Math.max(1, Math.floor((width * 12) / 128))
  const yPad = Math.max(1, Math.floor((height * 4) / 32))
  const { y0, y1 } = resolveFineBandRows(height, yPad, bestBandY)
  const tileSwaps = new Uint16Array(16)
  const tilePendSwaps = new Uint16Array(16)
  const tileSwapAgree = new Uint16Array(16)
  const tileCoreXor = new Uint16Array(16)
  const tileMutPend = new Uint16Array(16)
  const tileMutAgree = new Uint16Array(16)
  const tileCoreA = new Uint16Array(16)
  const tileCoreB = new Uint16Array(16)
  const tileOutlineA = new Uint16Array(16)
  const tileOutlineB = new Uint16Array(16)
  for (let y = y0; y < y1; y++) {
    const rs = y * width
    for (let x = xPad; x < width - xPad; x++) {
      const t = Math.min(15, Math.floor((x * 16) / width))
      const c = curMask[rs + x]
      const l = lastMask[rs + x]
      const p = pendMask[rs + x]
      if (c === 1) tileCoreA[t]++
      if (l === 1) tileCoreB[t]++
      if (c === 2) tileOutlineA[t]++
      if (l === 2) tileOutlineB[t]++
      const cSwap = (c === 1 && l === 2) || (c === 2 && l === 1)
      const pSwap = (p === 1 && l === 2) || (p === 2 && l === 1)
      if (cSwap) tileSwaps[t]++
      if (pSwap) tilePendSwaps[t]++
      if (cSwap && pSwap) tileSwapAgree[t]++
      const cMut = (c === 1) !== (l === 1)
      const pMut = (p === 1) !== (l === 1)
      if (cMut) tileCoreXor[t]++
      if (pMut) tileMutPend[t]++
      if (cMut && pMut) tileMutAgree[t]++
    }
  }
  let mutTilesLast = 0
  let swCurMut = 0
  let swPendMut = 0
  let swAgreeMut = 0
  let mutCurMutated = 0
  let mutPendMutated = 0
  let mutAgreeMutated = 0
  let swCurAll = 0
  let swPendAll = 0
  let swAgreeAll = 0
  let mutCurAll = 0
  let mutPendAll = 0
  let mutAgreeAll = 0
  for (let t = 0; t < 16; t++) {
    swCurAll += tileSwaps[t]
    swPendAll += tilePendSwaps[t]
    swAgreeAll += tileSwapAgree[t]
    mutCurAll += tileCoreXor[t]
    mutPendAll += tileMutPend[t]
    mutAgreeAll += tileMutAgree[t]
    if (
      isTileGlyphMutated(
        tileSwaps[t],
        tileCoreXor[t],
        tileCoreA[t],
        tileCoreB[t],
        tileOutlineA[t],
        tileOutlineB[t]
      )
    ) {
      mutTilesLast++
      swCurMut += tileSwaps[t]
      swPendMut += tilePendSwaps[t]
      swAgreeMut += tileSwapAgree[t]
      mutCurMutated += tileCoreXor[t]
      mutPendMutated += tileMutPend[t]
      mutAgreeMutated += tileMutAgree[t]
    }
  }
  const swDenom = mutTilesLast > 0 ? swCurMut + swPendMut : swCurAll + swPendAll
  const swAgree = mutTilesLast > 0 ? swAgreeMut : swAgreeAll
  if (swDenom > 0) return { agree: swAgree, total: swDenom }
  const muDenom = mutTilesLast > 0 ? mutCurMutated + mutPendMutated : mutCurAll + mutPendAll
  const muAgree = mutTilesLast > 0 ? mutAgreeMutated : mutAgreeAll
  return { agree: muAgree, total: muDenom }
}

/**
 * Exact float-free integer cross-multiplication (`100 * 2 * agree >= 72 * total`) matching
 * `SUBTITLE_DIFF_WGSL` bit-for-bit at rational boundaries such as `agree=27, total=75` (`R7-N1`).
 */
export function isGlyphTemporalStableCounts(agree: number, total: number): boolean {
  return total > 0 && 100 * 2 * agree >= GLYPH_SWAP_STABILITY_PCT * total
}

export function computeGlyphSwapTemporalStability(
  curMask: Uint8Array,
  lastMask: Uint8Array,
  pendMask: Uint8Array,
  width: number,
  height: number,
  bestBandY: number
): number {
  const { agree, total } = computeGlyphSwapTemporalCounts(
    curMask,
    lastMask,
    pendMask,
    width,
    height,
    bestBandY
  )
  return total > 0 ? (2 * agree) / total : 0
}

// Calibrated scale factors mapping raw 4-row center-band stroke MAD (`13.8` change / `7.8` settle) to option defaults (`12.0` / `5.5`)
const STROKE_MAD_TO_CHANGE_SCALE = 12.0 / 13.8
const STROKE_MAD_TO_SETTLE_SCALE = 5.5 / 7.8

/**
 * Lightweight hard-subtitle change detector & deduplicator:
 * - Evaluates downsampled bottom subtitle strip via peak-band stroke prominence + spatially pinned
 *   high-pass stroke differences (capturing burned-in Chinese/Japanese subtitles over moving hands,
 *   knives, pots, or game cameras while maintaining 0 false triggers on subtitle-less scenes)
 * - Waits for ~300ms stroke stability so fade-in transitions and panning textures are never captured
 */
export class SubtitleChangeDetector {
  private readonly changeMadThreshold: number
  private readonly changeRatioThreshold: number
  private readonly settleMadThreshold: number
  private readonly settleDurationMs: number
  private readonly minCaptureIntervalMs: number
  private readonly minTextEdgeEnergy: number
  private readonly pixelDeltaThreshold: number

  private lastCapturedLuma: Uint8Array | null = null
  private lastCapturedStroke: Uint8Array | null = null
  private lastCapturedUpperLuma: Uint8Array | null = null
  private lastCapturedGlyphMask: Uint8Array | null = null
  private lastCapturedGlyphW = 0
  private lastCapturedGlyphH = 0
  private lastCaptureTimeMs = -Infinity
  private pendingLuma: Uint8Array | null = null
  private pendingStroke: Uint8Array | null = null
  private pendingUpperLuma: Uint8Array | null = null
  private pendingGlyphMask: Uint8Array | null = null
  private pendingGlyphW = 0
  private pendingGlyphH = 0
  private pendingSinceMs = 0

  constructor(options: SubtitleChangeDetectorOptions = {}) {
    this.changeMadThreshold = options.changeMadThreshold ?? 12
    this.changeRatioThreshold = options.changeRatioThreshold ?? 0.08
    this.settleMadThreshold = options.settleMadThreshold ?? 5.5
    this.settleDurationMs = options.settleDurationMs ?? 260
    this.minCaptureIntervalMs = options.minCaptureIntervalMs ?? 450
    this.minTextEdgeEnergy = options.minTextEdgeEnergy ?? 4.5
    this.pixelDeltaThreshold = options.pixelDeltaThreshold ?? 18
  }

  public reset(): void {
    this.lastCapturedLuma = null
    this.lastCapturedStroke = null
    this.lastCapturedUpperLuma = null
    this.lastCapturedGlyphMask = null
    this.lastCapturedGlyphW = 0
    this.lastCapturedGlyphH = 0
    this.lastCaptureTimeMs = -Infinity
    this.clearPending()
  }

  public clearPending(): void {
    this.pendingLuma = null
    this.pendingStroke = null
    this.pendingUpperLuma = null
    this.pendingGlyphMask = null
    this.pendingGlyphW = 0
    this.pendingGlyphH = 0
    this.pendingSinceMs = 0
  }

  private extractFineGlyphMask(
    luma: Uint8Array,
    width: number,
    height: number,
    fineLuma: Uint8Array | null
  ): { mask: Uint8Array; w: number; h: number } | null {
    if (fineLuma && fineLuma.length >= SUBTITLE_FINE_SAMPLE_COUNT) {
      return {
        mask: buildSubtitleGlyphMask(
          fineLuma,
          SUBTITLE_FINE_SAMPLE_WIDTH,
          SUBTITLE_FINE_SAMPLE_HEIGHT
        ),
        w: SUBTITLE_FINE_SAMPLE_WIDTH,
        h: SUBTITLE_FINE_SAMPLE_HEIGHT
      }
    }
    if (width >= 96 && height >= 24 && luma.length >= width * height) {
      return {
        mask: buildSubtitleGlyphMask(luma, width, height),
        w: width,
        h: height
      }
    }
    return null
  }

  public seedCapturedFrame(
    luma: Uint8Array,
    nowMs: number,
    upperLuma: Uint8Array | null = null,
    width = SUBTITLE_SAMPLE_WIDTH,
    height = SUBTITLE_SAMPLE_HEIGHT,
    fineLuma: Uint8Array | null = null
  ): void {
    this.lastCapturedLuma = new Uint8Array(luma)
    this.lastCapturedStroke = buildSubtitleStrokeMap(luma, width, height)
    this.lastCapturedUpperLuma = upperLuma ? new Uint8Array(upperLuma) : null
    const glyphInfo = this.extractFineGlyphMask(luma, width, height, fineLuma)
    this.lastCapturedGlyphMask = glyphInfo ? glyphInfo.mask : null
    this.lastCapturedGlyphW = glyphInfo ? glyphInfo.w : 0
    this.lastCapturedGlyphH = glyphInfo ? glyphInfo.h : 0
    this.lastCaptureTimeMs = nowMs
    this.clearPending()
  }

  public evaluate(
    currentLuma: Uint8Array,
    nowMs: number,
    width = SUBTITLE_SAMPLE_WIDTH,
    height = SUBTITLE_SAMPLE_HEIGHT,
    currentUpperLuma: Uint8Array | null = null,
    fineLuma: Uint8Array | null = null
  ): AutoCaptureDecision {
    const geom = analyzeSubtitleStripGeometry(currentLuma, width, height)
    if (geom.edgeEnergy < this.minTextEdgeEnergy || !geom.isSubtitleLike) {
      this.clearPending()
      return "idle"
    }

    const useSmallFallback = width < 16 || height < 8
    const curStroke = useSmallFallback
      ? currentLuma
      : buildSubtitleStrokeMap(currentLuma, width, height)
    const curGlyphInfo = useSmallFallback
      ? null
      : this.extractFineGlyphMask(currentLuma, width, height, fineLuma)

    let globalDiceHighVsLast = false
    let localGlyphMutatedVsLast = false
    let strongPinnedCharSwap = false

    if (this.lastCapturedLuma && this.lastCapturedStroke) {
      if (
        curGlyphInfo &&
        this.lastCapturedGlyphMask &&
        this.lastCapturedGlyphW === curGlyphInfo.w &&
        this.lastCapturedGlyphH === curGlyphInfo.h
      ) {
        const gs = computeGlyphMaskDice(
          curGlyphInfo.mask,
          this.lastCapturedGlyphMask,
          curGlyphInfo.w,
          curGlyphInfo.h,
          geom.bestBandY
        )
        localGlyphMutatedVsLast = gs.mutatedTileCount > 0
        const gsDenom = gs.activeA + gs.activeB
        globalDiceHighVsLast =
          gs.activeA >= GLYPH_MIN_ACTIVE_CELLS &&
          gs.activeB >= GLYPH_MIN_ACTIVE_CELLS &&
          gsDenom > 0 &&
          100 * 2 * gs.matched >= GLYPH_SAME_CUE_DICE_PCT * gsDenom
        strongPinnedCharSwap = globalDiceHighVsLast && localGlyphMutatedVsLast
        if (globalDiceHighVsLast && !localGlyphMutatedVsLast) {
          this.clearPending()
          return "idle"
        }
      }

      const diffFromLast = useSmallFallback
        ? computeLumaDiff(currentLuma, this.lastCapturedLuma, this.pixelDeltaThreshold)
        : computeSubtitleBandStrokeDiff(
            curStroke,
            this.lastCapturedStroke,
            geom.bestBandY,
            width,
            height,
            this.pixelDeltaThreshold
          )
      const scaledMad = useSmallFallback
        ? diffFromLast.mad
        : diffFromLast.mad * STROKE_MAD_TO_CHANGE_SCALE
      const isDistinct =
        (scaledMad >= this.changeMadThreshold &&
          diffFromLast.changedRatio >= this.changeRatioThreshold) ||
        strongPinnedCharSwap
      if (!isDistinct) {
        this.clearPending()
        return "idle"
      }

      if (currentUpperLuma && this.lastCapturedUpperLuma) {
        const upDiff = computeLumaDiff(
          currentUpperLuma,
          this.lastCapturedUpperLuma,
          this.pixelDeltaThreshold
        )
        if (upDiff.mad >= 35 && geom.prominenceRatio < 2.1 && geom.maxRowEdge < 20) {
          this.clearPending()
          return "idle"
        }
      }
    }

    if (!this.pendingLuma || !this.pendingStroke) {
      this.pendingLuma = new Uint8Array(currentLuma)
      this.pendingStroke = new Uint8Array(curStroke)
      this.pendingUpperLuma = currentUpperLuma ? new Uint8Array(currentUpperLuma) : null
      this.pendingGlyphMask = curGlyphInfo ? curGlyphInfo.mask : null
      this.pendingGlyphW = curGlyphInfo ? curGlyphInfo.w : 0
      this.pendingGlyphH = curGlyphInfo ? curGlyphInfo.h : 0
      this.pendingSinceMs = nowMs
      return "pending"
    }

    const diffFromPending = useSmallFallback
      ? computeLumaDiff(currentLuma, this.pendingLuma, this.pixelDeltaThreshold)
      : computeSubtitleBandStrokeDiff(
          curStroke,
          this.pendingStroke,
          geom.bestBandY,
          width,
          height,
          this.pixelDeltaThreshold
        )
    const scaledPendMad = useSmallFallback
      ? diffFromPending.mad
      : diffFromPending.mad * STROKE_MAD_TO_SETTLE_SCALE
    let steadyGlyphPend = false
    let forceResetPending = false
    if (
      curGlyphInfo &&
      this.pendingGlyphMask &&
      this.pendingGlyphW === curGlyphInfo.w &&
      this.pendingGlyphH === curGlyphInfo.h
    ) {
      const gp = computeGlyphMaskDice(
        curGlyphInfo.mask,
        this.pendingGlyphMask,
        curGlyphInfo.w,
        curGlyphInfo.h,
        geom.bestBandY
      )
      if (gp.maxTileSwap12 >= GLYPH_PEND_MAX_TILE_SWAP || gp.mutatedTileCount > 0) {
        // R4-P2-1 & R5-P2-1: A similar new sentence arriving mid-pending must start its own stability window!
        forceResetPending = true
      } else if (
        globalDiceHighVsLast &&
        localGlyphMutatedVsLast &&
        this.lastCapturedGlyphMask &&
        this.lastCapturedGlyphW === curGlyphInfo.w &&
        this.lastCapturedGlyphH === curGlyphInfo.h
      ) {
        // R4-P2-1, R5-P2-1 & R7-N1: Require local glyph mutations vs `last` to remain temporally pinned across pending->cur via exact integer cross-multiplication
        const stabCounts = computeGlyphSwapTemporalCounts(
          curGlyphInfo.mask,
          this.lastCapturedGlyphMask,
          this.pendingGlyphMask,
          curGlyphInfo.w,
          curGlyphInfo.h,
          geom.bestBandY
        )
        if (!isGlyphTemporalStableCounts(stabCounts.agree, stabCounts.total)) {
          forceResetPending = true
        }
      }
      const gpDenom = gp.activeA + gp.activeB
      steadyGlyphPend =
        !forceResetPending &&
        gp.activeA >= GLYPH_MIN_ACTIVE_CELLS &&
        gp.activeB >= GLYPH_MIN_ACTIVE_CELLS &&
        gpDenom > 0 &&
        100 * 2 * gp.matched >= GLYPH_STEADY_PEND_DICE_PCT * gpDenom &&
        gp.maxTileSwap12 < GLYPH_PEND_MAX_TILE_SWAP &&
        gp.mutatedTileCount === 0
    }
    if (forceResetPending || (!steadyGlyphPend && scaledPendMad > this.settleMadThreshold)) {
      this.pendingLuma = new Uint8Array(currentLuma)
      this.pendingStroke = new Uint8Array(curStroke)
      this.pendingUpperLuma = currentUpperLuma ? new Uint8Array(currentUpperLuma) : null
      this.pendingGlyphMask = curGlyphInfo ? curGlyphInfo.mask : null
      this.pendingGlyphW = curGlyphInfo ? curGlyphInfo.w : 0
      this.pendingGlyphH = curGlyphInfo ? curGlyphInfo.h : 0
      this.pendingSinceMs = nowMs
      return "pending"
    }

    if (
      nowMs - this.pendingSinceMs >= this.settleDurationMs &&
      nowMs - this.lastCaptureTimeMs >= this.minCaptureIntervalMs
    ) {
      this.lastCapturedLuma = new Uint8Array(currentLuma)
      this.lastCapturedStroke = new Uint8Array(curStroke)
      this.lastCapturedUpperLuma = currentUpperLuma ? new Uint8Array(currentUpperLuma) : null
      this.lastCapturedGlyphMask = curGlyphInfo ? curGlyphInfo.mask : null
      this.lastCapturedGlyphW = curGlyphInfo ? curGlyphInfo.w : 0
      this.lastCapturedGlyphH = curGlyphInfo ? curGlyphInfo.h : 0
      this.lastCaptureTimeMs = nowMs
      this.clearPending()
      return "capture"
    }

    return "pending"
  }
}

// ---- Minimal Self-Contained WebGPU Interfaces (no @webgpu/types dependency needed) ----

interface MinimalGpuBuffer {
  getMappedRange(offset?: number, size?: number): ArrayBuffer
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>
  unmap(): void
  destroy(): void
}

interface MinimalGpuTexture {
  createView(): unknown
  destroy(): void
}

interface MinimalGpuComputePass {
  setPipeline(pipeline: unknown): void
  setBindGroup(index: number, bindGroup: unknown): void
  dispatchWorkgroups(x: number, y?: number, z?: number): void
  end(): void
}

interface MinimalGpuCommandEncoder {
  beginComputePass(): MinimalGpuComputePass
  copyBufferToBuffer(
    src: MinimalGpuBuffer,
    srcOffset: number,
    dst: MinimalGpuBuffer,
    dstOffset: number,
    size: number
  ): void
  finish(): unknown
}

interface MinimalGpuShaderModule {
  getCompilationInfo?: () => Promise<{ messages: ReadonlyArray<{ type: string }> }>
}

interface MinimalGpuComputePipeline {
  getBindGroupLayout(index: number): unknown
}

interface MinimalGpuDevice {
  readonly lost: Promise<unknown>
  readonly queue: {
    copyExternalImageToTexture(
      source: { source: unknown; origin?: { x: number; y: number } },
      destination: { texture: MinimalGpuTexture },
      copySize: { width: number; height: number }
    ): void
    writeBuffer(buffer: MinimalGpuBuffer, offset: number, data: BufferSource): void
    submit(commandBuffers: readonly unknown[]): void
  }
  createShaderModule(descriptor: { code: string }): MinimalGpuShaderModule
  createComputePipelineAsync(descriptor: {
    layout: "auto"
    compute: { module: MinimalGpuShaderModule; entryPoint: string }
  }): Promise<MinimalGpuComputePipeline>
  createTexture(descriptor: {
    size: [number, number, number]
    format: string
    usage: number
  }): MinimalGpuTexture
  createBuffer(descriptor: { size: number; usage: number }): MinimalGpuBuffer
  createBindGroup(descriptor: {
    layout: unknown
    entries: ReadonlyArray<{ binding: number; resource: unknown }>
  }): unknown
  createCommandEncoder(): MinimalGpuCommandEncoder
  destroy(): void
}

interface MinimalGpuAdapter {
  requestDevice(): Promise<MinimalGpuDevice>
}

interface MinimalGpuNavigator {
  gpu?: {
    requestAdapter(options?: { powerPreference?: string }): Promise<MinimalGpuAdapter | null>
  }
}

// Standard WebGPU bitmask constants (W3C WebGPU spec)
const GPU_BUFFER_USAGE_MAP_READ = 0x0001
const GPU_BUFFER_USAGE_COPY_DST = 0x0008
const GPU_BUFFER_USAGE_COPY_SRC = 0x0004
const GPU_BUFFER_USAGE_UNIFORM = 0x0040
const GPU_BUFFER_USAGE_STORAGE = 0x0080

const GPU_TEXTURE_USAGE_COPY_DST = 0x0002
const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x0004
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x0010

const GPU_MAP_MODE_READ = 0x0001

const SUBTITLE_DIFF_WGSL = /* wgsl */ `
struct Params {
  texWidth: u32,
  texHeight: u32,
  subYOffset: u32,
  subHeight: u32,
  upperHeight: u32,
  pixelDeltaThreshold: f32,
  hasLast: u32,
  hasPending: u32,
};

struct StatsOut {
  edgeEnergy: f32,
  madFromLast: f32,
  changedRatioFromLast: f32,
  madFromPending: f32,
  upperMadFromLast: f32,
  upperMadFromPending: f32,
  nonSubtitlePenalty: f32,
  maxRowEdge: f32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: Params;
@group(0) @binding(2) var<storage, read_write> curPacked: array<u32, 1024>;
@group(0) @binding(3) var<storage, read> lastPacked: array<u32, 1024>;
@group(0) @binding(4) var<storage, read> pendingPacked: array<u32, 1024>;
@group(0) @binding(5) var<storage, read_write> statsOut: StatsOut;

// Exact workgroup SRAM budget: 2*4096B (wgLuma128Packed, sharedPacked64) + 5*1024B (wgAbsLast..wgMatchPend)
// + 7*64B (wgRowEdge, wgRowBright, wgTileLastA, wgTileLastB, wgTilePendA, wgTilePendB, wgTileMutPA)
// + 11*4B (scalar u32/f32) = 13,804 B (< 16,384 B WebGPU minimum limit).
var<workgroup> wgLuma128Packed: array<u32, 1024>;
var<workgroup> sharedPacked64: array<u32, 1024>;
var<workgroup> wgAbsLast: array<f32, 256>;
var<workgroup> wgChgLast: array<f32, 256>;
var<workgroup> wgAbsPend: array<f32, 256>;
var<workgroup> wgBandCnt: array<f32, 256>;
var<workgroup> wgMatchPend: array<f32, 256>;
var<workgroup> wgRowEdge: array<f32, 16>;
var<workgroup> wgRowBright: array<f32, 16>;
var<workgroup> wgTileLastA: array<atomic<u32>, 16>;
var<workgroup> wgTileLastB: array<atomic<u32>, 16>;
var<workgroup> wgTilePendA: array<atomic<u32>, 16>;
var<workgroup> wgTilePendB: array<atomic<u32>, 16>;
var<workgroup> wgTileMutPA: array<atomic<u32>, 16>;
var<workgroup> wgBestBandY: u32;
var<workgroup> wgSameGlyphLast: u32;
var<workgroup> wgStrongLocalLast: u32;
var<workgroup> wgForceResetPend: u32;
var<workgroup> wgSteadyGlyphPend: u32;
var<workgroup> wgLocalSwapPacked: u32;
var<workgroup> wgEdgeEnergy: f32;
var<workgroup> wgMaxRow: f32;
var<workgroup> wgBgRowEdge: f32;
var<workgroup> wgProminence: f32;
var<workgroup> wgPenalty: f32;

fn isTileMutatedWgsl(s12: u32, cx: u32, cA: u32, cB: u32, oA: u32, oB: u32) -> bool {
  let cSum = cA + cB;
  let oSum = oA + oB;
  if (s12 >= 6u && oSum >= 16u && 2u * cx >= cSum) {
    return true;
  }
  if (s12 >= 4u && oA >= 6u && oB >= 6u && oSum >= 14u) {
    return true;
  }
  if (s12 >= 2u && oA >= 6u && oB >= 6u && oSum >= 14u && 9u * cx >= cSum) {
    return true;
  }
  let bidirExchange = (cx + cA >= cB + 4u) && (cx + cB >= cA + 4u);
  let outlinedLoopAdd = (cA >= cB + 4u && oA >= oB + 3u) || (cB >= cA + 4u && oB >= oA + 3u);
  if (
    s12 >= 1u &&
    cA >= 2u &&
    cB >= 2u &&
    cx >= 3u &&
    oA >= 14u &&
    oB >= 14u &&
    oSum >= 30u &&
    10u * cx >= 3u * cSum &&
    (cSum <= 12u || bidirExchange || outlinedLoopAdd)
  ) {
    return true;
  }
  if (cx >= 18u && oSum >= 10u && 4u * cx >= 3u * cSum) {
    return true;
  }
  return false;
}

fn samplePointLuma128(tw: u32, th: u32, gx128: u32, gy128: u32, yBase: u32, bandH: u32) -> u32 {
  let sx = min(tw - 1u, (gx128 * tw + tw / 2u) / 128u);
  let sy = min(th - 1u, yBase + min(bandH - 1u, (gy128 * bandH + bandH / 2u) / 32u));
  let c = textureLoad(srcTex, vec2<i32>(i32(sx), i32(sy)), 0);
  let r = u32(clamp(round(c.r * 255.0), 0.0, 255.0));
  let g = u32(clamp(round(c.g * 255.0), 0.0, 255.0));
  let b = u32(clamp(round(c.b * 255.0), 0.0, 255.0));
  return (2126u * r + 7152u * g + 722u * b + 5000u) / 10000u;
}

fn readLuma128(gx128: u32, gy128: u32) -> u32 {
  let idx128 = gy128 * 128u + gx128;
  return (wgLuma128Packed[idx128 >> 2u] >> ((idx128 & 3u) * 8u)) & 255u;
}

fn classifyGlyph128(gx128: u32, gy128: u32) -> u32 {
  if (gy128 < 1u || gy128 >= 31u || gx128 < 2u || gx128 >= 126u) {
    return 0u;
  }
  let l = readLuma128(gx128, gy128);
  if (l > 80u && l < 185u) {
    return 0u;
  }
  var minL: u32 = 255u;
  var maxL: u32 = 0u;
  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    let ny = u32(i32(gy128) + dy);
    for (var dx: i32 = -2; dx <= 2; dx = dx + 1) {
      let nx = u32(i32(gx128) + dx);
      let v = readLuma128(nx, ny);
      minL = min(minL, v);
      maxL = max(maxL, v);
    }
  }
  if (l >= 185u && minL <= 95u && (l - minL) >= 95u) {
    return 1u;
  }
  if (l <= 80u && maxL >= 185u && (maxL - l) >= 105u) {
    return 2u;
  }
  return 0u;
}

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(local_invocation_index) tid: u32) {
  let tw = max(1u, params.texWidth);
  let th = max(1u, params.texHeight);
  let subH = max(1u, params.subHeight);

  // Stage 1: Sample 128x32 fine luma grid into 4KB packed workgroup SRAM
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let pIdx = tid + k * 256u;
    var packed4: u32 = 0u;
    for (var j: u32 = 0u; j < 4u; j = j + 1u) {
      let idx128 = pIdx * 4u + j;
      let gx128 = idx128 % 128u;
      let gy128 = idx128 / 128u;
      let l = samplePointLuma128(tw, th, gx128, gy128, params.subYOffset, subH);
      packed4 = packed4 | ((l & 255u) << (j * 8u));
    }
    wgLuma128Packed[pIdx] = packed4;
  }
  workgroupBarrier();

  // Stage 2: Downsample 2x2 box luma to 64x16 (bits 0..7) + pack 4x 2-bit 128x32 ternary glyph codes (bits 16..23)
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let idx = tid + k * 256u;
    let gx = idx % 64u;
    let gy = idx / 64u;
    let l00 = readLuma128(gx * 2u, gy * 2u);
    let l10 = readLuma128(gx * 2u + 1u, gy * 2u);
    let l01 = readLuma128(gx * 2u, gy * 2u + 1u);
    let l11 = readLuma128(gx * 2u + 1u, gy * 2u + 1u);
    let subU = (l00 + l10 + l01 + l11 + 2u) >> 2u;
    let g0 = classifyGlyph128(gx * 2u, gy * 2u);
    let g1 = classifyGlyph128(gx * 2u + 1u, gy * 2u);
    let g2 = classifyGlyph128(gx * 2u, gy * 2u + 1u);
    let g3 = classifyGlyph128(gx * 2u + 1u, gy * 2u + 1u);
    let gBits = g0 | (g1 << 2u) | (g2 << 4u) | (g3 << 6u);
    sharedPacked64[idx] = (subU & 255u) | (gBits << 16u);
  }
  workgroupBarrier();

  // Stage 3: Read-only pass on sharedPacked64 to compute signed horizontal strokeVal (bits 8..15) + row edges
  var p0: u32 = 0u;
  var p1: u32 = 0u;
  var p2: u32 = 0u;
  var p3: u32 = 0u;
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let idx = tid + k * 256u;
    let gx = idx % 64u;
    let basePacked = sharedPacked64[idx];
    let subLuma = f32(basePacked & 255u);
    var strokeVal: f32 = 128.0;
    if (gx > 0u) {
      let prevLuma = f32(sharedPacked64[idx - 1u] & 255u);
      let d = subLuma - prevLuma;
      if (abs(d) >= 16.0) {
        strokeVal = 128.0 + clamp(d, -120.0, 120.0);
      }
    }
    let finalPacked = basePacked | ((u32(strokeVal) & 255u) << 8u);
    curPacked[idx] = finalPacked;
    if (k == 0u) {
      p0 = finalPacked;
    } else if (k == 1u) {
      p1 = finalPacked;
    } else if (k == 2u) {
      p2 = finalPacked;
    } else {
      p3 = finalPacked;
    }
  }

  if (tid < 16u) {
    let rowBase = tid * 64u;
    var rAbs: f32 = 0.0;
    var rBright: f32 = 0.0;
    let firstVal = f32(sharedPacked64[rowBase] & 255u);
    if (firstVal >= 200.0) {
      rBright = rBright + 1.0;
    }
    for (var x: u32 = 1u; x < 64u; x = x + 1u) {
      let cur = f32(sharedPacked64[rowBase + x] & 255u);
      let prev = f32(sharedPacked64[rowBase + x - 1u] & 255u);
      if (cur >= 200.0) {
        rBright = rBright + 1.0;
      }
      rAbs = rAbs + abs(cur - prev);
    }
    wgRowEdge[tid] = rAbs / 63.0;
    wgRowBright[tid] = rBright;
  }
  workgroupBarrier();

  if (tid == 0u) {
    var edgeSum: f32 = 0.0;
    var maxRow: f32 = 0.0;
    var totalBright: f32 = 0.0;
    for (var ry: u32 = 0u; ry < 16u; ry = ry + 1u) {
      let re = wgRowEdge[ry];
      edgeSum = edgeSum + re * 63.0;
      totalBright = totalBright + wgRowBright[ry];
      if (re > maxRow) {
        maxRow = re;
      }
    }

    var bestBandY: u32 = 0u;
    var bestBandSum: f32 = -1.0;
    for (var by: u32 = 0u; by <= 13u; by = by + 1u) {
      let s = wgRowEdge[by] + wgRowEdge[by + 1u] + wgRowEdge[by + 2u];
      if (s > bestBandSum) {
        bestBandSum = s;
        bestBandY = by;
      }
    }
    let peakBandEdge = bestBandSum / 3.0;

    var bgSum: f32 = 0.0;
    var bgRows: f32 = 0.0;
    for (var ry2: u32 = 0u; ry2 < 16u; ry2 = ry2 + 1u) {
      let belowBand = bestBandY >= 2u && ry2 < bestBandY - 2u;
      let aboveBand = ry2 > bestBandY + 4u;
      if (belowBand || aboveBand) {
        bgSum = bgSum + wgRowEdge[ry2];
        bgRows = bgRows + 1.0;
      }
    }
    let bgRowEdge = select(0.0, bgSum / bgRows, bgRows > 0.0);

    let y0 = select(0u, bestBandY - 1u, bestBandY >= 1u);
    let y1 = min(15u, bestBandY + 3u);
    var totPos: u32 = 0u;
    var totNeg: u32 = 0u;
    var strokeCols: u32 = 0u;
    var firstCol: i32 = -1;
    var lastCol: i32 = -1;

    for (var cx: u32 = 1u; cx < 64u; cx = cx + 1u) {
      var colHasSharp: bool = false;
      for (var cy: u32 = y0; cy <= y1; cy = cy + 1u) {
        let curSub = f32(sharedPacked64[cy * 64u + cx] & 255u);
        let prevSub = f32(sharedPacked64[cy * 64u + cx - 1u] & 255u);
        let d = curSub - prevSub;
        if (d >= 18.0) {
          totPos = totPos + 1u;
          colHasSharp = true;
        } else if (d <= -18.0) {
          totNeg = totNeg + 1u;
          colHasSharp = true;
        }
      }
      if (colHasSharp) {
        strokeCols = strokeCols + 1u;
        if (firstCol < 0) {
          firstCol = i32(cx);
        }
        lastCol = i32(cx);
      }
    }

    var colSpan: u32 = 0u;
    if (firstCol >= 0 && lastCol >= firstCol) {
      colSpan = u32(lastCol - firstCol + 1);
    }

    let edgeEnergy = edgeSum / 1008.0;
    let topBorder = min(wgRowEdge[0], wgRowEdge[1]);
    let botBorder = min(wgRowEdge[14], wgRowEdge[15]);
    let minBorder = min(topBorder, botBorder);
    let brightRatio = totalBright / 1024.0;
    let minSharp = f32(min(totPos, totNeg));
    let maxSharp = f32(max(totPos, totNeg));
    let prominenceRatio = peakBandEdge / max(2.5, bgRowEdge);
    let prominenceDelta = maxRow - bgRowEdge;

    var penalty: f32 = 0.0;
    if (tw >= 16u && subH >= 8u) {
      let validGeom =
        maxRow >= 11.5 &&
        prominenceDelta >= 6.5 &&
        prominenceRatio >= 1.8 &&
        minBorder <= maxRow * 0.48 &&
        topBorder <= maxRow * 0.68 &&
        totPos >= 6u &&
        totNeg >= 6u &&
        minSharp >= maxSharp * 0.4 &&
        strokeCols >= 6u &&
        colSpan >= 9u &&
        brightRatio <= 0.65;
      if (!validGeom) {
        penalty = 1.0;
      }
    }

    wgBestBandY = bestBandY;
    wgEdgeEnergy = edgeEnergy;
    wgMaxRow = maxRow;
    wgBgRowEdge = bgRowEdge;
    wgProminence = prominenceRatio;
    wgPenalty = penalty;
  }
  workgroupBarrier();

  let smallTex = tw < 16u || subH < 8u;
  let bestY = wgBestBandY;
  let gyFine0 = max(4u, bestY * 2u);
  let gyFine1 = min(28u, (bestY + 3u) * 2u + 2u);

  if (tid < 16u) {
    atomicStore(&wgTileLastA[tid], 0u);
    atomicStore(&wgTileLastB[tid], 0u);
    atomicStore(&wgTilePendA[tid], 0u);
    atomicStore(&wgTilePendB[tid], 0u);
    atomicStore(&wgTileMutPA[tid], 0u);
  }
  workgroupBarrier();

  // Stage 4: Parallel 128x32 ternary glyph Sørensen–Dice + 16-tile normalized local glyph mutation (R3-P2-5, R4-P2-1 & R5-P2-1)
  var gActCur: f32 = 0.0;
  var gActLast: f32 = 0.0;
  var gMatchLast: f32 = 0.0;
  var gActPend: f32 = 0.0;
  var gMatchPend: f32 = 0.0;

  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let idx = tid + k * 256u;
    let gx = idx % 64u;
    let gy = idx / 64u;
    let cp = select(select(p0, p1, k == 1u), select(p2, p3, k == 3u), k >= 2u);
    let lp = select(0u, lastPacked[idx], params.hasLast != 0u);
    let pp = select(0u, pendingPacked[idx], params.hasPending != 0u);
    for (var sIdx: u32 = 0u; sIdx < 4u; sIdx = sIdx + 1u) {
      let gx128 = gx * 2u + (sIdx & 1u);
      let gy128 = gy * 2u + (sIdx >> 1u);
      if (gy128 >= gyFine0 && gy128 < gyFine1 && gx128 >= 12u && gx128 < 116u) {
        let tileIdx = gx128 >> 3u;
        let shift = 16u + sIdx * 2u;
        let cCode = (cp >> shift) & 3u;
        if (cCode != 0u) {
          gActCur = gActCur + 1.0;
        }
        if (params.hasLast != 0u) {
          let lCode = (lp >> shift) & 3u;
          if (lCode != 0u) {
            gActLast = gActLast + 1.0;
            if (cCode == lCode) {
              gMatchLast = gMatchLast + 1.0;
            }
          }
          let cSwap = (cCode == 1u && lCode == 2u) || (cCode == 2u && lCode == 1u);
          let cMut = (cCode == 1u) != (lCode == 1u);
          let incLastA = select(0u, 1u, cSwap) | (select(0u, 1u, cMut) << 16u);
          if (incLastA != 0u) {
            atomicAdd(&wgTileLastA[tileIdx], incLastA);
          }
          let cAInc = select(0u, 1u, cCode == 1u);
          let cBInc = select(0u, 1u, lCode == 1u);
          let oAInc = select(0u, 1u, cCode == 2u);
          let oBInc = select(0u, 1u, lCode == 2u);
          let incLastB = cAInc | (cBInc << 8u) | (oAInc << 16u) | (oBInc << 24u);
          if (incLastB != 0u) {
            atomicAdd(&wgTileLastB[tileIdx], incLastB);
          }
          if (params.hasPending != 0u) {
            let pCode = (pp >> shift) & 3u;
            let ps12 = (pCode == 1u && lCode == 2u) || (pCode == 2u && lCode == 1u);
            let pMut = (pCode == 1u) != (lCode == 1u);
            let incMutPA =
              select(0u, 1u, ps12) |
              (select(0u, 1u, cSwap && ps12) << 8u) |
              (select(0u, 1u, pMut) << 16u) |
              (select(0u, 1u, cMut && pMut) << 24u);
            if (incMutPA != 0u) {
              atomicAdd(&wgTileMutPA[tileIdx], incMutPA);
            }
          }
        }
        if (params.hasPending != 0u) {
          let pCode = (pp >> shift) & 3u;
          if (pCode != 0u) {
            gActPend = gActPend + 1.0;
            if (cCode == pCode) {
              gMatchPend = gMatchPend + 1.0;
            }
          }
          let pSwap = (cCode == 1u && pCode == 2u) || (cCode == 2u && pCode == 1u);
          let pCx = (cCode == 1u) != (pCode == 1u);
          let incPendA = select(0u, 1u, pSwap) | (select(0u, 1u, pCx) << 16u);
          if (incPendA != 0u) {
            atomicAdd(&wgTilePendA[tileIdx], incPendA);
          }
          let pcAInc = select(0u, 1u, cCode == 1u);
          let pcBInc = select(0u, 1u, pCode == 1u);
          let poAInc = select(0u, 1u, cCode == 2u);
          let poBInc = select(0u, 1u, pCode == 2u);
          let incPendB = pcAInc | (pcBInc << 8u) | (poAInc << 16u) | (poBInc << 24u);
          if (incPendB != 0u) {
            atomicAdd(&wgTilePendB[tileIdx], incPendB);
          }
        }
      }
    }
  }

  wgAbsLast[tid] = gActCur;
  wgChgLast[tid] = gActLast;
  wgAbsPend[tid] = gMatchLast;
  wgBandCnt[tid] = gActPend;
  wgMatchPend[tid] = gMatchPend;
  workgroupBarrier();

  var gStride: u32 = 128u;
  loop {
    if (tid < gStride) {
      wgAbsLast[tid] = wgAbsLast[tid] + wgAbsLast[tid + gStride];
      wgChgLast[tid] = wgChgLast[tid] + wgChgLast[tid + gStride];
      wgAbsPend[tid] = wgAbsPend[tid] + wgAbsPend[tid + gStride];
      wgBandCnt[tid] = wgBandCnt[tid] + wgBandCnt[tid + gStride];
      wgMatchPend[tid] = wgMatchPend[tid] + wgMatchPend[tid + gStride];
    }
    workgroupBarrier();
    if (gStride == 1u) {
      break;
    }
    gStride = gStride >> 1u;
  }

  if (tid == 0u) {
    let actCur = wgAbsLast[0];
    let actLast = wgChgLast[0];
    let matchLast = wgAbsPend[0];
    let actPend = wgBandCnt[0];
    let matchPend = wgMatchPend[0];
    var maxTileSwapLast: u32 = 0u;
    var maxTileSwapPend: u32 = 0u;
    var mutTilesLast: u32 = 0u;
    var mutTilesPend: u32 = 0u;
    var swCurMut: u32 = 0u;
    var swPendMut: u32 = 0u;
    var swAgreeMut: u32 = 0u;
    var mutCurMutated: u32 = 0u;
    var mutPendMutated: u32 = 0u;
    var mutAgreeMutated: u32 = 0u;
    var swCurAll: u32 = 0u;
    var swPendAll: u32 = 0u;
    var swAgreeAll: u32 = 0u;
    var mutCurAll: u32 = 0u;
    var mutPendAll: u32 = 0u;
    var mutAgreeAll: u32 = 0u;
    for (var tIdx: u32 = 0u; tIdx < 16u; tIdx = tIdx + 1u) {
      let la = atomicLoad(&wgTileLastA[tIdx]);
      let lb = atomicLoad(&wgTileLastB[tIdx]);
      let mpa = atomicLoad(&wgTileMutPA[tIdx]);
      let s12L = la & 65535u;
      let cxL = la >> 16u;
      let cAL = lb & 255u;
      let cBL = (lb >> 8u) & 255u;
      let oAL = (lb >> 16u) & 255u;
      let oBL = (lb >> 24u) & 255u;
      let ps12L = mpa & 255u;
      let saL = (mpa >> 8u) & 255u;
      let mpL = (mpa >> 16u) & 255u;
      let maL = (mpa >> 24u) & 255u;
      swCurAll = swCurAll + s12L;
      swPendAll = swPendAll + ps12L;
      swAgreeAll = swAgreeAll + saL;
      mutCurAll = mutCurAll + cxL;
      mutPendAll = mutPendAll + mpL;
      mutAgreeAll = mutAgreeAll + maL;
      maxTileSwapLast = max(maxTileSwapLast, s12L);
      let isCurTileMut = params.hasLast != 0u && isTileMutatedWgsl(s12L, cxL, cAL, cBL, oAL, oBL);
      if (isCurTileMut) {
        mutTilesLast = mutTilesLast + 1u;
        swCurMut = swCurMut + s12L;
        swPendMut = swPendMut + ps12L;
        swAgreeMut = swAgreeMut + saL;
        mutCurMutated = mutCurMutated + cxL;
        mutPendMutated = mutPendMutated + mpL;
        mutAgreeMutated = mutAgreeMutated + maL;
      }

      let pa = atomicLoad(&wgTilePendA[tIdx]);
      let pb = atomicLoad(&wgTilePendB[tIdx]);
      let s12P = pa & 65535u;
      let cxP = pa >> 16u;
      let cAP = pb & 255u;
      let cBP = (pb >> 8u) & 255u;
      let oAP = (pb >> 16u) & 255u;
      let oBP = (pb >> 24u) & 255u;
      maxTileSwapPend = max(maxTileSwapPend, s12P);
      if (params.hasPending != 0u && isTileMutatedWgsl(s12P, cxP, cAP, cBP, oAP, oBP)) {
        mutTilesPend = mutTilesPend + 1u;
      }
    }
    let swDenom = select(swCurAll + swPendAll, swCurMut + swPendMut, mutTilesLast > 0u);
    let swAgree = select(swAgreeAll, swAgreeMut, mutTilesLast > 0u);
    let muDenom = select(mutCurAll + mutPendAll, mutCurMutated + mutPendMutated, mutTilesLast > 0u);
    let muAgree = select(mutAgreeAll, mutAgreeMutated, mutTilesLast > 0u);
    let stabDenom = select(muDenom, swDenom, swDenom > 0u);
    let stabAgree = select(muAgree, swAgree, swDenom > 0u);

    let actCurU = u32(actCur);
    let actLastU = u32(actLast);
    let matchLastU = u32(matchLast);
    let actPendU = u32(actPend);
    let matchPendU = u32(matchPend);

    let localMutated = mutTilesLast > 0u;
    let globalHighLast =
      !smallTex &&
      params.hasLast != 0u &&
      actCurU >= 30u &&
      actLastU >= 30u &&
      (100u * 2u * matchLastU) >= (65u * (actCurU + actLastU));

    wgSameGlyphLast = select(0u, 1u, globalHighLast && !localMutated);
    wgStrongLocalLast = select(0u, 1u, globalHighLast && localMutated);

    let swapStable =
      stabDenom > 0u &&
      (100u * 2u * stabAgree) >= (72u * stabDenom) &&
      maxTileSwapPend < 3u &&
      mutTilesPend == 0u;
    let resetPendMidChange =
      !smallTex && params.hasPending != 0u && (maxTileSwapPend >= 3u || mutTilesPend > 0u);
    let resetPendUnstableLocal =
      !smallTex && params.hasPending != 0u && globalHighLast && localMutated && !swapStable;
    wgForceResetPend = select(0u, 1u, resetPendMidChange || resetPendUnstableLocal);

    wgSteadyGlyphPend = select(
      0u,
      1u,
      !smallTex &&
        params.hasPending != 0u &&
        wgForceResetPend == 0u &&
        actCurU >= 30u &&
        actPendU >= 30u &&
        (100u * 2u * matchPendU) >= (72u * (actCurU + actPendU)) &&
        maxTileSwapPend < 3u &&
        mutTilesPend == 0u
    );
    wgLocalSwapPacked =
      min(255u, maxTileSwapLast) |
      (min(255u, maxTileSwapPend) << 8u) |
      (min(15u, mutTilesLast) << 16u);
  }
  workgroupBarrier();

  // Stage 5: Parallel 64x16 stroke-band difference reduction
  let bandY0 = bestY;
  let bandY1 = min(15u, bestY + 3u);

  var aLast: f32 = 0.0;
  var cLast: f32 = 0.0;
  var aPend: f32 = 0.0;
  var bCnt: f32 = 0.0;

  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let idx = tid + k * 256u;
    let gx = idx % 64u;
    let gy = idx / 64u;
    if (smallTex || (gy >= bandY0 && gy <= bandY1 && gx >= 8u && gx < 56u)) {
      bCnt = bCnt + 1.0;
      let cp = select(select(p0, p1, k == 1u), select(p2, p3, k == 3u), k >= 2u);
      let curSub = f32(cp & 255u);
      let curStroke = f32((cp >> 8u) & 255u);
      let curVal = select(curStroke, curSub, smallTex);
      if (params.hasLast != 0u) {
        let lp = lastPacked[idx];
        let lastVal = select(f32((lp >> 8u) & 255u), f32(lp & 255u), smallTex);
        let dl = abs(curVal - lastVal);
        aLast = aLast + dl;
        if (dl >= params.pixelDeltaThreshold) {
          cLast = cLast + 1.0;
        }
      }
      if (params.hasPending != 0u) {
        let pp = pendingPacked[idx];
        let pendVal = select(f32((pp >> 8u) & 255u), f32(pp & 255u), smallTex);
        aPend = aPend + abs(curVal - pendVal);
      }
    }
  }

  wgAbsLast[tid] = aLast;
  wgChgLast[tid] = cLast;
  wgAbsPend[tid] = aPend;
  wgBandCnt[tid] = bCnt;
  workgroupBarrier();

  var stride: u32 = 128u;
  loop {
    if (tid < stride) {
      wgAbsLast[tid] = wgAbsLast[tid] + wgAbsLast[tid + stride];
      wgChgLast[tid] = wgChgLast[tid] + wgChgLast[tid + stride];
      wgAbsPend[tid] = wgAbsPend[tid] + wgAbsPend[tid + stride];
      wgBandCnt[tid] = wgBandCnt[tid] + wgBandCnt[tid + stride];
    }
    workgroupBarrier();
    if (stride == 1u) {
      break;
    }
    stride = stride >> 1u;
  }

  if (tid == 0u) {
    let denom = max(1.0, wgBandCnt[0]);
    let rawMadLast = wgAbsLast[0] / denom;
    let madScale = select(12.0 / 13.8, 1.0, smallTex);
    let pendScale = select(5.5 / 7.8, 1.0, smallTex);
    let scaledMadLast = rawMadLast * madScale;
    let chgLast = wgChgLast[0] / denom;
    let scaledPendMad = (wgAbsPend[0] / denom) * pendScale;

    let boostedMadLast = select(scaledMadLast, max(scaledMadLast, 13.5), wgStrongLocalLast != 0u);
    let boostedChgLast = select(chgLast, max(chgLast, 0.10), wgStrongLocalLast != 0u);
    let settledPendMad = select(
      select(scaledPendMad, min(scaledPendMad, 2.0), wgSteadyGlyphPend != 0u),
      max(scaledPendMad, 99.0),
      wgForceResetPend != 0u
    );

    statsOut.edgeEnergy = wgEdgeEnergy;
    statsOut.madFromLast = select(boostedMadLast, 0.0, wgSameGlyphLast != 0u);
    statsOut.changedRatioFromLast = select(boostedChgLast, 0.0, wgSameGlyphLast != 0u);
    statsOut.madFromPending = settledPendMad;
    statsOut.upperMadFromLast = wgBgRowEdge;
    statsOut.upperMadFromPending = wgProminence;
    statsOut.nonSubtitlePenalty = select(-f32(wgLocalSwapPacked), wgPenalty, wgPenalty > 0.0);
    statsOut.maxRowEdge = max(wgEdgeEnergy, wgMaxRow);
  }
}
`

export type ExternalFrameSource =
  | HTMLVideoElement
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap

function getExternalSourceDimensions(
  source: ExternalFrameSource
): { width: number; height: number } | null {
  if (typeof HTMLVideoElement !== "undefined" && source instanceof HTMLVideoElement) {
    if (source.readyState < 2 || source.videoWidth <= 0 || source.videoHeight <= 0) {
      return null
    }
    return { width: source.videoWidth, height: source.videoHeight }
  }
  const anySrc = source as { width?: number; height?: number }
  if (
    typeof anySrc.width === "number" &&
    typeof anySrc.height === "number" &&
    anySrc.width > 0 &&
    anySrc.height > 0
  ) {
    return { width: anySrc.width, height: anySrc.height }
  }
  return null
}

export interface WebGpuFrameStats {
  edgeEnergy: number
  madFromLast: number
  changedRatioFromLast: number
  madFromPending: number
  upperMadFromLast: number
  upperMadFromPending: number
  nonSubtitlePenalty: number
  maxRowEdge: number
  localMaxTileSwapLast?: number
  localMaxTileSwapPending?: number
  localMutatedTileCount?: number
}

/**
 * Hardware-accelerated WebGPU hard-subtitle change detector (Zero Wasm, Zero host CSP conflict):
 * - Lazily initializes a single `GPUDevice` + WGSL Compute Pipeline per player lifecycle.
 * - Uses `queue.copyExternalImageToTexture` to blit the lower scene + subtitle band into VRAM,
 *   computes Rec.709 luma, stroke geometry, scene-cut suppression, MAD, and changed-pixel ratio on GPU,
 *   and reads back ONLY a **32-byte** `GPUBuffer` staging struct (`mapAsync`).
 * - Strictly owns and destroys `GPUDevice` / `GPUTexture` / `GPUBuffer` handles on all failure & mid-init paths.
 */
export class WebGpuSubtitleDetector {
  private readonly changeMadThreshold: number
  private readonly changeRatioThreshold: number
  private readonly settleMadThreshold: number
  private readonly settleDurationMs: number
  private readonly minCaptureIntervalMs: number
  private readonly minTextEdgeEnergy: number
  private readonly pixelDeltaThreshold: number
  private readonly gpuProvider?: MinimalGpuNavigator["gpu"]

  private device: MinimalGpuDevice | null = null
  private pipeline: MinimalGpuComputePipeline | null = null
  private uniformBuf: MinimalGpuBuffer | null = null
  private curLumaBuf: MinimalGpuBuffer | null = null
  private lastLumaBuf: MinimalGpuBuffer | null = null
  private pendingLumaBuf: MinimalGpuBuffer | null = null
  private statsOutBuf: MinimalGpuBuffer | null = null
  private stagingBuf: MinimalGpuBuffer | null = null
  private stripTex: MinimalGpuTexture | null = null
  private bindGroup: unknown = null
  private stripTexW = 0
  private stripTexH = 0

  private initPromise: Promise<boolean> | null = null
  private deviceLost = false
  private destroyed = false
  private busy = false

  private hasLast = false
  private lastCaptureTimeMs = -Infinity
  private hasPending = false
  private pendingSinceMs = 0

  private readonly uniformScratch = new ArrayBuffer(32)
  private readonly uniformView = new DataView(this.uniformScratch)

  constructor(
    options: SubtitleChangeDetectorOptions & {
      gpu?: MinimalGpuNavigator["gpu"]
    } = {}
  ) {
    this.changeMadThreshold = options.changeMadThreshold ?? 12
    this.changeRatioThreshold = options.changeRatioThreshold ?? 0.08
    this.settleMadThreshold = options.settleMadThreshold ?? 5.5
    this.settleDurationMs = options.settleDurationMs ?? 260
    this.minCaptureIntervalMs = options.minCaptureIntervalMs ?? 450
    this.minTextEdgeEnergy = options.minTextEdgeEnergy ?? 4.5
    this.pixelDeltaThreshold = options.pixelDeltaThreshold ?? 18
    this.gpuProvider = options.gpu
  }

  public isReady(): boolean {
    return Boolean(this.device && this.pipeline && !this.deviceLost && !this.destroyed)
  }

  public isUnavailableOrLost(): boolean {
    return this.destroyed || this.deviceLost
  }

  public isBusy(): boolean {
    return this.busy
  }

  public reset(): void {
    this.hasLast = false
    this.lastCaptureTimeMs = -Infinity
    this.hasPending = false
    this.pendingSinceMs = 0
  }

  public clearPending(): void {
    this.hasPending = false
    this.pendingSinceMs = 0
  }

  public init(): Promise<boolean> {
    if (this.destroyed || this.deviceLost) return Promise.resolve(false)
    if (this.isReady()) return Promise.resolve(true)
    if (this.initPromise) return this.initPromise

    this.initPromise = (async () => {
      let localDevice: MinimalGpuDevice | null = null
      let localLost = false
      const localBuffers: MinimalGpuBuffer[] = []
      const cleanupLocalFailure = (destroyDev: boolean) => {
        for (const b of localBuffers) {
          try {
            b.destroy()
          } catch {
            // ignore
          }
        }
        localBuffers.length = 0
        if (destroyDev && localDevice && !localLost) {
          try {
            localDevice.destroy()
          } catch {
            // ignore
          }
        }
        localDevice = null
      }

      try {
        const gpu =
          this.gpuProvider ??
          (typeof navigator !== "undefined"
            ? (navigator as unknown as MinimalGpuNavigator).gpu
            : undefined)
        if (!gpu || typeof gpu.requestAdapter !== "function") {
          this.deviceLost = true
          return false
        }

        const adapter = await gpu.requestAdapter({ powerPreference: "low-power" })
        if (!adapter || this.destroyed) {
          if (!this.destroyed) this.deviceLost = true
          return false
        }

        const device = await adapter.requestDevice()
        localDevice = device
        if (this.destroyed) {
          cleanupLocalFailure(true)
          return false
        }

        void device.lost
          .then(() => {
            localLost = true
            this.deviceLost = true
            if (this.device === device) {
              this.releaseResources(false)
            }
          })
          .catch(() => {
            localLost = true
            this.deviceLost = true
            if (this.device === device) {
              this.releaseResources(false)
            }
          })

        const shaderModule = device.createShaderModule({ code: SUBTITLE_DIFF_WGSL })
        if (typeof shaderModule.getCompilationInfo === "function") {
          const info = await shaderModule.getCompilationInfo()
          if (this.destroyed || localLost) {
            cleanupLocalFailure(!localLost)
            return false
          }
          if (info.messages.some((m) => m.type === "error")) {
            cleanupLocalFailure(true)
            this.deviceLost = true
            return false
          }
        }

        const pipeline = await device.createComputePipelineAsync({
          layout: "auto",
          compute: { module: shaderModule, entryPoint: "main" }
        })
        if (this.destroyed || localLost) {
          cleanupLocalFailure(!localLost)
          return false
        }

        const lumaByteSize = SUBTITLE_SAMPLE_COUNT * 4
        const uniformBuf = device.createBuffer({
          size: 32,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST
        })
        localBuffers.push(uniformBuf)
        const curLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC
        })
        localBuffers.push(curLumaBuf)
        const lastLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST
        })
        localBuffers.push(lastLumaBuf)
        const pendingLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST
        })
        localBuffers.push(pendingLumaBuf)
        const statsOutBuf = device.createBuffer({
          size: WEBGPU_STATS_BYTE_LENGTH,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC
        })
        localBuffers.push(statsOutBuf)
        const stagingBuf = device.createBuffer({
          size: WEBGPU_STATS_BYTE_LENGTH,
          usage: GPU_BUFFER_USAGE_MAP_READ | GPU_BUFFER_USAGE_COPY_DST
        })
        localBuffers.push(stagingBuf)

        if (this.destroyed || localLost) {
          cleanupLocalFailure(!localLost)
          return false
        }

        this.device = device
        this.pipeline = pipeline
        this.uniformBuf = uniformBuf
        this.curLumaBuf = curLumaBuf
        this.lastLumaBuf = lastLumaBuf
        this.pendingLumaBuf = pendingLumaBuf
        this.statsOutBuf = statsOutBuf
        this.stagingBuf = stagingBuf
        localDevice = null
        localBuffers.length = 0
        return true
      } catch {
        this.deviceLost = true
        cleanupLocalFailure(true)
        this.releaseResources(true)
        return false
      } finally {
        this.initPromise = null
      }
    })()

    return this.initPromise
  }

  private ensureStripTexture(sw: number, sh: number): boolean {
    if (!this.device || !this.pipeline) return false
    if (
      this.stripTex &&
      this.bindGroup &&
      this.stripTexW === sw &&
      this.stripTexH === sh
    ) {
      return true
    }
    if (this.stripTex) {
      try {
        this.stripTex.destroy()
      } catch {
        // ignore
      }
      this.stripTex = null
      this.bindGroup = null
      this.stripTexW = 0
      this.stripTexH = 0
    }

    const tex = this.device.createTexture({
      size: [sw, sh, 1],
      format: "rgba8unorm",
      usage:
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_COPY_DST |
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT
    })
    try {
      const bg = this.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: tex.createView() },
          { binding: 1, resource: { buffer: this.uniformBuf! } },
          { binding: 2, resource: { buffer: this.curLumaBuf! } },
          { binding: 3, resource: { buffer: this.lastLumaBuf! } },
          { binding: 4, resource: { buffer: this.pendingLumaBuf! } },
          { binding: 5, resource: { buffer: this.statsOutBuf! } }
        ]
      })
      this.stripTex = tex
      this.bindGroup = bg
      this.stripTexW = sw
      this.stripTexH = sh
      return true
    } catch (err) {
      try {
        tex.destroy()
      } catch {
        // ignore
      }
      throw err
    }
  }

  private copyStripToGpuTexture(
    source: ExternalFrameSource,
    bounds: SubtitleStripBounds
  ): boolean {
    if (!this.device || !this.stripTex) return false
    try {
      this.device.queue.copyExternalImageToTexture(
        { source, origin: { x: bounds.sx, y: bounds.sy } },
        { texture: this.stripTex },
        { width: bounds.sw, height: bounds.sh }
      )
      return true
    } catch {
      if (
        typeof VideoFrame === "function" &&
        typeof HTMLVideoElement !== "undefined" &&
        source instanceof HTMLVideoElement
      ) {
        let vf: VideoFrame | null = null
        try {
          vf = new VideoFrame(source)
          this.device.queue.copyExternalImageToTexture(
            { source: vf, origin: { x: bounds.sx, y: bounds.sy } },
            { texture: this.stripTex },
            { width: bounds.sw, height: bounds.sh }
          )
          return true
        } catch {
          return false
        } finally {
          vf?.close()
        }
      }
      return false
    }
  }

  private writeUniformParams(
    bounds: SubtitleStripBounds,
    hasLast: boolean,
    hasPending: boolean
  ): void {
    this.uniformView.setUint32(0, bounds.sw, true)
    this.uniformView.setUint32(4, bounds.sh, true)
    this.uniformView.setUint32(8, 0, true)
    this.uniformView.setUint32(12, bounds.sh, true)
    this.uniformView.setUint32(16, 0, true)
    this.uniformView.setFloat32(20, this.pixelDeltaThreshold, true)
    this.uniformView.setUint32(24, hasLast ? 1 : 0, true)
    this.uniformView.setUint32(28, hasPending ? 1 : 0, true)
    this.device!.queue.writeBuffer(this.uniformBuf!, 0, this.uniformScratch)
  }

  public async evaluateFrame(
    source: ExternalFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<AutoCaptureDecision | null> {
    const statsAndDecision = await this.evaluateFrameWithStats(source, nowMs)
    return statsAndDecision ? statsAndDecision.decision : null
  }

  public async seedCapturedFrame(
    source: ExternalFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<boolean> {
    if (this.destroyed || this.deviceLost || this.busy) return false
    this.busy = true
    try {
      if (!this.isReady()) {
        const ok = await this.init()
        if (!ok || !this.isReady()) return false
      }
      const dims = getExternalSourceDimensions(source)
      if (!dims) return false
      const bounds = computeSubtitleStripBounds(dims.width, dims.height)
      if (!bounds) return false
      if (!this.ensureStripTexture(bounds.sw, bounds.sh)) return false
      if (!this.copyStripToGpuTexture(source, bounds)) return false

      const device = this.device!
      this.writeUniformParams(bounds, false, false)

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(this.pipeline!)
      pass.setBindGroup(0, this.bindGroup!)
      pass.dispatchWorkgroups(1, 1, 1)
      pass.end()
      encoder.copyBufferToBuffer(
        this.curLumaBuf!,
        0,
        this.lastLumaBuf!,
        0,
        SUBTITLE_SAMPLE_COUNT * 4
      )
      device.queue.submit([encoder.finish()])

      this.hasLast = true
      this.lastCaptureTimeMs = nowMs
      this.hasPending = false
      this.pendingSinceMs = 0
      return true
    } catch {
      return false
    } finally {
      this.busy = false
    }
  }

  public async evaluateFrameWithStats(
    source: ExternalFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<{ decision: AutoCaptureDecision; stats: WebGpuFrameStats } | null> {
    if (this.destroyed || this.deviceLost) return null
    if (this.busy) return null

    this.busy = true
    try {
      if (!this.isReady()) {
        const ok = await this.init()
        if (!ok || !this.isReady()) return null
      }

      const dims = getExternalSourceDimensions(source)
      if (!dims) return null
      const bounds = computeSubtitleStripBounds(dims.width, dims.height)
      if (!bounds) return null

      if (!this.ensureStripTexture(bounds.sw, bounds.sh)) return null
      if (!this.copyStripToGpuTexture(source, bounds)) return null

      const device = this.device!
      const staging = this.stagingBuf!

      this.writeUniformParams(bounds, this.hasLast, this.hasPending)

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(this.pipeline!)
      pass.setBindGroup(0, this.bindGroup!)
      pass.dispatchWorkgroups(1, 1, 1)
      pass.end()
      encoder.copyBufferToBuffer(
        this.statsOutBuf!,
        0,
        staging,
        0,
        WEBGPU_STATS_BYTE_LENGTH
      )
      device.queue.submit([encoder.finish()])

      await staging.mapAsync(GPU_MAP_MODE_READ, 0, WEBGPU_STATS_BYTE_LENGTH)
      if (this.destroyed || this.deviceLost) {
        try {
          staging.unmap()
        } catch {
          // ignore
        }
        return null
      }

      let edgeEnergy = 0
      let madFromLast = 0
      let changedRatioFromLast = 0
      let madFromPending = 0
      let upperMadFromLast = 0
      let upperMadFromPending = 0
      let nonSubtitlePenalty = 0
      let maxRowEdge = 0

      try {
        const mapped = staging.getMappedRange(0, WEBGPU_STATS_BYTE_LENGTH)
        const view = new DataView(mapped)
        edgeEnergy = view.getFloat32(0, true)
        madFromLast = view.getFloat32(4, true)
        changedRatioFromLast = view.getFloat32(8, true)
        madFromPending = view.getFloat32(12, true)
        if (mapped.byteLength >= 32) {
          const rawMaxRow = view.getFloat32(28, true)
          if (rawMaxRow > 0 || edgeEnergy === 0) {
            upperMadFromLast = view.getFloat32(16, true)
            upperMadFromPending = view.getFloat32(20, true)
            nonSubtitlePenalty = view.getFloat32(24, true)
            maxRowEdge = rawMaxRow
          } else {
            maxRowEdge = edgeEnergy * 2
          }
        } else {
          maxRowEdge = edgeEnergy * 2
        }
      } finally {
        staging.unmap()
      }

      const rawPackedSwap =
        nonSubtitlePenalty <= 0 ? Math.max(0, Math.round(-nonSubtitlePenalty)) : 0
      const stats: WebGpuFrameStats = {
        edgeEnergy,
        madFromLast,
        changedRatioFromLast,
        madFromPending,
        upperMadFromLast,
        upperMadFromPending,
        nonSubtitlePenalty: nonSubtitlePenalty > 0 ? nonSubtitlePenalty : 0,
        maxRowEdge,
        localMaxTileSwapLast: rawPackedSwap & 0xff,
        localMaxTileSwapPending: (rawPackedSwap >> 8) & 0xff,
        localMutatedTileCount: (rawPackedSwap >> 16) & 0xf
      }

      if (edgeEnergy < this.minTextEdgeEnergy || nonSubtitlePenalty > 0) {
        this.hasPending = false
        this.pendingSinceMs = 0
        return { decision: "idle", stats }
      }

      if (this.hasLast) {
        const isDistinct =
          madFromLast >= this.changeMadThreshold &&
          changedRatioFromLast >= this.changeRatioThreshold
        if (!isDistinct) {
          this.hasPending = false
          this.pendingSinceMs = 0
          return { decision: "idle", stats }
        }
      }

      const lumaByteSize = SUBTITLE_SAMPLE_COUNT * 4
      if (!this.hasPending) {
        this.copyLumaBufferInVram(this.curLumaBuf!, this.pendingLumaBuf!, lumaByteSize)
        this.hasPending = true
        this.pendingSinceMs = nowMs
        return { decision: "pending", stats }
      }

      if (madFromPending > this.settleMadThreshold) {
        this.copyLumaBufferInVram(this.curLumaBuf!, this.pendingLumaBuf!, lumaByteSize)
        this.pendingSinceMs = nowMs
        return { decision: "pending", stats }
      }

      if (
        nowMs - this.pendingSinceMs >= this.settleDurationMs &&
        nowMs - this.lastCaptureTimeMs >= this.minCaptureIntervalMs
      ) {
        this.copyLumaBufferInVram(this.curLumaBuf!, this.lastLumaBuf!, lumaByteSize)
        this.hasLast = true
        this.lastCaptureTimeMs = nowMs
        this.hasPending = false
        this.pendingSinceMs = 0
        return { decision: "capture", stats }
      }

      return { decision: "pending", stats }
    } catch {
      return null
    } finally {
      this.busy = false
    }
  }

  private copyLumaBufferInVram(
    src: MinimalGpuBuffer,
    dst: MinimalGpuBuffer,
    byteSize: number
  ): void {
    if (!this.device || this.destroyed || this.deviceLost) return
    const enc = this.device.createCommandEncoder()
    enc.copyBufferToBuffer(src, 0, dst, 0, byteSize)
    this.device.queue.submit([enc.finish()])
  }

  private releaseResources(destroyDevice: boolean): void {
    const buffers = [
      this.uniformBuf,
      this.curLumaBuf,
      this.lastLumaBuf,
      this.pendingLumaBuf,
      this.statsOutBuf,
      this.stagingBuf
    ]
    this.uniformBuf = null
    this.curLumaBuf = null
    this.lastLumaBuf = null
    this.pendingLumaBuf = null
    this.statsOutBuf = null
    this.stagingBuf = null

    for (const b of buffers) {
      if (b) {
        try {
          b.unmap()
        } catch {
          // ignore if not mapped
        }
        try {
          b.destroy()
        } catch {
          // ignore
        }
      }
    }

    if (this.stripTex) {
      try {
        this.stripTex.destroy()
      } catch {
        // ignore
      }
      this.stripTex = null
    }
    this.bindGroup = null
    this.stripTexW = 0
    this.stripTexH = 0
    this.pipeline = null

    if (destroyDevice && this.device) {
      const dev = this.device
      this.device = null
      try {
        dev.destroy()
      } catch {
        // ignore
      }
    } else if (!destroyDevice) {
      this.device = null
    }
  }

  public destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.reset()
    this.releaseResources(true)
  }
}

/**
 * Reusable 2x-box-filtered offscreen canvas sampler:
 * - Samples at `128x32` per band (`128x64` total when upper scene band is active) and applies
 *   the exact same 4-tap `2x2` box filter + Rec.709 rounding as `SUBTITLE_DIFF_WGSL`, ensuring
 *   decision parity between CPU and WebGPU backends on identical inputs (`P2-3`).
 */
export class VideoSubtitleSampler {
  private offscreen: OffscreenCanvas | null = null
  private offCtx: OffscreenCanvasRenderingContext2D | null = null
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null

  private canUseOffscreen(): boolean {
    if (typeof OffscreenCanvas === "undefined") return false
    if (
      typeof CanvasRenderingContext2D !== "undefined" &&
      !Function.prototype.toString
        .call(CanvasRenderingContext2D.prototype.drawImage)
        .includes("[native code]")
    ) {
      return false
    }
    return true
  }

  public sampleBands(source: ExternalFrameSource): SampledVideoBands | null {
    const dims = getExternalSourceDimensions(source)
    if (!dims) return null
    const bounds = computeSubtitleStripBounds(dims.width, dims.height)
    if (!bounds) return null

    const w2 = SUBTITLE_SAMPLE_WIDTH * 2 // 128
    const h2 = SUBTITLE_SAMPLE_HEIGHT * 2 // 32

    const drawStrip = (
      ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
      canvasTarget: OffscreenCanvas | HTMLCanvasElement
    ): SampledVideoBands => {
      ctx.imageSmoothingEnabled = false
      const imgSrc = source as CanvasImageSource
      const canUseTieBreakBias =
        bounds.sw > 1 &&
        bounds.sh > 1 &&
        bounds.sx + bounds.sw < dims.width &&
        bounds.sy + bounds.sh < dims.height
      if (canUseTieBreakBias) {
        if (canvasTarget.width !== w2) canvasTarget.width = w2
        if (canvasTarget.height !== h2) canvasTarget.height = h2
        ctx.imageSmoothingEnabled = false
        // R6-P2-1: +1/1024 sub-texel tie-break bias aligns Skia nearest-neighbor floor(u - 1/65536)
        // with WGSL integer point coordinates `(gx * sw + floor(sw / 2)) / 128` across every even/odd resolution!
        ctx.drawImage(
          imgSrc,
          bounds.sx + 1 / 1024,
          bounds.sy + 1 / 1024,
          bounds.sw,
          bounds.sh,
          0,
          0,
          w2,
          h2
        )
        const rgba = ctx.getImageData(0, 0, w2, h2).data
        const fineLuma = rgbaToGrayscaleLuma(rgba, w2, h2)
        return {
          upperLuma: null,
          subtitleLuma: downsampleFineLuma2xBox(fineLuma, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT, 0),
          fineLuma
        }
      }
      if (canvasTarget.width !== bounds.sw) canvasTarget.width = bounds.sw
      if (canvasTarget.height !== bounds.sh) canvasTarget.height = bounds.sh
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(imgSrc, bounds.sx, bounds.sy, bounds.sw, bounds.sh, 0, 0, bounds.sw, bounds.sh)
      const rgbaStrip = ctx.getImageData(0, 0, bounds.sw, bounds.sh).data
      const { fineLuma, subtitleLuma } = sampleRgbaStripToFineAndCoarseLuma(
        rgbaStrip,
        bounds.sw,
        bounds.sh
      )
      return {
        upperLuma: null,
        subtitleLuma,
        fineLuma
      }
    }

    if (this.canUseOffscreen()) {
      try {
        if (!this.offscreen || !this.offCtx) {
          const oc = new OffscreenCanvas(w2, h2)
          const octx = oc.getContext("2d", { willReadFrequently: true })
          if (octx) {
            this.offscreen = oc
            this.offCtx = octx
          }
        }
        if (this.offscreen && this.offCtx) {
          return drawStrip(this.offCtx, this.offscreen)
        }
      } catch {
        // Fall through to HTMLCanvasElement 2D path
      }
    }

    if (!this.canvas || !this.ctx) {
      if (typeof document === "undefined") return null
      const c = document.createElement("canvas")
      c.width = w2
      c.height = h2
      const ctx = c.getContext("2d", { willReadFrequently: true })
      if (!ctx) return null
      this.canvas = c
      this.ctx = ctx
    }

    return drawStrip(this.ctx, this.canvas)
  }

  public sample(video: HTMLVideoElement): Uint8Array | null {
    const bands = this.sampleBands(video)
    return bands ? bands.subtitleLuma : null
  }

  public dispose(): void {
    if (this.offscreen) {
      this.offscreen.width = 0
      this.offscreen.height = 0
      this.offscreen = null
    }
    this.offCtx = null
    if (this.canvas) {
      this.canvas.width = 0
      this.canvas.height = 0
      this.canvas = null
    }
    this.ctx = null
  }
}

export function sampleVideoSubtitleRegion(
  video: HTMLVideoElement,
  scratchCanvas: HTMLCanvasElement
): Uint8Array | null {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return null
  }
  const bounds = computeSubtitleStripBounds(video.videoWidth, video.videoHeight)
  if (!bounds) return null

  const w2 = SUBTITLE_SAMPLE_WIDTH * 2
  const h2 = SUBTITLE_SAMPLE_HEIGHT * 2
  const ctx = scratchCanvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) return null

  const canUseTieBreakBias =
    bounds.sw > 1 &&
    bounds.sh > 1 &&
    bounds.sx + bounds.sw < video.videoWidth &&
    bounds.sy + bounds.sh < video.videoHeight
  if (canUseTieBreakBias) {
    if (scratchCanvas.width !== w2 || scratchCanvas.height !== h2) {
      scratchCanvas.width = w2
      scratchCanvas.height = h2
    }
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(
      video,
      bounds.sx + 1 / 1024,
      bounds.sy + 1 / 1024,
      bounds.sw,
      bounds.sh,
      0,
      0,
      w2,
      h2
    )
    const imgData = ctx.getImageData(0, 0, w2, h2)
    return rgba2xBoxToGrayscaleLuma(imgData.data, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT, 0)
  }

  if (scratchCanvas.width !== bounds.sw || scratchCanvas.height !== bounds.sh) {
    scratchCanvas.width = bounds.sw
    scratchCanvas.height = bounds.sh
  }
  ctx.imageSmoothingEnabled = false
  ctx.drawImage(video, bounds.sx, bounds.sy, bounds.sw, bounds.sh, 0, 0, bounds.sw, bounds.sh)
  const imgData = ctx.getImageData(0, 0, bounds.sw, bounds.sh)
  return sampleRgbaStripToFineAndCoarseLuma(imgData.data, bounds.sw, bounds.sh).subtitleLuma
}

/**
 * Unified WebGPU-first subtitle detector with seamless zero-error CPU fallback
 * (for Chrome 111–112, headless CI without GPU, `requestAdapter() -> null`, or `device.lost`),
 * including automatic CPU baseline seeding on `device.lost` so the currently displayed subtitle
 * is never double-captured (`P2-3`), and strict post-await destroy guards (`P2-2`).
 */
export class AdaptiveSubtitleChangeDetector {
  private readonly gpuDetector: WebGpuSubtitleDetector
  private readonly cpuSampler: VideoSubtitleSampler
  private readonly cpuDetector: SubtitleChangeDetector
  private activeBackend: "uninitialized" | "webgpu" | "cpu" = "uninitialized"
  private gpuHadCapturedBaseline = false
  private lastGpuCaptureAtMs = -Infinity
  private destroyed = false

  constructor(
    options: SubtitleChangeDetectorOptions & {
      gpu?: MinimalGpuNavigator["gpu"]
    } = {}
  ) {
    this.gpuDetector = new WebGpuSubtitleDetector(options)
    this.cpuSampler = new VideoSubtitleSampler()
    this.cpuDetector = new SubtitleChangeDetector(options)
  }

  public getActiveBackend(): "uninitialized" | "webgpu" | "cpu" {
    return this.activeBackend
  }

  public reset(): void {
    this.gpuDetector.reset()
    this.cpuDetector.reset()
    this.gpuHadCapturedBaseline = false
    this.lastGpuCaptureAtMs = -Infinity
  }

  public clearPending(): void {
    this.gpuDetector.clearPending()
    this.cpuDetector.clearPending()
  }

  public async seedCapturedVideo(
    video: ExpandedFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<void> {
    if (this.destroyed) return
    const bands = this.cpuSampler.sampleBands(video)
    if (bands) {
      this.cpuDetector.seedCapturedFrame(
        bands.subtitleLuma,
        nowMs,
        bands.upperLuma,
        SUBTITLE_SAMPLE_WIDTH,
        SUBTITLE_SAMPLE_HEIGHT,
        bands.fineLuma ?? null
      )
    }
    if (!this.gpuDetector.isUnavailableOrLost() && !this.gpuDetector.isBusy()) {
      const seeded = await this.gpuDetector.seedCapturedFrame(video, nowMs)
      if (this.destroyed) return
      if (seeded) {
        this.gpuHadCapturedBaseline = true
        this.lastGpuCaptureAtMs = nowMs
      }
    }
  }

  public async evaluateVideo(
    video: ExpandedFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<AutoCaptureDecision> {
    if (this.destroyed) return "idle"

    if (!this.gpuDetector.isUnavailableOrLost()) {
      if (this.gpuDetector.isBusy()) {
        return "idle"
      }
      const gpuDecision = await this.gpuDetector.evaluateFrame(video, nowMs)
      if (this.destroyed) return "idle"
      if (gpuDecision !== null) {
        this.activeBackend = "webgpu"
        if (gpuDecision === "capture") {
          this.gpuHadCapturedBaseline = true
          this.lastGpuCaptureAtMs = nowMs
          // R2-P2-6: Record a lightweight 128x32 CPU baseline fingerprint at the exact moment a
          // WebGPU capture commits (~once every few seconds). If `device.lost` later fires on the
          // FIRST frame of a brand-new subtitle line, `cpuDetector` compares against the PREVIOUS
          // committed line (so the already-captured line is never duplicated AND a new line arriving
          // simultaneously with `device.lost` is NEVER swallowed!).
          const committedBands = this.cpuSampler.sampleBands(video)
          if (committedBands) {
            this.cpuDetector.seedCapturedFrame(
              committedBands.subtitleLuma,
              nowMs,
              committedBands.upperLuma,
              SUBTITLE_SAMPLE_WIDTH,
              SUBTITLE_SAMPLE_HEIGHT,
              committedBands.fineLuma ?? null
            )
          }
        }
        return gpuDecision
      }
      if (!getExternalSourceDimensions(video)) {
        return "idle"
      }
    }

    if (this.destroyed) return "idle"
    const bands = this.cpuSampler.sampleBands(video)
    if (!bands) return "idle"

    this.activeBackend = "cpu"
    return this.cpuDetector.evaluate(
      bands.subtitleLuma,
      nowMs,
      SUBTITLE_SAMPLE_WIDTH,
      SUBTITLE_SAMPLE_HEIGHT,
      bands.upperLuma,
      bands.fineLuma ?? null
    )
  }

  public destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.gpuDetector.destroy()
    this.cpuSampler.dispose()
    this.cpuDetector.reset()
  }
}

type ExpandedFrameSource = ExternalFrameSource

export interface VideoFrameDriverHandle {
  readonly video: HTMLVideoElement
  stop: () => void
  isActive: () => boolean
}

export interface VideoFrameDriverOptions {
  /** Minimum interval between callback invocations in ms (default 200ms) */
  minIntervalMs?: number
}

interface RvfcCapableVideo {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: { mediaTime?: number; presentedFrames?: number }) => void
  ) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

/**
 * Drives subtitle / frame checks strictly when video frames actually advance:
 * - Uses `video.requestVideoFrameCallback` (`rVFC`) when available -> **0 wakeups/sec** when
 *   video is paused or stalled, and calls `cancelVideoFrameCallback` cleanly on pause/stop!
 * - Falls back to a `play`/`pause`-gated `setInterval` ONLY when `rVFC` is unavailable
 *   (still 0 wakeups/sec while paused!).
 */
export function startVideoFrameCadence(
  video: HTMLVideoElement,
  onTick: (nowMs: number) => void,
  options: VideoFrameDriverOptions = {}
): VideoFrameDriverHandle {
  const minIntervalMs = Math.max(16, options.minIntervalMs ?? 200)
  const rvfcVideo = video as unknown as RvfcCapableVideo
  const hasRvfc =
    typeof rvfcVideo.requestVideoFrameCallback === "function" &&
    typeof rvfcVideo.cancelVideoFrameCallback === "function"

  let active = true
  let rvfcHandle: number | null = null
  let fallbackTimer: ReturnType<typeof setInterval> | null = null
  let lastTickNow = -Infinity
  let lastMediaTime = -1

  const clearScheduled = () => {
    if (rvfcHandle !== null && hasRvfc) {
      try {
        rvfcVideo.cancelVideoFrameCallback!(rvfcHandle)
      } catch {
        // ignore
      }
      rvfcHandle = null
    }
    if (fallbackTimer !== null) {
      globalThis.clearInterval(fallbackTimer)
      fallbackTimer = null
    }
  }

  const onRvfc = (
    now: number,
    metadata: { mediaTime?: number; presentedFrames?: number }
  ) => {
    rvfcHandle = null
    if (!active || video.paused || video.ended) return

    const mediaTime =
      typeof metadata?.mediaTime === "number" ? metadata.mediaTime : video.currentTime
    const advanced = Math.abs(mediaTime - lastMediaTime) > 1e-4
    if (advanced && now - lastTickNow >= minIntervalMs) {
      lastMediaTime = mediaTime
      lastTickNow = now
      onTick(now)
    }

    if (active && !video.paused && !video.ended) {
      rvfcHandle = rvfcVideo.requestVideoFrameCallback!(onRvfc)
    }
  }

  const armForPlayback = () => {
    if (!active) return
    if (video.paused || video.ended || video.playbackRate === 0) {
      clearScheduled()
      return
    }
    if (hasRvfc) {
      if (rvfcHandle === null) {
        rvfcHandle = rvfcVideo.requestVideoFrameCallback!(onRvfc)
      }
    } else if (fallbackTimer === null) {
      fallbackTimer = globalThis.setInterval(() => {
        if (!active || video.paused || video.ended || video.playbackRate === 0) {
          clearScheduled()
          return
        }
        const cur = video.currentTime
        if (Math.abs(cur - lastMediaTime) <= 1e-4) return
        lastMediaTime = cur
        const now = typeof performance !== "undefined" ? performance.now() : Date.now()
        lastTickNow = now
        onTick(now)
      }, minIntervalMs)
    }
  }

  const onPlay = () => armForPlayback()
  const onPauseOrEnd = () => clearScheduled()
  const onSeeking = () => {
    lastMediaTime = -1
  }
  const onSeeked = () => {
    lastMediaTime = -1
    lastTickNow = -Infinity
    armForPlayback()
  }
  const onRateChange = () => {
    armForPlayback()
  }

  video.addEventListener("play", onPlay)
  video.addEventListener("playing", onPlay)
  video.addEventListener("pause", onPauseOrEnd)
  video.addEventListener("ended", onPauseOrEnd)
  video.addEventListener("emptied", onPauseOrEnd)
  video.addEventListener("seeking", onSeeking)
  video.addEventListener("seeked", onSeeked)
  video.addEventListener("ratechange", onRateChange)

  armForPlayback()

  return {
    video,
    stop() {
      if (!active) return
      active = false
      clearScheduled()
      video.removeEventListener("play", onPlay)
      video.removeEventListener("playing", onPlay)
      video.removeEventListener("pause", onPauseOrEnd)
      video.removeEventListener("ended", onPauseOrEnd)
      video.removeEventListener("emptied", onPauseOrEnd)
      video.removeEventListener("seeking", onSeeking)
      video.removeEventListener("seeked", onSeeked)
      video.removeEventListener("ratechange", onRateChange)
    },
    isActive() {
      return active
    }
  }
}
