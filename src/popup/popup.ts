import { buildScreenshotFilename } from "../core/exporter"
import {
  loadSettings,
  saveSettings,
  type BiliShotSettings,
  type DefaultAction,
  type FilenameTemplate,
  type ImageFormat,
  type SubtitleRenderStyle
} from "../shared/settings"

let savedTimer: number | null = null

function flashSaved(): void {
  const pill = document.getElementById("saved-pill")
  if (!pill) return
  pill.classList.add("show")
  if (savedTimer !== null) {
    window.clearTimeout(savedTimer)
  }
  savedTimer = window.setTimeout(() => {
    pill.classList.remove("show")
  }, 1200)
}

function updateDynamicPreview(settings: BiliShotSettings): void {
  const preview = document.getElementById("filenamePreview")
  if (preview) {
    const sample = buildScreenshotFilename({
      template: settings.filenameTemplate,
      title: "精选影视台词混剪_哔哩哔哩_bilibili",
      bvid: "BV1xx411c7mD",
      currentTimeSec: 135,
      format: settings.defaultFormat
    })
    preview.textContent = `示例：${sample}`
  }

  const styleRow = document.getElementById("subtitleStyleRow")
  if (styleRow) {
    styleRow.style.opacity = settings.includeExternalSubtitle ? "1" : "0.55"
  }
}

async function initPopup(): Promise<void> {
  let settings = await loadSettings()

  const defaultActionEl = document.getElementById("defaultAction") as HTMLSelectElement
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
    defaultActionEl.value = s.defaultAction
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
    settings = await saveSettings(patch)
    applyToDom(settings)
    flashSaved()
  }

  defaultActionEl.addEventListener("change", () => {
    void persist({ defaultAction: defaultActionEl.value as DefaultAction })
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
