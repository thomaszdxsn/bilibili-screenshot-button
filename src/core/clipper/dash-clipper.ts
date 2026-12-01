import { validateActualExportDuration } from "./compliance"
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

const CHUNK_SIZE_BYTES = 2 * 1024 * 1024 // 2 MiB per chunk (under 4 MiB server cap)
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
  if (chunks.length === 1) return chunks[0]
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

export function cancelPendingClipPermissions(): void {
  try {
    chrome.runtime.sendMessage({ type: "BILISHOT_CANCEL_CLIP_PERMISSIONS" }, () => {
      void chrome.runtime.lastError
    })
  } catch {
    // ignore
  }
}

class ClipFetchSession {
  private readonly port: chrome.runtime.Port
  private readonly jobId: string
  private readonly pending = new Map<
    string,
    {
      chunks: Uint8Array[]
      resolve: (data: Uint8Array) => void
      reject: (err: Error) => void
    }
  >()
  private closed = false

  constructor() {
    this.jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    this.port = chrome.runtime.connect({ name: "bilishot-clip-fetch" })
    this.port.postMessage({ type: "START_JOB", jobId: this.jobId })

    this.port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object") return
      const req = this.pending.get(String(msg.requestId || ""))
      if (!req) return
      if (msg.type === "CHUNK" && typeof msg.data === "string") {
        req.chunks.push(base64ToUint8Array(msg.data))
      } else if (msg.type === "DONE") {
        this.pending.delete(String(msg.requestId))
        req.resolve(concatUint8Arrays(req.chunks))
      } else if (msg.type === "ERROR") {
        this.pending.delete(String(msg.requestId))
        req.reject(new Error(typeof msg.error === "string" ? msg.error : "CDN 分片拉取失败"))
      }
    })

    this.port.onDisconnect.addListener(() => {
      this.closed = true
      const err = new Error(chrome.runtime.lastError?.message || "后台拉取通道断开")
      for (const req of this.pending.values()) {
        req.reject(err)
      }
      this.pending.clear()
    })
  }

  public fetchRange(
    url: string,
    start: number,
    end: number,
    signal: AbortSignal
  ): Promise<Uint8Array> {
    if (signal.aborted) {
      return Promise.reject(new DOMException("已取消片段截取", "AbortError"))
    }
    if (this.closed) {
      return Promise.reject(new Error("后台拉取会话已关闭"))
    }

    return new Promise((resolve, reject) => {
      const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

      const onAbort = () => {
        const active = this.pending.get(requestId)
        if (!active) return
        this.pending.delete(requestId)
        if (!this.closed) {
          try {
            this.port.postMessage({ type: "CANCEL", requestId })
          } catch {
            // ignore
          }
        }
        reject(new DOMException("已取消片段截取", "AbortError"))
      }

      signal.addEventListener("abort", onAbort, { once: true })

      this.pending.set(requestId, {
        chunks: [],
        resolve: (data) => {
          signal.removeEventListener("abort", onAbort)
          resolve(data)
        },
        reject: (err) => {
          signal.removeEventListener("abort", onAbort)
          reject(err)
        }
      })

      this.port.postMessage({
        type: "FETCH_RANGE",
        jobId: this.jobId,
        requestId,
        url,
        start,
        end
      })
    })
  }

  public close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.port.disconnect()
    } catch {
      // ignore
    }
    this.pending.clear()
  }
}

async function fetchStreamRangeChunked(
  session: ClipFetchSession,
  stream: DashStreamInfo,
  start: number,
  end: number,
  signal: AbortSignal,
  onBytes?: (fetchedBytes: number) => void
): Promise<Uint8Array> {
  if (!stream.baseUrl) {
    throw new Error("未找到可用的视频流地址")
  }

  const parts: Uint8Array[] = []
  let cursor = start
  while (cursor <= end) {
    if (signal.aborted) {
      throw new DOMException("已取消片段截取", "AbortError")
    }
    const chunkEnd = Math.min(end, cursor + CHUNK_SIZE_BYTES - 1)
    const buf = await session.fetchRange(stream.baseUrl, cursor, chunkEnd, signal)
    parts.push(buf)
    onBytes?.(buf.byteLength)
    cursor = chunkEnd + 1
  }
  return concatUint8Arrays(parts)
}

