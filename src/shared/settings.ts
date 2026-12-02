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
export const SETTING_FIELD_KEY_PREFIX = "bilishot_setting_v2_"

export const ALL_SETTING_KEYS: ReadonlyArray<keyof BiliShotSettings> = [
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

export function getSettingFieldStorageKey(key: keyof BiliShotSettings): string {
  return `${SETTING_FIELD_KEY_PREFIX}${key}`
}

export const ALL_SETTINGS_STORAGE_READ_KEYS: readonly string[] = [
  SETTINGS_STORAGE_KEY,
  ...ALL_SETTING_KEYS.map(getSettingFieldStorageKey)
]

const FIELD_KEY_TO_SETTING = new Map<string, keyof BiliShotSettings>(
  ALL_SETTING_KEYS.map((k) => [getSettingFieldStorageKey(k), k])
)

/**
 * Resolves settings from raw chrome.storage.local record:
 * - Each per-field key (`bilishot_setting_v2_<field>`) takes precedence over legacy aggregate key
 *   (`bilishot_settings_v1`), ensuring backward compatibility while isolating concurrent field writes.
 */
export function resolveSettingsFromStorageRecord(
  record: Record<string, unknown> | null | undefined
): BiliShotSettings {
  const legacyRaw = record?.[SETTINGS_STORAGE_KEY]
  const merged: Partial<BiliShotSettings> =
    legacyRaw && typeof legacyRaw === "object"
      ? { ...(legacyRaw as Partial<BiliShotSettings>) }
      : {}
  if (record && typeof record === "object") {
    for (const key of ALL_SETTING_KEYS) {
      const storageKey = getSettingFieldStorageKey(key)
      if (Object.prototype.hasOwnProperty.call(record, storageKey) && record[storageKey] !== undefined) {
        ;(merged as Record<string, unknown>)[key] = record[storageKey]
      }
    }
  }
  return normalizeSettings(merged)
}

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

// Last authoritative snapshot observed in this JS context (used to merge single-field onChanged diffs synchronously).
let lastObservedAuthoritativeSettings: BiliShotSettings | null = null

// P1-R5-1: Per-field serialized write queues!
// - Different fields never block or overwrite each other (physically isolated chrome.storage.local keys).
// - Same-field writes chain onto the TRUE underlying storage operation (NOT a prematurely timed-out UI race)
//   so a late timed-out write can NEVER invert a newer edit to the same field!
const fieldWriteQueues = new Map<keyof BiliShotSettings, Promise<unknown>>()

function enqueueFieldsWrite<T>(
  keys: ReadonlyArray<keyof BiliShotSettings>,
  task: () => Promise<T>
): Promise<T> {
  const deps = keys.map((k) => fieldWriteQueues.get(k) ?? Promise.resolve())
  const run = Promise.all(deps).then(task, task)
  const settled = run.then(
    () => undefined,
    () => undefined
  )
  for (const k of keys) {
    fieldWriteQueues.set(k, settled)
  }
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
      area.get(ALL_SETTINGS_STORAGE_READ_KEYS as string[]),
      timeoutMs,
      "Storage read timed out"
    )
    const resolved = resolveSettingsFromStorageRecord(result)
    lastObservedAuthoritativeSettings = resolved
    return {
      settings: resolved,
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
 * P1-R5-1 & P1-R4-1: Strict per-field isolated persistence.
 * - Writes ONLY the independent per-field key(s) in `patch` (`bilishot_setting_v2_<field>`),
 *   making cross-window & late-write clobbering of unrelated preferences physically impossible!
 * - Before writing, verifies storage reachability with a bounded authoritative read; if `get()`
 *   rejects or hangs, aborts with 0 bytes written so failed fallback UI never mutates storage.
 * - Per-field queue locks wait for the real underlying `set()` completion (never released early
 *   by a UI timeout), preventing same-field late writes from inverting newer user intent.
 */
export async function saveSettingsStrict(
  patch: Partial<BiliShotSettings>,
  options?: { readTimeoutMs?: number; writeTimeoutMs?: number }
): Promise<BiliShotSettings> {
  const keys = (Object.keys(patch) as Array<keyof BiliShotSettings>).filter(
    (k) => patch[k] !== undefined && ALL_SETTING_KEYS.includes(k)
  )
  if (keys.length === 0) {
    return loadSettings()
  }

  // Enqueue the true underlying storage operation per field; UI writeTimeoutMs only bounds caller wait,
  // NEVER releases the per-field lock early!
  const underlyingOp = enqueueFieldsWrite(keys, async () => {
    const area = getLocalStorageArea()
    if (!area) {
      throw new Error("Storage unavailable")
    }
    const rawResult = await withOptionalTimeout(
      area.get(ALL_SETTINGS_STORAGE_READ_KEYS as string[]),
      options?.readTimeoutMs,
      "Storage read unavailable"
    )
    const current = resolveSettingsFromStorageRecord(rawResult)
    const next = normalizeSettings({ ...current, ...patch })
    const payload: Record<string, unknown> = {}
    for (const k of keys) {
      payload[getSettingFieldStorageKey(k)] = next[k]
    }
    await area.set(payload)
    lastObservedAuthoritativeSettings = next
    return next
  })

  // Prevent unhandled rejection when caller times out before underlyingOp settles
  underlyingOp.catch(() => undefined)

  return withOptionalTimeout(
    underlyingOp,
    options?.writeTimeoutMs,
    "Storage write timed out"
  )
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

    const changedSet = new Set<keyof BiliShotSettings>()
    const merged: Partial<BiliShotSettings> = {
      ...(lastObservedAuthoritativeSettings ?? DEFAULT_SETTINGS)
    }

    // 1. Legacy aggregate key changes (if an external tool/test writes bilishot_settings_v1 directly)
    const legacyChange = changes[SETTINGS_STORAGE_KEY]
    if (legacyChange?.newValue && typeof legacyChange.newValue === "object") {
      const nextLegacy = normalizeSettings(legacyChange.newValue as Partial<BiliShotSettings>)
      const prevLegacy =
        legacyChange.oldValue && typeof legacyChange.oldValue === "object"
          ? normalizeSettings(legacyChange.oldValue as Partial<BiliShotSettings>)
          : null
      for (const k of ALL_SETTING_KEYS) {
        if (!prevLegacy || prevLegacy[k] !== nextLegacy[k]) {
          changedSet.add(k)
          ;(merged as Record<string, unknown>)[k] = nextLegacy[k]
        }
      }
    }

    // 2. Per-field v2 key changes (always authoritative & isolated!)
    for (const [storageKey, change] of Object.entries(changes)) {
      const field = FIELD_KEY_TO_SETTING.get(storageKey)
      if (!field) continue
      if (change.newValue === undefined) continue
      const normalizedField = normalizeSettings({ [field]: change.newValue })[field]
      const hadOld = change.oldValue !== undefined
      const normalizedOld = hadOld
        ? normalizeSettings({ [field]: change.oldValue })[field]
        : undefined
      if (!hadOld || normalizedOld !== normalizedField) {
        changedSet.add(field)
      }
      ;(merged as Record<string, unknown>)[field] = normalizedField
    }

    if (changedSet.size === 0) return

    const next = normalizeSettings(merged)
    lastObservedAuthoritativeSettings = next
    listener(next, Array.from(changedSet))
  }
  chrome.storage.onChanged.addListener(handler)
  return () => chrome.storage.onChanged.removeListener(handler)
}
