import { setLanguageMode, type LanguageMode } from "./i18n"

export type { LanguageMode }
export type DefaultAction = "save" | "copy"
export type ImageFormat = "png" | "jpeg"
export type FilenameTemplate = "{title}_{time}" | "{bvid}_{time}" | "bilibili_{timestamp}"
export type SubtitleRenderStyle = "outline" | "capsule"
export type SubtitleCaptureMode = "follow" | "on" | "off"
export type ClipDockPreference = "external" | "bottom" | "top"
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
  subtitleCaptureMode: SubtitleCaptureMode
  subtitleRenderStyle: SubtitleRenderStyle
  clipDockPreference: ClipDockPreference
  stitchSubtitleHeightPct: number
  stitchBottomOffsetPct: number
  onboardingTipSeen: boolean
  themeMode: ThemeMode
  languageMode: LanguageMode
}

export const DEFAULT_SETTINGS: BiliShotSettings = {
  defaultAction: "save",
  defaultFormat: "png",
  jpegQuality: 90,
  filenameTemplate: "{title}_{time}",
  shortcutsEnabled: true,
  includeExternalSubtitle: true,
  subtitleCaptureMode: "follow",
  subtitleRenderStyle: "outline",
  clipDockPreference: "external",
  stitchSubtitleHeightPct: DEFAULT_STITCH_SUBTITLE_HEIGHT_PCT,
  stitchBottomOffsetPct: DEFAULT_STITCH_BOTTOM_OFFSET_PCT,
  onboardingTipSeen: false,
  themeMode: "system",
  languageMode: "system"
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
  "subtitleCaptureMode",
  "subtitleRenderStyle",
  "clipDockPreference",
  "stitchSubtitleHeightPct",
  "stitchBottomOffsetPct",
  "onboardingTipSeen",
  "themeMode",
  "languageMode"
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

export interface RecordedStorageEvent {
  seq: number
  changes: Record<string, chrome.storage.StorageChange>
}

export function isRelevantSettingsChange(
  changes: Record<string, chrome.storage.StorageChange>
): boolean {
  return (
    SETTINGS_STORAGE_KEY in changes ||
    Object.keys(changes).some((k) => FIELD_KEY_TO_SETTING.has(k))
  )
}

export function applyStorageChangesToRawRecord(
  baseRecord: Record<string, unknown>,
  changes: Record<string, chrome.storage.StorageChange>
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...baseRecord }
  for (const [storageKey, change] of Object.entries(changes)) {
    if (storageKey !== SETTINGS_STORAGE_KEY && !FIELD_KEY_TO_SETTING.has(storageKey)) {
      continue
    }
    if (change.newValue === undefined) {
      delete next[storageKey]
    } else {
      next[storageKey] = change.newValue
    }
  }
  return next
}

/**
 * Reconstructs the exact raw storage state immediately BEFORE `batch` by walking backwards and
 * restoring each touched key's `oldValue`. Valid regardless of which intermediate snapshot
 * `baseRecord` observed!
 */
