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
const FETCH_RANGE_TIMEOUT_MS = 45_000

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
  preferRecorder?: boolean
}

export interface VerifiedPublicMediaGrantResponse {
  ok: true
  grantId: string
  bvid: string
  cid: number
  authoritativeDurationSec: number
  isPublicUgc: true
  hasDash: boolean
  rawHadAudio: boolean
  playInfo: CapturedPlayInfo | null
}

export interface FailedPublicMediaGrantResponse {
  ok: false
  isPublicUgc: false
  hasDash: false
  reason: string
  reasonCode?: string
  isComplianceBlock?: boolean
}

export type PublicMediaGrantResponse =
  | VerifiedPublicMediaGrantResponse
  | FailedPublicMediaGrantResponse

export class ClipPortError extends Error {
  constructor(
    message: string,
    public readonly code?: string
  ) {
    super(message)
    this.name = "ClipPortError"
  }
}

export function isGrantExpiredError(err: unknown): boolean {
  return (
    err instanceof ClipPortError &&
    err.code === "GRANT_EXPIRED"
  )
}

/**
 * Requests Background SW to independently verify the current tab's real URL against
 * `api.bilibili.com` and issue a bound capability `grantId`.
 */
export async function requestVerifiedPublicMedia(
  targetWidth: number,
  targetHeight: number
): Promise<PublicMediaGrantResponse> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: "BILISHOT_VERIFY_PUBLIC_MEDIA",
        targetWidth,
        targetHeight
      },
      (res) => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            isPublicUgc: false,
            hasDash: false,
            reason: chrome.runtime.lastError.message || "后台公开视频核验通道异常"
          })
          return
        }
        if (
          res &&
          res.ok === true &&
          res.isPublicUgc === true &&
          typeof res.grantId === "string"
        ) {
          resolve(res as VerifiedPublicMediaGrantResponse)
          return
        }
        resolve({
          ok: false,
          isPublicUgc: false,
          hasDash: false,
          reasonCode: typeof res?.reasonCode === "string" ? res.reasonCode : undefined,
          reason:
            typeof res?.reason === "string"
              ? res.reason
              : "无法独立证实当前视频为公开投稿，已拒绝切片",
          isComplianceBlock: Boolean(res?.isComplianceBlock)
        })
      }
    )
  })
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

export async function requestClipPermissions(
  waiterId: string,
  canRecord = false
): Promise<ClipPermissionStatus> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "BILISHOT_REQUEST_CLIP_PERMISSIONS", waiterId, canRecord },
      (res) => {
        if (chrome.runtime.lastError) {
          resolve({ granted: false, reason: chrome.runtime.lastError.message })
          return
        }
        resolve({
          granted: Boolean(res?.granted),
          reason: res?.reason,
          preferRecorder: Boolean(res?.preferRecorder)
        })
      }
    )
  })
}

