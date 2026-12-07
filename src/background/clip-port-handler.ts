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

let nextSwOpaqueSeq = 1

/**
 * Generates an opaque, Service-Worker-owned identifier (`R2-P1-2` & `R2-P2-2`):
 * - Prevents cross-Port / cross-tab collisions in global `activeDnrLeases` & `activeAbortRegistry`
 * - Ensures diagnostic ring records NEVER store untrusted client-supplied strings.
 */
function allocateSwOpaqueId(prefix: string): string {
  const seq = nextSwOpaqueSeq++
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${seq}_${crypto.randomUUID().slice(0, 12)}`
  }
  return `${prefix}_${seq}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

const SAFE_DIAG_CODES: ReadonlySet<string> = new Set([
  "DUPLICATE_JOB",
  "INVALID_JOB_ID",
  PORT_ERROR_GRANT_EXPIRED,
  PORT_ERROR_DNR_UNAVAILABLE,
  "DNR_ERROR",
  "PERMISSION_CHECK_TIMEOUT",
  "PERMISSION_REQUIRED",
  "PERMISSION_REVOKED",
  "INVALID_URL",
  "INVALID_RANGE",
  "SIZE_LIMIT_EXCEEDED",
  "STREAM_TOO_LARGE",
  "HTTP_FORBIDDEN",
  "HTTP_RATE_LIMITED",
  "HTTP_SERVER_ERROR",
  "HTTP_STATUS_ERROR",
  "OPAQUE_REDIRECT",
  "REDIRECT_BLOCKED",
  "INVALID_CONTENT_RANGE",
  "SHORT_BODY",
  "LENGTH_MISMATCH",
  "TIMEOUT",
  "NETWORK_ERROR",
  "ABORTED",
  "PORT_DISCONNECTED",
  "FETCH_FAILED",
  "DELEGATE_FAILED"
])

function toSafeDiagCode(rawCode: unknown, fallback: string): string {
  return typeof rawCode === "string" && SAFE_DIAG_CODES.has(rawCode) ? rawCode : fallback
}

export type DnrNativeRuleState = "unknown" | "installed" | "absent"

export interface DnrRuleControllerLike {
  RuleActionType: { MODIFY_HEADERS: chrome.declarativeNetRequest.RuleActionType }
  HeaderOperation: { SET: chrome.declarativeNetRequest.HeaderOperation }
  ResourceType: {
    XMLHTTPREQUEST: chrome.declarativeNetRequest.ResourceType
    OTHER: chrome.declarativeNetRequest.ResourceType
  }
  getSessionRules?: () => Promise<ReadonlyArray<{ id: number }>>
  updateSessionRules?: (options: chrome.declarativeNetRequest.UpdateRuleOptions) => Promise<void>
}

export interface DnrLeaseManagerDeps {
  ruleId: number
  runtimeId: string
  timeoutMs?: number
  getDnrApi: () => DnrRuleControllerLike | undefined
  onErrorLog?: (err: unknown) => void
}

export interface DnrLeaseManager {
  acquireDnrLease: (leaseId: string) => Promise<void>
  releaseDnrLease: (leaseId: string) => Promise<void>
  clearIdleRuleOnBoot: () => Promise<void>
  resetUnavailableFlag: () => void
  revokeAllLeasesAndClearRule: (abortRegistry: Map<string, AbortController>) => void
  getState: () => {
    activeLeaseCount: number
    dnrInstalled: boolean
    dnrRuleState: DnrNativeRuleState
    dnrSessionRuleUnavailable: boolean
  }
}

/**
 * Lease-based `declarativeNetRequest` session rule coordinator (`R2-P2-1`, `R3-P2-1`, `R4-N` & `R5-N`):
 * - Uses explicit 3-state tracking (`"unknown" | "installed" | "absent"`) on Service Worker cold boot
 *   instead of assuming `absent`: if `getSessionRules()` confirms rule `9101` is present and boot removal
 *   fails, the state becomes `"installed"`; if rule presence could not be probed (`getSessionRules` absent
 *   or failed) and boot removal fails, the state stays `"unknown"`. In neither failure case does it become
 *   `"absent"`, so later `release` / `boot` / `revoke` calls always retry!
 * - Decouples the fast `1500ms` caller fallback deadline from Chrome's native `updateSessionRules`
 *   execution queue and serializes `release -> acquire` handoffs across `pendingNativeOps`.
 */
export function createDnrLeaseManager(deps: DnrLeaseManagerDeps): DnrLeaseManager {
  const timeoutMs = deps.timeoutMs ?? 1_500
  const activeDnrLeases = new Set<string>()
  let dnrRuleState: DnrNativeRuleState = "unknown"
  let dnrSessionRuleUnavailable = false
  let pendingNativeOps = 0
  let nativeChain: Promise<void> = Promise.resolve()

  const enqueueNative = (op: () => Promise<void>): Promise<void> => {
    pendingNativeOps++
    const run = async () => {
      try {
        await op()
      } finally {
        pendingNativeOps = Math.max(0, pendingNativeOps - 1)
      }
    }
    const next = nativeChain.then(run, run)
    nativeChain = next.catch(() => {})
    return next
  }

  const withCallerDeadline = <T>(op: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        const err = new Error("DNR updateSessionRules timed out") as Error & { code?: string }
        err.code = PORT_ERROR_DNR_UNAVAILABLE
        reject(err)
      }, timeoutMs)
      op.then(
        (v) => {
          globalThis.clearTimeout(timer)
          resolve(v)
        },
        (e) => {
          globalThis.clearTimeout(timer)
          reject(e)
        }
      )
    })

  /**
   * Attempts to remove `deps.ruleId` on the serialized native queue (`R3-P2-1` & `R4-N`):
   * - Marks `dnrRuleState = "absent"` ONLY when `getSessionRules()` confirms `ruleId` is absent OR
   *   `updateSessionRules({ removeRuleIds })` actually resolves (or when no DNR API exists).
   * - If `updateSessionRules({ removeRuleIds })` rejects, preserves the prior `"installed"` or `"unknown"`
   *   state (never `"absent"`) so subsequent `releaseDnrLease` / `clearIdleRuleOnBoot` / `revokeAllLeasesAndClearRule`
   *   calls will retry!
   */
  const tryRemoveNativeRule = async (): Promise<void> => {
    const dnr = deps.getDnrApi()
    if (!dnr?.updateSessionRules) {
      dnrRuleState = "absent"
      return
    }
    if (dnrRuleState === "unknown" && typeof dnr.getSessionRules === "function") {
      try {
        const rules = await dnr.getSessionRules()
        if (Array.isArray(rules) && !rules.some((r) => r?.id === deps.ruleId)) {
          dnrRuleState = "absent"
          return
        }
        dnrRuleState = "installed"
      } catch {
        // Fall through to unconditional removeRuleIds attempt while preserving non-absent state on failure
      }
    }
    try {
      await dnr.updateSessionRules({ removeRuleIds: [deps.ruleId] })
      dnrRuleState = "absent"
    } catch (err) {
      deps.onErrorLog?.(err)
    }
  }

  const clearIdleRuleOnBoot = async (): Promise<void> => {
    const dnr = deps.getDnrApi()
    if (dnrSessionRuleUnavailable || !dnr?.updateSessionRules) {
      if (!dnr?.updateSessionRules) {
        dnrRuleState = "absent"
      }
      return
    }
    try {
      await withCallerDeadline(
        enqueueNative(async () => {
          if (activeDnrLeases.size === 0 && dnrRuleState !== "absent") {
            await tryRemoveNativeRule()
          }
        })
      )
    } catch (err) {
      if ((err as { code?: string } | null)?.code === PORT_ERROR_DNR_UNAVAILABLE) {
        dnrSessionRuleUnavailable = true
      }
    }
  }

  const acquireDnrLease = async (leaseId: string): Promise<void> => {
    const dnr = deps.getDnrApi()
    if (dnrSessionRuleUnavailable || !dnr?.updateSessionRules) {
      const unavailableErr = new Error("当前会话按需 Referer 规则不可用") as Error & {
        code?: string
      }
      unavailableErr.code = PORT_ERROR_DNR_UNAVAILABLE
      throw unavailableErr
    }

    activeDnrLeases.add(leaseId)
    // R3-P2-1: Fast path is ONLY legal when rule is confirmed `"installed"` AND zero native ops
    // (such as an in-flight `removeRuleIds` from the previous last lease!) are pending!
    if (dnrRuleState === "installed" && pendingNativeOps === 0) {
      return
    }

    let timedOut = false
    const nativeEnsureInstalledPromise = enqueueNative(async () => {
      if (
        !activeDnrLeases.has(leaseId) ||
        activeDnrLeases.size === 0 ||
        timedOut ||
        dnrSessionRuleUnavailable
      ) {
        if (activeDnrLeases.size === 0 && dnrRuleState !== "absent") {
          await tryRemoveNativeRule()
        }
        return
      }

      if (dnrRuleState !== "installed") {
        const liveDnr = deps.getDnrApi()
        if (!liveDnr?.updateSessionRules) {
          throw new Error("declarativeNetRequest unavailable")
        }
        await liveDnr.updateSessionRules({
          removeRuleIds: [deps.ruleId],
          addRules: [
            {
              id: deps.ruleId,
              priority: 1,
              action: {
                type: liveDnr.RuleActionType.MODIFY_HEADERS,
                requestHeaders: [
                  {
                    header: "Referer",
                    operation: liveDnr.HeaderOperation.SET,
                    value: "https://www.bilibili.com/"
                  }
                ]
              },
              condition: {
                initiatorDomains: [deps.runtimeId],
                requestDomains: ["bilivideo.com", "bilivideo.cn", "hdslb.com"],
                resourceTypes: [
                  liveDnr.ResourceType.XMLHTTPREQUEST,
                  liveDnr.ResourceType.OTHER
                ]
              }
            }
          ]
        })
        dnrRuleState = "installed"
      }

      // R2-P2-1 & R3-P2-1: Reconcile late completion! If our 1500ms deadline already tripped (`timedOut`) or
      // all leases were released/revoked while `updateSessionRules` was pending in Chrome,
      // remove the rule via `tryRemoveNativeRule()` (preserving `"installed"` if remove rejects!).
      if (timedOut || dnrSessionRuleUnavailable || activeDnrLeases.size === 0) {
        await tryRemoveNativeRule()
      }
    })

    try {
      await withCallerDeadline(nativeEnsureInstalledPromise)
      if (!activeDnrLeases.has(leaseId) || dnrRuleState !== "installed") {
        throw new Error("防盗链会话规则未处于生效状态")
      }
    } catch (err) {
      activeDnrLeases.delete(leaseId)
      if ((err as { code?: string } | null)?.code === PORT_ERROR_DNR_UNAVAILABLE) {
        timedOut = true
        dnrSessionRuleUnavailable = true
        throw err
      }
      throw new Error(
        err instanceof Error ? `安装防盗链规则失败：${err.message}` : "安装防盗链规则失败"
      )
    }
  }

  const releaseDnrLease = async (leaseId: string): Promise<void> => {
    activeDnrLeases.delete(leaseId)
    if (activeDnrLeases.size > 0 || (dnrRuleState === "absent" && pendingNativeOps === 0)) return
    try {
      await withCallerDeadline(
        enqueueNative(async () => {
          if (activeDnrLeases.size === 0 && dnrRuleState !== "absent") {
            await tryRemoveNativeRule()
          }
        })
      )
    } catch (err) {
      if ((err as { code?: string } | null)?.code === PORT_ERROR_DNR_UNAVAILABLE) {
        dnrSessionRuleUnavailable = true
      }
    }
  }

  const revokeAllLeasesAndClearRule = (abortRegistry: Map<string, AbortController>): void => {
    for (const ctrl of abortRegistry.values()) {
      ctrl.abort()
    }
    abortRegistry.clear()
    activeDnrLeases.clear()
    void enqueueNative(async () => {
      if (activeDnrLeases.size === 0 && dnrRuleState !== "absent") {
        await tryRemoveNativeRule()
      }
    })
  }

  return {
    acquireDnrLease,
    releaseDnrLease,
    clearIdleRuleOnBoot,
    resetUnavailableFlag: () => {
      dnrSessionRuleUnavailable = false
    },
    revokeAllLeasesAndClearRule,
    getState: () => ({
      activeLeaseCount: activeDnrLeases.size,
      dnrInstalled: dnrRuleState === "installed",
      dnrRuleState,
      dnrSessionRuleUnavailable
    })
  }
}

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
  diagJobId: string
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
  candidateIndex?: number
  code?: string
}

