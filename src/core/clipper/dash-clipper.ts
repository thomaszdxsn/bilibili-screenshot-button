import { remuxDashToMp4 } from "./mp4-remuxer"
import {
  parseBoxes,
  parseByteRangeString,
  parseSidxBox,
  selectBestDashStreams,
  selectSegmentsForRange,
  type ParsedSidx
} from "./sidx-parser"
import type {
  CapturedPlayInfo,
  ClipProgress,
  ClipResult,
  DashStreamInfo
} from "./types"

const CHUNK_SIZE_BYTES = 2 * 1024 * 1024 // 2 MB chunks for smooth progress & safe IPC
const FALLBACK_HEADER_PROBE_END = 65535

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

export interface ClipPermissionStatus {
  granted: boolean
  reason?: string
}

export async function checkClipPermissions(): Promise<ClipPermissionStatus> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "BILISHOT_CHECK_CLIP_PERMISSIONS" }, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ granted: false, reason: chrome.runtime.lastError.message })
        return
      }
      resolve({ granted: Boolean(res?.granted), reason: res?.reason })
    })
  })
}

export async function requestClipPermissions(): Promise<ClipPermissionStatus> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "BILISHOT_REQUEST_CLIP_PERMISSIONS" }, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ granted: false, reason: chrome.runtime.lastError.message })
        return
      }
      resolve({ granted: Boolean(res?.granted), reason: res?.reason })
    })
  })
}

async function fetchSingleRangeViaBackground(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  if (signal?.aborted) {
    throw new DOMException("已取消片段截取", "AbortError")
  }

  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: "bilishot-clip-fetch" })
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const chunks: Uint8Array[] = []
    let settled = false

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort)
      try {
        port.disconnect()
      } catch {
        // ignore
      }
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      try {
        port.postMessage({ type: "CANCEL", requestId })
      } catch {
        // ignore
      }
      cleanup()
      reject(new DOMException("已取消片段截取", "AbortError"))
    }

    signal?.addEventListener("abort", onAbort, { once: true })

    port.onMessage.addListener((msg) => {
      if (settled || msg?.requestId !== requestId) return
      if (msg.type === "CHUNK" && typeof msg.data === "string") {
        chunks.push(base64ToUint8Array(msg.data))
      } else if (msg.type === "DONE") {
        settled = true
        cleanup()
        resolve(concatUint8Arrays(chunks))
      } else if (msg.type === "ERROR") {
        settled = true
        cleanup()
        reject(new Error(msg.error || "CDN 分片拉取失败"))
      }
    })

    port.onDisconnect.addListener(() => {
      if (!settled) {
        settled = true
        cleanup()
        reject(new Error(chrome.runtime.lastError?.message || "后台拉取通道断开"))
      }
    })

    port.postMessage({
      type: "FETCH_RANGE",
      requestId,
      url,
      start,
      end
    })
  })
}

async function fetchRangeWithFailover(
  stream: DashStreamInfo,
  start: number,
  end: number,
  signal?: AbortSignal,
  onBytes?: (fetchedBytes: number) => void
): Promise<Uint8Array> {
  const candidates = [stream.baseUrl, ...stream.backupUrls].filter(Boolean)
  if (candidates.length === 0) {
    throw new Error("未找到可用的视频流地址")
  }

  let lastError: Error | null = null
  for (const url of candidates) {
    try {
      const parts: Uint8Array[] = []
      let cursor = start
      while (cursor <= end) {
        if (signal?.aborted) {
          throw new DOMException("已取消片段截取", "AbortError")
        }
        const chunkEnd = Math.min(end, cursor + CHUNK_SIZE_BYTES - 1)
        const buf = await fetchSingleRangeViaBackground(url, cursor, chunkEnd, signal)
        parts.push(buf)
        onBytes?.(buf.byteLength)
        cursor = chunkEnd + 1
      }
      return concatUint8Arrays(parts)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err
      }
      lastError = err instanceof Error ? err : new Error(String(err))
    }
  }

  throw lastError ?? new Error("CDN 分片请求被拒绝，请尝试本地录制模式")
}

async function fetchInitAndSidx(
  stream: DashStreamInfo,
  signal?: AbortSignal
): Promise<{ initBytes: Uint8Array; sidx: ParsedSidx }> {
  const initRange = parseByteRangeString(stream.initializationRange)
  const indexRange = parseByteRangeString(stream.indexRange)

  if (initRange && indexRange) {
    const [initBytes, sidxBytes] = await Promise.all([
      fetchRangeWithFailover(stream, initRange.start, initRange.end, signal),
      fetchRangeWithFailover(stream, indexRange.start, indexRange.end, signal)
    ])
    const sidx = parseSidxBox(sidxBytes, indexRange.start)
    return { initBytes, sidx }
  }

  // Fallback: probe leading 64KB and slice ftyp+moov and sidx directly
  const probe = await fetchRangeWithFailover(stream, 0, FALLBACK_HEADER_PROBE_END, signal)
  const boxes = parseBoxes(probe)
  const moov = boxes.find((b) => b.type === "moov")
  const sidxBox = boxes.find((b) => b.type === "sidx")
  if (!moov || !sidxBox) {
    throw new Error("当前流缺少 DASH sidx 索引，建议使用本地录制模式")
  }
  const initBytes = probe.slice(0, moov.end)
  const sidx = parseSidxBox(probe, 0)
  return { initBytes, sidx }
}

