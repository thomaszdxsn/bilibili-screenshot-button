import {
  OPTIONAL_CLIP_ORIGINS,
  OPTIONAL_CLIP_PERMISSIONS
} from "../shared/settings"
import {
  fetchValidatedCdnRange,
  isAuthorizedContentSender,
  MAX_JOB_TOTAL_BYTES,
  validateRangeRequestParams
} from "./range-guard"

const DNR_REFERER_RULE_ID = 9101
const STREAM_CHUNK_BYTES = 256 * 1024 // 256 KB per IPC chunk

async function hasClipPermissions(): Promise<boolean> {
  return chrome.permissions.contains({
    origins: [...OPTIONAL_CLIP_ORIGINS],
    permissions: [...OPTIONAL_CLIP_PERMISSIONS]
  })
}

// Reference-counted DNR Referer rule: installed once when first clip job starts,
// removed cleanly when the last active fetch finishes or optional permissions are revoked.
let activeFetchRefCount = 0
let dnrInstalled = false
let dnrOpQueue: Promise<void> = Promise.resolve()

function runDnrSerialized(op: () => Promise<void>): Promise<void> {
  const next = dnrOpQueue.then(op, op)
  dnrOpQueue = next.catch(() => {})
  return next
}

async function acquireRefererDnrRule(): Promise<void> {
  return runDnrSerialized(async () => {
    activeFetchRefCount++
    if (dnrInstalled) return
    if (!chrome.declarativeNetRequest?.updateSessionRules) {
      activeFetchRefCount--
      throw new Error("当前浏览器不支持按需 Referer 规则配置")
    }
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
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
      dnrInstalled = true
    } catch (err) {
      activeFetchRefCount = Math.max(0, activeFetchRefCount - 1)
      throw new Error(
        err instanceof Error ? `安装防盗链规则失败：${err.message}` : "安装防盗链规则失败"
      )
    }
  })
}

async function releaseRefererDnrRule(): Promise<void> {
  return runDnrSerialized(async () => {
    activeFetchRefCount = Math.max(0, activeFetchRefCount - 1)
    if (activeFetchRefCount > 0 || !dnrInstalled) return
    dnrInstalled = false
    if (!chrome.declarativeNetRequest?.updateSessionRules) return
    await chrome.declarativeNetRequest
      .updateSessionRules({ removeRuleIds: [DNR_REFERER_RULE_ID] })
      .catch(() => {})
  })
}

async function forceClearDnrRule(): Promise<void> {
  return runDnrSerialized(async () => {
    activeFetchRefCount = 0
    dnrInstalled = false
    if (!chrome.declarativeNetRequest?.updateSessionRules) return
    await chrome.declarativeNetRequest
      .updateSessionRules({ removeRuleIds: [DNR_REFERER_RULE_ID] })
      .catch(() => {})
  })
}

if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener(() => {
    void forceClearDnrRule()
  })
}

// Single-flight permission consent popup management
interface PermissionFlight {
  requestId: string
  windowId?: number
  waiters: Set<(result: { granted: boolean; reason?: string }) => void>
  cleanup: () => void
}

let activePermissionFlight: PermissionFlight | null = null

function settlePermissionFlight(result: { granted: boolean; reason?: string }): void {
  const flight = activePermissionFlight
  if (!flight) return
  activePermissionFlight = null
  flight.cleanup()
  for (const resolve of flight.waiters) {
    resolve(result)
  }
  flight.waiters.clear()
}

async function requestPermissionSingleFlight(): Promise<{
  granted: boolean
  reason?: string
}> {
  if (await hasClipPermissions()) {
    return { granted: true }
  }

  if (activePermissionFlight) {
    if (activePermissionFlight.windowId !== undefined) {
      chrome.windows.update(activePermissionFlight.windowId, { focused: true }).catch(() => {})
    }
    return new Promise((resolve) => {
      activePermissionFlight!.waiters.add(resolve)
    })
  }

  const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const url = chrome.runtime.getURL(`permission.html?req=${encodeURIComponent(requestId)}`)

  return new Promise((resolve) => {
    const onWindowRemoved = (closedId: number) => {
      if (
        activePermissionFlight &&
        activePermissionFlight.windowId !== undefined &&
        closedId === activePermissionFlight.windowId
      ) {
        settlePermissionFlight({ granted: false, reason: "用户关闭了授权确认窗口" })
      }
    }

    const flight: PermissionFlight = {
      requestId,
      waiters: new Set([resolve]),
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
        height: 360,
        focused: true
      })
      .then((win) => {
        if (activePermissionFlight === flight) {
          flight.windowId = win.id
        } else if (win.id !== undefined) {
          chrome.windows.remove(win.id).catch(() => {})
        }
      })
      .catch((err) => {
        if (activePermissionFlight === flight) {
          settlePermissionFlight({
            granted: false,
            reason: err instanceof Error ? err.message : "无法打开权限确认窗口"
          })
        }
      })
  })
}

