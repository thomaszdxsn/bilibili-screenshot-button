import {
  OPTIONAL_CLIP_ORIGINS,
  OPTIONAL_CLIP_PERMISSIONS
} from "../shared/settings"

const DNR_REFERER_RULE_ID = 9101
const STREAM_CHUNK_BYTES = 256 * 1024 // 256 KB per IPC chunk

const ALLOWED_CDN_HOSTS = [
  ".bilivideo.com",
  ".bilivideo.cn",
  ".hdslb.com"
]

function isAllowedCdnUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_CDN_HOSTS.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix)
    )
  } catch {
    return false
  }
}

async function hasClipPermissions(): Promise<boolean> {
  return chrome.permissions.contains({
    origins: [...OPTIONAL_CLIP_ORIGINS],
    permissions: [...OPTIONAL_CLIP_PERMISSIONS]
  })
}

async function ensureRefererDnrRule(): Promise<void> {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return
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
              },
              {
                header: "Origin",
                operation: chrome.declarativeNetRequest.HeaderOperation.SET,
                value: "https://www.bilibili.com"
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
  } catch {
    // Non-fatal: some CDN URLs work even without explicit Referer override
  }
}

const pendingPermissionResolvers = new Map<
  string,
  (result: { granted: boolean; reason?: string }) => void
>()

async function openPermissionConsentWindow(): Promise<{
  granted: boolean
  reason?: string
}> {
  if (await hasClipPermissions()) {
    await ensureRefererDnrRule()
    return { granted: true }
  }

  const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  const url = chrome.runtime.getURL(`permission.html?req=${encodeURIComponent(requestId)}`)

  return new Promise((resolve) => {
    let settled = false
    let windowId: number | undefined

    const finish = (result: { granted: boolean; reason?: string }) => {
      if (settled) return
      settled = true
      pendingPermissionResolvers.delete(requestId)
      chrome.windows.onRemoved.removeListener(onWindowRemoved)
      resolve(result)
    }

    const onWindowRemoved = (closedId: number) => {
      if (windowId !== undefined && closedId === windowId) {
        finish({ granted: false, reason: "用户关闭了授权确认窗口" })
      }
    }

    pendingPermissionResolvers.set(requestId, finish)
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
        windowId = win.id
      })
      .catch((err) => {
        finish({
          granted: false,
          reason: err instanceof Error ? err.message : "无法打开权限确认窗口"
        })
      })
  })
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false

  if (message.type === "BILISHOT_CHECK_CLIP_PERMISSIONS") {
    hasClipPermissions()
      .then(async (granted) => {
        if (granted) await ensureRefererDnrRule()
        sendResponse({ granted })
      })
      .catch((err) =>
        sendResponse({
          granted: false,
          reason: err instanceof Error ? err.message : "权限检查失败"
        })
      )
    return true
  }

  if (message.type === "BILISHOT_REQUEST_CLIP_PERMISSIONS") {
    openPermissionConsentWindow()
      .then(async (res) => {
        if (res.granted) await ensureRefererDnrRule()
        sendResponse(res)
      })
      .catch((err) =>
        sendResponse({
          granted: false,
          reason: err instanceof Error ? err.message : "权限申请失败"
        })
      )
    return true
  }

  if (message.type === "BILISHOT_PERMISSION_RESULT") {
    const reqId = String(message.requestId || "")
    const resolver = pendingPermissionResolvers.get(reqId)
    if (resolver) {
      const granted = Boolean(message.granted)
      if (granted) {
        void ensureRefererDnrRule()
      }
      resolver({ granted, reason: message.reason })
    }
    sendResponse({ ok: true })
    return false
  }

  return false
})

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "bilishot-clip-fetch") return

  const activeControllers = new Map<string, AbortController>()

  port.onDisconnect.addListener(() => {
    for (const ctrl of activeControllers.values()) {
      ctrl.abort()
    }
    activeControllers.clear()
  })

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return

    if (msg.type === "CANCEL" && typeof msg.requestId === "string") {
      const ctrl = activeControllers.get(msg.requestId)
      if (ctrl) {
        ctrl.abort()
        activeControllers.delete(msg.requestId)
      }
      return
    }

    if (msg.type === "FETCH_RANGE") {
      const requestId = String(msg.requestId || "")
      const url = String(msg.url || "")
      const start = Number(msg.start)
      const end = Number(msg.end)

      if (!isAllowedCdnUrl(url)) {
        port.postMessage({
          type: "ERROR",
          requestId,
          error: "目标地址不在允许的 B 站视频 CDN 域名白名单内"
        })
        return
      }

      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
        port.postMessage({
          type: "ERROR",
          requestId,
          error: "无效的 Byte-Range 区间"
        })
        return
      }

      const controller = new AbortController()
      activeControllers.set(requestId, controller)

      void (async () => {
        try {
          const granted = await hasClipPermissions()
          if (!granted) {
            throw new Error("缺少 CDN 按需访问权限")
          }
          await ensureRefererDnrRule()

          const response = await fetch(url, {
            method: "GET",
            headers: {
              Range: `bytes=${start}-${end}`
            },
            credentials: "omit",
            signal: controller.signal
          })

          if (!response.ok && response.status !== 206) {
            throw new Error(`CDN 响应异常 (HTTP ${response.status})`)
          }

          const buffer = new Uint8Array(await response.arrayBuffer())
          for (let offset = 0; offset < buffer.byteLength; offset += STREAM_CHUNK_BYTES) {
            if (controller.signal.aborted) return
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

          port.postMessage({ type: "DONE", requestId })
        } catch (err) {
          if (controller.signal.aborted) return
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
        }
      })()
    }
  })
})
