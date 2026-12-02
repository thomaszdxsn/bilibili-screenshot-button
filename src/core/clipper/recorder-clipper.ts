import { MAX_CLIP_DURATION_SEC, validateClipRange } from "./compliance"
import { measureMp4DurationSec } from "./mp4-duration"
import type { ClipProgress, ClipResult } from "./types"

// Stop slightly ahead of the hard 300.0s ceiling so MediaRecorder flush latency never overshoots 300.0s
const RECORDER_STOP_LEAD_SEC = 0.15

export const RECORDER_MP4_AV_MIME_CANDIDATES = [
  "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
  "video/mp4;codecs=avc1,mp4a.40.2",
  "video/mp4;codecs=vp9,opus",
  "video/mp4;codecs=avc1",
  "video/mp4;codecs=vp9",
  "video/mp4"
] as const

export const RECORDER_MP4_VIDEO_ONLY_MIME_CANDIDATES = [
  "video/mp4;codecs=avc1.42E01E",
  "video/mp4;codecs=avc1",
  "video/mp4;codecs=vp9",
  "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
  "video/mp4;codecs=vp9,opus",
  "video/mp4"
] as const

export interface RecorderClipParams {
  video: HTMLVideoElement
  startSec: number
  endSec: number
  signal?: AbortSignal
  onProgress?: (progress: ClipProgress) => void
  /** Injectable clock for deterministic unit testing */
  nowMs?: () => number
}

/**
 * Selects a Chrome-native fragmented MP4 MediaRecorder MIME type whose ISO BMFF
 * `moof`/`trun`/`tfhd` samples natively carry exact, independently provable sample durations.
 * Never selects Chrome streaming WebM (which omits Info.Duration, DefaultDuration, and BlockDuration).
 */
