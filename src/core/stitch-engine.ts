import {
  clampNumber,
  DEFAULT_STITCH_BOTTOM_OFFSET_PCT,
  DEFAULT_STITCH_SUBTITLE_HEIGHT_PCT,
  type ImageFormat,
  type SubtitleRenderStyle
} from "../shared/settings"
import { canvasToBlob } from "./exporter"
import { drawSubtitleOverlay, type SubtitleCanvasContext2D } from "./subtitle-adapter"

export const MAX_STITCH_FRAMES = 20
export const MAX_CANVAS_HEIGHT = 16384
export const MAX_CANVAS_AREA = 120_000_000
export const MIN_SUBTITLE_SLICE_PCT = 4
export const DEFAULT_BITMAP_CACHE_MAX_BYTES = 256 * 1024 * 1024 // 256 MiB bounded RGBA cache

export type GapStyle = "none" | "thin" | "card"
export type ExportWidthMode = "social1280" | "original"

export interface FrameCropRange {
  /** Top edge of the crop band in percent of frame height (0..96) */
  topPct: number
  /** Bottom edge of the crop band in percent of frame height (4..100) */
  bottomPct: number
}

export interface StitchFrameMeta {
  id: string
  width: number
  height: number
  timestampSec: number
  subtitleText: string
  subtitleEnabled: boolean
  userDisabledSubtitle?: boolean
  isMain: boolean
  hidden: boolean
  customCrop: FrameCropRange | null
}

export interface StitchFrame extends StitchFrameMeta {
  blob: Blob
  objectUrl: string
}

export interface StitchConfig {
  globalSubtitleHeightPct: number
  globalBottomOffsetPct: number
  gapStyle: GapStyle
  exportWidthMode: ExportWidthMode
  burnExternalSubtitles: boolean
  subtitleStyle: SubtitleRenderStyle
  showAttributionFooter: boolean
  attributionText: string
}

export const DEFAULT_STITCH_CONFIG: StitchConfig = {
  globalSubtitleHeightPct: DEFAULT_STITCH_SUBTITLE_HEIGHT_PCT,
  globalBottomOffsetPct: DEFAULT_STITCH_BOTTOM_OFFSET_PCT,
  gapStyle: "thin",
  exportWidthMode: "social1280",
  burnExternalSubtitles: true,
  subtitleStyle: "outline",
  showAttributionFooter: false,
  attributionText: ""
}

export interface StitchSliceLayout {
  frameId: string
  isMain: boolean
  srcX: number
  srcY: number
  srcW: number
  srcH: number
  destX: number
  destY: number
  destW: number
  destH: number
}

export interface StitchLayoutResult {
  outputWidth: number
  outputHeight: number
  originalWidth: number
  originalHeight: number
  gapPx: number
  footerHeight: number
  slices: StitchSliceLayout[]
  wasScaledForLimit: boolean
  scaleFactor: number
}

export function resolveFrameCropRange(
  frame: Pick<StitchFrameMeta, "isMain" | "customCrop">,
  config: Pick<StitchConfig, "globalSubtitleHeightPct" | "globalBottomOffsetPct">
): FrameCropRange {
  if (frame.isMain) {
    return { topPct: 0, bottomPct: 100 }
  }

  if (frame.customCrop) {
    let topPct = clampNumber(frame.customCrop.topPct, 0, 100 - MIN_SUBTITLE_SLICE_PCT)
    let bottomPct = clampNumber(frame.customCrop.bottomPct, MIN_SUBTITLE_SLICE_PCT, 100)
    if (bottomPct - topPct < MIN_SUBTITLE_SLICE_PCT) {
      if (topPct + MIN_SUBTITLE_SLICE_PCT <= 100) {
        bottomPct = topPct + MIN_SUBTITLE_SLICE_PCT
      } else {
        topPct = Math.max(0, bottomPct - MIN_SUBTITLE_SLICE_PCT)
      }
    }
    return { topPct, bottomPct }
  }

  const heightPct = clampNumber(config.globalSubtitleHeightPct, 8, 35)
  const offsetPct = clampNumber(config.globalBottomOffsetPct, 0, 15)
  const bottomPct = clampNumber(100 - offsetPct, MIN_SUBTITLE_SLICE_PCT, 100)
  const topPct = clampNumber(bottomPct - heightPct, 0, bottomPct - MIN_SUBTITLE_SLICE_PCT)
  return { topPct, bottomPct }
}

export function getGapPixels(gapStyle: GapStyle): number {
  switch (gapStyle) {
    case "none":
      return 0
    case "card":
      return 4
    case "thin":
    default:
      return 1
  }
}

