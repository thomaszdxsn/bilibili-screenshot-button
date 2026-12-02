import { isAllowedCdnHttpsUrl } from "../core/clipper/bridge-protocol"
import {
  fetchValidatedCdnRange,
  MAX_JOB_TOTAL_BYTES,
  MAX_PROBE_END_BYTE,
  validateRangeRequestParams
} from "./range-guard"

const STREAM_CHUNK_BYTES = 256 * 1024 // 256 KB per IPC chunk

export const PORT_ERROR_GRANT_EXPIRED = "GRANT_EXPIRED"

export interface MinimalPort {
  postMessage: (msg: unknown) => void
  disconnect: () => void
  onMessage: { addListener: (cb: (msg: unknown) => void) => void }
  onDisconnect: { addListener: (cb: () => void) => void }
}

export interface ResolvedJobGrant {
  allowedUrls: ReadonlySet<string>
}

export interface ClipPortHandlerDeps {
  hasClipPermissions: () => Promise<boolean>
  /**
   * Resolves a Background-issued public-media verification grant (supports async
   * `chrome.storage.session` re-hydration after MV3 SW restart).
   * NEVER trusts client-supplied URLs!
   */
  resolveGrant: (
    grantId: string
  ) => ResolvedJobGrant | null | Promise<ResolvedJobGrant | null>
  acquireDnrLease: (leaseId: string) => Promise<void>
  releaseDnrLease: (leaseId: string) => Promise<void>
  registerActiveAbort: (leaseId: string, controller: AbortController) => void
  unregisterActiveAbort: (leaseId: string) => void
  fetchImpl?: typeof fetch
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(i + chunk, bytes.length))
    binary += String.fromCharCode(...sub)
  }
  return btoa(binary)
}

interface ActiveJobState {
  jobId: string
  allowedUrls: Set<string>
  totalBytes: number
}

interface StartJobFailure {
  code?: string
  error: string
}

/**
 * Attaches the hardened clip-fetch Port protocol handler:
 * - Single `START_JOB` per Port (cannot reset total byte budget)
 * - `START_JOB` ONLY accepts a Background-issued `grantId` verified via `api.bilibili.com`;
 *   supports async `chrome.storage.session` re-hydration and returns structured `code: "GRANT_EXPIRED"`
 *   when the grant is missing/expired/evicted so content can trigger a controlled 1x re-verification.
 * - Rejects duplicate active `requestId`s
 * - Separates `userAbortCtrl` from internal CDN guard aborts so every security rejection ALWAYS
 *   delivers an `ERROR` terminal message.
 */
