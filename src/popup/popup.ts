import { buildScreenshotFilename } from "../core/exporter"
import {
  getPlatformKeys,
  getUiLocale,
  readCachedLanguageMode,
  setLanguageMode,
  t,
  writeCachedLanguageMode
} from "../shared/i18n"
import {
  adoptBootstrapEventsAfterHydration,
  adoptEarlyUnhydratedEvents,
  isSettingsStorageCacheHydrated,
  loadSettingsWithStatus,
  reconcileSettingsStorageSnapshot,
  saveSettingsStrict,
  subscribeSettings,
  type BiliShotSettings,
  type DefaultAction,
  type FilenameTemplate,
  type ImageFormat,
  type LanguageMode,
  type SubtitleCaptureMode,
  type SubtitleRenderStyle,
  type ThemeMode
} from "../shared/settings"
import type { BoundedBootstrapHandle, BoundedBootstrapResult } from "./theme-init"
import {
  applyDocumentTheme,
  readCachedThemeMode,
  watchSystemThemeChange,
  writeCachedThemeMode
} from "../shared/theme"

let savedTimer: number | null = null

function setStatusPill(message: string, isError = false, transient = false): void {
  const pill = document.getElementById("saved-pill")
  if (!pill) return
  pill.textContent = message
  pill.classList.toggle("error", isError)
  if (savedTimer !== null) {
    window.clearTimeout(savedTimer)
    savedTimer = null
  }
  // P2-R5-2: NEVER auto-revert an error state back to green "Auto-saved"!
  // Only successful transient saves settle back to "Auto-saved"; errors persist until a real save succeeds.
  if (transient && !isError) {
    savedTimer = window.setTimeout(() => {
      const locale = getUiLocale()
      pill.classList.remove("error")
      pill.textContent = t("已自动保存", "Auto-saved", locale)
    }, 1400)
  }
}

function setText(id: string, text: string): void {
  const el = document.getElementById(id)
  if (el) el.textContent = text
}