export interface ComputeLayoutOptions {
  /** Optional width ceiling used for lightweight downsampled previews (e.g. capsule / workbench). */
  maxWidthOverride?: number
}

/**
 * Computes exact integer slice coordinates and guarantees:
 * 1. `srcY` is always clamped within `[0, frame.height - 1]` and `srcY + srcH <= frame.height` (even for 1px frames).
 * 2. Total final height (sum of all `destH` + all `gapPx` + `footerHeight`) NEVER exceeds `MAX_CANVAS_HEIGHT (16,384px)`
 *    and total pixels NEVER exceed `MAX_CANVAS_AREA`, with zero slice/footer overlap or truncation.
 */
export function computeStitchLayout(
  frames: readonly StitchFrameMeta[],
  config: StitchConfig,
  options: ComputeLayoutOptions = {}
): StitchLayoutResult {
  const visibleFrames = frames.filter((f) => !f.hidden && f.width > 0 && f.height > 0)
  if (visibleFrames.length === 0) {
    return {
      outputWidth: 0,
      outputHeight: 0,
      originalWidth: 0,
      originalHeight: 0,
      gapPx: 0,
      footerHeight: 0,
      slices: [],
      wasScaledForLimit: false,
      scaleFactor: 1
    }
  }

  const maxSourceWidth = Math.max(...visibleFrames.map((f) => f.width))
  const modeCap = config.exportWidthMode === "original" ? 1920 : 1280
  const widthCap =
    options.maxWidthOverride && options.maxWidthOverride > 0
      ? Math.min(modeCap, Math.floor(options.maxWidthOverride))
      : modeCap
  const baseWidth = Math.max(1, Math.min(widthCap, maxSourceWidth))
  const baseGapPx = getGapPixels(config.gapStyle)

  const rawSlices = visibleFrames.map((frame) => {
    const range = resolveFrameCropRange(frame, config)
    const rawSrcY = Math.round((frame.height * range.topPct) / 100)
    const srcY = clampNumber(rawSrcY, 0, Math.max(0, frame.height - 1))
    const rawSrcBottom = Math.round((frame.height * range.bottomPct) / 100)
    const srcBottom = clampNumber(rawSrcBottom, srcY + 1, frame.height)
    const srcH = Math.max(1, srcBottom - srcY)
    const destH = Math.max(1, Math.round((srcH * baseWidth) / frame.width))
    return {
      frameId: frame.id,
      isMain: frame.isMain,
      srcX: 0,
      srcY,
      srcW: frame.width,
      srcH,
      destH
    }
  })

  const hasFooter = Boolean(config.showAttributionFooter && config.attributionText.trim())
  const baseFooterHeight = hasFooter
    ? Math.round(clampNumber(baseWidth * 0.042, 36, 60))
    : 0

  const gapCount = Math.max(0, rawSlices.length - 1)
  const rawSliceSum = rawSlices.reduce((acc, s) => acc + s.destH, 0)
  const originalHeight = rawSliceSum + gapCount * baseGapPx + baseFooterHeight

  // Compute exact integer-safe scale factor
  let scaleFactor = 1
  if (originalHeight > MAX_CANVAS_HEIGHT) {
    scaleFactor = Math.min(scaleFactor, MAX_CANVAS_HEIGHT / originalHeight)
  }
  if (baseWidth * originalHeight > MAX_CANVAS_AREA) {
    scaleFactor = Math.min(
      scaleFactor,
      Math.sqrt(MAX_CANVAS_AREA / (baseWidth * originalHeight))
    )
  }

  const wasScaledForLimit = scaleFactor < 0.9999

  // Reserve exact integer gaps & footer FIRST, then fit slices strictly within remaining budget
  let gapPx = baseGapPx > 0 ? Math.max(1, Math.floor(baseGapPx * scaleFactor)) : 0
  let footerHeight = hasFooter
    ? Math.max(20, Math.floor(baseFooterHeight * scaleFactor))
    : 0

  const minSlicesBudget = rawSlices.length
  if (gapCount * gapPx + footerHeight + minSlicesBudget > MAX_CANVAS_HEIGHT) {
    gapPx = 0
    footerHeight = Math.max(0, Math.min(footerHeight, MAX_CANVAS_HEIGHT - minSlicesBudget))
  }

  const availableSliceHeight = MAX_CANVAS_HEIGHT - gapCount * gapPx - footerHeight
  const sliceScale =
    rawSliceSum > 0 ? Math.min(scaleFactor, availableSliceHeight / rawSliceSum) : scaleFactor

  const destHeights = rawSlices.map((item) =>
    Math.max(1, Math.floor(item.destH * sliceScale))
  )

  // Guarantee sum(destHeights) <= availableSliceHeight even after Math.max(1, ...) rounding
  let sumDestHeights = destHeights.reduce((a, b) => a + b, 0)
  while (sumDestHeights > availableSliceHeight) {
    let maxIdx = -1
    let maxVal = 1
    for (let i = 0; i < destHeights.length; i++) {
      if (destHeights[i] > maxVal) {
        maxVal = destHeights[i]
        maxIdx = i
      }
    }
    if (maxIdx < 0) break
    destHeights[maxIdx]--
    sumDestHeights--
  }

  let outputWidth = Math.max(1, Math.floor(baseWidth * sliceScale))
  const finalTotalHeight = sumDestHeights + gapCount * gapPx + footerHeight

  // Ensure pixel area also stays within MAX_CANVAS_AREA
  if (outputWidth * finalTotalHeight > MAX_CANVAS_AREA) {
    outputWidth = Math.max(1, Math.floor(MAX_CANVAS_AREA / Math.max(1, finalTotalHeight)))
  }

  const slices: StitchSliceLayout[] = []
  let cursorY = 0
  for (let i = 0; i < rawSlices.length; i++) {
    const item = rawSlices[i]
    const destH = destHeights[i]
    slices.push({
      frameId: item.frameId,
      isMain: item.isMain,
      srcX: item.srcX,
      srcY: item.srcY,
      srcW: item.srcW,
      srcH: item.srcH,
      destX: 0,
      destY: cursorY,
      destW: outputWidth,
      destH
    })
    cursorY += destH
    if (i < rawSlices.length - 1) {
      cursorY += gapPx
    }
  }

  const outputHeight = cursorY + footerHeight

  return {
    outputWidth,
    outputHeight,
    originalWidth: baseWidth,
    originalHeight,
    gapPx,
    footerHeight,
    slices,
    wasScaledForLimit,
    scaleFactor: sliceScale
  }
}

