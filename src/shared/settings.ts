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

const ALL_SETTING_KEYS: ReadonlyArray<keyof BiliShotSettings> = [
  "defaultAction",
  "defaultFormat",
  "jpegQuality",
  "filenameTemplate",
  "shortcutsEnabled",
  "includeExternalSubtitle",
  "subtitleRenderStyle",
  "stitchSubtitleHeightPct",
  "stitchBottomOffsetPct",
  "onboardingTipSeen",
  "themeMode"
]

// P1-R4-1: Module-level write queue serializes Read-Modify-Write operations so rapid consecutive
// edits to different settings never race or overwrite each other with a stale base.
let settingsWriteQueue: Promise<unknown> = Promise.resolve()

function enqueueSettingsWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = settingsWriteQueue.then(task, task)
  settingsWriteQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

async function withOptionalTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  timeoutMessage: string
): Promise<T> {
  if (typeof timeoutMs !== "number" || timeoutMs <= 0) {
    return promise
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(timeoutMessage))
    }, timeoutMs)
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export async function loadSettingsWithStatus(timeoutMs?: number): Promise<{
  settings: BiliShotSettings
  fromStorage: boolean
  timedOut?: boolean
}> {
  const area = getLocalStorageArea()
  if (!area) return { settings: { ...DEFAULT_SETTINGS }, fromStorage: false }
  try {
    const result = await withOptionalTimeout(
      area.get(SETTINGS_STORAGE_KEY),
      timeoutMs,
      "Storage read timed out"
    )
    return {
      settings: normalizeSettings(result[SETTINGS_STORAGE_KEY] as Partial<BiliShotSettings>),
      fromStorage: true,
      timedOut: false
    }
  } catch (err) {
    const timedOut = err instanceof Error && err.message === "Storage read timed out"
    return { settings: { ...DEFAULT_SETTINGS }, fromStorage: false, timedOut }
  }
}

export async function loadSettings(): Promise<BiliShotSettings> {
  const { settings } = await loadSettingsWithStatus()
  return settings
}

/**
 * P1-R4-1: Strict serialized Read-Modify-Write persistence.
 * - NEVER accepts a UI display fallback as write base (display fallback != write authorization).
 * - Before writing, performs an authoritative bounded `get(SETTINGS_STORAGE_KEY)`.
 * - If `get()` rejects or times out, aborts immediately (0 bytes written to chrome.storage.local)
 *   so existing unrelated preferences can NEVER be overwritten with defaults!
 * - Only initializes from `DEFAULT_SETTINGS + patch` when `get()` explicitly succeeds and returns
 *   no stored record (fresh install).
 */
export async function saveSettingsStrict(
  patch: Partial<BiliShotSettings>,
  options?: { readTimeoutMs?: number; writeTimeoutMs?: number }
): Promise<BiliShotSettings> {
  return enqueueSettingsWrite(async () => {
    const area = getLocalStorageArea()
    if (!area) {
      throw new Error("Storage unavailable")
    }
    const rawResult = await withOptionalTimeout(
      area.get(SETTINGS_STORAGE_KEY),
      options?.readTimeoutMs,
      "Storage read unavailable"
    )
    const rawStored = rawResult?.[SETTINGS_STORAGE_KEY] as Partial<BiliShotSettings> | undefined
    const base =
      rawStored && typeof rawStored === "object"
        ? normalizeSettings(rawStored)
        : { ...DEFAULT_SETTINGS }
    const next = normalizeSettings({ ...base, ...patch })
    await withOptionalTimeout(
      area.set({ [SETTINGS_STORAGE_KEY]: next }),
      options?.writeTimeoutMs,
      "Storage write timed out"
    )
    return next
  })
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
  listener: (
    settings: BiliShotSettings,
    changedKeys: Array<keyof BiliShotSettings>
  ) => void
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
    const next = normalizeSettings(change.newValue as Partial<BiliShotSettings>)
    let changedKeys: Array<keyof BiliShotSettings>
    if (change.oldValue && typeof change.oldValue === "object") {
      const prev = normalizeSettings(change.oldValue as Partial<BiliShotSettings>)
      changedKeys = ALL_SETTING_KEYS.filter((k) => prev[k] !== next[k])
    } else {
      changedKeys = [...ALL_SETTING_KEYS]
    }
    listener(next, changedKeys)
  }
  chrome.storage.onChanged.addListener(handler)
  return () => chrome.storage.onChanged.removeListener(handler)
}