function cancelPermissionFlight(): void {
  const flight = activePermissionFlight
  if (!flight) return
  const winId = flight.windowId
  settlePermissionFlight({ granted: false, reason: "已取消授权请求" })
  if (winId !== undefined) {
    chrome.windows.remove(winId).catch(() => {})
  }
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false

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
    requestPermissionSingleFlight()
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
    if (isAuthorizedContentSender(sender, chrome.runtime.id)) {
      cancelPermissionFlight()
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

    if (!matchesSender) {
      sendResponse({ ok: false })
      return false
    }

    // Always re-verify actual granted permissions via chrome.permissions.contains
    hasClipPermissions()
      .then((actuallyGranted) => {
        settlePermissionFlight({
          granted: actuallyGranted,
          reason: actuallyGranted
            ? undefined
            : typeof message.reason === "string"
              ? message.reason
              : "未获得可选权限"
        })
        sendResponse({ ok: true })
      })
      .catch(() => {
        settlePermissionFlight({ granted: false, reason: "权限复核失败" })
        sendResponse({ ok: false })
      })
    return true
  }

  return false
})

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "bilishot-clip-fetch") return

  // Strictly validate port sender belongs to this extension on an authorized Bilibili frame
  if (!isAuthorizedContentSender(port.sender, chrome.runtime.id)) {
    try {
      port.disconnect()
    } catch {
      // ignore
    }
    return
  }

  const activeControllers = new Map<string, AbortController>()
  let activeJobId: string | null = null
  let jobTotalBytes = 0
  let portDisconnected = false

  port.onDisconnect.addListener(() => {
    portDisconnected = true
    for (const ctrl of activeControllers.values()) {
      ctrl.abort()
    }
    activeControllers.clear()
  })

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object" || portDisconnected) return

    if (msg.type === "START_JOB") {
      if (typeof msg.jobId === "string" && msg.jobId.length > 0 && msg.jobId.length <= 64) {
        activeJobId = msg.jobId
        jobTotalBytes = 0
      }
      return
    }

    if (msg.type === "CANCEL" && typeof msg.requestId === "string") {
      const ctrl = activeControllers.get(msg.requestId)
      if (ctrl) {
        ctrl.abort()
        activeControllers.delete(msg.requestId)
      }
      return
    }

    if (msg.type === "FETCH_RANGE") {
      const requestId = typeof msg.requestId === "string" ? msg.requestId : ""
      const jobId = typeof msg.jobId === "string" ? msg.jobId : ""
      const url = typeof msg.url === "string" ? msg.url : ""
      const start = msg.start
      const end = msg.end

      if (!activeJobId || !jobId || jobId !== activeJobId) {
        port.postMessage({
          type: "ERROR",
          requestId,
          error: "无效或未启动的切片任务会话"
        })
        return
      }

      const rangeCheck = validateRangeRequestParams(start, end)
      if (!rangeCheck.valid) {
        port.postMessage({
          type: "ERROR",
          requestId,
          error: rangeCheck.error || "无效的 Byte-Range 区间"
        })
        return
      }

      if (jobTotalBytes + rangeCheck.requestedLength > MAX_JOB_TOTAL_BYTES) {
        port.postMessage({
          type: "ERROR",
          requestId,
          error: "本次切片累计拉取字节超出安全上限，请缩短区间或改用较低清晰度"
        })
        return
      }
      jobTotalBytes += rangeCheck.requestedLength

      const controller = new AbortController()
      activeControllers.set(requestId, controller)

      void (async () => {
        let acquiredDnr = false
        try {
          const granted = await hasClipPermissions()
          if (!granted) {
            throw new Error("缺少 CDN 按需访问权限")
          }
          await acquireRefererDnrRule()
          acquiredDnr = true

          const buffer = await fetchValidatedCdnRange(
            url,
            start as number,
            end as number,
            controller
          )

          for (let offset = 0; offset < buffer.byteLength; offset += STREAM_CHUNK_BYTES) {
            if (controller.signal.aborted || portDisconnected) return
            const slice = buffer.subarray(
              offset,
              Math.min(offset + STREAM_CHUNK_BYTES, buffer.byteLength)
            )
            port.postMessage({
              type: "CHUNK",
              requestId,
              data: uint8ArrayToBase64(slice)
            })
          }

          if (!controller.signal.aborted && !portDisconnected) {
            port.postMessage({ type: "DONE", requestId })
          }
        } catch (err) {
          if (controller.signal.aborted || portDisconnected) return
          try {
            port.postMessage({
              type: "ERROR",
              requestId,
              error: err instanceof Error ? err.message : "拉取分片失败"
            })
          } catch {
            // port already closed
          }
        } finally {
          activeControllers.delete(requestId)
          if (acquiredDnr) {
            await releaseRefererDnrRule()
          }
        }
      })()
    }
  })
})