export interface DecodedImageHandle {
  source: CanvasImageSource
  dispose: () => void
}

async function decodeFrameBlob(frame: StitchFrame): Promise<DecodedImageHandle> {
  if (!frame.blob) {
    const fallbackCanvas = (frame as unknown as { canvas?: HTMLCanvasElement }).canvas
    if (fallbackCanvas) {
      return { source: fallbackCanvas, dispose: () => {} }
    }
  }

  if (typeof createImageBitmap === "function" && frame.blob) {
    const bitmap = await createImageBitmap(frame.blob)
    return {
      source: bitmap,
      dispose: () => {
        try {
          bitmap.close()
        } catch {
          // ignore
        }
      }
    }
  }

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image()
    el.onload = () => resolve(el)
    el.onerror = () => reject(new Error("无法加载帧图像"))
    el.src = frame.objectUrl
  })
  return {
    source: img,
    dispose: () => {
      img.src = ""
    }
  }
}

interface CachedBitmapEntry {
  frameId: string
  blob?: Blob
  bitmap: ImageBitmap
  byteSize: number
  pinCount: number
  evicted: boolean
}

interface InflightBitmapDecode {
  blob: Blob
  promise: Promise<CachedBitmapEntry | null>
}

/**
 * Bounded LRU `ImageBitmap` + subtitle-burned slice scratch cache:
 * - Eliminates repeated `createImageBitmap(frame.blob)` PNG decodes across capsule thumbnails,
 *   20-slice workbench opens, 120Hz red-seam dragging, slider scrubbing, and final export.
 * - Enforces a strict RGBA memory budget (`maxBytes`, default 256 MiB) with pin-safe `.close()`
 *   eviction so VRAM never leaks on frame deletion, recapture, queue clear, or controller destroy.
 */
export class StitchBitmapCache {
  private readonly maxBytes: number
  private readonly entries = new Map<string, CachedBitmapEntry>()
  private readonly inflight = new Map<string, InflightBitmapDecode>()
  private readonly frameInvalidationSeq = new Map<string, number>()
  private totalBytes = 0
  private cacheEpoch = 0
  private destroyed = false
  private emptyFallbackCanvas: OffscreenCanvas | HTMLCanvasElement | null = null

  // Single-entry pre-burned subtitle canvas cache so 120Hz crop seam drags never re-rasterize text
  private burnedKey = ""
  private burnedFrameId = ""
  private burnedBlob: Blob | null = null
  private burnedCanvas: OffscreenCanvas | HTMLCanvasElement | null = null

