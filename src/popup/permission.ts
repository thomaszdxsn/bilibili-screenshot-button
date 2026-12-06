import {
  getUiLocale,
  readCachedLanguageMode,
  setLanguageMode,
  t,
  writeCachedLanguageMode
} from "../shared/i18n"
import { createIconElement } from "../shared/icons"
import {
  loadSettings,
  OPTIONAL_CLIP_ORIGINS,
  OPTIONAL_CLIP_PERMISSIONS,
  subscribeSettings,
  type LanguageMode
} from "../shared/settings"
import {
  applyDocumentTheme,
  watchSystemThemeChange,
  writeCachedThemeMode
} from "../shared/theme"

const params = new URLSearchParams(window.location.search)
const requestId = params.get("req") || ""
const canRecord = params.get("canRecord") === "1"
const paramTheme = params.get("theme")
const explicitTheme = paramTheme === "dark" || paramTheme === "light" ? paramTheme : null
const paramLang = params.get("lang")
const explicitLang: LanguageMode | null =
  paramLang === "zh" || paramLang === "en" || paramLang === "system" ? paramLang : null

setLanguageMode(explicitLang ?? readCachedLanguageMode())

const shieldBadge = document.getElementById("shieldBadge")
if (shieldBadge) {
  shieldBadge.replaceChildren(createIconElement("shield", 24))
}

const setText = (id: string, text: string) => {
  const el = document.getElementById(id)
  if (el) el.textContent = text
}

const titleEl = document.getElementById("permTitle") as HTMLHeadingElement
const bodyEl = document.getElementById("permBody") as HTMLParagraphElement
const promisesEl = document.getElementById("promisesList") as HTMLDivElement
const detailsSummaryEl = document.getElementById("detailsSummary") as HTMLElement
const detailsListEl = document.getElementById("detailsList") as HTMLUListElement
const grantBtn = document.getElementById("grantBtn") as HTMLButtonElement
const denyBtn = document.getElementById("denyBtn") as HTMLButtonElement
const recordBtn = document.getElementById("recordBtn") as HTMLButtonElement
const statusEl = document.getElementById("status") as HTMLDivElement

function renderLocalizedCopy(): void {
  const locale = getUiLocale()
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en"
  document.title = t("开启公开片段快速保存", "Enable Quick Save for public clips", locale)

  setText("heroPill", t("仅首次快速保存申请", "One-time Quick Save permission", locale))
  setText("heroSub", t("BiliShot · 按需透明授权", "BiliShot · Transparent on-demand access", locale))

  titleEl.textContent = t("开启公开片段快速保存", "Enable Quick Save for public clips", locale)
  bodyEl.textContent = t(
    "授权后，你可以直接按选中起止点快速截取公开投稿短片段（最长 5 分钟）并生成 MP4。随时可在 Chrome 扩展管理页一键撤回。",
    "Once granted, you can quickly save short clips (up to 5 min) from public user-uploaded videos as MP4. You can revoke this permission anytime in Chrome settings.",
    locale
  )

  const promises: Array<[string, string]> = [
    [
      t("仅读取选中区间", "Selected range only", locale),
      t("只读取你选定的起止片段，绝不下载整部视频", "Reads only the selected start-to-end range, never full videos", locale)
    ],
    [
      t("本地生成 MP4", "Local MP4 packaging", locale),
      t("所有画面合成与 MP4 封装都在本机浏览器完成", "All processing and MP4 assembly run locally in your browser", locale)
    ],
    [
      t("零追踪无广告", "Zero tracking, no ads", locale),
      t("不上传观看记录，不接触你的 B 站账号密码", "Never uploads watch history or accesses your Bilibili credentials", locale)
    ]
  ]

  promisesEl.replaceChildren(
    ...promises.map(([head, desc]) => {
      const card = document.createElement("div")
      card.className = "promise-card"
      const iconWrap = document.createElement("span")
      iconWrap.className = "promise-check"
      iconWrap.appendChild(createIconElement("check", 12))
      const textWrap = document.createElement("div")
      const strong = document.createElement("strong")
      strong.textContent = head
      const small = document.createElement("small")
      small.textContent = desc
      textWrap.append(strong, small)
      card.append(iconWrap, textWrap)
      return card
    })
  )

  detailsSummaryEl.textContent = t("查看需要访问的 B 站视频播放域名", "View Bilibili media domains requested", locale)

  const detailLines = [
    ...OPTIONAL_CLIP_ORIGINS,
    t(
      "只在你快速保存片段时访问这些视频播放地址，用完后立即结束",
      "Only accessed while Quick Save is running; never used in the background",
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

  grantBtn.textContent = t("继续并授权（推荐）", "Continue & Grant (Recommended)", locale)
  denyBtn.textContent = t("暂不允许", "Not now", locale)

  if (canRecord) {
    recordBtn.hidden = false
    recordBtn.textContent = t(
      "改用边播边录（免授权）",
      "Record while playing (No permission needed)",
      locale
    )
  }

  setText(
    "reassuranceNote",
    t(
      "拒绝授权不影响原画截屏、复制与台词长图功能正常使用",
      "Declining does not affect screenshots, clipboard copy, or Subtitle Stitch.",
      locale
    )
  )
}

renderLocalizedCopy()

// P2-C: When opened with explicit `?theme=dark|light`, lock this popup session to that explicit
// appearance so unrelated setting writes (e.g. shortcutsEnabled) can never clobber it!
// Language always stays in sync with persisted `languageMode` so switching language reflects immediately.
if (typeof chrome !== "undefined" && chrome.storage?.local) {
  let activeMode: "system" | "light" | "dark" = explicitTheme ?? "system"
  let activeLang: LanguageMode = explicitLang ?? readCachedLanguageMode()
  void loadSettings().then((s) => {
    if (!explicitTheme) {
      activeMode = s.themeMode
      writeCachedThemeMode(s.themeMode)
      applyDocumentTheme(s.themeMode, document)
    }
    if (!explicitLang && s.languageMode !== activeLang) {
      activeLang = s.languageMode
      setLanguageMode(s.languageMode)
      writeCachedLanguageMode(s.languageMode)
      renderLocalizedCopy()
    }
  })
  subscribeSettings((s, changedKeys) => {
    if (!explicitTheme && s.themeMode !== activeMode) {
      activeMode = s.themeMode
      writeCachedThemeMode(s.themeMode)
      applyDocumentTheme(s.themeMode, document)
    }
    if (changedKeys.includes("languageMode") && s.languageMode !== activeLang) {
      activeLang = s.languageMode
      setLanguageMode(s.languageMode)
      writeCachedLanguageMode(s.languageMode)
      renderLocalizedCopy()
    }
  })
  if (!explicitTheme) {
    watchSystemThemeChange(() => {
      if (activeMode === "system") {
        applyDocumentTheme("system", document)
      }
    })
  }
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
  const locale = getUiLocale()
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
        getUiLocale()
      )
    })
})

denyBtn.addEventListener("click", () => {
  finish(false, t("已选择暂不允许", "Declined for now", getUiLocale()), false)
})

recordBtn.addEventListener("click", () => {
  finish(false, t("改用边播边录", "Switched to record while playing", getUiLocale()), true)
})
