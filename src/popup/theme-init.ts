import {
  readCachedLanguageMode,
  setLanguageMode,
  writeCachedLanguageMode
} from "../shared/i18n"
import {
  ALL_SETTINGS_STORAGE_READ_KEYS,
  DEFAULT_SETTINGS,
  getSettingFieldStorageKey,
  isRelevantSettingsChange,
  linearizeStorageRecordWithEvents,
  normalizeSettings,
  resolveSettingsFromStorageRecord,
  type BiliShotSettings,
  type LanguageMode,
  type RecordedStorageEvent,
  type ThemeMode
} from "../shared/settings"
import {
  applyDocumentTheme,
  readCachedThemeMode,
  writeCachedThemeMode,
  type EffectiveTheme
} from "../shared/theme"

export interface BoundedBootstrapResult {
  settings: BiliShotSettings
  source: "explicit" | "storage" | "cache-fallback" | "timeout"
  lockedThemeMode: ThemeMode
  rawRecord?: Record<string, unknown>
  appliedThroughSeq: number
}

export interface BoundedBootstrapHandle {
  ready: Promise<BoundedBootstrapResult>
  lateRawRecord: Promise<Record<string, unknown> | null>
  onLateRawRecord: ((record: Record<string, unknown>) => void) | null
  claimEarlyEvents: () => {
    events: RecordedStorageEvent[]
    lastSeq: number
  }
  lateSettled: boolean
  userTouchedTheme: boolean
  revealed: boolean
  lockedThemeMode: ThemeMode
  lateSettings: BiliShotSettings | null
  rawRecord: Record<string, unknown> | null
}

/**
 * Extracts the latest explicit per-field `v2_themeMode` write from early events (returns `null` if
 * no `v2_themeMode` change occurred or the latest one was a deletion whose fallback depends on `v1`).
 */
function getLatestExplicitV2ThemeFromEvents(
  events: ReadonlyArray<RecordedStorageEvent>
): ThemeMode | null {
  const v2ThemeKey = getSettingFieldStorageKey("themeMode")
  let resolved: ThemeMode | null = null
  for (const ev of events) {
    if (!Object.prototype.hasOwnProperty.call(ev.changes, v2ThemeKey)) continue
    const nextVal = ev.changes[v2ThemeKey].newValue
    if (nextVal === undefined) {
      resolved = null
    } else {
      resolved = normalizeSettings({ themeMode: nextVal as ThemeMode }).themeMode
    }
  }
  return resolved
}

function getLatestExplicitV2LanguageFromEvents(
  events: ReadonlyArray<RecordedStorageEvent>
): LanguageMode | null {
  const v2LangKey = getSettingFieldStorageKey("languageMode")
  let resolved: LanguageMode | null = null
  for (const ev of events) {
    if (!Object.prototype.hasOwnProperty.call(ev.changes, v2LangKey)) continue
    const nextVal = ev.changes[v2LangKey].newValue
    if (nextVal === undefined) {
      resolved = null
    } else {
      resolved = normalizeSettings({ languageMode: nextVal as LanguageMode }).languageMode
    }
  }
  return resolved
}

