import { MAX_CLIP_DURATION_SEC, validateClipRange } from "./compliance"
import type { ClipProgress, ClipResult } from "./types"

export interface RecorderClipParams {
  video: HTMLVideoElement
  startSec: number
  endSec: number
  signal?: AbortSignal
  onProgress?: (progress: ClipProgress) => void
}

function pickSupportedWebmMime(): string {
  const candidates = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm"
  ]
  for (const mime of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mime)) {
      return mime
    }
  }
  return ""
}

function getVideoStream(video: HTMLVideoElement): MediaStream | null {
  const v = video as HTMLVideoElement & {
    captureStream?: () => MediaStream
    mozCaptureStream?: () => MediaStream
  }
  if (typeof v.captureStream === "function") {
    return v.captureStream()
  }
  if (typeof v.mozCaptureStream === "function") {
    return v.mozCaptureStream()
  }
  return null
}

function waitForRealSeek(
  video: HTMLVideoElement,
  targetSec: number,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("已取消本地录制", "AbortError"))
  }

  return new Promise((resolve, reject) => {
    if (Math.abs(video.currentTime - targetSec) < 0.04 && video.readyState >= 2) {
      resolve()
      return
    }

    let settled = false
    let timer: number | null = null

    const cleanup = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener("abort", onAbort)
      video.removeEventListener("seeked", onSeeked)
      video.removeEventListener("error", onError)
      video.removeEventListener("emptied", onEmptied)
    }

    const onSeeked = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new DOMException("已取消本地录制", "AbortError"))
    }

    const onError = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("视频定位起点失败，请确认视频可正常播放"))
    }

    const onEmptied = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("视频源已切换，本地录制已中止"))
    }

    signal?.addEventListener("abort", onAbort, { once: true })
    video.addEventListener("seeked", onSeeked, { once: true })
    video.addEventListener("error", onError, { once: true })
    video.addEventListener("emptied", onEmptied, { once: true })

    timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("视频跳转到起点超时，请先缓冲后再试"))
    }, 6000)

    video.currentTime = targetSec
  })
}

function stopAllStreamTracks(stream: MediaStream | null): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // ignore
    }
  }
}