export function cancelPendingClipPermissions(waiterId: string): void {
  if (!waiterId) return
  try {
    chrome.runtime.sendMessage(
      { type: "BILISHOT_CANCEL_CLIP_PERMISSIONS", waiterId },
      () => {
        void chrome.runtime.lastError
      }
    )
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
      timer: number
      onUsedUrl?: (url: string) => void
      resolve: (data: Uint8Array) => void
      reject: (err: Error) => void
    }
  >()
  private closed = false
  private fatalError: ClipPortError | null = null

  constructor(grantId: string) {
    this.jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    this.port = chrome.runtime.connect({ name: "bilishot-clip-fetch" })
    // Send ONLY the Background-issued capability grantId — NEVER client-supplied URL allowlists!
    this.port.postMessage({
      type: "START_JOB",
      jobId: this.jobId,
      grantId
    })

    this.port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object") return
      const reqId = String(msg.requestId || "")
      const code = typeof msg.code === "string" ? msg.code : undefined
      if (msg.type === "ERROR" && !reqId) {
        const err = new ClipPortError(
          typeof msg.error === "string" ? msg.error : "切片会话启动失败",
          code
        )
        this.fatalError = err
        for (const req of this.pending.values()) {
          window.clearTimeout(req.timer)
          req.reject(err)
        }
        this.pending.clear()
        return
      }
      const req = this.pending.get(reqId)
      if (!req) return
      if (msg.type === "CHUNK" && typeof msg.data === "string") {
        req.chunks.push(base64ToUint8Array(msg.data))
      } else if (msg.type === "DONE") {
        window.clearTimeout(req.timer)
        this.pending.delete(reqId)
        if (typeof msg.usedUrl === "string" && msg.usedUrl) {
          req.onUsedUrl?.(msg.usedUrl)
        }
        req.resolve(concatUint8Arrays(req.chunks))
      } else if (msg.type === "ERROR") {
        window.clearTimeout(req.timer)
        this.pending.delete(reqId)
        req.reject(
          new ClipPortError(
            typeof msg.error === "string" ? msg.error : "CDN 分片拉取失败",
            code
          )
        )
      }
    })

    this.port.onDisconnect.addListener(() => {
      this.closed = true
      const err =
        this.fatalError ??
        new ClipPortError(chrome.runtime.lastError?.message || "后台拉取通道断开")
      for (const req of this.pending.values()) {
        window.clearTimeout(req.timer)
        req.reject(err)
      }
      this.pending.clear()
    })
  }

  public fetchRange(
    url: string,
    start: number,
    end: number,
    signal: AbortSignal,
    options: {
      allowEofShortening?: boolean
      fallbackUrls?: readonly string[]
      onUsedUrl?: (usedUrl: string) => void
    } = {}
  ): Promise<Uint8Array> {
    if (signal.aborted) {
      return Promise.reject(new DOMException("已取消片段截取", "AbortError"))
    }
    if (this.fatalError) {
      return Promise.reject(this.fatalError)
    }
    if (this.closed) {
      return Promise.reject(new Error("后台拉取会话已关闭"))
    }

    return new Promise((resolve, reject) => {
      const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

      const cancelAndReject = (err: Error) => {
        const active = this.pending.get(requestId)
        if (!active) return
        window.clearTimeout(active.timer)
        this.pending.delete(requestId)
        signal.removeEventListener("abort", onAbort)
        if (!this.closed) {
          try {
            this.port.postMessage({ type: "CANCEL", requestId })
          } catch {
            // ignore
          }
        }
        reject(err)
      }

      const onAbort = () =>
        cancelAndReject(new DOMException("已取消片段截取", "AbortError"))

      const timer = window.setTimeout(() => {
        cancelAndReject(new ClipPortError("分片拉取超时，请重试或切换本地录制模式", "TIMEOUT"))
      }, FETCH_RANGE_TIMEOUT_MS)

      signal.addEventListener("abort", onAbort, { once: true })

      this.pending.set(requestId, {
        chunks: [],
        timer,
        onUsedUrl: options.onUsedUrl,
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
        ...(options.fallbackUrls && options.fallbackUrls.length > 0
          ? { fallbackUrls: options.fallbackUrls }
          : {}),
        start,
        end,
        allowEofShortening: Boolean(options.allowEofShortening)
      })
    })
  }

  public close(): void {
    if (this.closed) return
    this.closed = true
    for (const req of this.pending.values()) {
      window.clearTimeout(req.timer)
    }
    this.pending.clear()
    try {
      this.port.disconnect()
    } catch {
      // ignore
    }
  }
}

class StreamMirrorSelector {
  private readonly urls: string[]
  private healthyIndex = 0

  constructor(stream: DashStreamInfo) {
    const unique: string[] = []
    for (const candidate of [stream.baseUrl, ...(stream.backupUrls ?? [])]) {
      if (candidate && !unique.includes(candidate)) {
        unique.push(candidate)
      }
    }
    this.urls = unique
  }

  public getPrimaryAndFallbacks(): { primary: string; fallbackUrls: string[] } {
    if (this.urls.length === 0) {
      return { primary: "", fallbackUrls: [] }
    }
    const primary = this.urls[this.healthyIndex] ?? this.urls[0]
    const fallbackUrls = this.urls.filter((u) => u !== primary)
    return { primary, fallbackUrls }
  }

  public markHealthy(usedUrl: string): void {
    const idx = this.urls.indexOf(usedUrl)
    if (idx >= 0) {
      this.healthyIndex = idx
    }
  }
}

async function fetchStreamRangeChunked(
  session: ClipFetchSession,
  mirrorSelector: StreamMirrorSelector,
  start: number,
  end: number,
  signal: AbortSignal,
  onBytes?: (fetchedBytes: number) => void,
  allowEofShortening = false
): Promise<Uint8Array> {
  const initial = mirrorSelector.getPrimaryAndFallbacks()
  if (!initial.primary) {
    throw new Error("未找到可用的视频流地址")
  }

  const parts: Uint8Array[] = []
  let cursor = start
  while (cursor <= end) {
    if (signal.aborted) {
      throw new DOMException("已取消片段截取", "AbortError")
    }
    const chunkEnd = Math.min(end, cursor + CHUNK_SIZE_BYTES - 1)
    const { primary, fallbackUrls } = mirrorSelector.getPrimaryAndFallbacks()
    const buf = await session.fetchRange(primary, cursor, chunkEnd, signal, {
      allowEofShortening,
      fallbackUrls,
      onUsedUrl: (usedUrl) => mirrorSelector.markHealthy(usedUrl)
    })
    parts.push(buf)
    onBytes?.(buf.byteLength)
    cursor = chunkEnd + 1
  }
  return concatUint8Arrays(parts)
}

