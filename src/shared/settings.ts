export type DefaultAction = "save" | "copy"
export type ImageFormat = "png" | "jpeg"
export type FilenameTemplate = "{title}_{time}" | "{bvid}_{time}" | "bilibili_{timestamp}"
export type SubtitleRenderStyle = "outline" | "capsule"
export type ThemeMode = "system" | "light" | "dark"

export const DEFAULT_STITCH_SUBTITLE_HEIGHT_PCT = 18
export const DEFAULT_STITCH_BOTTOM_OFFSET_PCT = 0

export interface BiliShotSettings {
  defaultAction: DefaultAction
  defaultFormat: ImageFormat
  jpegQuality: number
  filenameTemplate: FilenameTemplate
  shortcutsEnabled: boolean
  includeExternalSubtitle: boolean
  subtitleRenderStyle: SubtitleRenderStyle
  stitchSubtitleHeightPct: number
  stitchBottomOffsetPct: number
  onboardingTipSeen: boolean
  themeMode: ThemeMode
}

export const DEFAULT_SETTINGS: BiliShotSettings = {
  defaultAction: "save",
  defaultFormat: "png",
  jpegQuality: 90,
  filenameTemplate: "{title}_{time}",
  shortcutsEnabled: true,
  includeExternalSubtitle: false,
  subtitleRenderStyle: "outline",
  stitchSubtitleHeightPct: DEFAULT_STITCH_SUBTITLE_HEIGHT_PCT,
  stitchBottomOffsetPct: DEFAULT_STITCH_BOTTOM_OFFSET_PCT,
  onboardingTipSeen: false,
  themeMode: "system"
}

export const SETTINGS_STORAGE_KEY = "bilishot_settings_v1"

export const OPTIONAL_CLIP_ORIGINS = [
  "https://*.bilivideo.com/*",
  "https://*.bilivideo.cn/*",
  "https://*.hdslb.com/*"
] as const

export const OPTIONAL_CLIP_PERMISSIONS = [
  "declarativeNetRequestWithHostAccess"
] as const

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

export function normalizeSettings(
  raw: Partial<BiliShotSettings> | null | undefined
): BiliShotSettings {
  const input = raw ?? {}
  const defaultAction: DefaultAction =
    input.defaultAction === "copy" ? "copy" : "save"
  const defaultFormat: ImageFormat =
    input.defaultFormat === "jpeg" ? "jpeg" : "png"
  const jpegQuality = Math.round(
    clampNumber(
      typeof input.jpegQuality === "number"
        ? input.jpegQuality
        : DEFAULT_SETTINGS.jpegQuality,
      70,
      98
    )
  )
  const validTemplates: FilenameTemplate[] = [
    "{title}_{time}",
    "{bvid}_{time}",
    "bilibili_{timestamp}"
  ]
  const filenameTemplate: FilenameTemplate = validTemplates.includes(
    input.filenameTemplate as FilenameTemplate
  )
    ? (input.filenameTemplate as FilenameTemplate)
    : DEFAULT_SETTINGS.filenameTemplate
  const shortcutsEnabled =
    typeof input.shortcutsEnabled === "boolean"
      ? input.shortcutsEnabled
      : DEFAULT_SETTINGS.shortcutsEnabled
  const includeExternalSubtitle =
    typeof input.includeExternalSubtitle === "boolean"
      ? input.includeExternalSubtitle
      : DEFAULT_SETTINGS.includeExternalSubtitle
  const subtitleRenderStyle: SubtitleRenderStyle =
    input.subtitleRenderStyle === "capsule" ? "capsule" : "outline"

  const stitchSubtitleHeightPct = Math.round(
    clampNumber(
      typeof input.stitchSubtitleHeightPct === "number"
        ? input.stitchSubtitleHeightPct
        : DEFAULT_SETTINGS.stitchSubtitleHeightPct,
      8,
      35
    )
  )
  const stitchBottomOffsetPct = Math.round(
    clampNumber(
      typeof input.stitchBottomOffsetPct === "number"
        ? input.stitchBottomOffsetPct
        : DEFAULT_SETTINGS.stitchBottomOffsetPct,
      0,
      15
    )
  )

  const onboardingTipSeen =
    typeof input.onboardingTipSeen === "boolean"
      ? input.onboardingTipSeen
      : DEFAULT_SETTINGS.onboardingTipSeen

  const themeMode: ThemeMode =
    input.themeMode === "light" || input.themeMode === "dark" || input.themeMode === "system"
      ? input.themeMode
      : DEFAULT_SETTINGS.themeMode

  return {
    defaultAction,
    defaultFormat,
    jpegQuality,
    filenameTemplate,
    shortcutsEnabled,
    includeExternalSubtitle,
    subtitleRenderStyle,
    stitchSubtitleHeightPct,
    stitchBottomOffsetPct,
    onboardingTipSeen,
    themeMode
  }
}