interface ActiveRequestEntry {
  controller: AbortController
  leaseId: string
  cancelledByClient: boolean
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
  const activeRequests = new Map<string, ActiveRequestEntry>()
  const pendingDelegated = new Map<
    string,
    {
      reqEntry: ActiveRequestEntry
      delegateToken: string
      settle: (settlement: DelegatedSettlementMsg) => void
    }
  >()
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
    for (const { settle } of pendingDelegated.values()) {
      settle({ ok: false, code: "PORT_DISCONNECTED" })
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
      const diagJobId = activeJob?.diagJobId ?? allocateSwOpaqueId("sjob")
      if (activeJob !== null || startJobPending !== null) {
        recordStageDiagnostic(
          {
            jobId: diagJobId,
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
            jobId: diagJobId,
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
            jobId: diagJobId,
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
          jobId: diagJobId,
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
              jobId: diagJobId,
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
              jobId: diagJobId,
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
        activeJob = { jobId, diagJobId, allowedUrls, totalBytes: 0 }
        recordStageDiagnostic(
          {
            jobId: diagJobId,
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
            const code = toSafeDiagCode(
              (err as { code?: unknown } | null)?.code,
              PORT_ERROR_GRANT_EXPIRED
            )
            startJobFailure = {
              code,
              error: err instanceof Error ? err.message : "后台核验凭证恢复失败，请重新核验当前页面"
            }
            recordStageDiagnostic(
              {
                jobId: diagJobId,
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
      const delEntry = pendingDelegated.get(msg.requestId)
      if (
        !delEntry ||
        typeof msg.delegateToken !== "string" ||
        msg.delegateToken !== delEntry.delegateToken ||
        activeRequests.get(msg.requestId) !== delEntry.reqEntry
      ) {
        return
      }
      pendingDelegated.delete(msg.requestId)
      delEntry.settle({
        ok: msg.ok === true,
        byteLength: typeof msg.byteLength === "number" ? msg.byteLength : undefined,
        candidateIndex:
          typeof msg.candidateIndex === "number" && Number.isSafeInteger(msg.candidateIndex)
            ? msg.candidateIndex
            : undefined,
        code: typeof msg.code === "string" ? msg.code : undefined
      })
      return
    }

    if (msg.type === "CANCEL" && typeof msg.requestId === "string") {
      const entry = activeRequests.get(msg.requestId)
      if (entry) {
        entry.cancelledByClient = true
        activeRequests.delete(msg.requestId)
        deps.unregisterActiveAbort(entry.leaseId)
        const delEntry = pendingDelegated.get(msg.requestId)
        if (delEntry && delEntry.reqEntry === entry) {
          pendingDelegated.delete(msg.requestId)
          delEntry.settle({ ok: false, code: "ABORTED" })
        }
        entry.controller.abort()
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
        const diagJobId = jobRef.diagJobId
        const diagReqId = allocateSwOpaqueId("sreq")

        const userAbortCtrl = new AbortController()
        // R2-P1-2: Lease/abort identity MUST be generated strictly inside SW so client-controlled
        // jobId/requestId values can NEVER collide across tabs or Ports!
        const leaseId = allocateSwOpaqueId("lease")
        const reqEntry: ActiveRequestEntry = {
          controller: userAbortCtrl,
          leaseId,
          cancelledByClient: false
        }
        activeRequests.set(requestId, reqEntry)
        deps.registerActiveAbort(leaseId, userAbortCtrl)

        let acquiredLease = false
        let delivered = false
        let delegatedDispatched = false
        let terminalSent = false

        const sendRevokedTerminalIfNeeded = () => {
          if (
            terminalSent ||
            portDisconnected ||
            reqEntry.cancelledByClient ||
            delegatedDispatched ||
            !userAbortCtrl.signal.aborted
          ) {
            return
          }
          terminalSent = true
          safePost({
            type: "ERROR",
            requestId,
            code: "PERMISSION_REVOKED",
            error: "扩展权限已变更或已撤销，已中止切片拉取"
          })
        }

        const runAuthorizedDelegatedFetch = async (): Promise<void> => {
          // R2-P1-2: Re-verify abort/disconnect immediately before registering waiter or delegating!
          if (userAbortCtrl.signal.aborted || portDisconnected) {
            sendRevokedTerminalIfNeeded()
            return
          }

          const delegateAt = nowPerfMs()
          const delegateToken = allocateSwOpaqueId("dtok")
          let timerHandle: ReturnType<typeof setTimeout> | null = null
          let delegatedRecord: {
            reqEntry: ActiveRequestEntry
            delegateToken: string
            settle: (settlement: DelegatedSettlementMsg) => void
          } | null = null

          const onRevokeAbort = () => {
            if (!reqEntry.cancelledByClient) {
              safePost({ type: "ABORT_DELEGATED", requestId, delegateToken })
            }
            if (delegatedRecord && pendingDelegated.get(requestId) === delegatedRecord) {
              pendingDelegated.delete(requestId)
              delegatedRecord.settle({ ok: false, code: "ABORTED" })
            }
          }

          const settlementPromise = new Promise<DelegatedSettlementMsg>((resolve) => {
            delegatedRecord = {
              reqEntry,
              delegateToken,
              settle: (res) => {
                if (timerHandle !== null) {
                  globalThis.clearTimeout(timerHandle)
                  timerHandle = null
                }
                resolve(res)
              }
            }
            timerHandle = globalThis.setTimeout(() => {
              if (delegatedRecord && pendingDelegated.get(requestId) === delegatedRecord) {
                pendingDelegated.delete(requestId)
              }
              resolve({
                ok: false,
                code: "TIMEOUT"
              })
            }, DELEGATE_ACK_TIMEOUT_MS)

            if (activeRequests.get(requestId) === reqEntry) {
              pendingDelegated.set(requestId, delegatedRecord)
            }
          })

          userAbortCtrl.signal.addEventListener("abort", onRevokeAbort, { once: true })

          try {
            if (
              userAbortCtrl.signal.aborted ||
              portDisconnected ||
              activeRequests.get(requestId) !== reqEntry
            ) {
              if (timerHandle !== null) {
                globalThis.clearTimeout(timerHandle)
                timerHandle = null
              }
              if (delegatedRecord && pendingDelegated.get(requestId) === delegatedRecord) {
                pendingDelegated.delete(requestId)
              }
              sendRevokedTerminalIfNeeded()
              return
            }

            // R2-P1-1: Once `DELEGATE_FETCH` is dispatched to content, the full approved
            // `rangeCheck.requestedLength` is permanently charged against `jobRef.totalBytes` —
            // NEVER refunded on content-reported failure, short read, cancel, or disconnect!
            delegatedDispatched = true
            safePost({
              type: "DELEGATE_FETCH",
              requestId,
              delegateToken,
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

            // R2-P2-2: Derive `cdnHost` strictly in SW from SW-verified `candidateUrls`!
            const safeIdx =
              typeof settlement.candidateIndex === "number" &&
              settlement.candidateIndex >= 0 &&
              settlement.candidateIndex < candidateUrls.length
                ? settlement.candidateIndex
                : 0
            const swVerifiedHost = extractSafeCdnHost(candidateUrls[safeIdx] ?? candidateUrls[0])

            if (settlement.ok && validLen) {
              const actualLen = settlement.byteLength!
              const elapsed = nowPerfMs() - delegateAt
              recordStageDiagnostic(
                {
                  jobId: diagJobId,
                  requestId: diagReqId,
                  stage: "fetchValidatedCdnRange",
                  status: "delegated",
                  elapsedMs: elapsed,
                  byteLength: actualLen,
                  cdnHost: swVerifiedHost
                },
                deps.onStageDiagnostic
              )
              recordStageDiagnostic(
                {
                  jobId: diagJobId,
                  requestId: diagReqId,
                  stage: "CHUNK_DONE",
                  status: "delegated",
                  elapsedMs: 0,
                  byteLength: actualLen,
                  cdnHost: swVerifiedHost
                },
                deps.onStageDiagnostic
              )
              delivered = true
              terminalSent = true
              return
            }

            recordStageDiagnostic(
              {
                jobId: diagJobId,
                requestId: diagReqId,
                stage: "fetchValidatedCdnRange",
                status: "error",
                elapsedMs: nowPerfMs() - delegateAt,
                code: toSafeDiagCode(settlement.code, "DELEGATE_FAILED"),
                cdnHost: swVerifiedHost
              },
              deps.onStageDiagnostic
            )
          } finally {
            if (timerHandle !== null) {
              globalThis.clearTimeout(timerHandle)
              timerHandle = null
            }
            userAbortCtrl.signal.removeEventListener("abort", onRevokeAbort)
          }
        }

        void (async () => {
          try {
            const granted = await withBoundedTimeout(
              deps.hasClipPermissions(),
              CHECK_PERM_TIMEOUT_MS,
              "PERMISSION_CHECK_TIMEOUT",
              "检查 CDN 按需访问权限超时"
            )
            if (userAbortCtrl.signal.aborted || portDisconnected) {
              sendRevokedTerminalIfNeeded()
              return
            }
            if (!granted) {
              const permErr = new Error("缺少 CDN 按需访问权限") as Error & { code?: string }
              permErr.code = "PERMISSION_REQUIRED"
              throw permErr
            }

            const dnrAt = nowPerfMs()
            let shouldDelegate = false
            try {
              await deps.acquireDnrLease(leaseId)
              acquiredLease = true
              recordStageDiagnostic(
                {
                  jobId: diagJobId,
                  requestId: diagReqId,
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
                    jobId: diagJobId,
                    requestId: diagReqId,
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
                    jobId: diagJobId,
                    requestId: diagReqId,
                    stage: "acquireDnrLease",
                    status: "error",
                    elapsedMs: nowPerfMs() - dnrAt,
                    code: toSafeDiagCode(dnrCode, "DNR_ERROR")
                  },
                  deps.onStageDiagnostic
                )
                throw dnrErr
              }
            }

            if (userAbortCtrl.signal.aborted || portDisconnected) {
              sendRevokedTerminalIfNeeded()
              return
            }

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
              if (userAbortCtrl.signal.aborted || portDisconnected) {
                sendRevokedTerminalIfNeeded()
                return
              }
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
                if (userAbortCtrl.signal.aborted || portDisconnected) {
                  sendRevokedTerminalIfNeeded()
                  return
                }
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
                // R2-P1-2: Re-check abort/disconnect immediately after `await releaseDnrLease`!
                if (userAbortCtrl.signal.aborted || portDisconnected) {
                  sendRevokedTerminalIfNeeded()
                  return
                }
                await runAuthorizedDelegatedFetch()
                return
              }
              const failCode =
                lastErr instanceof CdnGuardError
                  ? toSafeDiagCode(lastErr.code, "FETCH_FAILED")
                  : "FETCH_FAILED"
              recordStageDiagnostic(
                {
                  jobId: diagJobId,
                  requestId: diagReqId,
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
                jobId: diagJobId,
                requestId: diagReqId,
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
              if (userAbortCtrl.signal.aborted || portDisconnected) {
                sendRevokedTerminalIfNeeded()
                return
              }
              if (offset > 0) {
                // True macrotask yield between 1 MiB frames so Port CANCEL/disconnect callbacks interleave cleanly
                await yieldMacrotask()
                if (userAbortCtrl.signal.aborted || portDisconnected) {
                  sendRevokedTerminalIfNeeded()
                  return
                }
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
              terminalSent = true
              recordStageDiagnostic(
                {
                  jobId: diagJobId,
                  requestId: diagReqId,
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
            } else {
              sendRevokedTerminalIfNeeded()
            }
          } catch (err) {
            if (userAbortCtrl.signal.aborted || portDisconnected) {
              sendRevokedTerminalIfNeeded()
              return
            }
            const errCode =
              err instanceof CdnGuardError
                ? err.code
                : typeof (err as { code?: unknown } | null)?.code === "string"
                  ? ((err as { code: string }).code)
                  : undefined
            terminalSent = true
            safePost({
              type: "ERROR",
              requestId,
              ...(errCode ? { code: errCode } : {}),
              error: err instanceof Error ? err.message : "拉取分片失败"
            })
          } finally {
            // R2-P1-1: Refund ONLY when SW itself performed the fetch and did not deliver;
            // once `delegatedDispatched === true`, quota is NEVER refunded!
            if (!delivered && !delegatedDispatched) {
              jobRef.totalBytes = Math.max(0, jobRef.totalBytes - rangeCheck.requestedLength)
            }
            // R3-P2-2: Strictly match request-instance identity (`reqEntry`) before deleting
            // from `pendingDelegated` / `activeRequests` so a cancelled older request's late
            // `finally` can NEVER evict a newer request that reused the same client `requestId`!
            const curDel = pendingDelegated.get(requestId)
            if (curDel && curDel.reqEntry === reqEntry) {
              pendingDelegated.delete(requestId)
            }
            if (activeRequests.get(requestId) === reqEntry) {
              activeRequests.delete(requestId)
            }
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
