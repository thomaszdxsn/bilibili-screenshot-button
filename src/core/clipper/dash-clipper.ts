import { decodeBase64Into, decodeBase64ToUint8 } from "../../shared/fast-base64"
import {
  CdnGuardError,
  fetchValidatedCdnRange,
  isRetryableCdnGuardCode,
  MAX_JOB_TOTAL_BYTES,
  MAX_PROBE_END_BYTE
} from "./cdn-range-fetcher"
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

export const CHUNK_SIZE_BYTES = 2 * 1024 * 1024 // 2 MiB per Range slice (under 4 MiB server cap)
export const DEFAULT_RANGE_CONCURRENCY = 4
export const FALLBACK_HEADER_PROBE_END = MAX_PROBE_END_BYTE
export { MAX_JOB_TOTAL_BYTES }
const FETCH_RANGE_TIMEOUT_MS = 45_000
const TRANSIENT_RETRY_BACKOFF_MS = 120

function waitAbortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("已取消片段截取", "AbortError"))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer)
      reject(new DOMException("已取消片段截取", "AbortError"))
    }
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0)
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
  return err instanceof ClipPortError && err.code === "GRANT_EXPIRED"
}

function isTransientRetryablePortError(err: unknown): boolean {
  if (!(err instanceof ClipPortError)) return false
  const code = err.code
  return (
    code === "HTTP_RATE_LIMITED" ||
    code === "TIMEOUT" ||
    code === "NETWORK_ERROR" ||
    code === "HTTP_SERVER_ERROR"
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

export interface RangeFetchOptions {
  allowEofShortening?: boolean
  fallbackUrls?: readonly string[]
  targetView?: Uint8Array
  onChunkBytes?: (writtenBytes: number) => void
  onUsedUrl?: (usedUrl: string, degraded?: boolean) => void
}

export interface RangeFetchSessionLike {
  fetchRange(
    url: string,
    start: number,
    end: number,
    signal: AbortSignal,
    options?: RangeFetchOptions
  ): Promise<Uint8Array>
}

export class ClipFetchSession implements RangeFetchSessionLike {
  private readonly port: chrome.runtime.Port
  private readonly jobId: string
  private readonly pending = new Map<
    string,
    {
      chunks: Uint8Array[]
      targetView: Uint8Array | null
      writeOffset: number
      timer: ReturnType<typeof setTimeout>
      delegatedAbortCtrl: AbortController | null
      delegateToken?: string
      onChunkBytes?: (writtenBytes: number) => void
      onUsedUrl?: (url: string, degraded?: boolean) => void
      resolve: (data: Uint8Array) => void
      reject: (err: Error) => void
    }
  >()
  private closed = false
  private fatalError: ClipPortError | null = null
  private seq = 0

  constructor(
    grantId: string,
    private readonly fetchImpl?: typeof fetch
  ) {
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
          req.delegatedAbortCtrl?.abort()
          globalThis.clearTimeout(req.timer)
          req.reject(err)
        }
        this.pending.clear()
        return
      }
      const req = this.pending.get(reqId)
      if (!req) return
      if (msg.type === "ABORT_DELEGATED") {
        if (
          typeof msg.delegateToken !== "string" ||
          msg.delegateToken.length === 0 ||
          !req.delegateToken ||
          msg.delegateToken !== req.delegateToken
        ) {
          return
        }
        req.delegatedAbortCtrl?.abort()
        globalThis.clearTimeout(req.timer)
        this.pending.delete(reqId)
        req.reject(new ClipPortError("后台已撤销当前切片权限或请求", "PERMISSION_REQUIRED"))
        return
      }
      if (msg.type === "DELEGATE_FETCH") {
        const delegateToken =
          typeof msg.delegateToken === "string" ? msg.delegateToken.trim() : ""
        if (delegateToken.length === 0) {
          globalThis.clearTimeout(req.timer)
          this.pending.delete(reqId)
          req.reject(
            new ClipPortError("后台委托拉取缺少有效授权令牌", "INVALID_DELEGATE_TOKEN")
          )
          return
        }
        req.delegateToken = delegateToken
        const candidates = Array.isArray(msg.candidateUrls)
          ? msg.candidateUrls.filter((u: unknown): u is string => typeof u === "string" && u.length > 0)
          : []
        const start = typeof msg.start === "number" ? msg.start : -1
        const end = typeof msg.end === "number" ? msg.end : -1
        const allowEofShortening = msg.allowEofShortening === true
        void this.executeDelegatedFetch(
          reqId,
          delegateToken,
          req,
          candidates,
          start,
          end,
          allowEofShortening
        )
        return
      }
      if (msg.type === "CHUNK" && typeof msg.data === "string") {
        try {
          if (req.targetView) {
            const written = decodeBase64Into(msg.data, req.targetView, req.writeOffset)
            req.writeOffset += written
            if (written > 0) {
              req.onChunkBytes?.(written)
            }
          } else {
            const decoded = decodeBase64ToUint8(msg.data)
            req.chunks.push(decoded)
            if (decoded.byteLength > 0) {
              req.onChunkBytes?.(decoded.byteLength)
            }
          }
        } catch (decodeErr) {
          globalThis.clearTimeout(req.timer)
          this.pending.delete(reqId)
          req.reject(
            new ClipPortError(
              decodeErr instanceof Error ? decodeErr.message : "分片数据解码异常",
              "LENGTH_MISMATCH"
            )
          )
        }
      } else if (msg.type === "DONE") {
        globalThis.clearTimeout(req.timer)
        this.pending.delete(reqId)
        if (typeof msg.usedUrl === "string" && msg.usedUrl) {
          req.onUsedUrl?.(
            msg.usedUrl,
            Boolean(msg.failoverOccurred || msg.throttled)
          )
        }
        if (req.targetView) {
          if (req.writeOffset !== req.targetView.byteLength) {
            req.reject(
              new ClipPortError(
                `分片接收长度 (${req.writeOffset}) 与请求长度 (${req.targetView.byteLength}) 不一致`,
                "LENGTH_MISMATCH"
              )
            )
            return
          }
          req.resolve(req.targetView)
        } else {
          req.resolve(concatUint8Arrays(req.chunks))
        }
      } else if (msg.type === "ERROR") {
        globalThis.clearTimeout(req.timer)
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
        req.delegatedAbortCtrl?.abort()
        globalThis.clearTimeout(req.timer)
        req.reject(err)
      }
      this.pending.clear()
    })
  }

  private async executeDelegatedFetch(
    requestId: string,
    delegateToken: string,
    req: {
      targetView: Uint8Array | null
      timer: ReturnType<typeof setTimeout>
      delegatedAbortCtrl: AbortController | null
      delegateToken?: string
      onChunkBytes?: (writtenBytes: number) => void
      onUsedUrl?: (url: string, degraded?: boolean) => void
      resolve: (data: Uint8Array) => void
      reject: (err: Error) => void
    },
    candidateUrls: readonly string[],
    start: number,
    end: number,
    allowEofShortening: boolean
  ): Promise<void> {
    if (candidateUrls.length === 0) {
      globalThis.clearTimeout(req.timer)
      this.pending.delete(requestId)
      this.safeNotifyDelegatedSettled({
        requestId,
        delegateToken,
        ok: false,
        code: "INVALID_URL",
        error: "缺少已核验的 CDN 候选地址"
      })
      req.reject(new ClipPortError("缺少已核验的 CDN 候选地址", "INVALID_URL"))
      return
    }

    const delCtrl = new AbortController()
    req.delegatedAbortCtrl = delCtrl
    let buffer: Uint8Array | null = null
    let usedUrl = candidateUrls[0]
    let usedIdx = 0
    let sawRateLimitOrFlake = false
    let lastErr: unknown = null

    for (let i = 0; i < candidateUrls.length; i++) {
      if (delCtrl.signal.aborted || this.closed || this.pending.get(requestId) !== req) return
      const tryUrl = candidateUrls[i]
      try {
        buffer = await fetchValidatedCdnRange(tryUrl, start, end, delCtrl.signal, {
          allowEofShortening,
          fetchImpl: this.fetchImpl
        })
        usedUrl = tryUrl
        usedIdx = i
        break
      } catch (err) {
        lastErr = err
        if (delCtrl.signal.aborted || this.closed || this.pending.get(requestId) !== req) return
        const code = err instanceof CdnGuardError ? err.code : undefined
        if (
          code === "HTTP_RATE_LIMITED" ||
          code === "TIMEOUT" ||
          code === "NETWORK_ERROR" ||
          code === "HTTP_SERVER_ERROR"
        ) {
          sawRateLimitOrFlake = true
        }
        if (i + 1 < candidateUrls.length && isRetryableCdnGuardCode(code)) {
          continue
        }
        break
      }
    }

    if (delCtrl.signal.aborted || this.closed || this.pending.get(requestId) !== req) return
    globalThis.clearTimeout(req.timer)
    this.pending.delete(requestId)

    if (!buffer) {
      const errCode = lastErr instanceof CdnGuardError ? lastErr.code : "NETWORK_ERROR"
      const errMsg = lastErr instanceof Error ? lastErr.message : "CDN 分片拉取失败"
      this.safeNotifyDelegatedSettled({
        requestId,
        delegateToken,
        ok: false,
        code: errCode,
        error: errMsg
      })
      req.reject(new ClipPortError(errMsg, errCode))
      return
    }

    if (req.targetView) {
      if (buffer.byteLength !== req.targetView.byteLength) {
        const msg = `分片接收长度 (${buffer.byteLength}) 与请求长度 (${req.targetView.byteLength}) 不一致`
        this.safeNotifyDelegatedSettled({
          requestId,
          delegateToken,
          ok: false,
          code: "LENGTH_MISMATCH",
          error: msg
        })
        req.reject(new ClipPortError(msg, "LENGTH_MISMATCH"))
        return
      }
      req.targetView.set(buffer, 0)
    }

    if (buffer.byteLength > 0) {
      req.onChunkBytes?.(buffer.byteLength)
    }
    req.onUsedUrl?.(usedUrl, usedIdx > 0 || sawRateLimitOrFlake)
    this.safeNotifyDelegatedSettled({
      requestId,
      delegateToken,
      ok: true,
      byteLength: buffer.byteLength,
      candidateIndex: usedIdx
    })
    req.resolve(req.targetView ?? buffer)
  }

  private safeNotifyDelegatedSettled(payload: {
    requestId: string
    delegateToken: string
    ok: boolean
    byteLength?: number
    candidateIndex?: number
    code?: string
    error?: string
  }): void {
    if (this.closed) return
    try {
      this.port.postMessage({
        type: "DELEGATE_SETTLED",
        ...payload
      })
    } catch {
      // ignore closed port
    }
  }

  public fetchRange(
    url: string,
    start: number,
    end: number,
    signal: AbortSignal,
    options: RangeFetchOptions = {}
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
      const requestId = `req_${++this.seq}_${Date.now().toString(36)}`

      const cancelAndReject = (err: Error) => {
        const active = this.pending.get(requestId)
        if (!active) return
        active.delegatedAbortCtrl?.abort()
        globalThis.clearTimeout(active.timer)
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

      const timer = globalThis.setTimeout(() => {
        cancelAndReject(
          new ClipPortError("分片拉取超时，请重试或切换本地录制模式", "TIMEOUT")
        )
      }, FETCH_RANGE_TIMEOUT_MS)

      signal.addEventListener("abort", onAbort, { once: true })

      this.pending.set(requestId, {
        chunks: [],
        targetView: options.targetView ?? null,
        writeOffset: 0,
        timer,
        delegatedAbortCtrl: null,
        onChunkBytes: options.onChunkBytes,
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
      req.delegatedAbortCtrl?.abort()
      globalThis.clearTimeout(req.timer)
    }
    this.pending.clear()
    try {
      this.port.disconnect()
    } catch {
      // ignore
    }
  }
}

export class StreamMirrorSelector {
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

export interface StreamRangePrefetchOptions {
  allowEofShortening?: boolean
  concurrency?: number
  chunkSizeBytes?: number
  retryDelayMs?: number
}

/**
 * Fetches `[start, end]` using a controlled sliding concurrency window (default `concurrency = 4`):
 * - Pre-allocates a single contiguous `Uint8Array(totalBytes)` and decodes every chunk directly
 *   in-place into its exact `subarray(offset, offset + len)` view — ZERO `concatUint8Arrays` copy
 *   even when chunks arrive out of order.
 * - Coordinates with `StreamMirrorSelector` and steps down concurrency automatically when an edge
 *   triggers mirror failover or HTTP 429 / transient throttling.
 * - Aborts all sibling in-flight requests immediately upon `signal` cancellation or unrecoverable error.
 */
export async function fetchStreamRangeChunked(
  session: RangeFetchSessionLike,
  mirrorSelector: StreamMirrorSelector,
  start: number,
  end: number,
  signal: AbortSignal,
  onBytes?: (fetchedBytes: number) => void,
  allowEofShorteningOrOptions: boolean | StreamRangePrefetchOptions = false
): Promise<Uint8Array> {
  const opts: StreamRangePrefetchOptions =
    typeof allowEofShorteningOrOptions === "boolean"
      ? { allowEofShortening: allowEofShorteningOrOptions }
      : allowEofShorteningOrOptions
  const allowEofShortening = Boolean(opts.allowEofShortening)
  const chunkSize =
    opts.chunkSizeBytes && opts.chunkSizeBytes > 0
      ? opts.chunkSizeBytes
      : CHUNK_SIZE_BYTES
  const retryDelayMs = opts.retryDelayMs ?? TRANSIENT_RETRY_BACKOFF_MS

  const initial = mirrorSelector.getPrimaryAndFallbacks()
  if (!initial.primary) {
    throw new Error("未找到可用的视频流地址")
  }
  if (signal.aborted) {
    throw new DOMException("已取消片段截取", "AbortError")
  }

  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start
  ) {
    throw new ClipPortError("无效的 Byte-Range 起止区间", "INVALID_RANGE")
  }

  // Probe path (0..65535) may legitimately shorten at EOF; always single slice
  if (allowEofShortening) {
    if (start !== 0 || end > FALLBACK_HEADER_PROBE_END) {
      throw new ClipPortError("探测区间超出安全上限", "INVALID_RANGE")
    }
    const { primary, fallbackUrls } = mirrorSelector.getPrimaryAndFallbacks()
    const buf = await session.fetchRange(primary, start, end, signal, {
      allowEofShortening: true,
      fallbackUrls,
      onUsedUrl: (usedUrl) => mirrorSelector.markHealthy(usedUrl)
    })
    onBytes?.(buf.byteLength)
    return buf
  }

  const totalBytes = end - start + 1
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    throw new ClipPortError("无效的 Byte-Range 起止区间", "INVALID_RANGE")
  }
  if (totalBytes > MAX_JOB_TOTAL_BYTES) {
    throw new ClipPortError(
      "本次切片累计拉取字节超出安全上限，请缩短区间或改用较低清晰度",
      "SIZE_LIMIT_EXCEEDED"
    )
  }

  // Pre-allocate the EXACT contiguous destination buffer once after passing MAX_JOB_TOTAL_BYTES guard!
  const out = new Uint8Array(totalBytes)
  const sliceCount = Math.ceil(totalBytes / chunkSize)
  const getSliceAt = (idx: number) => {
    const sliceOffset = idx * chunkSize
    const sliceStart = start + sliceOffset
    const sliceEnd = Math.min(end, sliceStart + chunkSize - 1)
    const sliceLen = sliceEnd - sliceStart + 1
    return {
      idx,
      start: sliceStart,
      end: sliceEnd,
      offset: sliceOffset,
      length: sliceLen
    }
  }

  if (sliceCount === 1) {
    const only = getSliceAt(0)
    const targetView = out.subarray(0, only.length)
    let highWater = 0
    const runSingle = async () => {
      let attemptBytes = 0
      const { primary, fallbackUrls } = mirrorSelector.getPrimaryAndFallbacks()
      await session.fetchRange(primary, only.start, only.end, signal, {
        allowEofShortening: false,
        fallbackUrls,
        targetView,
        onChunkBytes: (written) => {
          attemptBytes += written
          if (attemptBytes > highWater) {
            const delta = attemptBytes - highWater
            highWater = attemptBytes
            onBytes?.(delta)
          }
        },
        onUsedUrl: (usedUrl) => mirrorSelector.markHealthy(usedUrl)
      })
      if (highWater < only.length) {
        onBytes?.(only.length - highWater)
        highWater = only.length
      }
    }
    try {
      await runSingle()
    } catch (err) {
      if (signal.aborted || !isTransientRetryablePortError(err)) throw err
      await waitAbortableDelay(retryDelayMs, signal)
      await runSingle()
    }
    return out
  }

  const maxConcurrency = Math.max(
    1,
    Math.min(sliceCount, opts.concurrency ?? DEFAULT_RANGE_CONCURRENCY)
  )
  let effectiveConcurrency = maxConcurrency
  let nextIdx = 0
  let inFlight = 0
  let completed = 0
  let settled = false
  const retryQueue: Array<{ idx: number; highWater: number }> = []

  const windowCtrl = new AbortController()
  const onParentAbort = () => windowCtrl.abort()
  signal.addEventListener("abort", onParentAbort, { once: true })

  return new Promise<Uint8Array>((resolve, reject) => {
    const failAll = (err: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onParentAbort)
      windowCtrl.abort()
      reject(err instanceof Error ? err : new Error(String(err)))
    }

    const pump = () => {
      if (settled) return
      if (signal.aborted) {
        failAll(new DOMException("已取消片段截取", "AbortError"))
        return
      }
      if (completed === sliceCount) {
        settled = true
        signal.removeEventListener("abort", onParentAbort)
        resolve(out)
        return
      }
      while (
        !settled &&
        inFlight < effectiveConcurrency &&
        !windowCtrl.signal.aborted &&
        (retryQueue.length > 0 || nextIdx < sliceCount)
      ) {
        if (retryQueue.length > 0) {
          const retryItem = retryQueue.shift()!
          inFlight++
          void runSliceAttempt(retryItem.idx, 1, retryItem.highWater)
        } else {
          const idx = nextIdx++
          inFlight++
          void runSliceAttempt(idx, 0, 0)
        }
      }
    }

    const runSliceAttempt = async (
      idx: number,
      attempt: 0 | 1,
      initialHighWater: number
    ) => {
      const slice = getSliceAt(idx)
      const targetView = out.subarray(slice.offset, slice.offset + slice.length)
      let highWater = initialHighWater
      let attemptBytes = 0

      if (settled || windowCtrl.signal.aborted) {
        inFlight = Math.max(0, inFlight - 1)
        return
      }

      const { primary, fallbackUrls } = mirrorSelector.getPrimaryAndFallbacks()
      try {
        await session.fetchRange(primary, slice.start, slice.end, windowCtrl.signal, {
          allowEofShortening: false,
          fallbackUrls,
          targetView,
          onChunkBytes: (written) => {
            attemptBytes += written
            if (attemptBytes > highWater) {
              const delta = attemptBytes - highWater
              highWater = attemptBytes
              onBytes?.(delta)
            }
          },
          onUsedUrl: (usedUrl, degraded) => {
            mirrorSelector.markHealthy(usedUrl)
            if (degraded && effectiveConcurrency > 1) {
              effectiveConcurrency = Math.max(1, Math.floor(effectiveConcurrency / 2))
            }
          }
        })
        if (highWater < slice.length) {
          onBytes?.(slice.length - highWater)
          highWater = slice.length
        }
        inFlight = Math.max(0, inFlight - 1)
        completed++
        pump()
      } catch (err) {
        inFlight = Math.max(0, inFlight - 1)
        if (signal.aborted) {
          failAll(new DOMException("已取消片段截取", "AbortError"))
          return
        }
        if (settled || windowCtrl.signal.aborted) {
          return
        }
        if (attempt === 0 && isTransientRetryablePortError(err)) {
          // Step down concurrency to 1 and re-queue this slice through `pump()` AFTER backoff
          // so retries strictly obey `inFlight < effectiveConcurrency` (`maxInFlight === 1`).
          effectiveConcurrency = 1
          try {
            await waitAbortableDelay(retryDelayMs, windowCtrl.signal)
          } catch (abortErr) {
            failAll(abortErr)
            return
          }
          if (settled || windowCtrl.signal.aborted) return
          retryQueue.push({ idx, highWater })
          pump()
          return
        }
        failAll(err)
      }
    }

    pump()
  })
}