/**
 * Strictly use `chrome.storage.local` so all preferences remain 100% local on-device
 * without syncing to any cloud account.
 */
function getLocalStorageArea(): chrome.storage.StorageArea | null {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return null
  return chrome.storage.local
}

export async function loadSettingsWithStatus(timeoutMs?: number): Promise<{
  settings: BiliShotSettings
  fromStorage: boolean
  timedOut?: boolean
}> {
  const area = getLocalStorageArea()
  if (!area) return { settings: { ...DEFAULT_SETTINGS }, fromStorage: false }
  try {
    const readPromise = area.get(SETTINGS_STORAGE_KEY).then((result) => ({
      settings: normalizeSettings(result[SETTINGS_STORAGE_KEY] as Partial<BiliShotSettings>),
      fromStorage: true as const,
      timedOut: false
    }))
    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null
      const timeoutPromise = new Promise<{
        settings: BiliShotSettings
        fromStorage: false
        timedOut: true
      }>((resolve) => {
        timer = setTimeout(() => {
          resolve({ settings: { ...DEFAULT_SETTINGS }, fromStorage: false, timedOut: true })
        }, timeoutMs)
      })
      try {
        return await Promise.race([readPromise, timeoutPromise])
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }
    return await readPromise
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, fromStorage: false }
  }
}

export async function loadSettings(): Promise<BiliShotSettings> {
  const { settings } = await loadSettingsWithStatus()
  return settings
}

export async function saveSettingsStrict(
  patch: Partial<BiliShotSettings>,
  options?: { baseSettings?: BiliShotSettings; readTimeoutMs?: number }
): Promise<BiliShotSettings> {
  const area = getLocalStorageArea()
  if (!area) {
    throw new Error("Storage unavailable")
  }
  // Read authoritative current storage first (bounded if requested) so a partial patch like
  // `{ shortcutsEnabled: false }` NEVER clobbers authoritative `themeMode` with stale fallback cache!
  const loaded = await loadSettingsWithStatus(options?.readTimeoutMs)
  if (!loaded.fromStorage && !options?.baseSettings) {
    throw new Error("Storage read unavailable")
  }
  const base = loaded.fromStorage ? loaded.settings : options!.baseSettings!
  const next = normalizeSettings({ ...base, ...patch })
  await area.set({ [SETTINGS_STORAGE_KEY]: next })
  return next
}

export async function saveSettings(
  patch: Partial<BiliShotSettings>
): Promise<BiliShotSettings> {
  try {
    return await saveSettingsStrict(patch)
  } catch {
    const current = await loadSettings()
    return normalizeSettings({ ...current, ...patch })
  }
}

export function subscribeSettings(
  listener: (settings: BiliShotSettings) => void
): () => void {
  if (typeof chrome === "undefined" || !chrome.storage?.onChanged) {
    return () => {}
  }
  const handler = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ) => {
    if (areaName !== "local") return
    const change = changes[SETTINGS_STORAGE_KEY]
    if (!change?.newValue) return
    listener(normalizeSettings(change.newValue as Partial<BiliShotSettings>))
  }
  chrome.storage.onChanged.addListener(handler)
  return () => chrome.storage.onChanged.removeListener(handler)
}
