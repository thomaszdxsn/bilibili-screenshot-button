import { getUiLocale, t } from "../shared/i18n"
import {
  OPTIONAL_CLIP_ORIGINS,
  OPTIONAL_CLIP_PERMISSIONS
} from "../shared/settings"

const params = new URLSearchParams(window.location.search)
const requestId = params.get("req") || ""
const canRecord = params.get("canRecord") === "1"

const locale = getUiLocale()
document.documentElement.lang = locale === "zh" ? "zh-CN" : "en"
document.title = t("允许快速保存选中的片段？", "Allow Quick Save for this clip?", locale)

const titleEl = document.getElementById("permTitle") as HTMLHeadingElement
const bodyEl = document.getElementById("permBody") as HTMLParagraphElement
const detailsSummaryEl = document.getElementById("detailsSummary") as HTMLElement
const detailsListEl = document.getElementById("detailsList") as HTMLUListElement
const grantBtn = document.getElementById("grantBtn") as HTMLButtonElement
const denyBtn = document.getElementById("denyBtn") as HTMLButtonElement
const recordBtn = document.getElementById("recordBtn") as HTMLButtonElement
const statusEl = document.getElementById("status") as HTMLDivElement

titleEl.textContent = t("允许快速保存选中的片段？", "Allow Quick Save for this clip?", locale)
bodyEl.textContent = t(
  "浏览器会问是否允许连接 B 站的视频服务器。我们只读取你选的部分，在这台设备生成文件，不上传你的视频。不同意也不影响截图与拼长图。",
  "Your browser will ask to connect to Bilibili's video servers. BiliShot only reads the part you selected, creates the file on your device, and never uploads your video. Declining does not affect screenshots or subtitle stitching.",
  locale
)
detailsSummaryEl.textContent = t("权限详情", "Permission details", locale)

const detailLines = [
  t(
    "仅访问 B 站公开视频服务器：*.bilivideo.com、*.bilivideo.cn、*.hdslb.com",
    "Video servers: *.bilivideo.com, *.bilivideo.cn, *.hdslb.com",
    locale
  ),
  t(
    "仅在快速保存片段时补齐来源请求头，用完立即清除",
    "Adds the required site request header only during Quick Save, then clears it immediately",
    locale
  )
]
detailsListEl.replaceChildren(
  ...detailLines.map((line) => {
    const li = document.createElement("li")
    li.textContent = line
    return li
  })
)

grantBtn.textContent = t("请求浏览器允许", "Ask browser to allow", locale)
denyBtn.textContent = t("暂不允许", "Not now", locale)

if (canRecord) {
  recordBtn.hidden = false
  recordBtn.textContent = t(
    "改用边播边录，不需新增权限",
    "Record while playing (no extra permission)",
    locale
  )
}

function finish(granted: boolean, reason?: string, preferRecorder = false): void {
  chrome.runtime.sendMessage(
    {
      type: "BILISHOT_PERMISSION_RESULT",
      requestId,
      granted,
      reason,
      preferRecorder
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
        finish(false, t("未获得浏览器允许", "Browser permission was not granted", locale))
      }
    })
    .catch(() => {
      grantBtn.disabled = false
      statusEl.textContent = t(
        "没有打开浏览器的确认框，请重试",
        "Could not open the browser prompt. Please try again.",
        locale
      )
    })
})

denyBtn.addEventListener("click", () => {
  finish(false, t("已选择暂不允许", "Declined for now", locale), false)
})

recordBtn.addEventListener("click", () => {
  finish(false, t("改用边播边录", "Switched to record while playing", locale), true)
})
