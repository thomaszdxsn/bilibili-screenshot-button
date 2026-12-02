import {
  clampNumber,
  DEFAULT_STITCH_BOTTOM_OFFSET_PCT,
  DEFAULT_STITCH_SUBTITLE_HEIGHT_PCT,
  type SubtitleRenderStyle
} from "../shared/settings"
import { drawSubtitleOverlay } from "./subtitle-adapter"

export const MAX_STITCH_FRAMES = 20
export const MAX_CANVAS_HEIGHT = 16384
export const MAX_CANVAS_AREA = 120_000_000
export const MIN_SUBTITLE_SLICE_PCT = 4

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
    // Reduce tallest slice(s) by 1px until strictly within integer budget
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

interface DecodedImageHandle {
  source: CanvasImageSource
  dispose: () => void
}

async function decodeFrameBlob(frame: StitchFrame): Promise<DecodedImageHandle> {
  if (typeof createImageBitmap === "function") {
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

export interface RenderStitchOptions {
  maxWidthOverride?: number
  signal?: AbortSignal
}

export interface RenderedStitchResult {
  canvas: HTMLCanvasElement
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
  signal?: AbortSignal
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

  const decoded = await decodeFrameBlob(frame)
  try {
    if (signal?.aborted) return
    targetCanvas.width = destW
    targetCanvas.height = destH
    const ctx = targetCanvas.getContext("2d")
    if (!ctx) return

    const shouldBurnSubtitle =
      config.burnExternalSubtitles &&
      frame.subtitleEnabled &&
      frame.subtitleText.trim().length > 0

    if (shouldBurnSubtitle) {
      const scratch = document.createElement("canvas")
      scratch.width = frame.width
      scratch.height = frame.height
      const sCtx = scratch.getContext("2d")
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

/**
 * Renders the stitched long image sequentially — decoding and disposing one frame at a time
 * (`ImageBitmap.close()`) so peak RAM stays tiny even for 20×4K queues, and respecting
 * cancellation (`AbortSignal`) for single-flight preview rendering.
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

  ctx.fillStyle = config.gapStyle === "card" ? "#0d0f14" : "#16181f"
  ctx.fillRect(0, 0, layout.outputWidth, layout.outputHeight)

  const frameMap = new Map<string, StitchFrame>()
  for (const frame of frames) {
    frameMap.set(frame.id, frame)
  }

  // Reusable scratch canvas when burning external CC/AI subtitles before cropping
  let scratchCanvas: HTMLCanvasElement | null = null
  let scratchCtx: CanvasRenderingContext2D | null = null

  try {
    for (const slice of layout.slices) {
      if (options.signal?.aborted) {
        throw new DOMException("拼图渲染已取消", "AbortError")
      }
      const frame = frameMap.get(slice.frameId)
      if (!frame) continue

      const decoded = await decodeFrameBlob(frame)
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
            scratchCanvas = document.createElement("canvas")
            scratchCtx = scratchCanvas.getContext("2d")
          }
          if (scratchCanvas && scratchCtx) {
            scratchCanvas.width = frame.width
            scratchCanvas.height = frame.height
            scratchCtx.clearRect(0, 0, frame.width, frame.height)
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

  return { canvas, layout }
}
