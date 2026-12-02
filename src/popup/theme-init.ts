import {
  ALL_SETTINGS_STORAGE_READ_KEYS,
  DEFAULT_SETTINGS,
  resolveSettingsFromStorageRecord,
  type BiliShotSettings,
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
}

export interface BoundedBootstrapHandle {
  ready: Promise<BoundedBootstrapResult>
  lateRawRecord: Promise<Record<string, unknown> | null>
  onLateRawRecord: ((record: Record<string, unknown>) => void) | null
  lateSettled: boolean
  userTouchedTheme: boolean
  revealed: boolean
  lockedThemeMode: ThemeMode
  lateSettings: BiliShotSettings | null
  rawRecord: Record<string, unknown> | null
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

  const cachedMode = readCachedThemeMode()
  const handle: BoundedBootstrapHandle = {
    ready,
    lateRawRecord,
    onLateRawRecord: null,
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
    rawRecord?: Record<string, unknown>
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
    resolveReady({ settings, source, lockedThemeMode: lockedMode, rawRecord })
  }

  try {
    const params = new URLSearchParams(window.location.search)
    const paramTheme = params.get("theme")
    const explicit: EffectiveTheme | undefined =
      paramTheme === "dark" || paramTheme === "light" ? paramTheme : undefined

    if (explicit) {
      applyDocumentTheme(explicit, document, explicit)
      settleLateRawRecord(null)
      settle({ ...DEFAULT_SETTINGS, themeMode: explicit }, "explicit", explicit)
      return
    }

    applyDocumentTheme(cachedMode, document)

    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const root = document.documentElement
      root.style.visibility = "hidden"
      const reveal = () => {
        root.style.visibility = ""
      }

      const guardTimer = window.setTimeout(() => {
        if (settled) return
        applyDocumentTheme(cachedMode, document)
        reveal()
        settle({ ...DEFAULT_SETTINGS, themeMode: cachedMode }, "timeout", cachedMode)
      }, 240)

      chrome.storage.local
        .get(ALL_SETTINGS_STORAGE_READ_KEYS as string[])
        .then((res) => {
          window.clearTimeout(guardTimer)
          const settings = resolveSettingsFromStorageRecord(res)
          handle.rawRecord = res ?? null
          if (!settled) {
            // Arrived within bounded window -> apply authoritative theme BEFORE revealing!
            writeCachedThemeMode(settings.themeMode)
            applyDocumentTheme(settings.themeMode, document)
            reveal()
            settle(settings, "storage", settings.themeMode, res)
            handle.lateSettled = true
            settleLateRawRecord(res ?? null)
          } else {
            // Window already revealed on timeout -> NEVER flash/flip current window theme on unrelated reads!
            // P2-R8-1: Invoke synchronous linearization hook FIRST so any queued live `onChanged`
            // events (e.g. `remove(v2_themeMode)`) reconcile & update `userTouchedTheme` BEFORE we
            // touch `localStorage`, preventing stale pre-mutation snapshots from overwriting cache!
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
            applyDocumentTheme(cachedMode, document)
            reveal()
            settle({ ...DEFAULT_SETTINGS, themeMode: cachedMode }, "cache-fallback", cachedMode)
          }
        })
    } else {
      handle.lateSettled = true
      settleLateRawRecord(null)
      settle({ ...DEFAULT_SETTINGS, themeMode: cachedMode }, "cache-fallback", cachedMode)
    }
  } catch {
    const fallback = readCachedThemeMode()
    applyDocumentTheme(fallback, document)
    document.documentElement.style.visibility = ""
    handle.lateSettled = true
    settleLateRawRecord(null)
    settle({ ...DEFAULT_SETTINGS, themeMode: fallback }, "cache-fallback", fallback)
  }
})()
