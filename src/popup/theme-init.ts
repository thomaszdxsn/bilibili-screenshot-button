import {
  normalizeSettings,
  SETTINGS_STORAGE_KEY,
  type BiliShotSettings,
  type ThemeMode
} from "../shared/settings"
import {
  applyDocumentTheme,
  readCachedThemeMode,
  writeCachedThemeMode,
  type EffectiveTheme
} from "../shared/theme"

// Pre-first-paint theme bootstrapper for popup.html and permission.html (MV3 CSP compliant).
// P2-C:
// 1. Explicit `?theme=dark|light` locks synchronously before first paint.
// 2. Otherwise reads authoritative `chrome.storage.local` while hiding pre-paint for a bounded window
//    (240ms) so slow extension IPC resolves cleanly without two-stage wrong-theme flash.
// 3. On storage rejection, falls back deterministically to `readCachedThemeMode()` (matching popup.ts!)
//    so bootstrap and main popup script never fight over fallback themes.
(() => {
  const publishState = (mode: ThemeMode, source: "explicit" | "storage" | "cache-fallback" | "timeout") => {
    ;(window as unknown as Record<string, unknown>).__bilishotThemeBootstrap = {
      mode,
      source,
      settled: true
    }
  }
  try {
    const params = new URLSearchParams(window.location.search)
    const paramTheme = params.get("theme")
    const explicit: EffectiveTheme | undefined =
      paramTheme === "dark" || paramTheme === "light" ? paramTheme : undefined

    if (explicit) {
      applyDocumentTheme(explicit, document, explicit)
      publishState(explicit, "explicit")
      return
    }

    const cachedMode = readCachedThemeMode()
    applyDocumentTheme(cachedMode, document)

    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const root = document.documentElement
      root.style.visibility = "hidden"
      let revealed = false
      let timedOut = false
      const reveal = () => {
        if (revealed) return
        revealed = true
        root.style.visibility = ""
      }
      const guardTimer = window.setTimeout(() => {
        timedOut = true
        applyDocumentTheme(cachedMode, document)
        publishState(cachedMode, "timeout")
        reveal()
      }, 240)
      chrome.storage.local
        .get(SETTINGS_STORAGE_KEY)
        .then((res) => {
          const settings = normalizeSettings(
            res?.[SETTINGS_STORAGE_KEY] as Partial<BiliShotSettings> | undefined
          )
          writeCachedThemeMode(settings.themeMode)
          applyDocumentTheme(settings.themeMode, document)
          publishState(settings.themeMode, "storage")
        })
        .catch(() => {
          // Deterministic fallback shared with popup.ts: stay on cachedMode (never fight with "system")
          applyDocumentTheme(cachedMode, document)
          if (!timedOut) {
            publishState(cachedMode, "cache-fallback")
          }
        })
        .finally(() => {
          window.clearTimeout(guardTimer)
          reveal()
        })
    } else {
      publishState(cachedMode, "cache-fallback")
    }
  } catch {
    const fallback = readCachedThemeMode()
    applyDocumentTheme(fallback, document)
    publishState(fallback, "cache-fallback")
  }
})()