  constructor(maxBytes = DEFAULT_BITMAP_CACHE_MAX_BYTES) {
    this.maxBytes = Math.max(0, maxBytes)
  }

  public getCachedCount(): number {
    return this.entries.size
  }

  public getTotalBytes(): number {
    return this.totalBytes
  }

  public has(frameId: string): boolean {
    return this.entries.has(frameId)
  }

  private safeCloseBitmap(bmp: ImageBitmap): void {
    try {
      bmp.close()
    } catch {
      // ignore
    }
  }

  private getEmptyFallbackSource(): CanvasImageSource {
    if (this.emptyFallbackCanvas) return this.emptyFallbackCanvas
    if (typeof OffscreenCanvas !== "undefined") {
      this.emptyFallbackCanvas = new OffscreenCanvas(1, 1)
      return this.emptyFallbackCanvas
    }
    const c = document.createElement("canvas")
    c.width = 1
    c.height = 1
    this.emptyFallbackCanvas = c
    return c
  }

  private bumpFrameInvalidation(frameId: string): void {
    this.frameInvalidationSeq.set(
      frameId,
      (this.frameInvalidationSeq.get(frameId) ?? 0) + 1
    )
    this.inflight.delete(frameId)
  }

  private clearBurnedScratch(onlyFrameId?: string): void {
    if (onlyFrameId && this.burnedFrameId !== onlyFrameId) return
    if (this.burnedCanvas) {
      this.burnedCanvas.width = 0
      this.burnedCanvas.height = 0
      this.burnedCanvas = null
    }
    this.burnedKey = ""
    this.burnedFrameId = ""
    this.burnedBlob = null
  }

  private enforceBudget(): void {
    if (this.totalBytes <= this.maxBytes) return
    for (const [key, entry] of this.entries) {
      if (this.totalBytes <= this.maxBytes) break
      if (entry.pinCount > 0) continue
      this.entries.delete(key)
      this.totalBytes = Math.max(0, this.totalBytes - entry.byteSize)
      entry.evicted = true
      this.safeCloseBitmap(entry.bitmap)
    }
  }

  public put(
    frameId: string,
    bitmap: ImageBitmap,
    width: number,
    height: number,
    blob?: Blob
  ): void {
    if (!frameId || !bitmap) return
    if (this.destroyed) {
      this.safeCloseBitmap(bitmap)
      return
    }
    const byteSize = Math.max(4, Math.floor(width) * Math.floor(height) * 4)
    if (byteSize > this.maxBytes) {
      this.safeCloseBitmap(bitmap)
      return
    }

    this.evict(frameId)
    const entry: CachedBitmapEntry = {
      frameId,
      blob,
      bitmap,
      byteSize,
      pinCount: 0,
      evicted: false
    }
    this.entries.set(frameId, entry)
    this.totalBytes += byteSize
    this.enforceBudget()
  }

  public evict(frameId: string): void {
    this.clearBurnedScratch(frameId)
    this.bumpFrameInvalidation(frameId)
    const existing = this.entries.get(frameId)
    if (!existing) return
    this.entries.delete(frameId)
    this.totalBytes = Math.max(0, this.totalBytes - existing.byteSize)
    existing.evicted = true
    if (existing.pinCount <= 0) {
      this.safeCloseBitmap(existing.bitmap)
    }
  }

  public clear(): void {
    this.cacheEpoch++
    this.frameInvalidationSeq.clear()
    this.clearBurnedScratch()
    for (const entry of this.entries.values()) {
      entry.evicted = true
      if (entry.pinCount <= 0) {
        this.safeCloseBitmap(entry.bitmap)
      }
    }
    this.entries.clear()
    this.inflight.clear()
    this.totalBytes = 0
  }

  public destroy(): void {
    this.destroyed = true
    this.clear()
    if (this.emptyFallbackCanvas) {
      this.emptyFallbackCanvas.width = 0
      this.emptyFallbackCanvas.height = 0
      this.emptyFallbackCanvas = null
    }
  }