export interface DashClipParams {
  playInfo: CapturedPlayInfo
  videoWidth: number
  videoHeight: number
  startSec: number
  endSec: number
  signal?: AbortSignal
  onProgress?: (progress: ClipProgress) => void
}

export async function clipDashStreamToMp4(params: DashClipParams): Promise<ClipResult> {
  const { playInfo, videoWidth, videoHeight, startSec, endSec, signal, onProgress } = params

  const streams = selectBestDashStreams(playInfo, videoWidth, videoHeight)
  if (!streams) {
    throw new Error("未检测到可切片的 DASH 播放流，可切换至本地录制模式")
  }

  onProgress?.({
    phase: "index",
    percent: 8,
    message: "正在解析音视频 sidx 关键帧索引..."
  })

  const videoHeaderPromise = fetchInitAndSidx(streams.video, signal)
  const audioHeaderPromise = streams.audio
    ? fetchInitAndSidx(streams.audio, signal).catch(() => null)
    : Promise.resolve(null)

  const [videoHeader, audioHeader] = await Promise.all([
    videoHeaderPromise,
    audioHeaderPromise
  ])

  const videoSelection = selectSegmentsForRange(
    videoHeader.sidx.segments,
    startSec,
    endSec
  )

  // Align audio segments to the keyframe-snapped video start/end boundaries for tight A/V sync.
  // Allow up to 0.2s forward tolerance so AAC frame boundary jitter (~23ms) never pulls in an entire extra prior segment.
  const audioSelection =
    audioHeader && streams.audio
      ? selectSegmentsForRange(
          audioHeader.sidx.segments,
          videoSelection.actualStartSec,
          Math.max(endSec, videoSelection.actualEndSec),
          { snapToleranceSec: 0.2 }
        )
      : null

  const videoTotalBytes = videoSelection.byteEnd - videoSelection.byteStart + 1
  const audioTotalBytes = audioSelection
    ? audioSelection.byteEnd - audioSelection.byteStart + 1
    : 0
  const grandTotalBytes = Math.max(1, videoTotalBytes + audioTotalBytes)

  let downloadedBytes = 0
  const reportDownload = (delta: number) => {
    downloadedBytes += delta
    const ratio = Math.min(1, downloadedBytes / grandTotalBytes)
    const percent = Math.round(15 + ratio * 72)
    onProgress?.({
      phase: "fetch",
      percent,
      message: `正在按需拉取选中片段 (${(downloadedBytes / 1048576).toFixed(1)} / ${(
        grandTotalBytes / 1048576
      ).toFixed(1)} MB)...`
    })
  }

  onProgress?.({
    phase: "fetch",
    percent: 15,
    message: "正在按 Byte-Range 拉取关键帧区间分片..."
  })

  const videoMediaPromise = fetchRangeWithFailover(
    streams.video,
    videoSelection.byteStart,
    videoSelection.byteEnd,
    signal,
    reportDownload
  )

  const audioMediaPromise =
    streams.audio && audioSelection
      ? fetchRangeWithFailover(
          streams.audio,
          audioSelection.byteStart,
          audioSelection.byteEnd,
          signal,
          reportDownload
        )
      : Promise.resolve(null)

  const [videoMedia, audioMedia] = await Promise.all([
    videoMediaPromise,
    audioMediaPromise
  ])

  if (signal?.aborted) {
    throw new DOMException("已取消片段截取", "AbortError")
  }

  onProgress?.({
    phase: "mux",
    percent: 92,
    message: "正在本地无损封装 MP4（PTS/DTS 归零对齐）..."
  })

  const remuxed = remuxDashToMp4({
    videoInit: videoHeader.initBytes,
    videoMedia,
    audioInit: audioHeader?.initBytes ?? null,
    audioMedia
  })

  onProgress?.({
    phase: "mux",
    percent: 100,
    message: "MP4 封装完成"
  })

  const copyBuffer = new Uint8Array(remuxed.data.byteLength)
  copyBuffer.set(remuxed.data)

  return {
    blob: new Blob([copyBuffer.buffer], { type: "video/mp4" }),
    ext: "mp4",
    actualStartSec: videoSelection.actualStartSec,
    actualEndSec: videoSelection.actualEndSec,
    engine: "dash-remux"
  }
}
