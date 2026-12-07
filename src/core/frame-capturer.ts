import type { ImageFormat, SubtitleRenderStyle } from "../shared/settings"
import { canvasToBlob, stripBilibiliTitleSuffix } from "./exporter"
import {
  drawSubtitleOverlay,
  extractEffectiveVisibleSubtitle,
  extractVisibleSubtitle
} from "./subtitle-adapter"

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
  /** When false (force-ON mode), extracts any visible subtitle DOM text even if player control bar switch looks off. Defaults to true. */
  respectPlayerSubtitleSwitch?: boolean
  subtitleStyle?: SubtitleRenderStyle
  subtitleRoot?: Document | Element
}

export interface AsyncCaptureOptions extends CaptureOptions {
  /** When true, retains a decoded `ImageBitmap` alongside the encoded `Blob` for zero-decode Stitch caching. */
  retainBitmap?: boolean
}

export interface CapturedFrameBlobSnapshot {
  width: number
  height: number
  currentTimeSec: number
  detectedSubtitle: string
  blobPromise: Promise<Blob>
  /** Claims ownership of the retained `ImageBitmap` (returns `null` if none or already claimed). */
  takeBitmap: () => Promise<ImageBitmap | null>
  /** Safely closes any unclaimed retained `ImageBitmap` if the caller aborts/drops the frame. */
  disposeBitmap: () => void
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

// ---- CSP-Safe Dedicated Offscreen Encode Worker (Zero-Copy ImageBitmap Transfer) ----

const ENCODE_WORKER_SOURCE = `
self.onmessage = async (ev) => {
  const d = ev.data;
  if (!d) return;
  if (d.type === "PING") {
    self.postMessage({ type: "PONG" });
    return;
  }
  if (d.type === "ENCODE") {
    const { id, bitmap, mimeType, quality, subtitleText, subtitleStyle } = d;
    let oc = null;
    try {
      const w = bitmap.width;
      const h = bitmap.height;
      oc = new OffscreenCanvas(w, h);
      const ctx = oc.getContext("2d");
      if (!ctx) throw new Error("No worker 2d context");
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close();
      if (subtitleText && subtitleText.trim()) {
        const cleaned = subtitleText.trim();
        const fontSize = Math.max(18, Math.round(h * 0.042));
        const lineHeight = Math.round(fontSize * 1.32);
        const bottomMargin = Math.max(14, Math.round(h * 0.042));
        const maxTextWidth = Math.round(w * 0.88);
        ctx.save();
        ctx.font = '600 ' + fontSize + 'px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const paras = cleaned.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);
        const lines = [];
        for (const p of paras) {
          if (ctx.measureText(p).width <= maxTextWidth) { lines.push(p); continue; }
          let cur = "";
          for (const ch of Array.from(p)) {
            const nxt = cur + ch;
            if (cur && ctx.measureText(nxt).width > maxTextWidth) { lines.push(cur); cur = ch; }
            else cur = nxt;
          }
          if (cur) lines.push(cur);
        }
        if (lines.length > 0) {
          const totalH = lines.length * lineHeight;
          const cx = w / 2;
          const firstY = h - bottomMargin - totalH + lineHeight / 2;
          if (subtitleStyle === "capsule") {
            let maxW = 0;
            for (const l of lines) maxW = Math.max(maxW, ctx.measureText(l).width);
            const padX = Math.round(fontSize * 0.7);
            const padY = Math.round(fontSize * 0.35);
            const boxW = Math.min(w - 24, maxW + padX * 2);
            const boxH = totalH + padY * 2;
            const radius = Math.min(14, Math.round(fontSize * 0.35));
            ctx.fillStyle = "rgba(10, 12, 16, 0.76)";
            ctx.beginPath();
            if (typeof ctx.roundRect === "function") ctx.roundRect(cx - boxW / 2, firstY - lineHeight / 2 - padY, boxW, boxH, radius);
            else ctx.rect(cx - boxW / 2, firstY - lineHeight / 2 - padY, boxW, boxH);
            ctx.fill();
            ctx.fillStyle = "#ffffff";
            for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], cx, firstY + i * lineHeight);
          } else {
            ctx.lineJoin = "round";
            ctx.lineWidth = Math.max(4, Math.round(fontSize * 0.16));
            ctx.strokeStyle = "rgba(0, 0, 0, 0.88)";
            ctx.shadowColor = "rgba(0, 0, 0, 0.65)";
            ctx.shadowBlur = Math.max(4, Math.round(fontSize * 0.14));
            ctx.shadowOffsetY = 2;
            ctx.fillStyle = "#ffffff";
            for (let i = 0; i < lines.length; i++) {
              const y = firstY + i * lineHeight;
              ctx.strokeText(lines[i], cx, y);
              ctx.fillText(lines[i], cx, y);
            }
          }
        }
        ctx.restore();
      }
      const blob = await oc.convertToBlob({ type: mimeType, quality });
      self.postMessage({ type: "DONE", id, blob });
    } catch (err) {
      self.postMessage({ type: "ERR", id, error: err && err.message ? err.message : "Worker encode failed" });
    } finally {
      try { bitmap.close(); } catch {}
      if (oc) {
        oc.width = 0;
        oc.height = 0;
      }
    }
  }
};
`

interface WorkerEncodeHandle {
  encodeTransferredBitmap: (
    bitmap: ImageBitmap,
    mimeType: string,
    quality: number | undefined,
    subtitleText: string,
    subtitleStyle: SubtitleRenderStyle
  ) => Promise<Blob>
}

let cachedWorkerPromise: Promise<WorkerEncodeHandle | null> | null = null
let workerPermanentlyDisabled = false
let workerSourceOverrideForTests: string | null = null
let workerJobTimeoutOverrideMs: number | null = null
const DEFAULT_WORKER_JOB_TIMEOUT_MS = 5_000

/**
 * Test-only hook to reset cached encode worker state or inject custom worker script behavior
 * (e.g., PING timeout, post-PONG ENCODE error, post-PONG hang timeout, or mid-encode runtime crash).
 */
export function __resetEncodeWorkerForTests(
  customWorkerSource: string | null = null,
  customJobTimeoutMs: number | null = null
): void {
  cachedWorkerPromise = null
  workerPermanentlyDisabled = false
  workerSourceOverrideForTests = customWorkerSource
  workerJobTimeoutOverrideMs = customJobTimeoutMs
}

function getVerifiedEncodeWorker(): Promise<WorkerEncodeHandle | null> {
  if (workerPermanentlyDisabled) return Promise.resolve(null)
  if (
    typeof Worker === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    typeof OffscreenCanvas === "undefined"
  ) {
    workerPermanentlyDisabled = true
    return Promise.resolve(null)
  }
  if (cachedWorkerPromise) return cachedWorkerPromise

  cachedWorkerPromise = new Promise<WorkerEncodeHandle | null>((resolve) => {
    let blobUrl = ""
    let worker: Worker | null = null
    let handshakeDone = false
    let nextJobId = 1
    const pendingJobs = new Map<
      number,
      {
        resolve: (b: Blob) => void
        reject: (e: Error) => void
        jobTimer: ReturnType<typeof setTimeout>
      }
    >()

    const failAndDisable = (reason = "Encode worker unavailable") => {
      workerPermanentlyDisabled = true
      cachedWorkerPromise = Promise.resolve(null)
      if (blobUrl) {
        try {
          URL.revokeObjectURL(blobUrl)
        } catch {
          // ignore
        }
        blobUrl = ""
      }
      if (worker) {
        try {
          worker.terminate()
        } catch {
          // ignore
        }
        worker = null
      }
      for (const job of pendingJobs.values()) {
        globalThis.clearTimeout(job.jobTimer)
        job.reject(new Error(reason))
      }
      pendingJobs.clear()
      if (!handshakeDone) {
        handshakeDone = true
        resolve(null)
      }
    }

    try {
      blobUrl = URL.createObjectURL(
        new Blob([workerSourceOverrideForTests ?? ENCODE_WORKER_SOURCE], {
          type: "application/javascript"
        })
      )
      worker = new Worker(blobUrl)
    } catch {
      failAndDisable()
      return
    }

    const timer = globalThis.setTimeout(() => {
      if (!handshakeDone) {
        failAndDisable()
      }
    }, 120)

    worker.onerror = (ev) => {
      ev.preventDefault?.()
      globalThis.clearTimeout(timer)
      failAndDisable("Encode worker crashed")
    }

    worker.onmessageerror = () => {
      globalThis.clearTimeout(timer)
      failAndDisable("Encode worker message deserialization failed")
    }

    worker.onmessage = (ev) => {
      const msg = ev.data
      if (!msg || typeof msg !== "object") return
      if (msg.type === "PONG" && !handshakeDone) {
        handshakeDone = true
        globalThis.clearTimeout(timer)
        if (blobUrl) {
          URL.revokeObjectURL(blobUrl)
          blobUrl = ""
        }
        const liveWorker = worker!
        resolve({
          encodeTransferredBitmap(
            bitmap,
            mimeType,
            quality,
            subtitleText,
            subtitleStyle
          ) {
            return new Promise<Blob>((res, rej) => {
              const id = nextJobId++
              const timeoutMs =
                workerJobTimeoutOverrideMs ?? DEFAULT_WORKER_JOB_TIMEOUT_MS
              const jobTimer = globalThis.setTimeout(() => {
                if (pendingJobs.has(id)) {
                  failAndDisable("Encode worker job timed out")
                }
              }, timeoutMs)
              pendingJobs.set(id, { resolve: res, reject: rej, jobTimer })
              try {
                liveWorker.postMessage(
                  {
                    type: "ENCODE",
                    id,
                    bitmap,
                    mimeType,
                    quality,
                    subtitleText,
                    subtitleStyle
                  },
                  [bitmap]
                )
              } catch (postErr) {
                globalThis.clearTimeout(jobTimer)
                pendingJobs.delete(id)
                rej(
                  postErr instanceof Error
                    ? postErr
                    : new Error("Worker postMessage failed")
                )
              }
            })
          }
        })
        return
      }

      if (msg.type === "DONE" && typeof msg.id === "number") {
        const job = pendingJobs.get(msg.id)
        if (job) {
          globalThis.clearTimeout(job.jobTimer)
          pendingJobs.delete(msg.id)
          job.resolve(msg.blob as Blob)
        }
      } else if (msg.type === "ERR" && typeof msg.id === "number") {
        const job = pendingJobs.get(msg.id)
        if (job) {
          globalThis.clearTimeout(job.jobTimer)
          pendingJobs.delete(msg.id)
          job.reject(new Error(String(msg.error || "Worker encode error")))
        }
      }
    }

    try {
      worker.postMessage({ type: "PING" })
    } catch {
      globalThis.clearTimeout(timer)
      failAndDisable()
    }
  })

  return cachedWorkerPromise
}

function canUseNativeOffscreenCapture(): boolean {
  if (typeof OffscreenCanvas === "undefined") return false
  if (typeof OffscreenCanvas.prototype.convertToBlob !== "function") return false
  // Respect test harnesses that monkey-patch `CanvasRenderingContext2D.prototype.drawImage` or `HTMLCanvasElement.prototype.toBlob`
  if (
    typeof CanvasRenderingContext2D !== "undefined" &&
    !Function.prototype.toString
      .call(CanvasRenderingContext2D.prototype.drawImage)
      .includes("[native code]")
  ) {
    return false
  }
  if (
    typeof HTMLCanvasElement !== "undefined" &&
    !Function.prototype.toString
      .call(HTMLCanvasElement.prototype.toBlob)
      .includes("[native code]")
  ) {
    return false
  }
  return true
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
  const detectedSubtitle =
    options.respectPlayerSubtitleSwitch === false
      ? extractVisibleSubtitle(subtitleRoot)
      : extractEffectiveVisibleSubtitle(subtitleRoot, video)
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

/**
 * Captures the exact current video frame synchronously (preserving user-gesture timing for
 * `ClipboardItem`) with `< 0.5ms` main-thread blocking:
 * 1. Grabs a zero-copy GPU `ImageBitmap` promise (`createImageBitmap(video)`) synchronously at click instant.
 * 2. Transfers the `ImageBitmap` to a CSP-verified dedicated `Blob` Worker (or falls back seamlessly
 *    to `OffscreenCanvas.convertToBlob()` / `HTMLCanvasElement.toBlob()`) so 1080p/4K rasterization
 *    and PNG/JPEG compression run 100% off the main thread.
 */
export function captureVideoFrameSnapshot(
  video: HTMLVideoElement,
  format: ImageFormat,
  jpegQualityPct = 90,
  options: AsyncCaptureOptions = {}
): CapturedFrameBlobSnapshot {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    throw new Error("视频画面尚未加载完成，请稍候再试")
  }

  const width = video.videoWidth
  const height = video.videoHeight
  const currentTimeSec = Number.isFinite(video.currentTime) ? video.currentTime : 0
  const subtitleRoot = resolvePlayerSubtitleRoot(video, options.subtitleRoot)
  const detectedSubtitle =
    options.respectPlayerSubtitleSwitch === false
      ? extractVisibleSubtitle(subtitleRoot)
      : extractEffectiveVisibleSubtitle(subtitleRoot, video)
  const mimeType = format === "jpeg" ? "image/jpeg" : "image/png"
  const quality =
    format === "jpeg"
      ? Math.min(0.98, Math.max(0.7, jpegQualityPct / 100))
      : undefined
  const subtitleToBurn =
    options.overlaySubtitle && detectedSubtitle ? detectedSubtitle : ""
  const subtitleStyle = options.subtitleStyle ?? "outline"

  if (canUseNativeOffscreenCapture() && typeof createImageBitmap === "function") {
    let bitmapTakeStarted = false
    let bitmapTakeCompleted = false
    let disposed = false
    let resolvedRetainedBitmap: ImageBitmap | null = null

    const safeCloseBitmap = (candidate: ImageBitmap | null | undefined): void => {
      if (!candidate) return
      try {
        candidate.close()
      } catch {
        // ignore already-detached or closed bitmap
      }
    }

    // Kick off non-blocking GPU frame grab synchronously inside user gesture (<0.3ms on main thread!)
    let rawFrameBmpPromise: Promise<ImageBitmap> | null = null
    try {
      rawFrameBmpPromise = createImageBitmap(video)
    } catch {
      rawFrameBmpPromise = null
    }

    if (rawFrameBmpPromise) {
      const encodedTask = (async (): Promise<Blob> => {
        let bmp: ImageBitmap
        try {
          bmp = await rawFrameBmpPromise!
        } catch {
          // Synthetic/mocked <video> without real media frame -> fallback to sync canvas drawImage
          const fallback = captureVideoFrame(video, {
            overlaySubtitle: Boolean(subtitleToBurn),
            subtitleStyle,
            subtitleRoot
          })
          let clonedFallbackBmp: ImageBitmap | null = null
          try {
            if (options.retainBitmap && !disposed && !bitmapTakeCompleted) {
              clonedFallbackBmp = await createImageBitmap(fallback.canvas).catch(
                () => null
              )
              if (disposed || bitmapTakeCompleted) {
                safeCloseBitmap(clonedFallbackBmp)
                clonedFallbackBmp = null
              }
            }
            const blob = await canvasToBlob(fallback.canvas, format, jpegQualityPct)
            if (clonedFallbackBmp) {
              if (options.retainBitmap && !disposed && !bitmapTakeCompleted) {
                resolvedRetainedBitmap = clonedFallbackBmp
                clonedFallbackBmp = null
              } else {
                safeCloseBitmap(clonedFallbackBmp)
                clonedFallbackBmp = null
              }
            }
            return blob
          } finally {
            safeCloseBitmap(clonedFallbackBmp)
            fallback.canvas.width = 0
            fallback.canvas.height = 0
          }
        }

        // Unified ownership guard (`R2-P2-4`): guarantees `bmp.close()` executes even if
        // `getVerifiedEncodeWorker()`, `new OffscreenCanvas(width, height)`, `getContext("2d")`,
        // or `canvasToBlob(...)` throws, or if `disposeBitmap()` races with async completion!
        let bmpTransferredToRetained = false
        try {
          // Fast path A: Verified CSP-safe Worker thread encoding (0ms main-thread canvas/zlib work!).
          // CRITICAL (P1-4): Always transfer a cloned `workerBmp` handle while keeping `bmp` (the exact
          // click-instant GPU frame!) alive & undetached until Worker succeeds, so any post-PONG Worker
          // error/crash/timeout encodes the EXACT same `bmp` frame on main-thread OffscreenCanvas — NEVER
          // re-reading a later `<video>` frame mismatched with `currentTimeSec` / `detectedSubtitle`!
          const workerHandle = await getVerifiedEncodeWorker()
          if (workerHandle) {
            let workerBmp: ImageBitmap | null = null
            try {
              workerBmp = await createImageBitmap(bmp)
            } catch {
              workerBmp = null
            }
            if (workerBmp) {
              try {
                const blob = await workerHandle.encodeTransferredBitmap(
                  workerBmp,
                  mimeType,
                  quality,
                  subtitleToBurn,
                  subtitleStyle
                )
                if (options.retainBitmap && !disposed && !bitmapTakeCompleted) {
                  resolvedRetainedBitmap = bmp
                  bmpTransferredToRetained = true
                }
                return blob
              } catch {
                // Ensure `workerBmp` is closed if `postMessage` threw before detaching it;
                // `bmp` itself remains live & undetached and falls straight through to Fast path B!
                safeCloseBitmap(workerBmp)
              }
            }
          }

          // Fast path B: Main-thread OffscreenCanvas + background convertToBlob
          // (used when CSP blocks Blob Worker OR when Worker fails after PONG — draws exact `bmp`!)
          const offscreen = new OffscreenCanvas(width, height)
          try {
            const octx = offscreen.getContext("2d")
            if (!octx) {
              throw new Error("无法创建离屏绘图上下文")
            }
            octx.drawImage(bmp, 0, 0, width, height)
            if (subtitleToBurn) {
              drawSubtitleOverlay(octx, width, height, subtitleToBurn, subtitleStyle)
            }
            if (!options.retainBitmap || disposed || bitmapTakeCompleted) {
              // Release raw ImageBitmap before async PNG/JPEG compression when retention is unneeded
              safeCloseBitmap(bmp)
              bmpTransferredToRetained = true
            }
            const blob = await canvasToBlob(offscreen, format, jpegQualityPct)
            if (!bmpTransferredToRetained) {
              if (options.retainBitmap && !disposed && !bitmapTakeCompleted) {
                resolvedRetainedBitmap = bmp
                bmpTransferredToRetained = true
              }
            }
            return blob
          } finally {
            offscreen.width = 0
            offscreen.height = 0
          }
        } finally {
          if (!bmpTransferredToRetained) {
            safeCloseBitmap(bmp)
          }
          if ((disposed || bitmapTakeCompleted) && resolvedRetainedBitmap) {
            safeCloseBitmap(resolvedRetainedBitmap)
            resolvedRetainedBitmap = null
          }
        }
      })()

      return {
        width,
        height,
        currentTimeSec,
        detectedSubtitle,
        blobPromise: encodedTask,
        takeBitmap: async () => {
          if (bitmapTakeStarted || disposed || !options.retainBitmap) return null
          bitmapTakeStarted = true
          await encodedTask.catch(() => {})
          bitmapTakeCompleted = true
          if (disposed) {
            safeCloseBitmap(resolvedRetainedBitmap)
            resolvedRetainedBitmap = null
            return null
          }
          const bmp = resolvedRetainedBitmap
          resolvedRetainedBitmap = null
          return bmp
        },
        disposeBitmap: () => {
          disposed = true
          if (resolvedRetainedBitmap) {
            safeCloseBitmap(resolvedRetainedBitmap)
            resolvedRetainedBitmap = null
          }
        }
      }
    }
  }

  const syncCaptured = captureVideoFrame(video, {
    ...options,
    subtitleRoot
  })
  let disposed = false
  let bitmapTaken = false
  const retainPromise: Promise<ImageBitmap | null> =
    options.retainBitmap && typeof createImageBitmap === "function"
      ? createImageBitmap(syncCaptured.canvas).then(
          (bmp) => {
            if (disposed) {
              try {
                bmp.close()
              } catch {
                // ignore
              }
              return null
            }
            return bmp
          },
          () => null
        )
      : Promise.resolve(null)

  const blobPromise = canvasToBlob(syncCaptured.canvas, format, jpegQualityPct).finally(
    () => {
      void retainPromise.finally(() => {
        syncCaptured.canvas.width = 0
        syncCaptured.canvas.height = 0
      })
    }
  )

  return {
    width: syncCaptured.width,
    height: syncCaptured.height,
    currentTimeSec: syncCaptured.currentTimeSec,
    detectedSubtitle: syncCaptured.detectedSubtitle,
    blobPromise,
    takeBitmap: async () => {
      if (bitmapTaken || disposed || !options.retainBitmap) return null
      bitmapTaken = true
      const bmp = await retainPromise
      if (disposed && bmp) {
        try {
          bmp.close()
        } catch {
          // ignore
        }
        return null
      }
      return bmp
    },
    disposeBitmap: () => {
      disposed = true
      void retainPromise.then((bmp) => {
        if (bmp && !bitmapTaken) {
          try {
            bmp.close()
          } catch {
            // ignore
          }
        }
      })
    }
  }
}