  public async acquire(
    frame: StitchFrame,
    options: { forExport?: boolean } = {}
  ): Promise<DecodedImageHandle> {
    const forExport = options.forExport === true
    if (this.destroyed) {
      if (forExport) {
        throw new DOMException("拼图渲染已取消", "AbortError")
      }
      return { source: this.getEmptyFallbackSource(), dispose: () => {} }
    }
    if (typeof createImageBitmap !== "function" || !frame.blob) {
      return decodeFrameBlob(frame)
    }

    const byteSize = Math.max(4, Math.floor(frame.width) * Math.floor(frame.height) * 4)
    if (byteSize > this.maxBytes) {
      return decodeFrameBlob(frame)
    }

    const hit = this.entries.get(frame.id)
    if (hit && !hit.evicted) {
      const blobMatches = !hit.blob || hit.blob === frame.blob
      if (blobMatches) {
        // Touch LRU order
        this.entries.delete(frame.id)
        this.entries.set(frame.id, hit)
        hit.pinCount++
        let released = false
        return {
          source: hit.bitmap,
          dispose: () => {
            if (released) return
            released = true
            hit.pinCount = Math.max(0, hit.pinCount - 1)
            if (hit.evicted && hit.pinCount === 0) {
              this.safeCloseBitmap(hit.bitmap)
            } else {
              this.enforceBudget()
            }
          }
        }
      }
      // R2-P2-5: Cached bitmap belongs to a different `Blob` (e.g. live `recaptureFrame` replaced
      // `frame.id` while an export is rendering an immutable snapshot of the prior `Blob`).
      if (forExport) {
        return decodeFrameBlob(frame)
      }
      this.evict(frame.id)
    }

    const startEpoch = this.cacheEpoch
    const startFrameSeq = this.frameInvalidationSeq.get(frame.id) ?? 0
    const targetBlob = frame.blob
    let pendingEntry = this.inflight.get(frame.id)
    if (pendingEntry && pendingEntry.blob !== targetBlob) {
      if (forExport) {
        return decodeFrameBlob(frame)
      }
      this.bumpFrameInvalidation(frame.id)
      pendingEntry = undefined
    }
    if (!pendingEntry) {
      const createdPromise = createImageBitmap(targetBlob)
        .then((bmp) => {
          if (this.inflight.get(frame.id)?.promise === createdPromise) {
            this.inflight.delete(frame.id)
          }
          // Strictly discard and immediately close if clear()/destroy()/evict()/replace occurred mid-decode!
          if (
            this.destroyed ||
            this.cacheEpoch !== startEpoch ||
            (this.frameInvalidationSeq.get(frame.id) ?? 0) !== startFrameSeq ||
            frame.blob !== targetBlob
          ) {
            this.safeCloseBitmap(bmp)
            return null
          }
          const current = this.entries.get(frame.id)
          if (current && !current.evicted && (!current.blob || current.blob === targetBlob)) {
            this.safeCloseBitmap(bmp)
            return current
          }
          if (current && !current.evicted) {
            this.evict(frame.id)
          }
          const created: CachedBitmapEntry = {
            frameId: frame.id,
            blob: targetBlob,
            bitmap: bmp,
            byteSize,
            pinCount: 0,
            evicted: false
          }
          this.entries.set(frame.id, created)
          this.totalBytes += byteSize
          this.enforceBudget()
          return created
        })
        .catch((err) => {
          if (this.inflight.get(frame.id)?.promise === createdPromise) {
            this.inflight.delete(frame.id)
          }
          throw err
        })
      pendingEntry = { blob: targetBlob, promise: createdPromise }
      this.inflight.set(frame.id, pendingEntry)
    }

    const resolved = await pendingEntry.promise
    if (this.destroyed) {
      if (forExport) {
        throw new DOMException("拼图渲染已取消", "AbortError")
      }
      return { source: this.getEmptyFallbackSource(), dispose: () => {} }
    }
    if (
      this.cacheEpoch !== startEpoch ||
      (this.frameInvalidationSeq.get(frame.id) ?? 0) !== startFrameSeq
    ) {
      // P1-5: Never paint a 1x1 blank placeholder into an exported image if a frame was evicted
      // from cache mid-export while `signal` has NOT been aborted — decode directly from the
      // immutable `frame.blob` snapshot and dispose immediately after drawing!
      if (forExport) {
        return decodeFrameBlob(frame)
      }
      return { source: this.getEmptyFallbackSource(), dispose: () => {} }
    }
    if (
      !resolved ||
      resolved.evicted ||
      (resolved.blob && resolved.blob !== targetBlob)
    ) {
      return decodeFrameBlob(frame)
    }

    resolved.pinCount++
    let released = false
    return {
      source: resolved.bitmap,
      dispose: () => {
        if (released) return
        released = true
        resolved.pinCount = Math.max(0, resolved.pinCount - 1)
        if (resolved.evicted && resolved.pinCount === 0) {
          this.safeCloseBitmap(resolved.bitmap)
        } else {
          this.enforceBudget()
        }
      }
    }
  }

