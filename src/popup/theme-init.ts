import {
  applyDocumentTheme,
  readCachedThemeMode,
  type EffectiveTheme
} from "../shared/theme"

// Synchronous pre-first-paint theme bootstrapper for popup.html and permission.html.
// Eliminates white-flash FOUC while staying 100% MV3 CSP compliant (external script, no inline JS).
(() => {
  try {
    const params = new URLSearchParams(window.location.search)
    const paramTheme = params.get("theme")
    const explicit: EffectiveTheme | undefined =
      paramTheme === "dark" || paramTheme === "light" ? paramTheme : undefined
    const cachedMode = readCachedThemeMode()
    applyDocumentTheme(cachedMode, document, explicit)
  } catch {
    applyDocumentTheme("system", document)
  }
})()
