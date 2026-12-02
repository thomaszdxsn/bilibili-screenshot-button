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

// P2-R6-2 & P2-R7-1: Separate layered storage mirrors (v2 per-field overrides > legacy aggregate key > defaults)
// so live `chrome.storage.onChanged` strictly enforces the exact same precedence as `loadSettings()`,
// handles v2 deletions cleanly, hydrates safely after cold-start timeouts, and never lets a stale snapshot
// clobber fresher fields or invent phantom diffs!
let hasHydratedStorageCache = false
let liveStorageEventSeen = false
let cachedLegacySettings: Partial<BiliShotSettings> = {}
const cachedV2Overrides = new Map<keyof BiliShotSettings, unknown>()

function computeEffectiveSettings(): BiliShotSettings {
  const merged: Partial<BiliShotSettings> = { ...cachedLegacySettings }
  for (const [k, v] of cachedV2Overrides.entries()) {
    ;(merged as Record<string, unknown>)[k] = v
  }
  return normalizeSettings(merged)
}

function snapshotCacheAsRawRecord(): Record<string, unknown> {
  const record: Record<string, unknown> = {}
  if (Object.keys(cachedLegacySettings).length > 0) {
    record[SETTINGS_STORAGE_KEY] = { ...cachedLegacySettings }
  }
  for (const [k, v] of cachedV2Overrides.entries()) {
    record[getSettingFieldStorageKey(k)] = v
  }
  return record
}

function applyRawRecordToCache(
  record: Record<string, unknown> | null | undefined,
  markHydrated: boolean
): BiliShotSettings {
  const legacyRaw = record?.[SETTINGS_STORAGE_KEY]
  cachedLegacySettings =
    legacyRaw && typeof legacyRaw === "object"
      ? { ...(legacyRaw as Partial<BiliShotSettings>) }
      : {}
  cachedV2Overrides.clear()
  if (record && typeof record === "object") {
    for (const key of ALL_SETTING_KEYS) {
      const storageKey = getSettingFieldStorageKey(key)
      if (
        Object.prototype.hasOwnProperty.call(record, storageKey) &&
        record[storageKey] !== undefined
      ) {
        const normalizedVal = normalizeSettings({ [key]: record[storageKey] })[key]
        cachedV2Overrides.set(key, normalizedVal)
      }
    }
  }
  if (markHydrated) {
    hasHydratedStorageCache = true
  }
  return computeEffectiveSettings()
}

/**
 * Hydrates this JS context's layered settings cache from a raw `chrome.storage.local.get` record
 * (shared by `loadSettingsWithStatus` and `popup.ts` consuming `theme-init.ts` bootstrap record).
 */
export function hydrateSettingsStorageCache(
  record: Record<string, unknown> | null | undefined
): BiliShotSettings {
  return applyRawRecordToCache(record, true)
}

/**
 * P2-R7-1: Silently seeds the layered settings cache from a late initial storage read
 * (e.g. `theme-init.ts`'s read settling after the 240ms reveal timeout) ONLY when this context
 * has not yet hydrated and has not observed any live `chrome.storage.onChanged` event.
 * Never triggers subscribers and never overwrites fresher live state.
 */
export function seedSettingsStorageCacheIfUnhydrated(
  record: Record<string, unknown> | null | undefined
): boolean {
  if (hasHydratedStorageCache || liveStorageEventSeen || !record || typeof record !== "object") {
    return false
  }
  applyRawRecordToCache(record, true)
  return true
}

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
    const resolved = hydrateSettingsStorageCache(result)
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
 * P1-R5-1, P1-R4-1 & P2-R6-1: Strict per-field isolated persistence.
 * - Writes ONLY the independent per-field key(s) in `patch` (`bilishot_setting_v2_<field>`).
 * - Before writing, verifies storage reachability with a bounded authoritative read; if `get()`
 *   rejects or hangs, aborts with 0 bytes written so failed fallback UI never mutates storage.
 * - After `area.set(payload)` succeeds, updates ONLY the written `keys` in `cachedV2Overrides`
 *   (NEVER overwrites other cached fields with the pre-write read snapshot!), so slow writes
 *   never revert faster concurrent commits in memory or UI.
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
    const normalizedPatch = normalizeSettings({ ...current, ...patch })
    const payload: Record<string, unknown> = {}
    for (const k of keys) {
      payload[getSettingFieldStorageKey(k)] = normalizedPatch[k]
    }
    await area.set(payload)
    // P2-R6-1: Do NOT overwrite other keys in local cache with the pre-write read snapshot,
    // and let `chrome.storage.onChanged` remain the single live broadcaster for all subscribers.
    const result = computeEffectiveSettings()
    for (const k of keys) {
      ;(result as unknown as Record<string, unknown>)[k] = normalizedPatch[k]
    }
    return result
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

type SettingsListener = (
  settings: BiliShotSettings,
  changedKeys: Array<keyof BiliShotSettings>
) => void

const settingsSubscribers = new Set<SettingsListener>()
let attachedStorageOnChanged: chrome.storage.StorageChangedEvent | null = null
let pendingUnhydratedEvents: Array<Record<string, chrome.storage.StorageChange>> = []
let isHydratingFromOnChanged = false