export async function fetchInitAndSidx(
  session: RangeFetchSessionLike,
  stream: DashStreamInfo,
  mirrorSelector: StreamMirrorSelector,
  signal: AbortSignal
): Promise<{ initBytes: Uint8Array; sidx: ParsedSidx; fetchedHeaderBytes: number }> {
  const initRange = parseByteRangeString(stream.initializationRange)
  const indexRange = parseByteRangeString(stream.indexRange)

  if (initRange && indexRange) {
    // Coalesce contiguous [0..indexRange.end] into a SINGLE IPC Range roundtrip when adjacent!
    if (initRange.start === 0 && indexRange.start === initRange.end + 1 && indexRange.end <= FALLBACK_HEADER_PROBE_END) {
      const combined = await fetchStreamRangeChunked(
        session,
        mirrorSelector,
        0,
        indexRange.end,
        signal
      )
      const initBytes = combined.subarray(0, initRange.end + 1)
      const sidxBytes = combined.subarray(indexRange.start, indexRange.end + 1)
      const sidx = parseSidxBox(sidxBytes, indexRange.start)
      return { initBytes, sidx, fetchedHeaderBytes: combined.byteLength }
    }

    const [initBytes, sidxBytes] = await Promise.all([
      fetchStreamRangeChunked(session, mirrorSelector, initRange.start, initRange.end, signal),
      fetchStreamRangeChunked(session, mirrorSelector, indexRange.start, indexRange.end, signal)
    ])
    const sidx = parseSidxBox(sidxBytes, indexRange.start)
    return {
      initBytes,
      sidx,
      fetchedHeaderBytes: initBytes.byteLength + sidxBytes.byteLength
    }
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
  const initBytes = probe.subarray(0, moov.end)
  const sidx = parseSidxBox(probe, 0)
  return { initBytes, sidx, fetchedHeaderBytes: probe.byteLength }
}

function estimateStreamHeaderBudgetBytes(stream: DashStreamInfo): number {
  const initRange = parseByteRangeString(stream.initializationRange)
  const indexRange = parseByteRangeString(stream.indexRange)
  if (initRange && indexRange) {
    const initLen = initRange.end - initRange.start + 1
    const indexLen = indexRange.end - indexRange.start + 1
    if (
      !Number.isSafeInteger(initLen) ||
      !Number.isSafeInteger(indexLen) ||
      initLen <= 0 ||
      indexLen <= 0
    ) {
      throw new ClipPortError("无效的初始化段或索引段字节区间", "INVALID_RANGE")
    }
    return initLen + indexLen
  }
  return FALLBACK_HEADER_PROBE_END + 1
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

  const estimatedHeaderBudget =
    estimateStreamHeaderBudgetBytes(streams.video) +
    (streams.audio ? estimateStreamHeaderBudgetBytes(streams.audio) : 0)
  if (!Number.isSafeInteger(estimatedHeaderBudget) || estimatedHeaderBudget > MAX_JOB_TOTAL_BYTES) {
    throw new ClipPortError(
      "本次切片累计拉取字节超出安全上限，请缩短区间或改用较低清晰度",
      "SIZE_LIMIT_EXCEEDED"
    )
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

    if (
      !Number.isSafeInteger(videoSelection.byteStart) ||
      !Number.isSafeInteger(videoSelection.byteEnd) ||
      videoSelection.byteStart < 0 ||
      videoSelection.byteEnd < videoSelection.byteStart
    ) {
      throw new ClipPortError("无效的视频分片字节区间", "INVALID_RANGE")
    }
    if (
      audioSelection &&
      (!Number.isSafeInteger(audioSelection.byteStart) ||
        !Number.isSafeInteger(audioSelection.byteEnd) ||
        audioSelection.byteStart < 0 ||
        audioSelection.byteEnd < audioSelection.byteStart)
    ) {
      throw new ClipPortError("无效的音频分片字节区间", "INVALID_RANGE")
    }

    const videoTotalBytes = videoSelection.byteEnd - videoSelection.byteStart + 1
    const audioTotalBytes = audioSelection
      ? audioSelection.byteEnd - audioSelection.byteStart + 1
      : 0
    const headerBytesUsed =
      videoHeader.fetchedHeaderBytes + (audioHeader?.fetchedHeaderBytes ?? 0)
    const cumulativeJobBytes = headerBytesUsed + videoTotalBytes + audioTotalBytes
    if (
      !Number.isSafeInteger(videoTotalBytes) ||
      !Number.isSafeInteger(audioTotalBytes) ||
      !Number.isSafeInteger(cumulativeJobBytes) ||
      videoTotalBytes > MAX_JOB_TOTAL_BYTES ||
      audioTotalBytes > MAX_JOB_TOTAL_BYTES ||
      cumulativeJobBytes > MAX_JOB_TOTAL_BYTES
    ) {
      throw new ClipPortError(
        "本次切片累计拉取字节超出安全上限，请缩短区间或改用较低清晰度",
        "SIZE_LIMIT_EXCEEDED"
      )
    }
    const grandTotalBytes = Math.max(1, videoTotalBytes + audioTotalBytes)

    let downloadedBytes = 0
    const reportDownload = (delta: number) => {
      downloadedBytes = Math.min(grandTotalBytes, downloadedBytes + delta)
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

    const outBytes = remuxed.data
    const blobBuffer =
      outBytes.byteOffset === 0 && outBytes.byteLength === outBytes.buffer.byteLength
        ? (outBytes.buffer as ArrayBuffer)
        : (outBytes.buffer.slice(
            outBytes.byteOffset,
            outBytes.byteOffset + outBytes.byteLength
          ) as ArrayBuffer)

    return {
      blob: new Blob([blobBuffer], { type: "video/mp4" }),
      ext: "mp4",
      actualStartSec: videoSelection.actualStartSec,
      actualEndSec: videoSelection.actualStartSec + remuxed.durationSec,
      engine: "dash-remux"
    }
  } finally {
    session.close()
  }
}