async function fetchInitAndSidx(
  session: ClipFetchSession,
  stream: DashStreamInfo,
  signal: AbortSignal
): Promise<{ initBytes: Uint8Array; sidx: ParsedSidx }> {
  const initRange = parseByteRangeString(stream.initializationRange)
  const indexRange = parseByteRangeString(stream.indexRange)

  if (initRange && indexRange) {
    const [initBytes, sidxBytes] = await Promise.all([
      fetchStreamRangeChunked(session, stream, initRange.start, initRange.end, signal),
      fetchStreamRangeChunked(session, stream, indexRange.start, indexRange.end, signal)
    ])
    const sidx = parseSidxBox(sidxBytes, indexRange.start)
    return { initBytes, sidx }
  }

  const probe = await fetchStreamRangeChunked(
    session,
    stream,
    0,
    FALLBACK_HEADER_PROBE_END,
    signal
  )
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

/**
 * Runs concurrent tasks with a shared abort controller so any single failure immediately
 * aborts sibling in-flight network requests instead of letting them continue wasting bandwidth.
 */
async function raceFailFast<T extends readonly unknown[]>(
  tasks: { [K in keyof T]: (sig: AbortSignal) => Promise<T[K]> },
  parentSignal?: AbortSignal
): Promise<T> {
  const groupController = new AbortController()
  const onParentAbort = () => groupController.abort()
  if (parentSignal?.aborted) {
    groupController.abort()
  } else {
    parentSignal?.addEventListener("abort", onParentAbort, { once: true })
  }

  try {
    const promises = tasks.map((fn) =>
      fn(groupController.signal).catch((err) => {
        groupController.abort()
        throw err
      })
    )
    return (await Promise.all(promises)) as unknown as T
  } finally {
    parentSignal?.removeEventListener("abort", onParentAbort)
  }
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

  // Never silently drop audio when the video has declared audio tracks
  if (streams.hasDeclaredAudio && !streams.audio) {
    throw new Error("当前视频包含音轨但未匹配到有效音频流，请切换至本地录制模式")
  }

  const session = new ClipFetchSession()

  try {
    onProgress?.({
      phase: "index",
      percent: 8,
      message: "正在解析音视频 sidx 关键帧索引..."
    })

    const [videoHeader, audioHeader] = await raceFailFast(
      [
        (sig) => fetchInitAndSidx(session, streams.video, sig),
        (sig) =>
          streams.audio
            ? fetchInitAndSidx(session, streams.audio, sig)
            : Promise.resolve(null)
      ],
      signal
    )

    const videoSelection = selectSegmentsForRange(
      videoHeader.sidx.segments,
      startSec,
      endSec,
      { requireSap: true }
    )

    // For audio, select segments covering videoSelection's exact keyframe-aligned span.
    // The remuxer trims leading/trailing audio samples at sample granularity so straddling
    // segments are aligned seamlessly without overlap or DTS regression.
    const audioSelection =
      audioHeader && streams.audio
        ? selectSegmentsForRange(
            audioHeader.sidx.segments,
            videoSelection.actualStartSec,
            Math.max(endSec, videoSelection.actualEndSec),
            { snapToleranceSec: 0.04, requireSap: false }
          )
        : null

    // P0-3: Enforce the 300-second compliance ceiling on the ACTUAL keyframe-aligned output timeline
    // BEFORE downloading any media bytes!
    const actualVideoCheck = validateActualExportDuration(
      videoSelection.actualStartSec,
      videoSelection.actualEndSec
    )
    if (!actualVideoCheck.valid) {
      throw new Error(actualVideoCheck.reason || "实际导出时长超过 5 分钟上限")
    }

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

    const [videoMedia, audioMedia] = await raceFailFast(
      [
        (sig) =>
          fetchStreamRangeChunked(
            session,
            streams.video,
            videoSelection.byteStart,
            videoSelection.byteEnd,
            sig,
            reportDownload
          ),
        (sig) =>
          streams.audio && audioSelection
            ? fetchStreamRangeChunked(
                session,
                streams.audio,
                audioSelection.byteStart,
                audioSelection.byteEnd,
                sig,
                reportDownload
              )
            : Promise.resolve(null)
      ],
      signal
    )

    if (signal?.aborted) {
      throw new DOMException("已取消片段截取", "AbortError")
    }

    onProgress?.({
      phase: "mux",
      percent: 92,
      message: "正在本地无损封装 MP4（PTS/DTS 对齐）..."
    })

    const remuxed = remuxDashToMp4({
      videoInit: videoHeader.initBytes,
      videoMedia,
      videoMediaOffset: videoSelection.byteStart,
      audioInit: audioHeader?.initBytes ?? null,
      audioMedia,
      audioMediaOffset: audioSelection?.byteStart ?? 0
    })

    // Final post-remux 300s duration assertion on actual muxed timeline
    const muxedDurationCheck = validateActualExportDuration(0, remuxed.durationSec)
    if (!muxedDurationCheck.valid) {
      throw new Error(muxedDurationCheck.reason || "封装后的片段时长超过 5 分钟上限")
    }

    onProgress?.({
      phase: "mux",
      percent: 100,
      message: "MP4 封装完成"
    })

    const blobPart = remuxed.data.buffer.slice(
      remuxed.data.byteOffset,
      remuxed.data.byteOffset + remuxed.data.byteLength
    ) as ArrayBuffer

    return {
      blob: new Blob([blobPart], { type: "video/mp4" }),
      ext: "mp4",
      actualStartSec: videoSelection.actualStartSec,
      actualEndSec: videoSelection.actualStartSec + remuxed.durationSec,
      engine: "dash-remux"
    }
  } finally {
    session.close()
  }
}