export function pickSupportedRecorderMime(hasAudio = true): string {
  if (typeof MediaRecorder === "undefined") return ""
  const candidates = hasAudio
    ? RECORDER_MP4_AV_MIME_CANDIDATES
    : RECORDER_MP4_VIDEO_ONLY_MIME_CANDIDATES
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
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
    let timer: ReturnType<typeof setTimeout> | null = null

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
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

    timer = setTimeout(() => {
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

export interface RecordedDurationVerification {
  valid: boolean
  effectiveDurationSec: number
  reason?: string
}

/**
 * Strict <= 300.0s ZERO-GRACE, FAIL-CLOSED compliance gate on actual recorded media output:
 * 1. Requires structured container duration proof (`mediaDurationSec !== null`); unparseable,
 *    truncated, or corrupt blobs are rejected (never fall back to external timers).
 * 2. Rejects if ANY of actual container sample-end duration, wall-clock elapsed duration, or
 *    unclamped media elapsed duration exceeds strictly 300.0 seconds.
 */
export function verifyRecordedOutputDuration(params: {
  wallElapsedSec: number
  rawMediaElapsedSec: number
  mediaDurationSec?: number | null
  /** Legacy alias for WebM duration tests */
  webmDurationSec?: number | null
}): RecordedDurationVerification {
  const parsedDurationSec =
    params.mediaDurationSec !== undefined ? params.mediaDurationSec : (params.webmDurationSec ?? null)

  if (
    parsedDurationSec === null ||
    !Number.isFinite(parsedDurationSec) ||
    parsedDurationSec <= 0
  ) {
    return {
      valid: false,
      effectiveDurationSec: 0,
      reason: "无法解析并验证录制产物的真实媒体时长，为满足合规上限已拒绝导出"
    }
  }

  const wall = Number.isFinite(params.wallElapsedSec) ? Math.max(0, params.wallElapsedSec) : 0
  const media = Number.isFinite(params.rawMediaElapsedSec)
    ? Math.max(0, params.rawMediaElapsedSec)
    : 0
  const containerDur = parsedDurationSec

  const effectiveDurationSec = Math.max(wall, media, containerDur)
  // STRICT <= 300.0s with ZERO grace period!
  if (effectiveDurationSec > MAX_CLIP_DURATION_SEC) {
    return {
      valid: false,
      effectiveDurationSec,
      reason: `实际录制产物时长 (${effectiveDurationSec.toFixed(
        2
      )}s) 超过单次 5 分钟（300.0 秒）硬上限，已拒绝导出，请适当缩短区间`
    }
  }

  return { valid: true, effectiveDurationSec }
}

export async function recordVideoClip(
  params: RecorderClipParams
): Promise<ClipResult> {
  const { video, startSec, endSec, signal, onProgress } = params
  const nowMs = params.nowMs ?? (() => performance.now())

  const rangeCheck = validateClipRange(startSec, endSec, video.duration)
  if (!rangeCheck.valid) {
    throw new Error(rangeCheck.reason || "录制区间无效")
  }

  if (typeof MediaRecorder === "undefined") {
    throw new Error("当前浏览器不支持 MediaRecorder 本地录制")
  }

  // Fast-fail before seeking if browser lacks MP4 MediaRecorder entirely
  if (!pickSupportedRecorderMime(true) && !pickSupportedRecorderMime(false)) {
    throw new Error("这个浏览器无法录制视频，可更新 Chrome 或尝试快速保存")
  }

  const wasPaused = video.paused
  const prevPlaybackRate = video.playbackRate
  const resources: {
    stream: MediaStream | null
    recorder: MediaRecorder | null
    pollTimer: ReturnType<typeof setInterval> | null
    hardStopTimer: ReturnType<typeof setTimeout> | null
    detachListeners: (() => void) | null
  } = {
    stream: null,
    recorder: null,
    pollTimer: null,
    hardStopTimer: null,
    detachListeners: null
  }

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

    resources.stream = getVideoStream(video)
    if (!resources.stream) {
      throw new Error("当前播放器不支持 captureStream 本地录制")
    }
    const liveVideoTracks = resources.stream
      .getVideoTracks()
      .filter((t) => t.readyState === "live")
    if (liveVideoTracks.length === 0) {
      throw new Error("未捕获到有效的视频轨道，无法启动本地录制")
    }

    const hasLiveAudio =
      typeof resources.stream.getAudioTracks === "function" &&
      resources.stream.getAudioTracks().some((t) => t.readyState === "live")
    const mimeType = pickSupportedRecorderMime(hasLiveAudio)
    if (!mimeType) {
      throw new Error("这个浏览器无法录制视频，可更新 Chrome 或尝试快速保存")
    }

    const result = await new Promise<ClipResult>((resolve, reject) => {
      const chunks: BlobPart[] = []
      let settled = false
      let stopRequested = false
      let lastObservedMediaTime = startSec
      const recStartWallMs = nowMs()
      const requestedRangeSec = Math.min(MAX_CLIP_DURATION_SEC, Math.max(0.5, endSec - startSec))
      const safeStopBudgetSec = Math.max(
        0.4,
        Math.min(requestedRangeSec, MAX_CLIP_DURATION_SEC - RECORDER_STOP_LEAD_SEC)
      )

      try {
        resources.recorder = new MediaRecorder(resources.stream!, {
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

      const activeRecorder = resources.recorder

      const safeStopRecorder = () => {
        if (stopRequested) return
        stopRequested = true
        video.pause()
        if (activeRecorder.state !== "inactive") {
          try {
            activeRecorder.stop()
          } catch {
            // ignore
          }
        }
      }

      const fail = (err: Error) => {
        if (settled) return
        settled = true
        safeStopRecorder()
        reject(err)
      }

      const onAbort = () => fail(new DOMException("已取消本地录制", "AbortError"))
      const onSourceLost = () => fail(new Error("视频源已切换，本地录制已中止"))
      const onMediaError = () => fail(new Error("视频播放异常，本地录制已中止"))
      const onEncrypted = () => fail(new Error("检测到加密流，本地录制已中止"))

      const onManualSeek = () => {
        if (settled || stopRequested) return
        fail(new Error("检测到播放进度被手动拖动，本地录制已中止以保证片段连续"))
      }

      const onEnded = () => {
        if (settled) return
        if (Number.isFinite(video.currentTime) && video.currentTime > lastObservedMediaTime) {
          lastObservedMediaTime = video.currentTime
        }
        safeStopRecorder()
      }

      resources.detachListeners = () => {
        signal?.removeEventListener("abort", onAbort)
        video.removeEventListener("ended", onEnded)
        video.removeEventListener("emptied", onSourceLost)
        video.removeEventListener("error", onMediaError)
        video.removeEventListener("encrypted", onEncrypted)
        video.removeEventListener("seeking", onManualSeek)
      }

      signal?.addEventListener("abort", onAbort, { once: true })
      video.addEventListener("ended", onEnded, { once: true })
      video.addEventListener("emptied", onSourceLost, { once: true })
      video.addEventListener("error", onMediaError, { once: true })
      video.addEventListener("encrypted", onEncrypted, { once: true })
      video.addEventListener("seeking", onManualSeek)

      activeRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunks.push(ev.data)
        }
      }

      activeRecorder.onerror = () => {
        fail(new Error("本地录制发生错误，请重试"))
      }

      activeRecorder.onstop = () => {
        if (settled) return
        settled = true
        void (async () => {
          try {
            const actualMime = activeRecorder.mimeType || mimeType
            if (!actualMime.toLowerCase().includes("mp4")) {
              reject(new Error(`录制器输出了非 MP4 格式 (${actualMime})，无法完成严格样本时长核验`))
              return
            }
            const blob = new Blob(chunks, { type: actualMime })
            if (blob.size === 0) {
              reject(new Error("本地录制结果为空，请确认视频处于正常播放状态"))
              return
            }

            const wallElapsedSec = (nowMs() - recStartWallMs) / 1000
            const rawMediaElapsedSec = Math.max(
              0,
              Math.max(lastObservedMediaTime, video.currentTime || 0) - startSec
            )

            const rawBytes = new Uint8Array(await blob.arrayBuffer())
            const mediaDurationSec = measureMp4DurationSec(rawBytes)

            const check = verifyRecordedOutputDuration({
              wallElapsedSec,
              rawMediaElapsedSec,
              mediaDurationSec
            })
            if (!check.valid) {
              reject(new Error(check.reason || "录制时长超出单次 5 分钟合规上限"))
              return
            }

            onProgress?.({
              phase: "record",
              percent: 100,
              message: "本地录制完成"
            })
            resolve({
              blob,
              ext: "mp4",
              actualStartSec: startSec,
              actualEndSec: startSec + check.effectiveDurationSec,
              engine: "media-recorder"
            })
          } catch (err) {
            reject(err instanceof Error ? err : new Error("本地录制校验失败"))
          }
        })()
      }

      resources.hardStopTimer = setTimeout(() => {
        if (!settled) {
          safeStopRecorder()
        }
      }, Math.round(safeStopBudgetSec * 1000))

      resources.pollTimer = setInterval(() => {
        if (settled || stopRequested) return
        const wallElapsedSec = (nowMs() - recStartWallMs) / 1000
        if (Number.isFinite(video.currentTime) && video.currentTime > lastObservedMediaTime) {
          lastObservedMediaTime = video.currentTime
        }
        const mediaElapsedSec = Math.max(0, lastObservedMediaTime - startSec)
        const pct = Math.min(99, Math.round((mediaElapsedSec / requestedRangeSec) * 100))

        const elapsed = Math.min(mediaElapsedSec, requestedRangeSec)
        onProgress?.({
          phase: "record",
          percent: pct,
          elapsedSec: elapsed,
          totalSec: requestedRangeSec,
          message: `正在播放并录制：第 ${Math.round(elapsed)} 秒，共 ${Math.round(
            requestedRangeSec
          )} 秒`
        })

        if (
          video.currentTime >= endSec - 0.04 ||
          mediaElapsedSec >= MAX_CLIP_DURATION_SEC - RECORDER_STOP_LEAD_SEC ||
          wallElapsedSec >= MAX_CLIP_DURATION_SEC - RECORDER_STOP_LEAD_SEC
        ) {
          safeStopRecorder()
        }
      }, 80)

      activeRecorder.start(250)
      void video.play().catch(() => {
        fail(new Error("无法自动播放视频进行本地录制，请先手动点击播放后重试"))
      })
    })

    return result
  } finally {
    if (resources.pollTimer !== null) {
      clearInterval(resources.pollTimer)
      resources.pollTimer = null
    }
    if (resources.hardStopTimer !== null) {
      clearTimeout(resources.hardStopTimer)
      resources.hardStopTimer = null
    }
    if (resources.detachListeners) {
      resources.detachListeners()
      resources.detachListeners = null
    }
    if (resources.recorder && resources.recorder.state !== "inactive") {
      try {
        resources.recorder.stop()
      } catch {
        // ignore
      }
    }
    stopAllStreamTracks(resources.stream)
    video.playbackRate = prevPlaybackRate
    if (wasPaused) {
      video.pause()
    } else {
      void video.play().catch(() => {})
    }
  }
}

export const recordVideoClipToWebm = recordVideoClip
