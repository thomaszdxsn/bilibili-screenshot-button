import {
  loadSettings,
  OPTIONAL_CLIP_ORIGINS,
  OPTIONAL_CLIP_PERMISSIONS,
  subscribeSettings,
  type LanguageMode,
  type ThemeMode
} from "../shared/settings"
import {
  attachClipFetchPortHandler,
  getClipPortStageDiagnostics,
  PORT_ERROR_DNR_UNAVAILABLE
} from "./clip-port-handler"
import {
  cancelWaiterInFlight,
  settleWaiterFlight,
  type PermissionFlightResult
} from "./permission-flight"
import {
  VerifiedMediaGrantStore,
  verifyPublicMediaFromBilibiliApi
} from "./public-media-verifier"
import { isAuthorizedContentSender } from "./range-guard"

const DNR_REFERER_RULE_ID = 9101
const grantStore = new VerifiedMediaGrantStore()
let cachedThemeMode: ThemeMode = "system"
let cachedLanguageMode: LanguageMode = "system"
void loadSettings().then((s) => {
  cachedThemeMode = s.themeMode
  cachedLanguageMode = s.languageMode
})
subscribeSettings((s) => {
  cachedThemeMode = s.themeMode
  cachedLanguageMode = s.languageMode
})

// Defensively enforce trusted-contexts-only access on chrome.storage.session
if (chrome.storage?.session?.setAccessLevel) {
  chrome.storage.session
    .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {})
}

async function hasClipPermissions(): Promise<boolean> {
  return chrome.permissions.contains({
    origins: [...OPTIONAL_CLIP_ORIGINS],
    permissions: [...OPTIONAL_CLIP_PERMISSIONS]
  })
}

// ---- Lease-based DNR Referer Rule Management ----
const DNR_RULE_OP_TIMEOUT_MS = 1_500
const activeDnrLeases = new Set<string>()
const activeAbortRegistry = new Map<string, AbortController>()
let dnrInstalled = false
let dnrSessionRuleUnavailable = false
let dnrOpQueue: Promise<void> = Promise.resolve()

// Sanitized stage telemetry hook for MV3 integration verification (never stores signed URLs)
;(
  globalThis as unknown as {
    __bilishotGetClipStageDiagnostics?: typeof getClipPortStageDiagnostics
  }
).__bilishotGetClipStageDiagnostics = getClipPortStageDiagnostics

function runDnrSerialized(op: () => Promise<void>): Promise<void> {
  const next = dnrOpQueue.then(op, op)
  dnrOpQueue = next.catch(() => {})
  return next
}

function withDnrTimeout<T>(op: Promise<T>, timeoutMs = DNR_RULE_OP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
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
      (err) => {
        globalThis.clearTimeout(timer)
        reject(err)
      }
    )
  })
}

async function removeDnrSessionRule(): Promise<void> {
  if (dnrSessionRuleUnavailable || !chrome.declarativeNetRequest?.updateSessionRules) {
    dnrInstalled = false
    return
  }
  try {
    await withDnrTimeout(
      chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [DNR_REFERER_RULE_ID]
      })
    )
    dnrInstalled = false
  } catch (err) {
    if ((err as { code?: string } | null)?.code === PORT_ERROR_DNR_UNAVAILABLE) {
      dnrSessionRuleUnavailable = true
      dnrInstalled = false
      return
    }
    console.error("[BiliShot] Failed to remove DNR session rule:", err)
  }
}

void runDnrSerialized(async () => {
  if (activeDnrLeases.size === 0) {
    await removeDnrSessionRule()
  }
})

async function acquireDnrLease(leaseId: string): Promise<void> {
  return runDnrSerialized(async () => {
    if (dnrSessionRuleUnavailable || !chrome.declarativeNetRequest?.updateSessionRules) {
      const unavailableErr = new Error("当前会话按需 Referer 规则不可用") as Error & {
        code?: string
      }
      unavailableErr.code = PORT_ERROR_DNR_UNAVAILABLE
      throw unavailableErr
    }
    activeDnrLeases.add(leaseId)
    if (dnrInstalled) return
    try {
      await withDnrTimeout(
        chrome.declarativeNetRequest.updateSessionRules({
          removeRuleIds: [DNR_REFERER_RULE_ID],
          addRules: [
            {
              id: DNR_REFERER_RULE_ID,
              priority: 1,
              action: {
                type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
                requestHeaders: [
                  {
                    header: "Referer",
                    operation: chrome.declarativeNetRequest.HeaderOperation.SET,
                    value: "https://www.bilibili.com/"
                  }
                ]
              },
              condition: {
                initiatorDomains: [chrome.runtime.id],
                requestDomains: ["bilivideo.com", "bilivideo.cn", "hdslb.com"],
                resourceTypes: [
                  chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
                  chrome.declarativeNetRequest.ResourceType.OTHER
                ]
              }
            }
          ]
        })
      )
      dnrInstalled = true
    } catch (err) {
      activeDnrLeases.delete(leaseId)
      if ((err as { code?: string } | null)?.code === PORT_ERROR_DNR_UNAVAILABLE) {
        dnrSessionRuleUnavailable = true
        throw err
      }
      throw new Error(
        err instanceof Error ? `安装防盗链规则失败：${err.message}` : "安装防盗链规则失败"
      )
    }
  })
}