  public getOrRenderBurnedFrame(
    frame: StitchFrame,
    source: CanvasImageSource,
    subtitleStyle: SubtitleRenderStyle
  ): CanvasImageSource | null {
    const key = `${frame.id}|${frame.width}x${frame.height}|${subtitleStyle}|${frame.subtitleText}`
    const frameBlob = frame.blob ?? null
    if (this.burnedKey === key && this.burnedBlob === frameBlob && this.burnedCanvas) {
      return this.burnedCanvas
    }

    let canvas: OffscreenCanvas | HTMLCanvasElement | null = this.burnedCanvas
    if (!canvas) {
      if (typeof OffscreenCanvas !== "undefined") {
        canvas = new OffscreenCanvas(frame.width, frame.height)
      } else if (typeof document !== "undefined") {
        const el = document.createElement("canvas")
        el.width = frame.width
        el.height = frame.height
        canvas = el
      }
    }
    if (!canvas) return null

    if (canvas.width !== frame.width || canvas.height !== frame.height) {
      canvas.width = frame.width
      canvas.height = frame.height
    }
    const ctx = canvas.getContext("2d") as SubtitleCanvasContext2D | null
    if (!ctx) return null

    ctx.clearRect(0, 0, frame.width, frame.height)
    ctx.drawImage(source, 0, 0, frame.width, frame.height)
    drawSubtitleOverlay(
      ctx,
      frame.width,
      frame.height,
      frame.subtitleText,
      subtitleStyle
    )
    this.burnedCanvas = canvas
    this.burnedKey = key
    this.burnedFrameId = frame.id
    this.burnedBlob = frameBlob
    return canvas
  }
}

export interface RenderStitchOptions {
  maxWidthOverride?: number
  signal?: AbortSignal
  bitmapCache?: StitchBitmapCache
  /** When true (default for full canvas/blob exports), decodes directly from `frame.blob` if cache evicted mid-flight instead of using a 1x1 preview placeholder. */
  forExport?: boolean
}

export interface RenderedStitchResult {
  canvas: HTMLCanvasElement
  layout: StitchLayoutResult
}

export interface RenderedStitchBlobResult {
  blob: Blob
  layout: StitchLayoutResult
}

/**
 * Renders a single frame's exact cropped + subtitle-burned slice onto `targetCanvas` using
 * the exact same `resolveFrameCropRange` + `drawSubtitleOverlay` math as `renderStitchedCanvas`.
 * Guarantees 100% WYSIWYG parity between the interactive workbench and the final exported image (P1-9).
 */
export async function renderSingleFrameSliceToCanvas(
  frame: StitchFrame,
  config: StitchConfig,
  targetCanvas: HTMLCanvasElement,
  maxWidth = 720,
  signal?: AbortSignal,
  bitmapCache?: StitchBitmapCache
): Promise<void> {
  if (signal?.aborted) return
  const range = resolveFrameCropRange(frame, config)
  const srcY = clampNumber(
    Math.round((frame.height * range.topPct) / 100),
    0,
    Math.max(0, frame.height - 1)
  )
  const srcBottom = clampNumber(
    Math.round((frame.height * range.bottomPct) / 100),
    srcY + 1,
    frame.height
  )
  const srcH = Math.max(1, srcBottom - srcY)
  const destW = Math.max(1, Math.min(maxWidth, frame.width))
  const destH = Math.max(1, Math.round((srcH * destW) / frame.width))

  const decoded = bitmapCache
    ? await bitmapCache.acquire(frame)
    : await decodeFrameBlob(frame)
  try {
    if (signal?.aborted) return
    if (targetCanvas.width !== destW || targetCanvas.height !== destH) {
      targetCanvas.width = destW
      targetCanvas.height = destH
    }
    const ctx = targetCanvas.getContext("2d")
    if (!ctx) return

    const shouldBurnSubtitle =
      config.burnExternalSubtitles &&
      frame.subtitleEnabled &&
      frame.subtitleText.trim().length > 0

    if (shouldBurnSubtitle) {
      if (bitmapCache) {
        const burned = bitmapCache.getOrRenderBurnedFrame(
          frame,
          decoded.source,
          config.subtitleStyle
        )
        if (burned) {
          ctx.drawImage(burned, 0, srcY, frame.width, srcH, 0, 0, destW, destH)
          return
        }
      }
      const scratch =
        typeof OffscreenCanvas !== "undefined"
          ? new OffscreenCanvas(frame.width, frame.height)
          : document.createElement("canvas")
      scratch.width = frame.width
      scratch.height = frame.height
      const sCtx = scratch.getContext("2d") as SubtitleCanvasContext2D | null
      if (sCtx) {
        sCtx.drawImage(decoded.source, 0, 0, frame.width, frame.height)
        drawSubtitleOverlay(
          sCtx,
          frame.width,
          frame.height,
          frame.subtitleText,
          config.subtitleStyle
        )
        ctx.drawImage(scratch, 0, srcY, frame.width, srcH, 0, 0, destW, destH)
        scratch.width = 0
        scratch.height = 0
        return
      }
    }

    ctx.drawImage(decoded.source, 0, srcY, frame.width, srcH, 0, 0, destW, destH)
  } finally {
    decoded.dispose()
  }
}