export function attachClipFetchPortHandler(
  port: MinimalPort,
  deps: ClipPortHandlerDeps
): void {
  const activeRequests = new Map<string, AbortController>()
  let activeJob: ActiveJobState | null = null
  let startJobPending: Promise<void> | null = null
  let startJobFailure: StartJobFailure | null = null
  let portDisconnected = false

  const safePost = (payload: unknown) => {
    if (portDisconnected) return
    try {
      port.postMessage(payload)
    } catch {
      // port already closed
    }
  }

  port.onDisconnect.addListener(() => {
    portDisconnected = true
    for (const [reqId, ctrl] of activeRequests.entries()) {
      ctrl.abort()
      deps.unregisterActiveAbort(reqId)
    }
    activeRequests.clear()
  })

  port.onMessage.addListener((raw) => {
    if (!raw || typeof raw !== "object" || portDisconnected) return
    const msg = raw as Record<string, unknown>

    if (msg.type === "START_JOB") {
      if (activeJob !== null || startJobPending !== null) {
        safePost({
          type: "ERROR",
          requestId: "",
          error: "当前通道已绑定活动任务，不允许重复启动任务重置预算"
        })
        return
      }
      const jobId = typeof msg.jobId === "string" ? msg.jobId : ""
      if (!jobId || jobId.length > 64) {
        startJobFailure = { error: "无效的任务 ID" }
        safePost({ type: "ERROR", requestId: "", error: startJobFailure.error })
        return
      }

      const grantId = typeof msg.grantId === "string" ? msg.grantId : ""
      if (!grantId || grantId.length > 80) {
        startJobFailure = {
          code: PORT_ERROR_GRANT_EXPIRED,
          error: "缺少后台公开媒体核验凭证 (grantId)，已拒绝启动切片任务"
        }
        safePost({
          type: "ERROR",
          requestId: "",
          code: startJobFailure.code,
          error: startJobFailure.error
        })
        return
      }

      const applyResolvedGrant = (grant: ResolvedJobGrant | null) => {
        if (portDisconnected) return
        if (!grant || grant.allowedUrls.size === 0) {
          startJobFailure = {
            code: PORT_ERROR_GRANT_EXPIRED,
            error: "公开媒体核验凭证无效、已过期或与当前页面不匹配"
          }
          safePost({
            type: "ERROR",
            requestId: "",
            code: startJobFailure.code,
            error: startJobFailure.error
          })
          return
        }

        const allowedUrls = new Set<string>()
        for (const u of grant.allowedUrls) {
          if (isAllowedCdnHttpsUrl(u)) {
            allowedUrls.add(u)
          }
        }
        if (allowedUrls.size === 0) {
          startJobFailure = {
            code: PORT_ERROR_GRANT_EXPIRED,
            error: "核验凭证不包含合法的 CDN 流地址"
          }
          safePost({
            type: "ERROR",
            requestId: "",
            code: startJobFailure.code,
            error: startJobFailure.error
          })
          return
        }

        startJobFailure = null
        activeJob = { jobId, allowedUrls, totalBytes: 0 }
      }

      startJobFailure = null
      const resolvedOrPromise = deps.resolveGrant(grantId)
      if (resolvedOrPromise && typeof (resolvedOrPromise as Promise<unknown>).then === "function") {
        startJobPending = (resolvedOrPromise as Promise<ResolvedJobGrant | null>)
          .then((grant) => {
            applyResolvedGrant(grant)
          })
          .catch(() => {
            if (portDisconnected) return
            startJobFailure = {
              code: PORT_ERROR_GRANT_EXPIRED,
              error: "后台核验凭证恢复失败，请重新核验当前页面"
            }
            safePost({
              type: "ERROR",
              requestId: "",
              code: startJobFailure.code,
              error: startJobFailure.error
            })
          })
          .finally(() => {
            startJobPending = null
          })
      } else {
        applyResolvedGrant(resolvedOrPromise as ResolvedJobGrant | null)
      }
      return
    }

    if (msg.type === "CANCEL" && typeof msg.requestId === "string") {
      const ctrl = activeRequests.get(msg.requestId)
      if (ctrl) {
        ctrl.abort()
        activeRequests.delete(msg.requestId)
        deps.unregisterActiveAbort(msg.requestId)
      }
      return
    }

    if (msg.type === "FETCH_RANGE") {
      const handleFetchRange = () => {
        if (portDisconnected) return
        const requestId = typeof msg.requestId === "string" ? msg.requestId : ""
        const jobId = typeof msg.jobId === "string" ? msg.jobId : ""
        const url = typeof msg.url === "string" ? msg.url : ""
        const start = msg.start
        const end = msg.end
        const allowEofShortening =
          msg.allowEofShortening === true &&
          start === 0 &&
          typeof end === "number" &&
          end <= MAX_PROBE_END_BYTE

        if (!requestId || requestId.length > 80) {
          safePost({ type: "ERROR", requestId, error: "无效的请求 ID" })
          return
        }

        if (!activeJob) {
          safePost({
            type: "ERROR",
            requestId,
            ...(startJobFailure?.code ? { code: startJobFailure.code } : {}),
            error: startJobFailure?.error || "无效或未启动的切片任务会话"
          })
          return
        }

        if (!jobId || jobId !== activeJob.jobId) {
          safePost({
            type: "ERROR",
            requestId,
            error: "无效或未启动的切片任务会话"
          })
          return
        }

        if (activeRequests.has(requestId)) {
          safePost({
            type: "ERROR",
            requestId,
            error: "重复的活动请求 ID，已拒绝覆盖"
          })
          return
        }

        if (!activeJob.allowedUrls.has(url)) {
          safePost({
            type: "ERROR",
            requestId,
            error: "请求的流地址未在后台公开媒体核验白名单内"
          })
          return
        }

        const rangeCheck = validateRangeRequestParams(start, end)
        if (!rangeCheck.valid) {
          safePost({
            type: "ERROR",
            requestId,
            error: rangeCheck.error || "无效的 Byte-Range 区间"
          })
          return
        }

        if (activeJob.totalBytes + rangeCheck.requestedLength > MAX_JOB_TOTAL_BYTES) {
          safePost({
            type: "ERROR",
            requestId,
            error: "本次切片累计拉取字节超出安全上限，请缩短区间或改用较低清晰度"
          })
          return
        }
        activeJob.totalBytes += rangeCheck.requestedLength

        const userAbortCtrl = new AbortController()
        const leaseId = `${activeJob.jobId}:${requestId}`
        activeRequests.set(requestId, userAbortCtrl)
        deps.registerActiveAbort(leaseId, userAbortCtrl)

        void (async () => {
          let acquiredLease = false
          try {
            const granted = await deps.hasClipPermissions()
            if (!granted) {
              throw new Error("缺少 CDN 按需访问权限")
            }
            if (userAbortCtrl.signal.aborted || portDisconnected) return

            await deps.acquireDnrLease(leaseId)
            acquiredLease = true
            if (userAbortCtrl.signal.aborted || portDisconnected) return

            const buffer = await fetchValidatedCdnRange(
              url,
              start as number,
              end as number,
              userAbortCtrl.signal,
              {
                allowEofShortening,
                fetchImpl: deps.fetchImpl
              }
            )

            for (let offset = 0; offset < buffer.byteLength; offset += STREAM_CHUNK_BYTES) {
              if (userAbortCtrl.signal.aborted || portDisconnected) return
              const slice = buffer.subarray(
                offset,
                Math.min(offset + STREAM_CHUNK_BYTES, buffer.byteLength)
              )
              safePost({
                type: "CHUNK",
                requestId,
                data: uint8ArrayToBase64(slice)
              })
            }

            if (!userAbortCtrl.signal.aborted && !portDisconnected) {
              safePost({ type: "DONE", requestId })
            }
          } catch (err) {
            if (userAbortCtrl.signal.aborted || portDisconnected) {
              return
            }
            safePost({
              type: "ERROR",
              requestId,
              error: err instanceof Error ? err.message : "拉取分片失败"
            })
          } finally {
            activeRequests.delete(requestId)
            deps.unregisterActiveAbort(leaseId)
            if (acquiredLease) {
              await deps.releaseDnrLease(leaseId)
            }
          }
        })()
      }

      if (startJobPending) {
        void startJobPending.then(handleFetchRange)
      } else {
        handleFetchRange()
      }
    }
  })
}
