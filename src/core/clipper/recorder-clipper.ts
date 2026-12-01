import { MAX_CLIP_DURATION_SEC, validateClipRange } from "./compliance"
import type { ClipProgress, ClipResult } from "./types"

const RECORDER_DURATION_GRACE_SEC = 0.25

export interface RecorderClipParams {
  video: HTMLVideoElement
  startSec: number
  endSec: number
  signal?: AbortSignal
  onProgress?: (progress: ClipProgress) => void
  /** Injectable clock for deterministic unit testing */
  nowMs?: () => number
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

function readEbmlVintValue(
  buf: Uint8Array,
  offset: number
): { value: number; length: number } | null {
  if (offset >= buf.length) return null
  const first = buf[offset]
  if (first === 0) return null
  let mask = 0x80
  let length = 1
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1
    length++
  }
  if (length > 8 || offset + length > buf.length) return null
  let value = first & (mask - 1)
  for (let i = 1; i < length; i++) {
    value = value * 256 + buf[offset + i]
  }
  return { value, length }
}

function readBigEndianUint(buf: Uint8Array, offset: number, size: number): number {
  let v = 0
  for (let i = 0; i < size && offset + i < buf.length; i++) {
    v = v * 256 + buf[offset + i]
  }
  return v
}

/**
 * Lightweight EBML WebM scanner: extracts TimecodeScale (`0x2AD7B1`, default 1,000,000 ns)
 * and all Cluster (`0x1F43B675`) Timecodes (`0xE7`) to measure the actual recorded media span
 * directly from the WebM bytes without requiring external libraries.
 */
export function measureWebmClusterSpanSec(bytes: Uint8Array): number | null {
  if (bytes.length < 16) return null
  let timecodeScaleNs = 1_000_000 // WebM default: 1ms per tick
  let minClusterTc: number | null = null
  let maxClusterTc: number | null = null

  // Locate TimecodeScale (0x2A 0xD7 0xB1) inside Segment Info near start of file
  const headerScanLimit = Math.min(bytes.length - 4, 8192)
  for (let i = 0; i < headerScanLimit; i++) {
    if (bytes[i] === 0x2a && bytes[i + 1] === 0xd7 && bytes[i + 2] === 0xb1) {
      const sz = readEbmlVintValue(bytes, i + 3)
      if (sz && sz.value >= 1 && sz.value <= 8 && i + 3 + sz.length + sz.value <= bytes.length) {
        const parsed = readBigEndianUint(bytes, i + 3 + sz.length, sz.value)
        if (parsed > 0) timecodeScaleNs = parsed
        break
      }
    }
  }

  // Scan for Cluster ID (0x1F 0x43 0xB6 0x75) and its leading Timecode element (0xE7)
  for (let i = 0; i <= bytes.length - 8; i++) {
    if (
      bytes[i] === 0x1f &&
      bytes[i + 1] === 0x43 &&
      bytes[i + 2] === 0xb6 &&
      bytes[i + 3] === 0x75
    ) {
      const clusterSize = readEbmlVintValue(bytes, i + 4)
      if (!clusterSize) continue
      const innerStart = i + 4 + clusterSize.length
      const innerLimit = Math.min(bytes.length - 2, innerStart + 48)
      for (let j = innerStart; j < innerLimit; j++) {
        if (bytes[j] === 0xe7) {
          const tcSize = readEbmlVintValue(bytes, j + 1)
          if (
            tcSize &&
            tcSize.value >= 1 &&
            tcSize.value <= 8 &&
            j + 1 + tcSize.length + tcSize.value <= bytes.length
          ) {
            const tc = readBigEndianUint(bytes, j + 1 + tcSize.length, tcSize.value)
            if (minClusterTc === null || tc < minClusterTc) minClusterTc = tc
            if (maxClusterTc === null || tc > maxClusterTc) maxClusterTc = tc
            break
          }
        }
      }
    }
  }

  if (minClusterTc === null || maxClusterTc === null) return null
  return ((maxClusterTc - minClusterTc) * timecodeScaleNs) / 1e9
}

export interface RecordedDurationVerification {
  valid: boolean
  effectiveDurationSec: number
  reason?: string
}

/**
 * P0-3: Real hard 300-second compliance gate on ACTUAL recorded output — never trusts
 * a clamped UI display end time! Checks wall-clock recording span, un-clamped media
 * progression, and (when parseable) actual WebM cluster span.
 */