async function fetchInitAndSidx(
  session: ClipFetchSession,
  stream: DashStreamInfo,
  mirrorSelector: StreamMirrorSelector,
  signal: AbortSignal
): Promise<{ initBytes: Uint8Array; sidx: ParsedSidx }> {
  const initRange = parseByteRangeString(stream.initializationRange)
  const indexRange = parseByteRangeString(stream.indexRange)

  if (initRange && indexRange) {
    const [initBytes, sidxBytes] = await Promise.all([
      fetchStreamRangeChunked(session, mirrorSelector, initRange.start, initRange.end, signal),
      fetchStreamRangeChunked(session, mirrorSelector, indexRange.start, indexRange.end, signal)
    ])
    const sidx = parseSidxBox(sidxBytes, indexRange.start)
    return { initBytes, sidx }
  }

  const probe = await fetchStreamRangeChunked(
    session,
    mirrorSelector,
    0,
    FALLBACK_HEADER_PROBE_END,
    signal,
    undefined,
    true
  )
  const boxes = parseBoxes(probe)
  const moov = boxes.find((b) => b.type === "moov")
  const sidxBox = boxes.find((b) => b.type === "sidx")
  if (!moov || !sidxBox) {
    throw new Error("当前视频暂不支持快速保存，可改用边播边录模式")
  }
  const initBytes = probe.slice(0, moov.end)
  const sidx = parseSidxBox(probe, 0)
  return { initBytes, sidx }
}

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
  grantId: string
  playInfo: CapturedPlayInfo
  videoWidth: number
  videoHeight: number
  preferredVideoId?: number
  startSec: number
  endSec: number
  signal?: AbortSignal
  onProgress?: (progress: ClipProgress) => void
}

export async function clipDashStreamToMp4(params: DashClipParams): Promise<ClipResult> {
  const {
    grantId,
    playInfo,
    videoWidth,
    videoHeight,
    preferredVideoId,
    startSec,
    endSec,
    signal,
    onProgress
  } = params

  const streams = selectBestDashStreams(playInfo, videoWidth, videoHeight, preferredVideoId)
  if (!streams) {
    throw new Error("当前视频暂不支持快速保存，可改用边播边录模式")
  }

  if (streams.hasDeclaredAudio && !streams.audio) {
    throw new Error("当前视频声明包含音轨但未匹配到有效音频流，请切换至本地录制模式")
  }

  const videoMirrors = new StreamMirrorSelector(streams.video)
  const audioMirrors = streams.audio ? new StreamMirrorSelector(streams.audio) : null
  const session = new ClipFetchSession(grantId)

  try {
    onProgress?.({
      phase: "index",
      percent: 8,
      message: "正在定位所选区间..."
    })

    const [videoHeader, audioHeader] = await raceFailFast(
      [
        (sig) => fetchInitAndSidx(session, streams.video, videoMirrors, sig),
        (sig) =>
          streams.audio && audioMirrors
            ? fetchInitAndSidx(session, streams.audio, audioMirrors, sig)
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

    const audioSelection =
      audioHeader && streams.audio
        ? selectSegmentsForRange(
            audioHeader.sidx.segments,
            videoSelection.actualStartSec,
            Math.max(endSec, videoSelection.actualEndSec),
            { snapToleranceSec: 0.04, requireSap: false }
          )
        : null

    const actualVideoCheck = validateActualExportDuration(
      videoSelection.actualStartSec,
      videoSelection.actualEndSec
    )
    if (!actualVideoCheck.valid) {
      throw new ClipPortError(
        actualVideoCheck.reason || "实际导出时长超过 5 分钟上限",
        actualVideoCheck.reasonCode ?? "SNAPPED_OVER_MAX"
      )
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
            videoMirrors,
            videoSelection.byteStart,
            videoSelection.byteEnd,
            sig,
            reportDownload
          ),
        (sig) =>
          streams.audio && audioMirrors && audioSelection
            ? fetchStreamRangeChunked(
                session,
                audioMirrors,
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

    const muxedDurationCheck = validateActualExportDuration(0, remuxed.durationSec)
    if (!muxedDurationCheck.valid) {
      throw new ClipPortError(
        muxedDurationCheck.reason || "封装后的片段时长超过 5 分钟上限",
        muxedDurationCheck.reasonCode ?? "SNAPPED_OVER_MAX"
      )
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
