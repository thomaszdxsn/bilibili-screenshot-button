import {
  OPTIONAL_CLIP_ORIGINS,
  OPTIONAL_CLIP_PERMISSIONS
} from "../shared/settings"

const params = new URLSearchParams(window.location.search)
const requestId = params.get("req") || ""

const grantBtn = document.getElementById("grantBtn") as HTMLButtonElement
const denyBtn = document.getElementById("denyBtn") as HTMLButtonElement
const statusEl = document.getElementById("status") as HTMLDivElement

function finish(granted: boolean, reason?: string): void {
  chrome.runtime.sendMessage(
    {
      type: "BILISHOT_PERMISSION_RESULT",
      requestId,
      granted,
      reason
    },
    () => {
      window.close()
    }
  )
}

grantBtn.addEventListener("click", () => {
  grantBtn.disabled = true
  statusEl.textContent = ""
  chrome.permissions
    .request({
      origins: [...OPTIONAL_CLIP_ORIGINS],
      permissions: [...OPTIONAL_CLIP_PERMISSIONS]
    })
    .then((granted) => {
      if (granted) {
        finish(true)
      } else {
        finish(false, "用户拒绝了可选权限")
      }
    })
    .catch((err) => {
      grantBtn.disabled = false
      statusEl.textContent = err instanceof Error ? err.message : "请求权限失败"
    })
})

denyBtn.addEventListener("click", () => {
  finish(false, "用户选择暂不授权")
})
