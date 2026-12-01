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

function waitForSeeked(video: HTMLVideoElement, targetSec: number): Promise<void> {
  return new Promise((resolve) => {
    if (Math.abs(video.currentTime - targetSec) < 0.04) {
      resolve()
      return
    }
    let done = false
    const finish = () => {
      if (done) return
      done = true
      video.removeEventListener("seeked", finish)
      resolve()
    }
    video.addEventListener("seeked", finish, { once: true })
    video.currentTime = targetSec
    window.setTimeout(finish, 2000)
  })
}

export async function recordVideoClipToWebm(
  params: RecorderClipParams
): Promise<ClipResult> {
  const { video, startSec, endSec, signal, onProgress } = params

  if (typeof MediaRecorder === "undefined") {
    throw new Error("当前浏览器不支持 MediaRecorder 本地录制")
  }

  const stream = getVideoStream(video)
  if (!stream) {
    throw new Error("当前播放器不支持 captureStream 本地录制")
  }

  const mimeType = pickSupportedWebmMime()
  const wasPaused = video.paused
  const prevPlaybackRate = video.playbackRate

  onProgress?.({
    phase: "record",
    percent: 2,
    message: "正在定位到起点并准备本地录制..."
  })

  video.pause()
  video.playbackRate = 1
  await waitForSeeked(video, startSec)

  if (signal?.aborted) {
    video.playbackRate = prevPlaybackRate
    throw new DOMException("已取消本地录制", "AbortError")
  }

  return new Promise<ClipResult>((resolve, reject) => {
    const chunks: BlobPart[] = []
    let settled = false
    let pollTimer: number | null = null

    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 6_000_000 })
      : new MediaRecorder(stream)

    const restoreVideo = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer)
        pollTimer = null
      }
      signal?.removeEventListener("abort", onAbort)
      video.removeEventListener("ended", onEnded)
      video.playbackRate = prevPlaybackRate
      if (wasPaused) {
        video.pause()
      }
    }

    const stopRecording = () => {
      if (recorder.state !== "inactive") {
        try {
          recorder.stop()
        } catch {
          // ignore
        }
      }
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      stopRecording()
      restoreVideo()
      reject(new DOMException("已取消本地录制", "AbortError"))
    }

    const onEnded = () => {
      stopRecording()
    }

    signal?.addEventListener("abort", onAbort, { once: true })
    video.addEventListener("ended", onEnded, { once: true })

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunks.push(ev.data)
      }
    }

    recorder.onerror = () => {
      if (settled) return
      settled = true
      restoreVideo()
      reject(new Error("本地录制发生错误，请重试"))
    }

    recorder.onstop = () => {
      if (settled) return
      settled = true
      restoreVideo()
      const blob = new Blob(chunks, { type: mimeType || "video/webm" })
      if (blob.size === 0) {
        reject(new Error("本地录制结果为空，请确认视频处于正常播放状态"))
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
        actualEndSec: Math.min(endSec, video.currentTime || endSec),
        engine: "media-recorder"
      })
    }

    const totalRange = Math.max(0.5, endSec - startSec)
    pollTimer = window.setInterval(() => {
      if (settled) return
      const elapsed = Math.max(0, video.currentTime - startSec)
      const pct = Math.min(99, Math.round((elapsed / totalRange) * 100))
      onProgress?.({
        phase: "record",
        percent: pct,
        message: `本地录制中 (${Math.min(elapsed, totalRange).toFixed(1)}s / ${totalRange.toFixed(1)}s)...`
      })
      if (video.currentTime >= endSec - 0.04) {
        video.pause()
        stopRecording()
      }
    }, 150)

    recorder.start(250)
    void video.play().catch(() => {
      if (settled) return
      settled = true
      stopRecording()
      restoreVideo()
      reject(new Error("无法自动播放视频进行本地录制，请先手动点击播放后重试"))
    })
  })
}