async function releaseDnrLease(leaseId: string): Promise<void> {
  return runDnrSerialized(async () => {
    activeDnrLeases.delete(leaseId)
    if (activeDnrLeases.size > 0 || !dnrInstalled) return
    await removeDnrSessionRule()
  })
}

function revokeAllLeasesAndClearDnr(): void {
  for (const ctrl of activeAbortRegistry.values()) {
    ctrl.abort()
  }
  activeAbortRegistry.clear()
  void runDnrSerialized(async () => {
    activeDnrLeases.clear()
    await removeDnrSessionRule()
  })
}

if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener(() => {
    dnrSessionRuleUnavailable = false
    revokeAllLeasesAndClearDnr()
  })
}

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener(() => {
    dnrSessionRuleUnavailable = false
  })
}

// ---- Per-Waiter Single-Flight Permission Consent Popup ----
interface PermissionFlight {
  flightId: string
  requestId: string
  /** Only the originating waiter may opt into local recording from the shared consent popup */
  originatorWaiterId: string | null
  windowId?: number
  waiters: Map<string, (result: PermissionFlightResult) => void>
  cleanup: () => void
}

let activePermissionFlight: PermissionFlight | null = null

function settlePermissionFlight(
  expectedFlightId: string,
  result: PermissionFlightResult
): void {
  const flight = activePermissionFlight
  if (!flight || flight.flightId !== expectedFlightId) return
  activePermissionFlight = null
  flight.cleanup()
  settleWaiterFlight(flight, result)
}