function applyChangesAndNotifySubscribers(
  changes: Record<string, chrome.storage.StorageChange>
): void {
  const prevEffective = computeEffectiveSettings()
  let touchedRelevantKey = false

  // 1. Update legacy aggregate mirror (v2 keys still win during computeEffectiveSettings!)
  const legacyChange = changes[SETTINGS_STORAGE_KEY]
  if (legacyChange) {
    touchedRelevantKey = true
    if (legacyChange.newValue && typeof legacyChange.newValue === "object") {
      cachedLegacySettings = { ...(legacyChange.newValue as Partial<BiliShotSettings>) }
    } else {
      cachedLegacySettings = {}
    }
  }

  // 2. Update per-field v2 override mirror (supports both writes AND deletions!)
  for (const [storageKey, change] of Object.entries(changes)) {
    const field = FIELD_KEY_TO_SETTING.get(storageKey)
    if (!field) continue
    touchedRelevantKey = true
    if (change.newValue === undefined) {
      // v2 key removed -> gracefully fall back to legacy aggregate key or DEFAULT_SETTINGS
      cachedV2Overrides.delete(field)
    } else {
      const normalizedVal = normalizeSettings({ [field]: change.newValue })[field]
      cachedV2Overrides.set(field, normalizedVal)
    }
  }

  if (!touchedRelevantKey) return

  const nextEffective = computeEffectiveSettings()
  const changedKeys = ALL_SETTING_KEYS.filter((k) => prevEffective[k] !== nextEffective[k])
  if (changedKeys.length === 0) return

  for (const fn of [...settingsSubscribers]) {
    fn(nextEffective, changedKeys)
  }
}

/**
 * Reconstructs the exact raw storage state immediately BEFORE a batch of `onChanged` events
 * by walking the batch backwards and restoring each touched key's `oldValue`.
 * Works identically regardless of which intermediate snapshot `area.get()` observed!
 */
function rewindRecordWithBatch(
  baseRecord: Record<string, unknown>,
  batch: ReadonlyArray<Record<string, chrome.storage.StorageChange>>
): Record<string, unknown> {
  const baseline: Record<string, unknown> = { ...baseRecord }
  for (let i = batch.length - 1; i >= 0; i -= 1) {
    for (const [storageKey, change] of Object.entries(batch[i])) {
      if (storageKey !== SETTINGS_STORAGE_KEY && !FIELD_KEY_TO_SETTING.has(storageKey)) {
        continue
      }
      if (change.oldValue === undefined) {
        delete baseline[storageKey]
      } else {
        baseline[storageKey] = change.oldValue
      }
    }
  }
  return baseline
}

function flushUnhydratedEvents(): void {
  if (isHydratingFromOnChanged || pendingUnhydratedEvents.length === 0) return
  isHydratingFromOnChanged = true

  const area = getLocalStorageArea()
  const readPromise = area
    ? withOptionalTimeout(
        area.get(ALL_SETTINGS_STORAGE_READ_KEYS as string[]),
        240,
        "Storage read timed out"
      )
    : Promise.reject(new Error("Storage unavailable"))

  void readPromise
    .then((latestRecord) => {
      const batch = pendingUnhydratedEvents.splice(0)
      const baseline = rewindRecordWithBatch(latestRecord ?? {}, batch)
      applyRawRecordToCache(baseline, true)
      for (const eventChanges of batch) {
        applyChangesAndNotifySubscribers(eventChanges)
      }
    })
    .catch(() => {
      // Even if `area.get()` fails/hangs, rewind `oldValue` before replaying `newValue`
      // so untouched keys stay identical before/after and NEVER produce phantom `changedKeys`.
      const batch = pendingUnhydratedEvents.splice(0)
      const baseline = rewindRecordWithBatch(snapshotCacheAsRawRecord(), batch)
      applyRawRecordToCache(baseline, false)
      for (const eventChanges of batch) {
        applyChangesAndNotifySubscribers(eventChanges)
      }
    })
    .finally(() => {
      isHydratingFromOnChanged = false
      if (pendingUnhydratedEvents.length > 0) {
        if (hasHydratedStorageCache) {
          const rest = pendingUnhydratedEvents.splice(0)
          for (const eventChanges of rest) {
            applyChangesAndNotifySubscribers(eventChanges)
          }
        } else {
          flushUnhydratedEvents()
        }
      }
    })
}

const sharedOnChangedHandler = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
): void => {
  if (areaName !== "local") return
  const hasRelevant =
    SETTINGS_STORAGE_KEY in changes ||
    Object.keys(changes).some((k) => FIELD_KEY_TO_SETTING.has(k))
  if (!hasRelevant) return

  liveStorageEventSeen = true

  // P2-R7-1: For ANY relevant change (legacy v1 OR per-field v2 write/deletion) arriving before
  // the layered mirror is hydrated, queue & serialize a bounded read -> backward-rewind ->
  // forward-replay so `changedKeys` reflects ONLY true deltas and never invents phantom diffs or
  // drops live v2-deletion fallbacks!
  if (!hasHydratedStorageCache || isHydratingFromOnChanged) {
    pendingUnhydratedEvents.push(changes)
    flushUnhydratedEvents()
    return
  }

  applyChangesAndNotifySubscribers(changes)
}

export function subscribeSettings(listener: SettingsListener): () => void {
  if (typeof chrome === "undefined" || !chrome.storage?.onChanged) {
    return () => {}
  }

  settingsSubscribers.add(listener)
  if (!attachedStorageOnChanged) {
    attachedStorageOnChanged = chrome.storage.onChanged
    attachedStorageOnChanged.addListener(sharedOnChangedHandler)
  }

  return () => {
    settingsSubscribers.delete(listener)
    if (settingsSubscribers.size === 0 && attachedStorageOnChanged) {
      attachedStorageOnChanged.removeListener(sharedOnChangedHandler)
      attachedStorageOnChanged = null
      pendingUnhydratedEvents = []
      isHydratingFromOnChanged = false
    }
  }
}
