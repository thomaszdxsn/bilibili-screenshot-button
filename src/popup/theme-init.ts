import { normalizeSettings, SETTINGS_STORAGE_KEY, type BiliShotSettings } from "../shared/settings"
import {
  applyDocumentTheme,
  readCachedThemeMode,
  writeCachedThemeMode,
  type EffectiveTheme
} from "../shared/theme"

// Pre-first-paint theme bootstrapper for popup.html and permission.html (MV3 CSP compliant).
// P2-5: Eliminates both white-flash FOUC AND stale extension-origin localStorage after switching
// theme inside Bilibili's content-script settings modal!
(() => {
  try {
    const params = new URLSearchParams(window.location.search)
    const paramTheme = params.get("theme")
    const explicit: EffectiveTheme | undefined =
      paramTheme === "dark" || paramTheme === "light" ? paramTheme : undefined

    if (explicit) {
      applyDocumentTheme(explicit, document, explicit)
      return
    }

    const cachedMode = readCachedThemeMode()
    applyDocumentTheme(cachedMode, document)

    // In real extension pages, hold visibility for ~1-2ms while reading authoritative chrome.storage.local
    // so a stale localStorage value (e.g. after switching theme in player) never paints a wrong-theme frame!
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const root = document.documentElement
      root.style.visibility = "hidden"
      let revealed = false
      const reveal = () => {
        if (revealed) return
        revealed = true
        root.style.visibility = ""
      }
      const guardTimer = window.setTimeout(reveal, 60)
      chrome.storage.local
        .get(SETTINGS_STORAGE_KEY)
        .then((res) => {
          const settings = normalizeSettings(
            res?.[SETTINGS_STORAGE_KEY] as Partial<BiliShotSettings> | undefined
          )
          writeCachedThemeMode(settings.themeMode)
          applyDocumentTheme(settings.themeMode, document)
        })
        .catch(() => {})
        .finally(() => {
          window.clearTimeout(guardTimer)
          reveal()
        })
    }
  } catch {
    applyDocumentTheme("system", document)
  }
})()