export async function recordVideoClipToWebm(
  params: RecorderClipParams
): Promise<ClipResult> {
  const { video, startSec, endSec, signal, onProgress } = params

  const rangeCheck = validateClipRange(startSec, endSec, video.duration)
  if (!rangeCheck.valid) {
    throw new Error(rangeCheck.reason || "录制区间无效")
  }

  if (typeof MediaRecorder === "undefined") {
    throw new Error("当前浏览器不支持 MediaRecorder 本地录制")
  }

  const mimeType = pickSupportedWebmMime()
  if (!mimeType) {
    throw new Error("当前浏览器不支持 WebM MediaRecorder 编码，无法执行本地录制")
  }

  const wasPaused = video.paused
  const prevPlaybackRate = video.playbackRate
  let stream: MediaStream | null = null

  try {
    onProgress?.({
      phase: "record",
      percent: 2,
      message: "正在定位到起点并准备本地录制..."
    })

    video.pause()
    video.playbackRate = 1
    await waitForRealSeek(video, startSec, signal)

    if (signal?.aborted) {
      throw new DOMException("已取消本地录制", "AbortError")
    }
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      throw new Error("视频帧尚未就绪，无法启动本地录制")
    }

    stream = getVideoStream(video)
    if (!stream) {
      throw new Error("当前播放器不支持 captureStream 本地录制")
    }
    const liveVideoTracks = stream.getVideoTracks().filter((t) => t.readyState === "live")
    if (liveVideoTracks.length === 0) {
      throw new Error("未捕获到有效的视频轨道，无法启动本地录制")
    }

    return await new Promise<ClipResult>((resolve, reject) => {
      const chunks: BlobPart[] = []
      let settled = false
      let pollTimer: number | null = null
      let lastMediaTime = startSec
      const startedWallMs = Date.now()
      const maxAllowedWallMs =
        Math.min(MAX_CLIP_DURATION_SEC, Math.max(1, endSec - startSec) + 25) * 1000

      let recorder: MediaRecorder
      try {
        recorder = new MediaRecorder(stream!, {
          mimeType,
          videoBitsPerSecond: 6_000_000
        })
      } catch (err) {
        reject(
          err instanceof Error
            ? new Error(`无法初始化本地录制器：${err.message}`)
            : new Error("无法初始化本地录制器")
        )
        return
      }

      const detachListeners = () => {
        if (pollTimer !== null) {
          window.clearInterval(pollTimer)
          pollTimer = null
        }
        signal?.removeEventListener("abort", onAbort)
        video.removeEventListener("ended", onEnded)
        video.removeEventListener("emptied", onSourceLost)
        video.removeEventListener("error", onMediaError)
        video.removeEventListener("encrypted", onEncrypted)
        video.removeEventListener("seeking", onUnexpectedSeek)
      }

      const safeStopRecorder = () => {
        if (recorder.state !== "inactive") {
          try {
            recorder.stop()
          } catch {
            // ignore
          }
        }
      }

      const fail = (err: Error) => {
        if (settled) return
        settled = true
        detachListeners()
        video.pause()
        safeStopRecorder()
        reject(err)
      }

      const onAbort = () => fail(new DOMException("已取消本地录制", "AbortError"))
      const onSourceLost = () => fail(new Error("视频源已切换，本地录制已中止"))
      const onMediaError = () => fail(new Error("视频播放异常，本地录制已中止"))
      const onEncrypted = () => fail(new Error("检测到加密流，本地录制已中止"))

      const onUnexpectedSeek = () => {
        if (settled) return
        // Abort cleanly if user manually seeks outside the recording range
        if (video.currentTime < lastMediaTime - 0.5 || video.currentTime > endSec + 0.5) {
          fail(new Error("检测到播放进度被手动拖动，本地录制已中止"))
        }
      }

      const onEnded = () => {
        if (!settled) {
          safeStopRecorder()
        }
      }

      signal?.addEventListener("abort", onAbort, { once: true })
      video.addEventListener("ended", onEnded, { once: true })
      video.addEventListener("emptied", onSourceLost, { once: true })
      video.addEventListener("error", onMediaError, { once: true })
      video.addEventListener("encrypted", onEncrypted, { once: true })
      video.addEventListener("seeking", onUnexpectedSeek)

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunks.push(ev.data)
        }
      }

      recorder.onerror = () => {
        fail(new Error("本地录制发生错误，请重试"))
      }

      recorder.onstop = () => {
        if (settled) return
        settled = true
        detachListeners()
        const actualMime = recorder.mimeType || mimeType
        if (!actualMime.toLowerCase().includes("webm")) {
          reject(new Error(`录制器输出了非 WebM 格式 (${actualMime})`))
          return
        }
        const blob = new Blob(chunks, { type: actualMime })
        if (blob.size === 0) {
          reject(new Error("本地录制结果为空，请确认视频处于正常播放状态"))
          return
        }
        const finalEnd = Math.min(endSec, Math.max(startSec, video.currentTime || endSec))
        if (finalEnd - startSec > MAX_CLIP_DURATION_SEC + 0.5) {
          reject(new Error("录制时长超出单次 5 分钟合规上限"))
          return
        }
        onProgress?.({
          phase: "record",
          percent: 100,
          message: "本地录制完成"
        })
        resolve({
          blob,
          ext: "webm",
          actualStartSec: startSec,
          actualEndSec: finalEnd,
          engine: "media-recorder"
        })
      }

      const totalRange = Math.max(0.5, endSec - startSec)
      pollTimer = window.setInterval(() => {
        if (settled) return
        if (Date.now() - startedWallMs > maxAllowedWallMs) {
          fail(new Error("本地录制超时（视频缓冲卡住或已暂停）"))
          return
        }
        if (video.currentTime >= lastMediaTime) {
          lastMediaTime = video.currentTime
        }
        const elapsed = Math.max(0, video.currentTime - startSec)
        const pct = Math.min(99, Math.round((elapsed / totalRange) * 100))
        onProgress?.({
          phase: "record",
          percent: pct,
          message: `本地录制中 (${Math.min(elapsed, totalRange).toFixed(1)}s / ${totalRange.toFixed(
            1
          )}s)...`
        })
        if (
          video.currentTime >= endSec - 0.04 ||
          elapsed >= MAX_CLIP_DURATION_SEC - 0.04
        ) {
          video.pause()
          safeStopRecorder()
        }
      }, 150)

      recorder.start(250)
      void video.play().catch(() => {
        fail(new Error("无法自动播放视频进行本地录制，请先手动点击播放后重试"))
      })
    })
  } finally {
    stopAllStreamTracks(stream)
    video.playbackRate = prevPlaybackRate
    if (wasPaused) {
      video.pause()
    }
  }
}