async function paintStitchedSlicesOntoContext(
  ctx: SubtitleCanvasContext2D,
  frames: readonly StitchFrame[],
  config: StitchConfig,
  layout: StitchLayoutResult,
  options: RenderStitchOptions
): Promise<void> {
  ctx.fillStyle = config.gapStyle === "card" ? "#0d0f14" : "#16181f"
  ctx.fillRect(0, 0, layout.outputWidth, layout.outputHeight)

  const frameMap = new Map<string, StitchFrame>()
  for (const frame of frames) {
    frameMap.set(frame.id, frame)
  }

  let scratchCanvas: OffscreenCanvas | HTMLCanvasElement | null = null
  let scratchCtx: SubtitleCanvasContext2D | null = null

  try {
    for (let i = 0; i < layout.slices.length; i++) {
      if (options.signal?.aborted) {
        throw new DOMException("拼图渲染已取消", "AbortError")
      }
      const slice = layout.slices[i]
      const frame = frameMap.get(slice.frameId)
      if (!frame) continue

      const decoded = options.bitmapCache
        ? await options.bitmapCache.acquire(frame, { forExport: options.forExport === true })
        : await decodeFrameBlob(frame)
      try {
        if (options.signal?.aborted) {
          throw new DOMException("拼图渲染已取消", "AbortError")
        }

        const shouldBurnSubtitle =
          config.burnExternalSubtitles &&
          frame.subtitleEnabled &&
          frame.subtitleText.trim().length > 0

        if (shouldBurnSubtitle) {
          if (!scratchCanvas) {
            scratchCanvas =
              typeof OffscreenCanvas !== "undefined"
                ? new OffscreenCanvas(frame.width, frame.height)
                : document.createElement("canvas")
            scratchCtx = scratchCanvas.getContext("2d") as SubtitleCanvasContext2D | null
          }
          if (scratchCanvas && scratchCtx) {
            if (
              scratchCanvas.width !== frame.width ||
              scratchCanvas.height !== frame.height
            ) {
              scratchCanvas.width = frame.width
              scratchCanvas.height = frame.height
            } else {
              scratchCtx.clearRect(0, 0, frame.width, frame.height)
            }
            scratchCtx.drawImage(decoded.source, 0, 0, frame.width, frame.height)
            drawSubtitleOverlay(
              scratchCtx,
              frame.width,
              frame.height,
              frame.subtitleText,
              config.subtitleStyle
            )
            ctx.drawImage(
              scratchCanvas,
              slice.srcX,
              slice.srcY,
              slice.srcW,
              slice.srcH,
              slice.destX,
              slice.destY,
              slice.destW,
              slice.destH
            )
            continue
          }
        }

        ctx.drawImage(
          decoded.source,
          slice.srcX,
          slice.srcY,
          slice.srcW,
          slice.srcH,
          slice.destX,
          slice.destY,
          slice.destW,
          slice.destH
        )
      } finally {
        decoded.dispose()
      }
    }
  } finally {
    if (scratchCanvas) {
      scratchCanvas.width = 0
      scratchCanvas.height = 0
    }
  }

  if (layout.footerHeight > 0 && config.attributionText.trim()) {
    const footerY = layout.outputHeight - layout.footerHeight
    ctx.fillStyle = "#101218"
    ctx.fillRect(0, footerY, layout.outputWidth, layout.footerHeight)
    ctx.fillStyle = "rgba(255, 255, 255, 0.72)"
    const fontSize = Math.max(10, Math.round(layout.footerHeight * 0.38))
    ctx.font = `500 ${fontSize}px "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif`
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(
      config.attributionText.trim(),
      layout.outputWidth / 2,
      footerY + layout.footerHeight / 2,
      Math.max(16, layout.outputWidth - 24)
    )
  }
}

/**
 * Renders the stitched long image onto an `HTMLCanvasElement`, reusing `options.bitmapCache`
 * when provided or decoding/disposing one frame at a time when uncached, and respecting `AbortSignal`.
 */
