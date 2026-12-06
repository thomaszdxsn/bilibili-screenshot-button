import { isAllowedCdnHttpsUrl } from "../core/clipper/bridge-protocol"
import { encodeUint8ToBase64 } from "../shared/fast-base64"
import {
  CdnGuardError,
  extractSafeCdnHost,
  fetchValidatedCdnRange,
  isRetryableCdnGuardCode,
  MAX_JOB_TOTAL_BYTES,
  MAX_PROBE_END_BYTE,
  validateRangeRequestParams
} from "./range-guard"

export const STREAM_CHUNK_BYTES = 1024 * 1024 // 1 MiB per IPC chunk (cuts 20MB roundtrips ~4x while yielding smoothly)

export const PORT_ERROR_GRANT_EXPIRED = "GRANT_EXPIRED"
export const PORT_ERROR_DNR_UNAVAILABLE = "DNR_UNAVAILABLE"

const RESOLVE_GRANT_TIMEOUT_MS = 5_000
const CHECK_PERM_TIMEOUT_MS = 3_000
const DELEGATE_ACK_TIMEOUT_MS = 45_000
const MAX_STAGE_DIAGNOSTICS = 256

export type ClipPortStageName =
  | "START_JOB"
  | "resolveGrant"
  | "acquireDnrLease"
  | "fetchValidatedCdnRange"
  | "CHUNK_DONE"

export interface ClipPortStageRecord {
  jobId: string
  requestId: string
  stage: ClipPortStageName
  status: "ok" | "error" | "delegated"
  elapsedMs: number
  code?: string
  byteLength?: number
  /** Strictly hostname-only (e.g. `upos-sz-mirrorcos.bilivideo.com`); NEVER contains paths or query tokens */
  cdnHost?: string
  recordedAtMs: number
}

const stageDiagnosticsRing: ClipPortStageRecord[] = []

function recordStageDiagnostic(
  entry: Omit<ClipPortStageRecord, "recordedAtMs">,
  hook?: (rec: ClipPortStageRecord) => void
): void {
  const rec: ClipPortStageRecord = {
    ...entry,
    elapsedMs: Math.max(0, Math.round(entry.elapsedMs * 100) / 100),
    recordedAtMs: Date.now()
  }
  stageDiagnosticsRing.push(rec)
  while (stageDiagnosticsRing.length > MAX_STAGE_DIAGNOSTICS) {
    stageDiagnosticsRing.shift()
  }
  hook?.(rec)
}

export function getClipPortStageDiagnostics(): readonly ClipPortStageRecord[] {
  return stageDiagnosticsRing.slice()
}

export function clearClipPortStageDiagnostics(): void {
  stageDiagnosticsRing.length = 0
}

function nowPerfMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

function withBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutCode: string,
  timeoutMessage: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      const err = new Error(timeoutMessage) as Error & { code?: string }
      err.code = timeoutCode
      reject(err)
    }, timeoutMs)
    promise.then(
      (val) => {
        globalThis.clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        globalThis.clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/**
 * Yields a true task-queue macrotask (not a microtask) so Port `CANCEL` / `onDisconnect`
 * callbacks can interleave between 1 MiB IPC frames without paying 4ms timer clamping.
 */
function yieldMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => {
    globalThis.setTimeout(resolve, 0)
  })
}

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
  allowDelegatedFallbackOnForbidden?: boolean
  onStageDiagnostic?: (rec: ClipPortStageRecord) => void
}

export interface ClipPortHandlerInspection {
  getActiveJobTotalBytes: () => number
  getActiveRequestCount: () => number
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

interface DelegatedSettlementMsg {
  ok: boolean
  byteLength?: number
  cdnHost?: string
  code?: string
  error?: string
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
 * - When Chromium's runtime-granted optional `declarativeNetRequestWithHostAccess` hangs `updateSessionRules`
 *   (`code === "DNR_UNAVAILABLE"`), seamlessly authorizes a bounded `DELEGATE_FETCH` on the same Port while
 *   keeping `grantId` allowlist, `hasClipPermissions`, `MAX_JOB_TOTAL_BYTES` quota, and revocation aborts enforced in SW.
 */
export function attachClipFetchPortHandler(
  port: MinimalPort,
  deps: ClipPortHandlerDeps
): ClipPortHandlerInspection {
  const activeRequests = new Map<string, { controller: AbortController; leaseId: string }>()
  const pendingDelegated = new Map<string, (settlement: DelegatedSettlementMsg) => void>()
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
    for (const settle of pendingDelegated.values()) {
      settle({ ok: false, code: "PORT_DISCONNECTED", error: "Port disconnected" })
    }
    pendingDelegated.clear()
    for (const { controller, leaseId } of activeRequests.values()) {
      controller.abort()
      deps.unregisterActiveAbort(leaseId)
    }
    activeRequests.clear()
  })