async function requestPermissionSingleFlight(
  waiterId: string,
  canRecord = false
): Promise<PermissionFlightResult> {
  if (await hasClipPermissions()) {
    return { granted: true }
  }

  if (activePermissionFlight) {
    const flight = activePermissionFlight
    if (flight.windowId !== undefined) {
      chrome.windows.update(flight.windowId, { focused: true }).catch(() => {})
    }
    return new Promise((resolve) => {
      flight.waiters.set(waiterId, resolve)
    })
  }

  const flightId = `flt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const themeParam =
    cachedThemeMode === "dark" || cachedThemeMode === "light"
      ? `&theme=${cachedThemeMode}`
      : ""
  const langParam =
    cachedLanguageMode === "zh" || cachedLanguageMode === "en"
      ? `&lang=${cachedLanguageMode}`
      : ""
  const url = chrome.runtime.getURL(
    `permission.html?req=${encodeURIComponent(requestId)}${canRecord ? "&canRecord=1" : ""}${themeParam}${langParam}`
  )

  return new Promise((resolve) => {
    const onWindowRemoved = (closedId: number) => {
      if (
        activePermissionFlight &&
        activePermissionFlight.flightId === flightId &&
        activePermissionFlight.windowId !== undefined &&
        closedId === activePermissionFlight.windowId
      ) {
        settlePermissionFlight(flightId, {
          granted: false,
          reason: "用户关闭了授权确认窗口"
        })
      }
    }

    const waiters = new Map<string, (result: PermissionFlightResult) => void>()
    waiters.set(waiterId, resolve)

    const flight: PermissionFlight = {
      flightId,
      requestId,
      originatorWaiterId: waiterId,
      waiters,
      cleanup: () => {
        chrome.windows.onRemoved.removeListener(onWindowRemoved)
      }
    }
    activePermissionFlight = flight
    chrome.windows.onRemoved.addListener(onWindowRemoved)

    chrome.windows
      .create({
        url,
        type: "popup",
        width: 440,
        height: 580,
        focused: true
      })
      .then((win) => {
        if (activePermissionFlight?.flightId === flightId) {
          flight.windowId = win.id
        } else if (win.id !== undefined) {
          chrome.windows.remove(win.id).catch(() => {})
        }
      })
      .catch((err) => {
        settlePermissionFlight(flightId, {
          granted: false,
          reason: err instanceof Error ? err.message : "无法打开权限确认窗口"
        })
      })
  })
}

function cancelSinglePermissionWaiter(waiterId: string): void {
  const flight = activePermissionFlight
  if (!flight || !waiterId) return
  if (!cancelWaiterInFlight(flight, waiterId)) return

  if (flight.waiters.size === 0) {
    const winId = flight.windowId
    const fid = flight.flightId
    settlePermissionFlight(fid, { granted: false, reason: "已取消授权请求" })
    if (winId !== undefined) {
      chrome.windows.remove(winId).catch(() => {})
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false

  // Independent Background-side public UGC verification via api.bilibili.com (uses browser-trusted sender.url!)
  if (message.type === "BILISHOT_VERIFY_PUBLIC_MEDIA") {
    if (!isAuthorizedContentSender(sender, chrome.runtime.id) || !sender.url) {
      sendResponse({
        ok: false,
        isPublicUgc: false,
        hasDash: false,
        reason: "未授权的发送方或缺少可信页面地址"
      })
      return false
    }
    const targetWidth =
      typeof message.targetWidth === "number" && Number.isFinite(message.targetWidth)
        ? message.targetWidth
        : 0
    const targetHeight =
      typeof message.targetHeight === "number" && Number.isFinite(message.targetHeight)
        ? message.targetHeight
        : 0

    verifyPublicMediaFromBilibiliApi({
      pageUrl: sender.url,
      targetWidth,
      targetHeight
    })
      .then(async (outcome) => {
        if (!outcome.ok) {
          sendResponse(outcome)
          return
        }
        const grant = await grantStore.issueAndPersist({
          sender: {
            tabId: sender.tab?.id,
            frameId: sender.frameId,
            url: sender.url
          },
          bvid: outcome.bvid,
          cid: outcome.cid,
          partNumber: outcome.partNumber,
          allowedUrls: outcome.allowedUrls
        })
        sendResponse({
          ok: true,
          grantId: grant.grantId,
          bvid: outcome.bvid,
          cid: outcome.cid,
          authoritativeDurationSec: outcome.authoritativeDurationSec,
          isPublicUgc: true,
          hasDash: outcome.hasDash,
          rawHadAudio: outcome.rawHadAudio,
          playInfo: outcome.playInfo
        })
      })
      .catch((err) => {
        sendResponse({
          ok: false,
          isPublicUgc: false,
          hasDash: false,
          reason: err instanceof Error ? err.message : "公开视频核验失败"
        })
      })
    return true
  }

  if (message.type === "BILISHOT_CHECK_CLIP_PERMISSIONS") {
    if (!isAuthorizedContentSender(sender, chrome.runtime.id)) {
      sendResponse({ granted: false, reason: "未授权的发送方" })
      return false
    }
    hasClipPermissions()
      .then((granted) => sendResponse({ granted }))
      .catch((err) =>
        sendResponse({
          granted: false,
          reason: err instanceof Error ? err.message : "权限检查失败"
        })
      )
    return true
  }

  if (message.type === "BILISHOT_REQUEST_CLIP_PERMISSIONS") {
    if (!isAuthorizedContentSender(sender, chrome.runtime.id)) {
      sendResponse({ granted: false, reason: "未授权的发送方" })
      return false
    }
    const waiterId =
      typeof message.waiterId === "string" && message.waiterId.length > 0
        ? message.waiterId
        : `w_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const canRecord = message.canRecord === true
    requestPermissionSingleFlight(waiterId, canRecord)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          granted: false,
          reason: err instanceof Error ? err.message : "权限申请失败"
        })
      )
    return true
  }

  if (message.type === "BILISHOT_CANCEL_CLIP_PERMISSIONS") {
    if (
      isAuthorizedContentSender(sender, chrome.runtime.id) &&
      typeof message.waiterId === "string"
    ) {
      cancelSinglePermissionWaiter(message.waiterId)
    }
    sendResponse({ ok: true })
    return false
  }

  if (message.type === "BILISHOT_PERMISSION_RESULT") {
    const expectedPrefix = chrome.runtime.getURL("permission.html")
    const senderUrl = sender.url || ""
    const flight = activePermissionFlight
    const matchesSender =
      sender.id === chrome.runtime.id &&
      senderUrl.startsWith(expectedPrefix) &&
      flight !== null &&
      String(message.requestId || "") === flight.requestId &&
      (flight.windowId === undefined || sender.tab?.windowId === flight.windowId)

    if (!matchesSender || !flight) {
      sendResponse({ ok: false })
      return false
    }

    const capturedFlightId = flight.flightId
    hasClipPermissions()
      .then((actuallyGranted) => {
        settlePermissionFlight(capturedFlightId, {
          granted: actuallyGranted,
          preferRecorder: !actuallyGranted && message.preferRecorder === true,
          reason: actuallyGranted
            ? undefined
            : typeof message.reason === "string"
              ? message.reason
              : "未获得可选权限"
        })
        sendResponse({ ok: true })
      })
      .catch(() => {
        settlePermissionFlight(capturedFlightId, {
          granted: false,
          reason: "权限复核失败"
        })
        sendResponse({ ok: false })
      })
    return true
  }

  return false
})

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "bilishot-clip-fetch") return

  if (!isAuthorizedContentSender(port.sender, chrome.runtime.id)) {
    try {
      port.disconnect()
    } catch {
      // ignore
    }
    return
  }

  attachClipFetchPortHandler(port, {
    hasClipPermissions,
    resolveGrant: (grantId) =>
      grantStore.resolveForSenderAsync(grantId, {
        tabId: port.sender?.tab?.id,
        frameId: port.sender?.frameId,
        url: port.sender?.url
      }),
    acquireDnrLease,
    releaseDnrLease,
    registerActiveAbort: (leaseId, ctrl) => activeAbortRegistry.set(leaseId, ctrl),
    unregisterActiveAbort: (leaseId) => activeAbortRegistry.delete(leaseId),
    allowDelegatedFallbackOnForbidden: true
  })
})
