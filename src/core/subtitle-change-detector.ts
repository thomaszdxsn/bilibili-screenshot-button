export const SUBTITLE_SAMPLE_WIDTH = 64
export const SUBTITLE_SAMPLE_HEIGHT = 16

export interface LumaDiffMetrics {
  /** Mean Absolute Difference across pixels (0..255) */
  mad: number
  /** Mean Squared Error across pixels (0..65025) */
  mse: number
  /** Ratio of pixels whose intensity changed by more than `pixelDeltaThreshold` (0..1) */
  changedRatio: number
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
    out[i] = Math.round(
      0.2126 * rgba[off] + 0.7152 * rgba[off + 1] + 0.0722 * rgba[off + 2]
    )
  }
  return out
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

export type AutoCaptureDecision = "capture" | "pending" | "idle"

/**
 * Lightweight hard-subtitle change detector & deduplicator:
 * - Polls downsampled bottom subtitle strip (~250ms cadence)
 * - Detects significant visual changes vs the last captured frame (MAD + changedRatio)
 * - Waits for ~300ms visual stability so fade-in transitions are never captured mid-fade
 * - Ignores blank / uniform frames with insufficient text stroke contrast
 */
export class SubtitleChangeDetector {
  private readonly changeMadThreshold: number
  private readonly changeRatioThreshold: number
  private readonly settleMadThreshold: number
  private readonly settleDurationMs: number
  private readonly minCaptureIntervalMs: number
  private readonly minTextEdgeEnergy: number

  private lastCapturedLuma: Uint8Array | null = null
  private lastCaptureTimeMs = -Infinity
  private pendingLuma: Uint8Array | null = null
  private pendingSinceMs = 0

  constructor(options: SubtitleChangeDetectorOptions = {}) {
    this.changeMadThreshold = options.changeMadThreshold ?? 12
    this.changeRatioThreshold = options.changeRatioThreshold ?? 0.08
    this.settleMadThreshold = options.settleMadThreshold ?? 5.5
    this.settleDurationMs = options.settleDurationMs ?? 300
    this.minCaptureIntervalMs = options.minCaptureIntervalMs ?? 450
    this.minTextEdgeEnergy = options.minTextEdgeEnergy ?? 6
  }

  public reset(): void {
    this.lastCapturedLuma = null
    this.lastCaptureTimeMs = -Infinity
    this.pendingLuma = null
    this.pendingSinceMs = 0
  }

  public seedCapturedFrame(luma: Uint8Array, nowMs: number): void {
    this.lastCapturedLuma = new Uint8Array(luma)
    this.lastCaptureTimeMs = nowMs
    this.pendingLuma = null
    this.pendingSinceMs = 0
  }

  public evaluate(
    currentLuma: Uint8Array,
    nowMs: number,
    width = SUBTITLE_SAMPLE_WIDTH,
    height = SUBTITLE_SAMPLE_HEIGHT
  ): AutoCaptureDecision {
    const edgeEnergy = computeHorizontalEdgeEnergy(currentLuma, width, height)
    if (edgeEnergy < this.minTextEdgeEnergy) {
      this.pendingLuma = null
      this.pendingSinceMs = 0
      return "idle"
    }

    // Deduplicate against the last captured subtitle region
    if (this.lastCapturedLuma) {
      const diffFromLast = computeLumaDiff(currentLuma, this.lastCapturedLuma)
      const isDistinct =
        diffFromLast.mad >= this.changeMadThreshold &&
        diffFromLast.changedRatio >= this.changeRatioThreshold
      if (!isDistinct) {
        this.pendingLuma = null
        this.pendingSinceMs = 0
        return "idle"
      }
    }

    // Enforce stability window (~300ms) so fade/scroll transitions settle first
    if (!this.pendingLuma) {
      this.pendingLuma = new Uint8Array(currentLuma)
      this.pendingSinceMs = nowMs
      return "pending"
    }

    const diffFromPending = computeLumaDiff(currentLuma, this.pendingLuma)
    if (diffFromPending.mad > this.settleMadThreshold) {
      // Subtitle region is still changing -> restart stability window
      this.pendingLuma = new Uint8Array(currentLuma)
      this.pendingSinceMs = nowMs
      return "pending"
    }

    if (
      nowMs - this.pendingSinceMs >= this.settleDurationMs &&
      nowMs - this.lastCaptureTimeMs >= this.minCaptureIntervalMs
    ) {
      this.lastCapturedLuma = new Uint8Array(currentLuma)
      this.lastCaptureTimeMs = nowMs
      this.pendingLuma = null
      this.pendingSinceMs = 0
      return "capture"
    }

    return "pending"
  }
}

/**
 * Reusable 64x16 offscreen canvas sampler (P1-7): allocates the canvas and 2D context ONCE
 * instead of resetting width/height on every 250ms tick, and supports explicit `dispose()`.
 */
export class VideoSubtitleSampler {
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null

  public sample(video: HTMLVideoElement): Uint8Array | null {
    if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return null
    }
    if (!this.canvas || !this.ctx) {
      const c = document.createElement("canvas")
      c.width = SUBTITLE_SAMPLE_WIDTH
      c.height = SUBTITLE_SAMPLE_HEIGHT
      const ctx = c.getContext("2d", { willReadFrequently: true })
      if (!ctx) return null
      this.canvas = c
      this.ctx = ctx
    }

    const sx = Math.round(video.videoWidth * 0.1)
    const sw = Math.max(1, Math.round(video.videoWidth * 0.8))
    const sy = Math.round(video.videoHeight * 0.78)
    const sh = Math.max(1, Math.round(video.videoHeight * 0.2))

    this.ctx.drawImage(
      video,
      sx,
      sy,
      sw,
      sh,
      0,
      0,
      SUBTITLE_SAMPLE_WIDTH,
      SUBTITLE_SAMPLE_HEIGHT
    )
    const imgData = this.ctx.getImageData(
      0,
      0,
      SUBTITLE_SAMPLE_WIDTH,
      SUBTITLE_SAMPLE_HEIGHT
    )
    return rgbaToGrayscaleLuma(
      imgData.data,
      SUBTITLE_SAMPLE_WIDTH,
      SUBTITLE_SAMPLE_HEIGHT
    )
  }

  public dispose(): void {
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
  if (
    scratchCanvas.width !== SUBTITLE_SAMPLE_WIDTH ||
    scratchCanvas.height !== SUBTITLE_SAMPLE_HEIGHT
  ) {
    scratchCanvas.width = SUBTITLE_SAMPLE_WIDTH
    scratchCanvas.height = SUBTITLE_SAMPLE_HEIGHT
  }
  const ctx = scratchCanvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) return null

  const sx = Math.round(video.videoWidth * 0.1)
  const sw = Math.max(1, Math.round(video.videoWidth * 0.8))
  const sy = Math.round(video.videoHeight * 0.78)
  const sh = Math.max(1, Math.round(video.videoHeight * 0.2))

  ctx.drawImage(
    video,
    sx,
    sy,
    sw,
    sh,
    0,
    0,
    SUBTITLE_SAMPLE_WIDTH,
    SUBTITLE_SAMPLE_HEIGHT
  )
  const imgData = ctx.getImageData(0, 0, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT)
  return rgbaToGrayscaleLuma(imgData.data, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT)
}
