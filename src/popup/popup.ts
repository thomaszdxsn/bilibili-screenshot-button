import { buildScreenshotFilename } from "../core/exporter"
import { getPlatformKeys, getUiLocale, t } from "../shared/i18n"
import {
  loadSettings,
  saveSettingsStrict,
  type BiliShotSettings,
  type DefaultAction,
  type FilenameTemplate,
  type ImageFormat,
  type SubtitleRenderStyle
} from "../shared/settings"

let savedTimer: number | null = null

function flashStatus(message: string, isError = false): void {
  const pill = document.getElementById("saved-pill")
  if (!pill) return
  pill.textContent = message
  pill.classList.toggle("error", isError)
  pill.classList.add("show")
  if (savedTimer !== null) {
    window.clearTimeout(savedTimer)
  }
  savedTimer = window.setTimeout(() => {
    pill.classList.remove("show")
  }, isError ? 2600 : 1400)
}

function setText(id: string, text: string): void {
  const el = document.getElementById(id)
  if (el) el.textContent = text
}

function applyLocalizedStaticCopy(): void {
  const locale = getUiLocale()
  const keys = getPlatformKeys()
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en"
  document.title = t("BiliShot 设置", "BiliShot Settings", locale)

  setText(
    "subtitleText",
    t("图片与视频都在本机生成", "Images & clips made on your device", locale)
  )
  setText("guideHeading", t("立即使用", "Quick Start", locale))

  const guideList = document.getElementById("guideList")
  if (guideList) {
    const items = [
      t("📷 点播放器相机：一键截图", "📷 Click player camera: instant screenshot", locale),
      t("▾ 点旁边小箭头：拼台词长图或保存刚看的片段", "▾ Click arrow beside it: stitch subtitles or save recent clip", locale)
    ]
    guideList.replaceChildren(
      ...items.map((txt) => {
        const li = document.createElement("li")
        li.textContent = txt
        return li
      })
    )
  }

  setText("cameraActionLabel", t("点相机时", "Camera click", locale))
  setText("actSaveBtn", t("保存截图", "Save", locale))
  setText("actCopyBtn", t("复制截图", "Copy", locale))

  setText("settingsHeading", t("偏好设置", "Preferences", locale))
  setText("formatLabel", t("默认保存格式", "Default file format", locale))
  setText("optPng", t("清晰图片 (PNG)", "Crisp image (PNG)", locale))
  setText("optJpg", t("较小图片 (JPG)", "Smaller image (JPG)", locale))
  setText("qualityLabel", t("JPG 画质（越高文件越大）", "JPG quality (higher = larger file)", locale))
  setText(
    "copyPngHint",
    t("复制的截图可直接粘贴到聊天或文档", "Copied screenshots paste directly into chat or docs", locale)
  )

  setText("filenameLabel", t("文件名包含", "Filename includes", locale))
  setText("optTplTitle", t("标题和播放时间（推荐）", "Video title & time (Recommended)", locale))
  setText("optTplBvid", t("视频编号和播放时间", "Video ID & time", locale))
  setText("optTplTime", t("截图日期时间", "Capture date & time", locale))

  setText("shortcutsTitle", t("启用播放器快捷键", "Enable player shortcuts", locale))
  setText(
    "shortcutsSub",
    t("输入文字时不触发快捷键", "Paused automatically while typing", locale)
  )

  const grid = document.getElementById("shortcutsGrid")
  if (grid) {
    const rows: Array<[string, string]> = [
      [keys.saveShot, t("保存截图", "Save screenshot", locale)],
      [keys.copyShot, t("复制截图", "Copy screenshot", locale)],
      [keys.addStitch, t("加入长图", "Add to stitch", locale)],
      [keys.openClip, t("保存片段", "Save clip", locale)]
    ]
    grid.replaceChildren(
      ...rows.map(([k, label]) => {
        const row = document.createElement("div")
        const kbd = document.createElement("kbd")
        kbd.textContent = k
        const sp = document.createElement("span")
        sp.textContent = label
        row.append(kbd, sp)
        return row
      })
    )
  }

  setText("subtitleToggleTitle", t("截图带上播放器字幕", "Include player subtitles", locale))
  setText(
    "subtitleToggleSub",
    t("默认关闭；拼长图时可随时调整", "Off by default; adjustable anytime in Stitch", locale)
  )
  setText("subtitleStyleLabel", t("字幕外观", "Subtitle style", locale))
  setText("optSubOutline", t("白字描边", "White text with outline", locale))
  setText("optSubCapsule", t("深色底", "Dark pill background", locale))
  setText(
    "subtitleDisabledNote",
    t("先开启「截图带上播放器字幕」，再调整字幕外观", "Turn on \"Include player subtitles\" first to change style", locale)
  )
  setText(
    "footerNote",
    t("设置仅保存在当前设备，可随时改回。", "Settings stay on this device and can be changed anytime.", locale)
  )
}