export async function renderStitchedCanvas(
  frames: readonly StitchFrame[],
  config: StitchConfig,
  options: RenderStitchOptions = {}
): Promise<RenderedStitchResult> {
  const layout = computeStitchLayout(frames, config, {
    maxWidthOverride: options.maxWidthOverride
  })
  const canvas = document.createElement("canvas")
  if (layout.outputWidth <= 0 || layout.outputHeight <= 0) {
    canvas.width = 1
    canvas.height = 1
    return { canvas, layout }
  }

  canvas.width = layout.outputWidth
  canvas.height = layout.outputHeight
  const ctx = canvas.getContext("2d")
  if (!ctx) {
    throw new Error("无法创建拼图画布上下文")
  }

  await paintStitchedSlicesOntoContext(ctx, frames, config, layout, {
    forExport: true,
    ...options
  })
  return { canvas, layout }
}

/**
 * Renders the stitched long image onto an `OffscreenCanvas` (when supported) and encodes it
 * asynchronously off the main thread via `OffscreenCanvas.convertToBlob()`, avoiding giant
 * main-thread DOM canvas backing stores and blocking PNG/JPEG compression stalls.
 * Falls back cleanly to `renderStitchedCanvas` + `canvasToBlob`.
 */
export async function renderStitchedBlob(
  frames: readonly StitchFrame[],
  config: StitchConfig,
  format: ImageFormat,
  jpegQualityPct = 92,
  options: RenderStitchOptions = {}
): Promise<RenderedStitchBlobResult> {
  const layout = computeStitchLayout(frames, config, {
    maxWidthOverride: options.maxWidthOverride
  })
  if (layout.outputWidth <= 0 || layout.outputHeight <= 0 || layout.slices.length === 0) {
    return {
      blob: new Blob([], { type: format === "jpeg" ? "image/jpeg" : "image/png" }),
      layout
    }
  }

  const canOffscreen =
    typeof OffscreenCanvas !== "undefined" &&
    typeof OffscreenCanvas.prototype.convertToBlob === "function" &&
    (typeof CanvasRenderingContext2D === "undefined" ||
      Function.prototype.toString
        .call(CanvasRenderingContext2D.prototype.drawImage)
        .includes("[native code]"))

  const exportOpts: RenderStitchOptions = {
    forExport: true,
    ...options
  }

  if (canOffscreen) {
    const offscreen = new OffscreenCanvas(layout.outputWidth, layout.outputHeight)
    const octx = offscreen.getContext("2d")
    if (octx) {
      try {
        await paintStitchedSlicesOntoContext(octx, frames, config, layout, exportOpts)
        if (exportOpts.signal?.aborted) {
          throw new DOMException("拼图渲染已取消", "AbortError")
        }
        const blob = await canvasToBlob(offscreen, format, jpegQualityPct)
        if (exportOpts.signal?.aborted) {
          throw new DOMException("拼图渲染已取消", "AbortError")
        }
        return { blob, layout }
      } finally {
        offscreen.width = 0
        offscreen.height = 0
      }
    }
  }

  const { canvas } = await renderStitchedCanvas(frames, config, exportOpts)
  try {
    if (exportOpts.signal?.aborted) {
      throw new DOMException("拼图渲染已取消", "AbortError")
    }
    const blob = await canvasToBlob(canvas, format, jpegQualityPct)
    if (exportOpts.signal?.aborted) {
      throw new DOMException("拼图渲染已取消", "AbortError")
    }
    return { blob, layout }
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}

/**
 * Renders a lightweight downsampled preview directly onto an existing `targetCanvas`
 * using `bitmapCache` (zero intermediate DOM canvas creation!).
 */
export async function renderStitchedPreviewIntoCanvas(
  frames: readonly StitchFrame[],
  config: StitchConfig,
  targetCanvas: HTMLCanvasElement,
  maxWidth = 160,
  options: Omit<RenderStitchOptions, "maxWidthOverride"> = {}
): Promise<StitchLayoutResult> {
  const layout = computeStitchLayout(frames, config, {
    maxWidthOverride: maxWidth
  })
  if (layout.outputWidth <= 0 || layout.outputHeight <= 0) {
    return layout
  }
  if (
    targetCanvas.width !== layout.outputWidth ||
    targetCanvas.height !== layout.outputHeight
  ) {
    targetCanvas.width = layout.outputWidth
    targetCanvas.height = layout.outputHeight
  }
  const ctx = targetCanvas.getContext("2d")
  if (!ctx) return layout

  await paintStitchedSlicesOntoContext(ctx, frames, config, layout, {
    ...options,
    forExport: false,
    maxWidthOverride: maxWidth
  })
  return layout
}