function rewindRecordWithBatch(
  baseRecord: Record<string, unknown>,
  batch: ReadonlyArray<RecordedStorageEvent>
): Record<string, unknown> {
  const baseline: Record<string, unknown> = { ...baseRecord }
  for (let i = batch.length - 1; i >= 0; i -= 1) {
    for (const [storageKey, change] of Object.entries(batch[i].changes)) {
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

/**
 * P2-R9-1: Linearizes an authoritative `snapshotRecord` (initiated at `readStartSeq`) with all
 * recorded `onChanged` events whose `seq > readStartSeq`, producing both the exact pre-event
 * `baselineRecord` (`S0`) and the up-to-date `latestRecord` (`S_latest`).
 */
export function linearizeStorageRecordWithEvents(
  snapshotRecord: Record<string, unknown> | null | undefined,
  events: ReadonlyArray<RecordedStorageEvent>,
  readStartSeq: number
): { baselineRecord: Record<string, unknown>; latestRecord: Record<string, unknown> } {
  const relevantEvents = events.filter((ev) => ev.seq > readStartSeq)
  const base: Record<string, unknown> =
    snapshotRecord && typeof snapshotRecord === "object" ? { ...snapshotRecord } : {}
  if (relevantEvents.length === 0) {
    return { baselineRecord: base, latestRecord: base }
  }
  const baselineRecord = rewindRecordWithBatch(base, relevantEvents)
  let latestRecord = baselineRecord
  for (const ev of relevantEvents) {
    latestRecord = applyStorageChangesToRawRecord(latestRecord, ev.changes)
  }
  return { baselineRecord, latestRecord }
}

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
  const hasExplicitSubtitleMode =
    input.subtitleCaptureMode === "follow" ||
    input.subtitleCaptureMode === "on" ||
    input.subtitleCaptureMode === "off"
  const hasExplicitLegacySubtitleBool = typeof input.includeExternalSubtitle === "boolean"
  const subtitleCaptureMode: SubtitleCaptureMode = hasExplicitSubtitleMode
    ? (input.subtitleCaptureMode as SubtitleCaptureMode)
    : hasExplicitLegacySubtitleBool
      ? input.includeExternalSubtitle
        ? "on"
        : "off"
      : DEFAULT_SETTINGS.subtitleCaptureMode
  const includeExternalSubtitle =
    hasExplicitLegacySubtitleBool && !hasExplicitSubtitleMode
      ? input.includeExternalSubtitle!
      : subtitleCaptureMode !== "off"
  const subtitleRenderStyle: SubtitleRenderStyle =
    input.subtitleRenderStyle === "capsule" ? "capsule" : "outline"
  const clipDockPreference: ClipDockPreference =
    input.clipDockPreference === "external" ||
    input.clipDockPreference === "bottom" ||
    input.clipDockPreference === "top"
      ? input.clipDockPreference
      : DEFAULT_SETTINGS.clipDockPreference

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

  const languageMode: LanguageMode =
    input.languageMode === "zh" || input.languageMode === "en" || input.languageMode === "system"
      ? input.languageMode
      : DEFAULT_SETTINGS.languageMode

  return {
    defaultAction,
    defaultFormat,
    jpegQuality,
    filenameTemplate,
    shortcutsEnabled,
    includeExternalSubtitle,
    subtitleCaptureMode,
    subtitleRenderStyle,
    clipDockPreference,
    stitchSubtitleHeightPct,
    stitchBottomOffsetPct,
    onboardingTipSeen,
    themeMode,
    languageMode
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

// P2-R6-2, P2-R7-1 & P2-R8-1: Separate layered storage mirrors (v2 per-field overrides > legacy
// aggregate key > defaults) with monotonic `liveEventSeq` linearization so live `onChanged`
// strictly enforces `loadSettings()` precedence, NEVER derives fake cross-layer diffs from an
// unhydrated mirror, and self-heals immediately whenever ANY authoritative snapshot arrives!
let hasHydratedStorageCache = false
let liveEventSeq = 0
let cachedLegacySettings: Partial<BiliShotSettings> = {}
const cachedV2Overrides = new Map<keyof BiliShotSettings, unknown>()

export function isSettingsStorageCacheHydrated(): boolean {
  return hasHydratedStorageCache
}

function computeEffectiveSettings(): BiliShotSettings {
  const merged: Partial<BiliShotSettings> = { ...cachedLegacySettings }
  for (const [k, v] of cachedV2Overrides.entries()) {
    ;(merged as Record<string, unknown>)[k] = v
  }
  return normalizeSettings(merged)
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
  const effective = computeEffectiveSettings()
  setLanguageMode(effective.languageMode)
  return effective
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
 * P2-R8-1 & P2-R9-1: Linearizes an authoritative `chrome.storage.local.get` snapshot (`record`)
 * with any queued unhydrated `chrome.storage.onChanged` events.
 * - If this context is already hydrated, this redundant late snapshot is a strict no-op (never
 *   reverts newer confirmed state and never triggers a second UI jump).
 * - If unhydrated with NO queued events, silently seeds the layered mirror baseline without firing
 *   subscribers or unlocking a timeout-locked window theme.
 * - If unhydrated WITH queued events, rewinds `record` across the ordered event log via each
 *   touched key's `oldValue` to reconstruct the exact pre-event baseline `S0` (valid whether
 *   `record` was sampled before or after any queued mutation!), hydrates to `S0`, and replays all
 *   queued events in arrival order so subscribers receive ONLY true cross-layer deltas!
 */
export function reconcileSettingsStorageSnapshot(
  record: Record<string, unknown> | null | undefined
): boolean {
  if (hasHydratedStorageCache || !record || typeof record !== "object") {
    return false
  }
  const batch = pendingUnhydratedEvents.splice(0)
  isHydratingFromOnChanged = false
  if (batch.length === 0) {
    applyRawRecordToCache(record, true)
    return true
  }
  const baseline = rewindRecordWithBatch(record, batch)
  applyRawRecordToCache(baseline, true)
  for (const ev of batch) {
    applyChangesAndNotifySubscribers(ev.changes)
  }
  return true
}

/**
 * P2-R9-1: Zero-gap handoff for the hydrated bootstrap path (`boot.rawRecord` already merged all
 * early events through `appliedThroughSeq`). Advances the monotonic `liveEventSeq` and replays
 * strictly any post-settle gap events with `ev.seq > appliedThroughSeq`.
 */
export function adoptBootstrapEventsAfterHydration(
  rawRecord: Record<string, unknown>,
  earlyEvents: ReadonlyArray<RecordedStorageEvent>,
  lastEarlySeq: number,
  appliedThroughSeq: number
): void {
  liveEventSeq = Math.max(liveEventSeq, lastEarlySeq)
  hydrateSettingsStorageCache(rawRecord)
  const postSettleEvents = earlyEvents.filter((ev) => ev.seq > appliedThroughSeq)
  for (const ev of postSettleEvents) {
    applyChangesAndNotifySubscribers(ev.changes)
  }
}

/**
 * P2-R9-1: Zero-gap handoff for the unhydrated bootstrap path (timeout / cache-fallback).
 * Advances `liveEventSeq`, prepends all early events collected since before `theme-init.ts`'s
 * initial `get()` in arrival order, and triggers a non-discarding supplemental hydration read.
 */
export function adoptEarlyUnhydratedEvents(
  earlyEvents: ReadonlyArray<RecordedStorageEvent>,
  lastEarlySeq: number
): void {
  liveEventSeq = Math.max(liveEventSeq, lastEarlySeq)
  if (hasHydratedStorageCache || earlyEvents.length === 0) return
  pendingUnhydratedEvents.unshift(...earlyEvents)
  flushUnhydratedEvents()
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
  const readStartSeq = liveEventSeq
  try {
    const result = await withOptionalTimeout(
      area.get(ALL_SETTINGS_STORAGE_READ_KEYS as string[]),
      timeoutMs,
      "Storage read timed out"
    )
    let resolved: BiliShotSettings
    if (!hasHydratedStorageCache) {
      reconcileSettingsStorageSnapshot(result ?? {})
      resolved = computeEffectiveSettings()
    } else if (liveEventSeq === readStartSeq) {
      resolved = hydrateSettingsStorageCache(result)
    } else {
      resolved = computeEffectiveSettings()
    }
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
    if (!hasHydratedStorageCache) {
      reconcileSettingsStorageSnapshot(rawResult ?? {})
    }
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
let pendingUnhydratedEvents: RecordedStorageEvent[] = []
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
  setLanguageMode(nextEffective.languageMode)
  const changedKeys = ALL_SETTING_KEYS.filter((k) => prevEffective[k] !== nextEffective[k])
  if (changedKeys.length === 0) return

  for (const fn of [...settingsSubscribers]) {
    fn(nextEffective, changedKeys)
  }
}

function flushUnhydratedEvents(): void {
  if (hasHydratedStorageCache || isHydratingFromOnChanged || pendingUnhydratedEvents.length === 0) {
    return
  }
  const area = getLocalStorageArea()
  if (!area) return

  isHydratingFromOnChanged = true

  // P2-R8-1: NEVER discard a slow supplemental read behind a 240ms watchdog and NEVER fabricate
  // cross-layer diffs from an unhydrated default mirror! Keep pending events ordered in memory
  // until ANY authoritative snapshot (either this read OR `theme-init.ts`'s initial read) resolves,
  // then linearize & self-heal in one atomic pass.
  void area
    .get(ALL_SETTINGS_STORAGE_READ_KEYS as string[])
    .then((latestRecord) => {
      isHydratingFromOnChanged = false
      reconcileSettingsStorageSnapshot(latestRecord ?? {})
    })
    .catch(() => {
      // Leave `pendingUnhydratedEvents` intact so `theme-init.ts`'s late initial read (or a future
      // event's supplemental read) can still linearize and self-heal cleanly.
      isHydratingFromOnChanged = false
    })
}

const sharedOnChangedHandler = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
): void => {
  if (areaName !== "local") return
  if (!isRelevantSettingsChange(changes)) return

  const seq = ++liveEventSeq

  // P2-R7-1, P2-R8-1 & P2-R9-1: Before the layered mirror is hydrated, queue ALL relevant events
  // (legacy v1 or per-field v2 write/deletion) in strict arrival order and wait for an
  // authoritative snapshot before computing cross-layer diffs — never guessing defaults and never
  // losing pending deltas!
  if (!hasHydratedStorageCache) {
    pendingUnhydratedEvents.push({ seq, changes })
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