function updateDynamicPreview(settings: BiliShotSettings): void {
  const locale = getUiLocale()
  const preview = document.getElementById("filenamePreview")
  if (preview) {
    const sample = buildScreenshotFilename({
      template: settings.filenameTemplate,
      title: locale === "zh" ? "精彩台词片段_哔哩哔哩_bilibili" : "Sample_Video_bilibili",
      bvid: "BV1xx411c7mD",
      currentTimeSec: 135,
      format: settings.defaultFormat
    })
    preview.textContent = t(`示例：${sample}`, `Example: ${sample}`, locale)
  }

  const qualityRow = document.getElementById("qualityRow")
  if (qualityRow) {
    qualityRow.hidden = settings.defaultFormat !== "jpeg"
  }

  const subStyleEl = document.getElementById("subtitleRenderStyle") as HTMLSelectElement | null
  const disabledNote = document.getElementById("subtitleDisabledNote")
  if (subStyleEl) {
    subStyleEl.disabled = !settings.includeExternalSubtitle
  }
  if (disabledNote) {
    disabledNote.hidden = settings.includeExternalSubtitle
  }

  const shortcutsGrid = document.getElementById("shortcutsGrid")
  if (shortcutsGrid) {
    shortcutsGrid.classList.toggle("is-disabled", !settings.shortcutsEnabled)
  }

  const actSaveBtn = document.getElementById("actSaveBtn")
  const actCopyBtn = document.getElementById("actCopyBtn")
  actSaveBtn?.classList.toggle("active", settings.defaultAction === "save")
  actSaveBtn?.setAttribute("aria-checked", String(settings.defaultAction === "save"))
  actCopyBtn?.classList.toggle("active", settings.defaultAction === "copy")
  actCopyBtn?.setAttribute("aria-checked", String(settings.defaultAction === "copy"))
}

async function initPopup(): Promise<void> {
  applyLocalizedStaticCopy()
  let settings = await loadSettings()

  const actSaveBtn = document.getElementById("actSaveBtn") as HTMLButtonElement
  const actCopyBtn = document.getElementById("actCopyBtn") as HTMLButtonElement
  const defaultFormatEl = document.getElementById("defaultFormat") as HTMLSelectElement
  const jpegQualityEl = document.getElementById("jpegQuality") as HTMLInputElement
  const jpegQualityValEl = document.getElementById("jpegQualityVal") as HTMLElement
  const filenameTemplateEl = document.getElementById(
    "filenameTemplate"
  ) as HTMLSelectElement
  const shortcutsEnabledEl = document.getElementById(
    "shortcutsEnabled"
  ) as HTMLInputElement
  const includeSubEl = document.getElementById(
    "includeExternalSubtitle"
  ) as HTMLInputElement
  const subStyleEl = document.getElementById("subtitleRenderStyle") as HTMLSelectElement

  const applyToDom = (s: BiliShotSettings) => {
    defaultFormatEl.value = s.defaultFormat
    jpegQualityEl.value = String(s.jpegQuality)
    jpegQualityValEl.textContent = `${s.jpegQuality}%`
    filenameTemplateEl.value = s.filenameTemplate
    shortcutsEnabledEl.checked = s.shortcutsEnabled
    includeSubEl.checked = s.includeExternalSubtitle
    subStyleEl.value = s.subtitleRenderStyle
    updateDynamicPreview(s)
  }

  applyToDom(settings)

  const persist = async (patch: Partial<BiliShotSettings>) => {
    const locale = getUiLocale()
    try {
      settings = await saveSettingsStrict(patch)
      applyToDom(settings)
      flashStatus(t("已保存", "Saved", locale), false)
    } catch {
      // Never falsely claim "Saved" when storage.local.set fails; revert UI to last known good state
      applyToDom(settings)
      flashStatus(t("保存失败，请重试", "Could not save", locale), true)
    }
  }

  actSaveBtn.addEventListener("click", () => {
    void persist({ defaultAction: "save" as DefaultAction })
  })
  actCopyBtn.addEventListener("click", () => {
    void persist({ defaultAction: "copy" as DefaultAction })
  })

  defaultFormatEl.addEventListener("change", () => {
    void persist({ defaultFormat: defaultFormatEl.value as ImageFormat })
  })

  jpegQualityEl.addEventListener("input", () => {
    jpegQualityValEl.textContent = `${jpegQualityEl.value}%`
  })
  jpegQualityEl.addEventListener("change", () => {
    void persist({ jpegQuality: Number(jpegQualityEl.value) })
  })

  filenameTemplateEl.addEventListener("change", () => {
    void persist({ filenameTemplate: filenameTemplateEl.value as FilenameTemplate })
  })

  shortcutsEnabledEl.addEventListener("change", () => {
    void persist({ shortcutsEnabled: shortcutsEnabledEl.checked })
  })

  includeSubEl.addEventListener("change", () => {
    void persist({ includeExternalSubtitle: includeSubEl.checked })
  })

  subStyleEl.addEventListener("change", () => {
    void persist({ subtitleRenderStyle: subStyleEl.value as SubtitleRenderStyle })
  })
}

void initPopup()