// Pre-first-paint Single Bounded Bootstrap for popup.html and permission.html (MV3 CSP compliant).
// P2-R3-3 invariants:
// 1. Both theme-init.js and popup.js consume the EXACT SAME bounded bootstrap promise (240ms max).
// 2. Once this window reveals at timeout/fallback, its visible theme is LOCKED for this session:
//    a late initial `storage.get` (e.g. 420ms) NEVER flips the already-revealed window theme!
//    It only updates `lateSettings` & future `localStorage` cache (if user has not touched theme).
// 3. Even if `chrome.storage.local.get` hangs forever, `ready` resolves at 240ms so popup controls
//    (`aria-checked` & click/change handlers) initialize deterministically and remain fully usable!
(() => {
  const win = window as unknown as {
    __bilishotThemeBootstrap?: { mode: ThemeMode; source: string; settled: boolean }
    __bilishotBootstrap?: BoundedBootstrapHandle
  }

  let resolveReady!: (res: BoundedBootstrapResult) => void
  const ready = new Promise<BoundedBootstrapResult>((resolve) => {
    resolveReady = resolve
  })

  let lateRawRecordResolved = false
  let resolveLateRawRecord!: (record: Record<string, unknown> | null) => void
  const lateRawRecord = new Promise<Record<string, unknown> | null>((resolve) => {
    resolveLateRawRecord = resolve
  })
  const settleLateRawRecord = (record: Record<string, unknown> | null) => {
    if (lateRawRecordResolved) return
    lateRawRecordResolved = true
    resolveLateRawRecord(record)
  }

  const initialReadStartSeq = 0
  let earlyEventSeq = 0
  const earlyEvents: RecordedStorageEvent[] = []
  let earlyClaimed = false
  let earlyListenerAttached = false

  const earlyOnChangedHandler = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ) => {
    if (areaName !== "local" || earlyClaimed) return
    if (!isRelevantSettingsChange(changes)) return
    const seq = ++earlyEventSeq
    earlyEvents.push({ seq, changes })
  }

  const detachEarlyListener = () => {
    if (!earlyListenerAttached) return
    earlyListenerAttached = false
    if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
      chrome.storage.onChanged.removeListener(earlyOnChangedHandler)
    }
  }

  const claimEarlyEvents = () => {
    earlyClaimed = true
    detachEarlyListener()
    const drained = earlyEvents.splice(0)
    return {
      events: drained,
      lastSeq: earlyEventSeq
    }
  }

  const cachedMode = readCachedThemeMode()
  const cachedLang = readCachedLanguageMode()
  setLanguageMode(cachedLang)
  const handle: BoundedBootstrapHandle = {
    ready,
    lateRawRecord,
    onLateRawRecord: null,
    claimEarlyEvents,
    lateSettled: false,
    userTouchedTheme: false,
    revealed: false,
    lockedThemeMode: cachedMode,
    lateSettings: null,
    rawRecord: null
  }
  win.__bilishotBootstrap = handle

  let settled = false
  const settle = (
    settings: BiliShotSettings,
    source: BoundedBootstrapResult["source"],
    lockedMode: ThemeMode,
    rawRecord?: Record<string, unknown>,
    appliedThroughSeq = 0
  ) => {
    if (settled) return
    settled = true
    handle.revealed = true
    handle.lockedThemeMode = lockedMode
    if (rawRecord) {
      handle.rawRecord = rawRecord
    }
    win.__bilishotThemeBootstrap = {
      mode: lockedMode,
      source,
      settled: true
    }
    resolveReady({
      settings,
      source,
      lockedThemeMode: lockedMode,
      rawRecord,
      appliedThroughSeq
    })
  }

  try {
    const params = new URLSearchParams(window.location.search)
    const paramLang = params.get("lang")
    const explicitLang: LanguageMode | undefined =
      paramLang === "zh" || paramLang === "en" || paramLang === "system" ? paramLang : undefined
    if (explicitLang) {
      setLanguageMode(explicitLang)
    }
    const paramTheme = params.get("theme")
    const explicit: EffectiveTheme | undefined =
      paramTheme === "dark" || paramTheme === "light" ? paramTheme : undefined

    if (explicit) {
      applyDocumentTheme(explicit, document, explicit)
      settleLateRawRecord(null)
      settle(
        { ...DEFAULT_SETTINGS, themeMode: explicit, languageMode: explicitLang ?? cachedLang },
        "explicit",
        explicit
      )
      return
    }

    applyDocumentTheme(cachedMode, document)

    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      // P2-R9-1: Attach early native `onChanged` collector BEFORE initiating the initial `get()`
      // so zero events can be lost between initial sampling and `popup.ts` subscribing!
      if (chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener(earlyOnChangedHandler)
        earlyListenerAttached = true
        window.addEventListener("pagehide", detachEarlyListener, { once: true })
      }

      const root = document.documentElement
      root.style.visibility = "hidden"
      const reveal = () => {
        root.style.visibility = ""
      }

      const guardTimer = window.setTimeout(() => {
        if (settled) return
        // P2-R9-1: If an explicit authoritative `v2_themeMode` write already arrived before
        // the 240ms watchdog (e.g. another popup clicked Light at 28ms), honor that live theme
        // immediately on reveal instead of displaying/locking stale cached Dark!
        const earlyExplicitV2Theme = getLatestExplicitV2ThemeFromEvents(earlyEvents)
        const revealMode = earlyExplicitV2Theme ?? cachedMode
        if (earlyExplicitV2Theme) {
          handle.userTouchedTheme = true
          writeCachedThemeMode(earlyExplicitV2Theme)
        }
        const earlyExplicitV2Lang = getLatestExplicitV2LanguageFromEvents(earlyEvents)
        const revealLang = earlyExplicitV2Lang ?? cachedLang
        if (earlyExplicitV2Lang) {
          writeCachedLanguageMode(earlyExplicitV2Lang)
        }
        setLanguageMode(revealLang)
        applyDocumentTheme(revealMode, document)
        reveal()
        settle(
          { ...DEFAULT_SETTINGS, themeMode: revealMode, languageMode: revealLang },
          "timeout",
          revealMode
        )
      }, 240)

      chrome.storage.local
        .get(ALL_SETTINGS_STORAGE_READ_KEYS as string[])
        .then((res) => {
          window.clearTimeout(guardTimer)
          if (!settled) {
            // P2-R9-1: Merge ALL early `onChanged` events (`seq > initialReadStartSeq`) onto `res`
            // BEFORE first paint & cache write so a stale pre-mutation snapshot NEVER paints or
            // overwrites shared `localStorage` with an outdated theme!
            const appliedThroughSeq = earlyEventSeq
            const { latestRecord } = linearizeStorageRecordWithEvents(
              res,
              earlyEvents,
              initialReadStartSeq
            )
            const settings = resolveSettingsFromStorageRecord(latestRecord)
            handle.rawRecord = latestRecord
            writeCachedThemeMode(settings.themeMode)
            writeCachedLanguageMode(settings.languageMode)
            setLanguageMode(settings.languageMode)
            applyDocumentTheme(settings.themeMode, document)
            reveal()
            settle(settings, "storage", settings.themeMode, latestRecord, appliedThroughSeq)
            handle.lateSettled = true
            settleLateRawRecord(latestRecord)
          } else {
            // Window already revealed on timeout -> NEVER flash/flip current window theme on unrelated reads!
            // P2-R8-1 & P2-R9-1: Linearize against any unclaimed early events (e.g. if popup.js
            // never ran) and invoke synchronous linearization hook FIRST so queued `onChanged`
            // events reconcile & update `userTouchedTheme` BEFORE we touch `localStorage`!
            const { latestRecord } = earlyClaimed
              ? { latestRecord: res ?? {} }
              : linearizeStorageRecordWithEvents(res, earlyEvents, initialReadStartSeq)
            const settings = resolveSettingsFromStorageRecord(latestRecord)
            handle.rawRecord = res ?? null
            handle.lateSettings = settings
            if (res && handle.onLateRawRecord) {
              handle.onLateRawRecord(res)
            }
            if (!handle.userTouchedTheme) {
              writeCachedThemeMode(settings.themeMode)
            }
            handle.lateSettled = true
            settleLateRawRecord(res ?? null)
          }
        })
        .catch(() => {
          window.clearTimeout(guardTimer)
          handle.lateSettled = true
          settleLateRawRecord(null)
          if (!settled) {
            setLanguageMode(cachedLang)
            applyDocumentTheme(cachedMode, document)
            reveal()
            settle(
              { ...DEFAULT_SETTINGS, themeMode: cachedMode, languageMode: cachedLang },
              "cache-fallback",
              cachedMode
            )
          }
        })
    } else {
      handle.lateSettled = true
      settleLateRawRecord(null)
      settle(
        { ...DEFAULT_SETTINGS, themeMode: cachedMode, languageMode: cachedLang },
        "cache-fallback",
        cachedMode
      )
    }
  } catch {
    const fallback = readCachedThemeMode()
    const fallbackLang = readCachedLanguageMode()
    setLanguageMode(fallbackLang)
    applyDocumentTheme(fallback, document)
    document.documentElement.style.visibility = ""
    handle.lateSettled = true
    settleLateRawRecord(null)
    settle(
      { ...DEFAULT_SETTINGS, themeMode: fallback, languageMode: fallbackLang },
      "cache-fallback",
      fallback
    )
  }
})()