function applyLocalizedStaticCopy(preserveStatusPill = false): void {
  const locale = getUiLocale()
  const keys = getPlatformKeys()
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en"
  document.title = t("BiliShot 设置", "BiliShot Settings", locale)

  setText(
    "subtitleText",
    t("本地影像工具 · 图片与片段均在本机生成", "Local imaging toolkit · processed on device", locale)
  )
  if (!preserveStatusPill) {
    setStatusPill(t("已自动保存", "Auto-saved", locale), false, false)
  } else {
    const pill = document.getElementById("saved-pill")
    if (pill && !pill.classList.contains("error") && savedTimer === null) {
      pill.textContent = t("已自动保存", "Auto-saved", locale)
    }
  }

  setText("guideHeading", t("快速上手", "Quick Start", locale))
  const guideList = document.getElementById("guideList")
  if (guideList) {
    const items = [
      t("播放器音量旁点相机直接截屏", "Click player camera beside volume to capture", locale),
      t(`看片按 ${keys.addStitch} 边看边攒台词长图`, `Press ${keys.addStitch} while watching to stitch subtitles`, locale),
      t(`按 ${keys.openClip} 存公开投稿短片段（MP4）`, `Press ${keys.openClip} to save a public short clip (MP4)`, locale)
    ]
    guideList.replaceChildren(
      ...items.map((txt) => {
        const li = document.createElement("li")
        li.textContent = txt
        return li
      })
    )
  }

  setText("appearanceHeading", t("外观主题", "Appearance", locale))
  setText("themeSystemBtn", t("跟随系统", "System", locale))
  setText("themeLightBtn", t("浅色模式", "Light", locale))
  setText("themeDarkBtn", t("深色暗房", "Dark", locale))

  setText("languageLabel", t("界面语言", "Language", locale))
  setText("langSystemBtn", t("跟随浏览器", "Auto", locale))
  setText("langZhBtn", "简体中文")
  setText("langEnBtn", "English")

  setText("settingsHeading", t("截屏与导出偏好", "Capture & Export", locale))
  setText("cameraActionLabel", t("点相机默认动作", "Camera click action", locale))
  setText("actCopyBtn", t("复制截图", "Copy shot", locale))
  setText("actSaveBtn", t("保存截图", "Save shot", locale))

  setText("formatLabel", t("默认保存格式", "Default file format", locale))
  setText("optPng", t("清晰图片 (PNG 无损)", "Crisp image (Lossless PNG)", locale))
  setText("optJpg", t("较小图片 (JPG) · 适合分享", "Smaller image (JPG) · Share-friendly", locale))
  setText("qualityLabel", t("JPG 画质", "JPG quality", locale))
  setText(
    "copyPngHint",
    t("复制到剪贴板统一使用无损 PNG，可直接粘贴", "Copied images always use lossless PNG for direct pasting", locale)
  )

  setText("filenameLabel", t("文件名模板", "Filename template", locale))
  setText("optTplTitle", t("标题和播放时间（推荐）", "Video title & time (Recommended)", locale))
  setText("optTplBvid", t("视频编号和播放时间", "Video ID & time", locale))
  setText("optTplTime", t("截图日期时间", "Capture date & time", locale))

  setText("shortcutsTitle", t("启用快捷键", "Enable shortcuts", locale))
  setText(
    "shortcutsSub",
    t("打字时自动屏蔽防误触", "Paused automatically while typing", locale)
  )

  const grid = document.getElementById("shortcutsGrid")
  if (grid) {
    const rows: Array<[string, string]> = [
      [keys.saveShot, t("截屏", "Save", locale)],
      [keys.copyShot, t("复制", "Copy", locale)],
      [keys.addStitch, t("长图", "Stitch", locale)],
      [keys.openClip, t("切片", "Clip", locale)]
    ]
    grid.replaceChildren(
      ...rows.map(([k, label]) => {
        const chip = document.createElement("span")
        chip.className = "kbd-chip"
        const kbd = document.createElement("kbd")
        kbd.textContent = k
        const sp = document.createElement("span")
        sp.textContent = label
        chip.append(kbd, sp)
        return chip
      })
    )
  }

  setText("subtitleToggleTitle", t("截图带播放器字幕", "Player subtitles in shots", locale))
  setText("subModeFollowBtn", t("随字幕自动", "Auto", locale))
  setText("subModeOnBtn", t("始终带上", "Always on", locale))
  setText("subModeOffBtn", t("不带字幕", "Off", locale))
  setText(
    "subtitleToggleSub",
    t(
      "随字幕自动：开 CC / AI 字幕就带上，关字幕就截纯净画面",
      "Auto: includes visible Bilibili CC / AI subtitles when on",
      locale
    )
  )
  setText("subtitleStyleLabel", t("字幕外观", "Subtitle style", locale))
  setText("optSubOutline", t("电影白字描边（推荐）", "Cinema white outline (Recommended)", locale))
  setText("optSubCapsule", t("暗房深色底", "Dark pill background", locale))
  setText(
    "subtitleDisabledNote",
    t(
      "当前设为「不带字幕」；切到「随字幕自动」或「始终带上」可调整字幕外观",
      "Switch to \"Auto\" or \"Always on\" first to change subtitle style",
      locale
    )
  )
  setText(
    "footerNote",
    t("设置仅保存在本机 · 无广告 · 不上传任何画面", "Saved on this device only · No ads · Never uploads frames", locale)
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
    preview.textContent = sample
  }

  const qualityRow = document.getElementById("qualityRow")
  if (qualityRow) {
    qualityRow.hidden = settings.defaultFormat !== "jpeg"
  }

  const subEnabled = settings.subtitleCaptureMode !== "off"
  const subStyleEl = document.getElementById("subtitleRenderStyle") as HTMLSelectElement | null
  const disabledNote = document.getElementById("subtitleDisabledNote")
  if (subStyleEl) {
    subStyleEl.disabled = !subEnabled
  }
  if (disabledNote) {
    disabledNote.hidden = subEnabled
  }

  for (const subMode of ["follow", "on", "off"] as const) {
    const btn = document.querySelector<HTMLButtonElement>(
      `button[data-subtitle-mode="${subMode}"]`
    )
    if (btn) {
      const active = settings.subtitleCaptureMode === subMode
      btn.classList.toggle("active", active)
      btn.setAttribute("aria-checked", String(active))
    }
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

  for (const mode of ["system", "light", "dark"] as const) {
    const btn = document.querySelector<HTMLButtonElement>(`button[data-theme-mode="${mode}"]`)
    if (btn) {
      const active = settings.themeMode === mode
      btn.classList.toggle("active", active)
      btn.setAttribute("aria-checked", String(active))
    }
  }

  for (const langMode of ["system", "zh", "en"] as const) {
    const btn = document.querySelector<HTMLButtonElement>(
      `button[data-language-mode="${langMode}"]`
    )
    if (btn) {
      const active = settings.languageMode === langMode
      btn.classList.toggle("active", active)
      btn.setAttribute("aria-checked", String(active))
    }
  }
}

async function initPopup(): Promise<void> {
  setLanguageMode(readCachedLanguageMode())
  applyLocalizedStaticCopy()

  // P2-R3-3: Consume the exact same Single Bounded Bootstrap result as theme-init.js
  // so Popup NEVER stalls on a hung storage Promise and NEVER disagrees on fallback theme!
  const bootstrap = (window as unknown as { __bilishotBootstrap?: BoundedBootstrapHandle })
    .__bilishotBootstrap
  let settings: BiliShotSettings
  let windowThemeLocked = false
  let bootResult: BoundedBootstrapResult | null = null
  if (bootstrap) {
    bootResult = await bootstrap.ready
    settings = { ...bootResult.settings, themeMode: bootResult.lockedThemeMode }
    windowThemeLocked = bootResult.source === "timeout" || bootResult.source === "cache-fallback"
  } else {
    const loaded = await loadSettingsWithStatus(240)
    settings = loaded.fromStorage
      ? loaded.settings
      : {
          ...loaded.settings,
          themeMode: readCachedThemeMode(),
          languageMode: readCachedLanguageMode()
        }
    windowThemeLocked = !loaded.fromStorage
  }

  const applyTheme = (mode: ThemeMode, persistCache = true) => {
    if (persistCache) writeCachedThemeMode(mode)
    applyDocumentTheme(mode, document)
  }

  applyTheme(settings.themeMode, !windowThemeLocked)
  watchSystemThemeChange(() => {
    if (settings.themeMode === "system") {
      applyDocumentTheme("system", document)
    }
  })

  const actSaveBtn = document.getElementById("actSaveBtn") as HTMLButtonElement
  const actCopyBtn = document.getElementById("actCopyBtn") as HTMLButtonElement
  const themeBtns = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button[data-theme-mode]")
  )
  const langBtns = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button[data-language-mode]")
  )
  const subModeBtns = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button[data-subtitle-mode]")
  )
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

  const applyToDom = (
    s: BiliShotSettings,
    syncThemeCache = true,
    syncLanguageCache = syncThemeCache
  ) => {
    setLanguageMode(s.languageMode)
    if (syncLanguageCache) {
      writeCachedLanguageMode(s.languageMode)
    }
    applyLocalizedStaticCopy(true)
    defaultFormatEl.value = s.defaultFormat
    jpegQualityEl.value = String(s.jpegQuality)
    jpegQualityValEl.textContent = `${s.jpegQuality}%`
    filenameTemplateEl.value = s.filenameTemplate
    shortcutsEnabledEl.checked = s.shortcutsEnabled
    includeSubEl.checked = s.includeExternalSubtitle
    subStyleEl.value = s.subtitleRenderStyle
    applyTheme(s.themeMode, syncThemeCache)
    updateDynamicPreview(s)
  }

  applyToDom(settings, !windowThemeLocked, !windowThemeLocked)

  // P2-R5-2: Maintain authoritative `confirmedSettings` separately from optimistic UI display `settings`.
  // Rollbacks ALWAYS restore from `confirmedSettings`, never from an earlier unconfirmed optimistic click!
  let confirmedSettings: BiliShotSettings = { ...settings }
  const inFlightByField = new Map<keyof BiliShotSettings, number>()
  let nextWriteSeq = 1
  let saveFailureCount = 0
  let liveSyncCount = 0
  const syncSaveStateDataset = () => {
    document.documentElement.dataset.inFlightSaves = String(inFlightByField.size)
    document.documentElement.dataset.saveFailures = String(saveFailureCount)
    document.documentElement.dataset.liveSyncCount = String(liveSyncCount)
    document.documentElement.dataset.settingsHydrated = isSettingsStorageCacheHydrated() ? "1" : "0"
  }
  syncSaveStateDataset()

  // P2-R4-2, P1-R5-1 & P2-R8-1: Field-diff subscription — sync confirmed values from real storage
  // commits (including late timed-out commits, cross-window writes, or linearized cold-start replays)
  // while preserving this window's theme lock on unrelated updates!
  subscribeSettings((live, changedKeys) => {
    if (changedKeys.length === 0) return
    let changedTheme = false
    let changedLanguage = false
    const nextConfirmed = { ...confirmedSettings }
    const nextDisplay = { ...settings }

    for (const k of changedKeys) {
      ;(nextConfirmed as Record<string, unknown>)[k] = live[k]
      if (k === "themeMode") {
        changedTheme = true
      }
      if (k === "languageMode") {
        changedLanguage = true
      }
      // Only update display if no newer local write is still in-flight for this field
      if (!inFlightByField.has(k)) {
        ;(nextDisplay as Record<string, unknown>)[k] = live[k]
      }
    }

    confirmedSettings = nextConfirmed
    liveSyncCount += 1
    const shouldSyncLanguageCache = changedLanguage && !inFlightByField.has("languageMode")
    if (windowThemeLocked) {
      if (changedTheme) {
        windowThemeLocked = false
        if (bootstrap) {
          bootstrap.userTouchedTheme = true
          bootstrap.lockedThemeMode = live.themeMode
        }
      } else {
        // Keep window's locked visible theme intact on unrelated field updates!
        nextDisplay.themeMode = settings.themeMode
      }
      settings = nextDisplay
      applyToDom(settings, changedTheme, shouldSyncLanguageCache)
      syncSaveStateDataset()
      return
    }

    settings = nextDisplay
    applyToDom(settings, changedTheme, shouldSyncLanguageCache)
    syncSaveStateDataset()
  })

  // P2-R8-1 & P2-R9-1: Zero-gap atomic handoff from `theme-init.ts` early `onChanged` collector
  // to `settings.ts` in the EXACT same synchronous turn after `subscribeSettings` is attached:
  // - Hydrated path (`bootResult.rawRecord`): hydrates cache and replays ONLY gap events with
  //   `ev.seq > bootResult.appliedThroughSeq` (never double-applying already-merged events!).
  // - Timeout/fallback path (`!bootResult.rawRecord`): adopts ALL early events collected since
  //   before `theme-init.ts`'s initial `get()`, triggers a non-discarding supplemental read, AND
  //   wires synchronous `onLateRawRecord` so whichever snapshot arrives first self-heals this window!
  if (bootstrap && bootResult) {
    const early = bootstrap.claimEarlyEvents()
    if (bootResult.rawRecord) {
      adoptBootstrapEventsAfterHydration(
        bootResult.rawRecord,
        early.events,
        early.lastSeq,
        bootResult.appliedThroughSeq
      )
      syncSaveStateDataset()
    } else {
      adoptEarlyUnhydratedEvents(early.events, early.lastSeq)
      if (!isSettingsStorageCacheHydrated()) {
        const onLateSnapshot = (lateRecord: Record<string, unknown>) => {
          reconcileSettingsStorageSnapshot(lateRecord)
          syncSaveStateDataset()
        }
        bootstrap.onLateRawRecord = onLateSnapshot
        if (bootstrap.rawRecord) {
          onLateSnapshot(bootstrap.rawRecord)
        }
      }
      syncSaveStateDataset()
    }
  }

  const persist = async (patch: Partial<BiliShotSettings>) => {
    const locale = getUiLocale()
    const keys = Object.keys(patch) as Array<keyof BiliShotSettings>
    const seq = nextWriteSeq++
    for (const k of keys) {
      inFlightByField.set(k, seq)
    }
    syncSaveStateDataset()

    // Immediate visual feedback while strict per-field write runs, WITHOUT touching confirmedSettings or cache
    settings = { ...settings, ...patch }
    applyToDom(settings, false, false)

    try {
      // P1-R5-1 & P1-R4-1: Strict per-field isolated write — NEVER clobbers unrelated preferences!
      const saved = await saveSettingsStrict(patch, {
        readTimeoutMs: 240,
        writeTimeoutMs: 1200
      })

      // P2-R6-1: Commit ONLY the target `keys` written by this patch into `confirmedSettings` & UI!
      // Unrelated fields are maintained strictly by live `chrome.storage.onChanged` so a slow write
      // response NEVER reverts a faster concurrent commit in this window or another popup window.
      const nextConfirmed = { ...confirmedSettings }
      const nextDisplay = { ...settings }
      for (const k of keys) {
        ;(nextConfirmed as Record<string, unknown>)[k] = saved[k]
        if (inFlightByField.get(k) === seq) {
          inFlightByField.delete(k)
          ;(nextDisplay as Record<string, unknown>)[k] = saved[k]
        }
      }
      confirmedSettings = nextConfirmed
      syncSaveStateDataset()

      if (patch.themeMode !== undefined) {
        windowThemeLocked = false
        if (bootstrap) {
          bootstrap.userTouchedTheme = true
          bootstrap.lockedThemeMode = saved.themeMode
        }
        writeCachedThemeMode(saved.themeMode)
      }

      if (patch.languageMode !== undefined) {
        writeCachedLanguageMode(saved.languageMode)
        setLanguageMode(saved.languageMode)
      }

      settings = nextDisplay
      applyToDom(settings, patch.themeMode !== undefined, patch.languageMode !== undefined)
      setStatusPill(t("已保存", "Saved", getUiLocale()), false, true)
    } catch {
      // P2-R5-2: Roll back ONLY fields where this failed op was the latest in-flight intent,
      // ALWAYS restoring from authoritative `confirmedSettings` (never an earlier unconfirmed click)!
      const rolled = { ...settings }
      for (const k of keys) {
        if (inFlightByField.get(k) === seq) {
          inFlightByField.delete(k)
          ;(rolled as Record<string, unknown>)[k] = confirmedSettings[k]
        }
      }
      settings = rolled
      saveFailureCount += 1
      syncSaveStateDataset()
      applyToDom(settings, false, false)
      // Persistent error state — NEVER auto-reverts to green "Auto-saved"!
      setStatusPill(t("保存失败，请重试", "Could not save", getUiLocale()), true, false)
    }
  }

  for (const btn of themeBtns) {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.themeMode as ThemeMode
      void persist({ themeMode: mode })
    })
  }

  for (const btn of langBtns) {
    btn.addEventListener("click", () => {
      const langMode = btn.dataset.languageMode as LanguageMode
      void persist({ languageMode: langMode })
    })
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

  for (const btn of subModeBtns) {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.subtitleMode as SubtitleCaptureMode
      void persist({
        subtitleCaptureMode: mode,
        includeExternalSubtitle: mode !== "off"
      })
    })
  }

  includeSubEl.addEventListener("change", () => {
    const checked = includeSubEl.checked
    void persist({
      includeExternalSubtitle: checked,
      subtitleCaptureMode: checked ? "on" : "off"
    })
  })

  subStyleEl.addEventListener("change", () => {
    void persist({ subtitleRenderStyle: subStyleEl.value as SubtitleRenderStyle })
  })

  document.documentElement.dataset.popupReady = "1"
}

void initPopup()