export function verifyRecordedOutputDuration(params: {
  wallElapsedSec: number
  rawMediaElapsedSec: number
  webmClusterSpanSec: number | null
}): RecordedDurationVerification {
  const wall = Number.isFinite(params.wallElapsedSec) ? Math.max(0, params.wallElapsedSec) : 0
  const media = Number.isFinite(params.rawMediaElapsedSec)
    ? Math.max(0, params.rawMediaElapsedSec)
    : 0
  const webm =
    params.webmClusterSpanSec !== null && Number.isFinite(params.webmClusterSpanSec)
      ? Math.max(0, params.webmClusterSpanSec)
      : 0

  const effectiveDurationSec = Math.max(wall, media, webm)
  if (effectiveDurationSec > MAX_CLIP_DURATION_SEC + RECORDER_DURATION_GRACE_SEC) {
    return {
      valid: false,
      effectiveDurationSec,
      reason: `实际录制产物时长 (${effectiveDurationSec.toFixed(
        1
      )}s) 超过单次 5 分钟（300 秒）合规上限，已拒绝导出，请缩短区间或在页面前台录制`
    }
  }
  return { valid: true, effectiveDurationSec }
}

export async function recordVideoClipToWebm(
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

  const mimeType = pickSupportedWebmMime()
  if (!mimeType) {
    throw new Error("当前浏览器不支持 WebM MediaRecorder 编码，无法执行本地录制")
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

    const result = await new Promise<ClipResult>((resolve, reject) => {
      const chunks: BlobPart[] = []
      let settled = false
      let stopRequested = false
      let lastObservedMediaTime = startSec
      const recStartWallMs = nowMs()
      const targetRangeSec = Math.min(MAX_CLIP_DURATION_SEC, Math.max(0.5, endSec - startSec))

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

      // P1-6: Abort immediately on ANY user manual seek (including forward jumps inside A-B!)
      const onManualSeek = () => {
        if (settled || stopRequested) return
        fail(new Error("检测到播放进度被手动拖动，本地录制已中止以保证片段连续"))
      }

      // Natural video `ended` stops cleanly and STILL goes through full 300s duration verification in `onstop`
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
            if (!actualMime.toLowerCase().includes("webm")) {
              reject(new Error(`录制器输出了非 WebM 格式 (${actualMime})`))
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

            let webmClusterSpanSec: number | null = null
            if (typeof blob.arrayBuffer === "function") {
              try {
                const rawBytes = new Uint8Array(await blob.arrayBuffer())
                webmClusterSpanSec = measureWebmClusterSpanSec(rawBytes)
              } catch {
                // fallback to wall/media measurements
              }
            }

            const check = verifyRecordedOutputDuration({
              wallElapsedSec,
              rawMediaElapsedSec,
              webmClusterSpanSec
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
              ext: "webm",
              actualStartSec: startSec,
              actualEndSec: startSec + check.effectiveDurationSec,
              engine: "media-recorder"
            })
          } catch (err) {
            reject(err instanceof Error ? err : new Error("本地录制校验失败"))
          }
        })()
      }

      // Hard deadline stop at exact targetRangeSec (clamped <= 300s)
      resources.hardStopTimer = setTimeout(() => {
        if (!settled) {
          safeStopRecorder()
        }
      }, Math.round(targetRangeSec * 1000))

      resources.pollTimer = setInterval(() => {
        if (settled || stopRequested) return
        const wallElapsedSec = (nowMs() - recStartWallMs) / 1000
        if (Number.isFinite(video.currentTime) && video.currentTime > lastObservedMediaTime) {
          lastObservedMediaTime = video.currentTime
        }
        const mediaElapsedSec = Math.max(0, lastObservedMediaTime - startSec)
        const pct = Math.min(99, Math.round((mediaElapsedSec / targetRangeSec) * 100))

        onProgress?.({
          phase: "record",
          percent: pct,
          message: `本地录制中 (${Math.min(mediaElapsedSec, targetRangeSec).toFixed(
            1
          )}s / ${targetRangeSec.toFixed(1)}s)...`
        })

        // Stop immediately when either media reaches endSec OR wall/media approaches 300s hard cap
        if (
          video.currentTime >= endSec - 0.04 ||
          mediaElapsedSec >= MAX_CLIP_DURATION_SEC - 0.05 ||
          wallElapsedSec >= MAX_CLIP_DURATION_SEC - 0.05
        ) {
          safeStopRecorder()
        }
      }, 80)

      // Synchronous `recorder.start()` throw is caught by outer unified `finally`!
      activeRecorder.start(250)
      void video.play().catch(() => {
        fail(new Error("无法自动播放视频进行本地录制，请先手动点击播放后重试"))
      })
    })

    return result
  } finally {
    // P1-6: Unified cleanup guarantees zero leaked timers, listeners, recorders, or capture tracks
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
