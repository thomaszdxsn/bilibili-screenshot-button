import type { SubtitleRenderStyle } from "../shared/settings"
import { stripBilibiliTitleSuffix } from "./exporter"
import { drawSubtitleOverlay, extractVisibleSubtitle } from "./subtitle-adapter"

export interface VideoMetadata {
  title: string
  bvid: string
  upName: string
  videoKey: string
}

export interface CapturedFrameResult {
  canvas: HTMLCanvasElement
  width: number
  height: number
  currentTimeSec: number
  detectedSubtitle: string
}

export interface CaptureOptions {
  overlaySubtitle?: boolean
  subtitleStyle?: SubtitleRenderStyle
  subtitleRoot?: Document | Element
}

export function extractBvidFromUrl(urlStr: string): string {
  const match = urlStr.match(/\/video\/(BV[0-9A-Za-z]+)/i)
  return match ? match[1] : ""
}

export function getVideoKeyFromUrl(urlStr: string): string {
  try {
    const parsed = new URL(urlStr)
    const p = parsed.searchParams.get("p")
    const bvid = parsed.searchParams.get("bvid")
    const parts = [parsed.pathname]
    if (bvid) parts.push(`bvid=${bvid}`)
    if (p) parts.push(`p=${p}`)
    return parts.join("|")
  } catch {
    return urlStr
  }
}

export function getVideoMetadata(doc: Document = document): VideoMetadata {
  const rawTitle =
    doc.querySelector("h1.video-title")?.textContent?.trim() ||
    doc.querySelector(".video-info-title-inner h1")?.textContent?.trim() ||
    doc.title ||
    "bilibili_video"

  const upName =
    doc.querySelector(".up-name")?.textContent?.trim() ||
    doc.querySelector(".up-info-container .up-name")?.textContent?.trim() ||
    doc.querySelector('meta[name="author"]')?.getAttribute("content")?.trim() ||
    ""

  const href = typeof window !== "undefined" ? window.location.href : ""
  const bvid =
    extractBvidFromUrl(href) ||
    new URLSearchParams(typeof window !== "undefined" ? window.location.search : "").get(
      "bvid"
    ) ||
    ""

  return {
    title: stripBilibiliTitleSuffix(rawTitle),
    bvid,
    upName,
    videoKey: getVideoKeyFromUrl(href)
  }
}

export function resolvePlayerSubtitleRoot(
  video: HTMLVideoElement,
  explicitRoot?: Document | Element
): Document | Element {
  if (explicitRoot) return explicitRoot
  return (
    video.closest(".bpx-player-container") ||
    video.closest(".bpx-player-primary-area") ||
    video.closest("#bilibili-player") ||
    document
  )
}

export function captureVideoFrame(
  video: HTMLVideoElement,
  options: CaptureOptions = {}
): CapturedFrameResult {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    throw new Error("视频画面尚未加载完成，请稍候再试")
  }

  const width = video.videoWidth
  const height = video.videoHeight
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height

  const ctx = canvas.getContext("2d")
  if (!ctx) {
    throw new Error("无法创建绘图上下文")
  }

  ctx.drawImage(video, 0, 0, width, height)

  const subtitleRoot = resolvePlayerSubtitleRoot(video, options.subtitleRoot)
  const detectedSubtitle = extractVisibleSubtitle(subtitleRoot)
  if (options.overlaySubtitle && detectedSubtitle) {
    drawSubtitleOverlay(
      ctx,
      width,
      height,
      detectedSubtitle,
      options.subtitleStyle ?? "outline"
    )
  }

  return {
    canvas,
    width,
    height,
    currentTimeSec: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    detectedSubtitle
  }
}
