import type { SubtitleRenderStyle } from "../shared/settings"
import { clampNumber } from "../shared/settings"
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
  globalSubtitleHeightPct: 16,
  globalBottomOffsetPct: 0,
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

export function computeStitchLayout(
  frames: readonly StitchFrameMeta[],
  config: StitchConfig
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
  const widthCap = config.exportWidthMode === "original" ? 1920 : 1280
  const baseWidth = Math.max(1, Math.min(widthCap, maxSourceWidth))
  const baseGapPx = getGapPixels(config.gapStyle)

  const rawSlices = visibleFrames.map((frame) => {
    const range = resolveFrameCropRange(frame, config)
    const srcY = Math.round((frame.height * range.topPct) / 100)
    const srcBottom = Math.round((frame.height * range.bottomPct) / 100)
    const srcH = Math.max(1, Math.min(frame.height - srcY, srcBottom - srcY))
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

  const baseFooterHeight =
    config.showAttributionFooter && config.attributionText.trim()
      ? Math.round(clampNumber(baseWidth * 0.042, 36, 60))
      : 0

  const totalGaps = Math.max(0, rawSlices.length - 1) * baseGapPx
  const originalHeight =
    rawSlices.reduce((acc, s) => acc + s.destH, 0) + totalGaps + baseFooterHeight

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
  const outputWidth = Math.max(1, Math.floor(baseWidth * scaleFactor))
  const gapPx = baseGapPx > 0 ? Math.max(1, Math.floor(baseGapPx * scaleFactor)) : 0
  const footerHeight =
    baseFooterHeight > 0 ? Math.max(24, Math.floor(baseFooterHeight * scaleFactor)) : 0

  const slices: StitchSliceLayout[] = []
  let cursorY = 0
  for (let i = 0; i < rawSlices.length; i++) {
    const item = rawSlices[i]
    const destH = Math.max(1, Math.floor(item.destH * scaleFactor))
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

  const outputHeight = Math.min(MAX_CANVAS_HEIGHT, cursorY + footerHeight)

  return {
    outputWidth,
    outputHeight,
    originalWidth: baseWidth,
    originalHeight,
    gapPx,
    footerHeight,
    slices,
    wasScaledForLimit,
    scaleFactor
  }
}

function loadImageFromUrl(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error("无法加载帧图像"))
    img.src = url
  })
}

export interface RenderedStitchResult {
  canvas: HTMLCanvasElement
  layout: StitchLayoutResult
}

export async function renderStitchedCanvas(
  frames: readonly StitchFrame[],
  config: StitchConfig
): Promise<RenderedStitchResult> {
  const layout = computeStitchLayout(frames, config)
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

  const loadedImages = await Promise.all(
    layout.slices.map(async (slice) => {
      const frame = frameMap.get(slice.frameId)!
      const img = await loadImageFromUrl(frame.objectUrl)
      return { slice, frame, img }
    })
  )

  // Reusable scratch canvas when burning external CC/AI subtitles before cropping
  let scratchCanvas: HTMLCanvasElement | null = null
  let scratchCtx: CanvasRenderingContext2D | null = null

  for (const { slice, frame, img } of loadedImages) {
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
        scratchCtx.drawImage(img, 0, 0, frame.width, frame.height)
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
      img,
      slice.srcX,
      slice.srcY,
      slice.srcW,
      slice.srcH,
      slice.destX,
      slice.destY,
      slice.destW,
      slice.destH
    )
  }

  if (layout.footerHeight > 0 && config.attributionText.trim()) {
    const footerY = layout.outputHeight - layout.footerHeight
    ctx.fillStyle = "#101218"
    ctx.fillRect(0, footerY, layout.outputWidth, layout.footerHeight)
    ctx.fillStyle = "rgba(255, 255, 255, 0.72)"
    const fontSize = Math.max(12, Math.round(layout.footerHeight * 0.38))
    ctx.font = `500 ${fontSize}px "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif`
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(
      config.attributionText.trim(),
      layout.outputWidth / 2,
      footerY + layout.footerHeight / 2,
      layout.outputWidth - 32
    )
  }

  return { canvas, layout }
}
