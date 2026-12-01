export type DefaultAction = "save" | "copy"
export type ImageFormat = "png" | "jpeg"
export type FilenameTemplate = "{title}_{time}" | "{bvid}_{time}" | "bilibili_{timestamp}"
export type SubtitleRenderStyle = "outline" | "capsule"

export interface BiliShotSettings {
  defaultAction: DefaultAction
  defaultFormat: ImageFormat
  jpegQuality: number
  filenameTemplate: FilenameTemplate
  shortcutsEnabled: boolean
  includeExternalSubtitle: boolean
  subtitleRenderStyle: SubtitleRenderStyle
}

export const DEFAULT_SETTINGS: BiliShotSettings = {
  defaultAction: "save",
  defaultFormat: "png",
  jpegQuality: 90,
  filenameTemplate: "{title}_{time}",
  shortcutsEnabled: true,
  includeExternalSubtitle: false,
  subtitleRenderStyle: "outline"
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

  return {
    defaultAction,
    defaultFormat,
    jpegQuality,
    filenameTemplate,
    shortcutsEnabled,
    includeExternalSubtitle,
    subtitleRenderStyle
  }
}

function getStorageArea(): chrome.storage.StorageArea | null {
  if (typeof chrome === "undefined" || !chrome.storage) return null
  return chrome.storage.sync ?? chrome.storage.local ?? null
}

export async function loadSettings(): Promise<BiliShotSettings> {
  const area = getStorageArea()
  if (!area) return { ...DEFAULT_SETTINGS }
  try {
    const result = await area.get(SETTINGS_STORAGE_KEY)
    return normalizeSettings(result[SETTINGS_STORAGE_KEY] as Partial<BiliShotSettings>)
  } catch {
    try {
      const localResult = await chrome.storage.local.get(SETTINGS_STORAGE_KEY)
      return normalizeSettings(
        localResult[SETTINGS_STORAGE_KEY] as Partial<BiliShotSettings>
      )
    } catch {
      return { ...DEFAULT_SETTINGS }
    }
  }
}

export async function saveSettings(
  patch: Partial<BiliShotSettings>
): Promise<BiliShotSettings> {
  const current = await loadSettings()
  const next = normalizeSettings({ ...current, ...patch })
  const area = getStorageArea()
  if (area) {
    try {
      await area.set({ [SETTINGS_STORAGE_KEY]: next })
    } catch {
      if (chrome.storage?.local) {
        await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next })
      }
    }
  }
  return next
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
    if (areaName !== "sync" && areaName !== "local") return
    const change = changes[SETTINGS_STORAGE_KEY]
    if (!change?.newValue) return
    listener(normalizeSettings(change.newValue as Partial<BiliShotSettings>))
  }
  chrome.storage.onChanged.addListener(handler)
  return () => chrome.storage.onChanged.removeListener(handler)
}