  port.onMessage.addListener((raw) => {
    if (!raw || typeof raw !== "object" || portDisconnected) return
    const msg = raw as Record<string, unknown>

    if (msg.type === "START_JOB") {
      const startAt = nowPerfMs()
      if (activeJob !== null || startJobPending !== null) {
        recordStageDiagnostic(
          {
            jobId: activeJob?.jobId ?? "",
            requestId: "",
            stage: "START_JOB",
            status: "error",
            elapsedMs: nowPerfMs() - startAt,
            code: "DUPLICATE_JOB"
          },
          deps.onStageDiagnostic
        )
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
        recordStageDiagnostic(
          {
            jobId: "",
            requestId: "",
            stage: "START_JOB",
            status: "error",
            elapsedMs: nowPerfMs() - startAt,
            code: "INVALID_JOB_ID"
          },
          deps.onStageDiagnostic
        )
        safePost({ type: "ERROR", requestId: "", error: startJobFailure.error })
        return
      }

      const grantId = typeof msg.grantId === "string" ? msg.grantId : ""
      if (!grantId || grantId.length > 80) {
        startJobFailure = {
          code: PORT_ERROR_GRANT_EXPIRED,
          error: "缺少后台公开媒体核验凭证 (grantId)，已拒绝启动切片任务"
        }
        recordStageDiagnostic(
          {
            jobId,
            requestId: "",
            stage: "START_JOB",
            status: "error",
            elapsedMs: nowPerfMs() - startAt,
            code: PORT_ERROR_GRANT_EXPIRED
          },
          deps.onStageDiagnostic
        )
        safePost({
          type: "ERROR",
          requestId: "",
          code: startJobFailure.code,
          error: startJobFailure.error
        })
        return
      }

      recordStageDiagnostic(
        {
          jobId,
          requestId: "",
          stage: "START_JOB",
          status: "ok",
          elapsedMs: nowPerfMs() - startAt
        },
        deps.onStageDiagnostic
      )

      const resolveAt = nowPerfMs()
      const applyResolvedGrant = (grant: ResolvedJobGrant | null) => {
        if (portDisconnected) return
        if (!grant || grant.allowedUrls.size === 0) {
          startJobFailure = {
            code: PORT_ERROR_GRANT_EXPIRED,
            error: "公开媒体核验凭证无效、已过期或与当前页面不匹配"
          }
          recordStageDiagnostic(
            {
              jobId,
              requestId: "",
              stage: "resolveGrant",
              status: "error",
              elapsedMs: nowPerfMs() - resolveAt,
              code: PORT_ERROR_GRANT_EXPIRED
            },
            deps.onStageDiagnostic
          )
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
          recordStageDiagnostic(
            {
              jobId,
              requestId: "",
              stage: "resolveGrant",
              status: "error",
              elapsedMs: nowPerfMs() - resolveAt,
              code: PORT_ERROR_GRANT_EXPIRED
            },
            deps.onStageDiagnostic
          )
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
        recordStageDiagnostic(
          {
            jobId,
            requestId: "",
            stage: "resolveGrant",
            status: "ok",
            elapsedMs: nowPerfMs() - resolveAt
          },
          deps.onStageDiagnostic
        )
      }

      startJobFailure = null
      let resolvedOrPromise: ResolvedJobGrant | null | Promise<ResolvedJobGrant | null>
      try {
        resolvedOrPromise = deps.resolveGrant(grantId)
      } catch {
        applyResolvedGrant(null)
        return
      }
      if (resolvedOrPromise && typeof (resolvedOrPromise as Promise<unknown>).then === "function") {
        startJobPending = withBoundedTimeout(
          resolvedOrPromise as Promise<ResolvedJobGrant | null>,
          RESOLVE_GRANT_TIMEOUT_MS,
          PORT_ERROR_GRANT_EXPIRED,
          "后台核验凭证恢复超时，请重新核验当前页面"
        )
          .then((grant) => {
            applyResolvedGrant(grant)
          })
          .catch((err) => {
            if (portDisconnected) return
            const code =
              typeof (err as { code?: unknown } | null)?.code === "string"
                ? ((err as { code: string }).code)
                : PORT_ERROR_GRANT_EXPIRED
            startJobFailure = {
              code,
              error: err instanceof Error ? err.message : "后台核验凭证恢复失败，请重新核验当前页面"
            }
            recordStageDiagnostic(
              {
                jobId,
                requestId: "",
                stage: "resolveGrant",
                status: "error",
                elapsedMs: nowPerfMs() - resolveAt,
                code
              },
              deps.onStageDiagnostic
            )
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

    if (msg.type === "DELEGATE_SETTLED" && typeof msg.requestId === "string") {
      const waiter = pendingDelegated.get(msg.requestId)
      if (!waiter) return
      pendingDelegated.delete(msg.requestId)
      waiter({
        ok: msg.ok === true,
        byteLength: typeof msg.byteLength === "number" ? msg.byteLength : undefined,
        cdnHost: typeof msg.cdnHost === "string" ? msg.cdnHost.slice(0, 128) : undefined,
        code: typeof msg.code === "string" ? msg.code : undefined,
        error: typeof msg.error === "string" ? msg.error : undefined
      })
      return
    }

    if (msg.type === "CANCEL" && typeof msg.requestId === "string") {
      const delegatedWaiter = pendingDelegated.get(msg.requestId)
      if (delegatedWaiter) {
        pendingDelegated.delete(msg.requestId)
        delegatedWaiter({ ok: false, code: "ABORTED", error: "Cancelled" })
      }
      const entry = activeRequests.get(msg.requestId)
      if (entry) {
        entry.controller.abort()
        activeRequests.delete(msg.requestId)
        deps.unregisterActiveAbort(entry.leaseId)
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
            code: "INVALID_URL",
            error: "请求的流地址未在后台公开媒体核验白名单内"
          })
          return
        }

        const candidateUrls: string[] = [url]
        if (Array.isArray(msg.fallbackUrls)) {
          for (const rawFallback of msg.fallbackUrls.slice(0, 8)) {
            if (
              typeof rawFallback === "string" &&
              rawFallback !== url &&
              activeJob.allowedUrls.has(rawFallback) &&
              !candidateUrls.includes(rawFallback)
            ) {
              candidateUrls.push(rawFallback)
            }
          }
        }

        const rangeCheck = validateRangeRequestParams(start, end)
        if (!rangeCheck.valid) {
          safePost({
            type: "ERROR",
            requestId,
            code: "INVALID_RANGE",
            error: rangeCheck.error || "无效的 Byte-Range 区间"
          })
          return
        }

        if (activeJob.totalBytes + rangeCheck.requestedLength > MAX_JOB_TOTAL_BYTES) {
          safePost({
            type: "ERROR",
            requestId,
            code: "SIZE_LIMIT_EXCEEDED",
            error: "本次切片累计拉取字节超出安全上限，请缩短区间或改用较低清晰度"
          })
          return
        }
        activeJob.totalBytes += rangeCheck.requestedLength
        const jobRef = activeJob

        const userAbortCtrl = new AbortController()
        const leaseId = `${activeJob.jobId}:${requestId}`
        activeRequests.set(requestId, { controller: userAbortCtrl, leaseId })
        deps.registerActiveAbort(leaseId, userAbortCtrl)

        const runAuthorizedDelegatedFetch = async (): Promise<void> => {
          const delegateAt = nowPerfMs()
          const onRevokeAbort = () => {
            safePost({ type: "ABORT_DELEGATED", requestId })
            const waiter = pendingDelegated.get(requestId)
            if (waiter) {
              pendingDelegated.delete(requestId)
              waiter({ ok: false, code: "ABORTED", error: "Aborted" })
            }
          }
          userAbortCtrl.signal.addEventListener("abort", onRevokeAbort, { once: true })

          try {
            const settlementPromise = new Promise<DelegatedSettlementMsg>((resolve) => {
              const timer = globalThis.setTimeout(() => {
                pendingDelegated.delete(requestId)
                resolve({
                  ok: false,
                  code: "TIMEOUT",
                  error: "受控分片拉取确认超时"
                })
              }, DELEGATE_ACK_TIMEOUT_MS)

              pendingDelegated.set(requestId, (res) => {
                globalThis.clearTimeout(timer)
                resolve(res)
              })
            })

            safePost({
              type: "DELEGATE_FETCH",
              requestId,
              candidateUrls,
              start: start as number,
              end: end as number,
              allowEofShortening
            })

            const settlement = await settlementPromise
            if (userAbortCtrl.signal.aborted || portDisconnected) return

            const validLen =
              typeof settlement.byteLength === "number" &&
              Number.isSafeInteger(settlement.byteLength) &&
              settlement.byteLength > 0 &&
              (settlement.byteLength === rangeCheck.requestedLength ||
                (allowEofShortening && settlement.byteLength <= rangeCheck.requestedLength))

            if (settlement.ok && validLen) {
              const actualLen = settlement.byteLength!
              if (actualLen < rangeCheck.requestedLength) {
                jobRef.totalBytes = Math.max(
                  0,
                  jobRef.totalBytes - (rangeCheck.requestedLength - actualLen)
                )
              }
              const elapsed = nowPerfMs() - delegateAt
              recordStageDiagnostic(
                {
                  jobId: jobRef.jobId,
                  requestId,
                  stage: "fetchValidatedCdnRange",
                  status: "delegated",
                  elapsedMs: elapsed,
                  byteLength: actualLen,
                  cdnHost: settlement.cdnHost ?? extractSafeCdnHost(candidateUrls[0])
                },
                deps.onStageDiagnostic
              )
              recordStageDiagnostic(
                {
                  jobId: jobRef.jobId,
                  requestId,
                  stage: "CHUNK_DONE",
                  status: "delegated",
                  elapsedMs: 0,
                  byteLength: actualLen
                },
                deps.onStageDiagnostic
              )
              delivered = true
              return
            }

            recordStageDiagnostic(
              {
                jobId: jobRef.jobId,
                requestId,
                stage: "fetchValidatedCdnRange",
                status: "error",
                elapsedMs: nowPerfMs() - delegateAt,
                code: settlement.code ?? "DELEGATE_FAILED"
              },
              deps.onStageDiagnostic
            )
          } finally {
            userAbortCtrl.signal.removeEventListener("abort", onRevokeAbort)
          }
        }

        let acquiredLease = false
        let delivered = false

        void (async () => {
          try {
            const granted = await withBoundedTimeout(
              deps.hasClipPermissions(),
              CHECK_PERM_TIMEOUT_MS,
              "PERMISSION_CHECK_TIMEOUT",
              "检查 CDN 按需访问权限超时"
            )
            if (!granted) {
              const permErr = new Error("缺少 CDN 按需访问权限") as Error & { code?: string }
              permErr.code = "PERMISSION_REQUIRED"
              throw permErr
            }
            if (userAbortCtrl.signal.aborted || portDisconnected) return

            const dnrAt = nowPerfMs()
            let shouldDelegate = false
            try {
              await deps.acquireDnrLease(leaseId)
              acquiredLease = true
              recordStageDiagnostic(
                {
                  jobId: jobRef.jobId,
                  requestId,
                  stage: "acquireDnrLease",
                  status: "ok",
                  elapsedMs: nowPerfMs() - dnrAt
                },
                deps.onStageDiagnostic
              )
            } catch (dnrErr) {
              const dnrCode =
                typeof (dnrErr as { code?: unknown } | null)?.code === "string"
                  ? ((dnrErr as { code: string }).code)
                  : undefined
              if (dnrCode === PORT_ERROR_DNR_UNAVAILABLE) {
                shouldDelegate = true
                recordStageDiagnostic(
                  {
                    jobId: jobRef.jobId,
                    requestId,
                    stage: "acquireDnrLease",
                    status: "delegated",
                    elapsedMs: nowPerfMs() - dnrAt,
                    code: PORT_ERROR_DNR_UNAVAILABLE
                  },
                  deps.onStageDiagnostic
                )
              } else {
                recordStageDiagnostic(
                  {
                    jobId: jobRef.jobId,
                    requestId,
                    stage: "acquireDnrLease",
                    status: "error",
                    elapsedMs: nowPerfMs() - dnrAt,
                    code: dnrCode ?? "DNR_ERROR"
                  },
                  deps.onStageDiagnostic
                )
                throw dnrErr
              }
            }

            if (userAbortCtrl.signal.aborted || portDisconnected) return

            if (shouldDelegate) {
              await runAuthorizedDelegatedFetch()
              return
            }

            let buffer: Uint8Array | null = null
            let usedUrl = candidateUrls[0]
            let usedCandidateIdx = 0
            let sawRateLimitOrFlake = false
            let allForbidden = true
            let lastErr: unknown = null
            const fetchAt = nowPerfMs()

            for (let i = 0; i < candidateUrls.length; i++) {
              if (userAbortCtrl.signal.aborted || portDisconnected) return
              const tryUrl = candidateUrls[i]
              try {
                buffer = await fetchValidatedCdnRange(
                  tryUrl,
                  start as number,
                  end as number,
                  userAbortCtrl.signal,
                  {
                    allowEofShortening,
                    fetchImpl: deps.fetchImpl
                  }
                )
                usedUrl = tryUrl
                usedCandidateIdx = i
                allForbidden = false
                break
              } catch (err) {
                lastErr = err
                if (userAbortCtrl.signal.aborted || portDisconnected) return
                const code = err instanceof CdnGuardError ? err.code : undefined
                if (code !== "HTTP_FORBIDDEN") {
                  allForbidden = false
                }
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

            if (!buffer) {
              if (allForbidden && deps.allowDelegatedFallbackOnForbidden) {
                if (acquiredLease) {
                  acquiredLease = false
                  await deps.releaseDnrLease(leaseId)
                }
                await runAuthorizedDelegatedFetch()
                return
              }
              const failCode =
                lastErr instanceof CdnGuardError ? lastErr.code : "FETCH_FAILED"
              recordStageDiagnostic(
                {
                  jobId: jobRef.jobId,
                  requestId,
                  stage: "fetchValidatedCdnRange",
                  status: "error",
                  elapsedMs: nowPerfMs() - fetchAt,
                  code: failCode,
                  cdnHost: extractSafeCdnHost(usedUrl)
                },
                deps.onStageDiagnostic
              )
              throw lastErr instanceof Error ? lastErr : new Error("拉取分片失败")
            }

            recordStageDiagnostic(
              {
                jobId: jobRef.jobId,
                requestId,
                stage: "fetchValidatedCdnRange",
                status: "ok",
                elapsedMs: nowPerfMs() - fetchAt,
                byteLength: buffer.byteLength,
                cdnHost: extractSafeCdnHost(usedUrl)
              },
              deps.onStageDiagnostic
            )

            const chunkAt = nowPerfMs()
            for (let offset = 0; offset < buffer.byteLength; offset += STREAM_CHUNK_BYTES) {
              if (userAbortCtrl.signal.aborted || portDisconnected) return
              if (offset > 0) {
                // True macrotask yield between 1 MiB frames so Port CANCEL/disconnect callbacks interleave cleanly
                await yieldMacrotask()
                if (userAbortCtrl.signal.aborted || portDisconnected) return
              }
              const slice = buffer.subarray(
                offset,
                Math.min(offset + STREAM_CHUNK_BYTES, buffer.byteLength)
              )
              safePost({
                type: "CHUNK",
                requestId,
                data: encodeUint8ToBase64(slice)
              })
            }

            if (!userAbortCtrl.signal.aborted && !portDisconnected) {
              if (buffer.byteLength < rangeCheck.requestedLength) {
                jobRef.totalBytes = Math.max(
                  0,
                  jobRef.totalBytes - (rangeCheck.requestedLength - buffer.byteLength)
                )
              }
              delivered = true
              recordStageDiagnostic(
                {
                  jobId: jobRef.jobId,
                  requestId,
                  stage: "CHUNK_DONE",
                  status: "ok",
                  elapsedMs: nowPerfMs() - chunkAt,
                  byteLength: buffer.byteLength,
                  cdnHost: extractSafeCdnHost(usedUrl)
                },
                deps.onStageDiagnostic
              )
              safePost({
                type: "DONE",
                requestId,
                usedUrl,
                ...(usedCandidateIdx > 0 ? { failoverOccurred: true } : {}),
                ...(sawRateLimitOrFlake ? { throttled: true } : {})
              })
            }
          } catch (err) {
            if (userAbortCtrl.signal.aborted || portDisconnected) {
              return
            }
            const errCode =
              err instanceof CdnGuardError
                ? err.code
                : typeof (err as { code?: unknown } | null)?.code === "string"
                  ? ((err as { code: string }).code)
                  : undefined
            safePost({
              type: "ERROR",
              requestId,
              ...(errCode ? { code: errCode } : {}),
              error: err instanceof Error ? err.message : "拉取分片失败"
            })
          } finally {
            if (!delivered) {
              jobRef.totalBytes = Math.max(0, jobRef.totalBytes - rangeCheck.requestedLength)
            }
            pendingDelegated.delete(requestId)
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

  return {
    getActiveJobTotalBytes: () => activeJob?.totalBytes ?? 0,
    getActiveRequestCount: () => activeRequests.size
  }
}
