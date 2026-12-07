import type { FilenameTemplate, ImageFormat } from "../shared/settings"

const BILIBILI_TITLE_SUFFIX_RE =
  /(?:_哔哩哔哩_bilibili|-哔哩哔哩_bilibili|_哔哩哔哩|-哔哩哔哩|_bilibili)\s*$/i

const ILLEGAL_FILENAME_CHARS_RE = /[\\/:*?"<>|\u0000-\u001f\u007f]+/g

export function stripBilibiliTitleSuffix(rawTitle: string): string {
  return rawTitle.replace(BILIBILI_TITLE_SUFFIX_RE, "").trim()
}

export function sanitizeFilename(raw: string, maxLength = 60): string {
  const cleaned = stripBilibiliTitleSuffix(raw)
    .replace(ILLEGAL_FILENAME_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "")

  if (!cleaned) {
    return "bilibili_video"
  }

  const chars = Array.from(cleaned)
  if (chars.length <= maxLength) {
    return cleaned
  }
  return (
    chars
      .slice(0, maxLength)
      .join("")
      .replace(/[\s.]+$/g, "") || "bilibili_video"
  )
}

export function formatMediaTime(seconds: number, separator = "-"): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const secs = safe % 60
  const mm = String(minutes).padStart(2, "0")
  const ss = String(secs).padStart(2, "0")
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}${separator}${mm}${separator}${ss}`
  }
  return `${mm}${separator}${ss}`
}

export function formatDisplayTime(seconds: number): string {
  return formatMediaTime(seconds, ":")
}

/**
 * Formats seconds for Clip Bar inputs/status with 0.1s precision whenever non-integer
 * (e.g. `8.3` -> `"00:08.3"`, `20` -> `"00:20"`), matching `parseDisplayTime` losslessly.
 */
export function formatClipInputTime(seconds: number, forceTenths = false): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 10) / 10 : 0
  const totalTenths = Math.round(safe * 10)
  const tenths = totalTenths % 10
  const wholeSec = Math.floor(totalTenths / 10)
  const base = formatMediaTime(wholeSec, ":")
  if (tenths !== 0 || forceTenths) {
    return `${base}.${tenths}`
  }
  return base
}

export function parseDisplayTime(input: string): number | null {
  const trimmed = input.trim()
  if (!trimmed) return null

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed)
    return Number.isFinite(val) && val >= 0 ? val : null
  }

  const parts = trimmed.split(":")
  if (parts.length < 2 || parts.length > 3) return null
  if (parts.some((p) => !/^\d+(?:\.\d+)?$/.test(p))) return null

  const nums = parts.map(Number)
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null

  if (nums.length === 2) {
    const [m, s] = nums
    if (s >= 60) return null
    return m * 60 + s
  }
  const [h, m, s] = nums
  if (m >= 60 || s >= 60) return null
  return h * 3600 + m * 60 + s
}

export function formatTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

export interface ScreenshotFilenameInput {
  template: FilenameTemplate
  title: string
  bvid?: string
  currentTimeSec: number
  format: ImageFormat
  now?: Date
}

export function buildScreenshotFilename(input: ScreenshotFilenameInput): string {
  const ext = input.format === "jpeg" ? "jpg" : "png"
  const safeTitle = sanitizeFilename(input.title, 60)
  const timeStr = formatMediaTime(input.currentTimeSec, "-")

  switch (input.template) {
    case "{bvid}_{time}": {
      const id = input.bvid ? sanitizeFilename(input.bvid, 32) : safeTitle
      return `${id}_${timeStr}.${ext}`
    }
    case "bilibili_{timestamp}":
      return `bilibili_${formatTimestamp(input.now)}.${ext}`
    case "{title}_{time}":
    default:
      return `${safeTitle}_${timeStr}.${ext}`
  }
}

export function buildStitchFilename(
  title: string,
  format: ImageFormat,
  now: Date = new Date()
): string {
  const ext = format === "jpeg" ? "jpg" : "png"
  const safeTitle = sanitizeFilename(title, 50)
  return `${safeTitle}_stitch_${formatTimestamp(now)}.${ext}`
}

export function buildClipFilename(
  title: string,
  startSec: number,
  endSec: number,
  ext: "mp4" | "webm" = "mp4"
): string {
  const safeTitle = sanitizeFilename(title, 50)
  return `${safeTitle}_clip_${formatMediaTime(startSec, "-")}_${formatMediaTime(
    endSec,
    "-"
  )}.${ext}`
}

export function canvasToBlob(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  format: ImageFormat,
  jpegQualityPct = 90
): Promise<Blob> {
  const mimeType = format === "jpeg" ? "image/jpeg" : "image/png"
  const quality =
    format === "jpeg"
      ? Math.min(0.98, Math.max(0.7, jpegQualityPct / 100))
      : undefined

  const maybeOffscreen = canvas as OffscreenCanvas
  if (typeof maybeOffscreen.convertToBlob === "function") {
    return maybeOffscreen.convertToBlob({ type: mimeType, quality })
  }

  return new Promise((resolve, reject) => {
    ;(canvas as HTMLCanvasElement).toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Canvas 导出失败，请重试"))
          return
        }
        resolve(blob)
      },
      mimeType,
      quality
    )
  })
}

export class ClipboardWriteError extends Error {
  public readonly kind: "permission" | "unsupported" | "encoding"
  constructor(message: string, kind: "permission" | "unsupported" | "encoding") {
    super(message)
    this.name = "ClipboardWriteError"
    this.kind = kind
  }
}

/**
 * Initiates `navigator.clipboard.write()` synchronously inside the user-gesture call stack
 * using an async `Promise<Blob>` inside `ClipboardItem({ "image/png": pngBlobPromise })`.
 * This preserves transient user activation even for slow 4K/stitched canvas encoding and
 * always encodes as `image/png` so Chrome/WeChat/Feishu/Notion paste reliably.
 */
export async function copyPngPromiseToClipboard(
  pngBlobPromise: Promise<Blob>
): Promise<Blob> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    // Prevent unhandled rejection if caller passed an already-started promise
    pngBlobPromise.catch(() => {})
    throw new ClipboardWriteError(
      "当前页面环境不支持图片剪贴板写入，请点击保存 PNG",
      "unsupported"
    )
  }

  let resolvedBlob: Blob | null = null
  const trackedPromise = pngBlobPromise.then((blob) => {
    resolvedBlob = blob
    return blob
  })

  try {
    const item = new ClipboardItem({ "image/png": trackedPromise })
    await navigator.clipboard.write([item])
    return resolvedBlob ?? (await trackedPromise)
  } catch (err) {
    const name = err instanceof Error ? err.name : ""
    if (name === "NotAllowedError" || name === "SecurityError") {
      throw new ClipboardWriteError(
        "剪贴板写入被浏览器拒绝（页面失焦或嵌入帧权限受限），请改用「保存 PNG」",
        "permission"
      )
    }
    if (err instanceof ClipboardWriteError) {
      throw err
    }
    throw new ClipboardWriteError(
      err instanceof Error ? `复制失败：${err.message}` : "复制到剪贴板失败，请改用保存 PNG",
      "encoding"
    )
  }
}

export function copyCanvasToClipboard(canvas: HTMLCanvasElement): Promise<Blob> {
  return copyPngPromiseToClipboard(canvasToBlob(canvas, "png"))
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  link.style.display = "none"
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => {
    URL.revokeObjectURL(url)
  }, 15_000)
}

export function isEditableElement(node: EventTarget | null): boolean {
  if (!node || typeof node !== "object") return false
  const el = node as Partial<HTMLElement>
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toUpperCase()
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      return true
    }
    // Known Bilibili custom/closed-shadow comment & search host elements
    if (
      tag === "BILI-COMMENTS" ||
      tag === "BILI-COMMENT-BOX" ||
      tag === "BILI-RICH-TEXT"
    ) {
      return true
    }
  }
  if (el.isContentEditable === true) {
    return true
  }
  if (typeof el.getAttribute === "function") {
    const attr = el.getAttribute("contenteditable")
    if (attr !== null && attr.toLowerCase() !== "false") {
      return true
    }
    const role = el.getAttribute("role")
    if (role === "textbox" || role === "combobox" || role === "searchbox") {
      return true
    }
  }
  return false
}

export function isEditableEvent(
  event: Pick<KeyboardEvent, "target"> & { composedPath?: () => EventTarget[] }
): boolean {
  if (isEditableElement(event.target)) return true
  if (typeof event.composedPath === "function") {
    for (const node of event.composedPath()) {
      if (isEditableElement(node)) return true
    }
  }
  return false
}
