import type { ThemeMode } from "./settings"

export type EffectiveTheme = "dark" | "light"

export const THEME_CACHE_KEY = "bilishot_theme_mode_v1"

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === "system" || value === "light" || value === "dark"
}

export function readCachedThemeMode(): ThemeMode {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const raw = window.localStorage.getItem(THEME_CACHE_KEY)
      if (isThemeMode(raw)) return raw
    }
  } catch {
    // ignore private / restricted storage
  }
  return "system"
}

export function writeCachedThemeMode(mode: ThemeMode): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(THEME_CACHE_KEY, mode)
    }
  } catch {
    // ignore private / restricted storage
  }
}

export function prefersSystemDark(): boolean {
  try {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches
    }
  } catch {
    // ignore
  }
  return false
}

function parseRgbLuminance(bg: string): number | null {
  const m = bg.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i)
  if (!m) return null
  const alpha = m[4] !== undefined ? Number(m[4]) : 1
  if (!Number.isFinite(alpha) || alpha < 0.25) return null
  const r = Number(m[1]) / 255
  const g = Number(m[2]) / 255
  const b = Number(m[3]) / 255
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/**
 * Detects whether the host page (e.g. Bilibili web page) is currently using a dark skin.
 * Returns `null` when undetermined so caller can fall back cleanly to `prefers-color-scheme`.
 */
export function detectHostPageTheme(doc: Document = document): EffectiveTheme | null {
  try {
    const html = doc.documentElement
    const body = doc.body
    if (!html) return null

    const dataDark = html.getAttribute("data-dark") || body?.getAttribute("data-dark")
    if (dataDark === "true" || dataDark === "1") return "dark"
    if (dataDark === "false" || dataDark === "0") return "light"

    const dataTheme = (
      html.getAttribute("data-theme") ||
      body?.getAttribute("data-theme") ||
      ""
    ).toLowerCase()
    if (dataTheme.includes("dark") || dataTheme.includes("night")) return "dark"
    if (dataTheme.includes("light")) return "light"

    const cls = `${html.className || ""} ${body?.className || ""}`.toLowerCase()
    if (/\b(dark|night|dark-mode|bili-dark)\b/.test(cls)) return "dark"

    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      for (const el of [body, html]) {
        if (!el) continue
        const bg = window.getComputedStyle(el).backgroundColor
        const lum = parseRgbLuminance(bg)
        if (lum !== null) {
          return lum < 0.35 ? "dark" : "light"
        }
      }
    }
  } catch {
    // ignore
  }
  return null
}

export interface ResolveThemeOptions {
  /** Whether to consult host webpage dark/light skin when `mode === "system"`. */
  considerHostPage?: boolean
  systemDark?: boolean
  hostPageTheme?: EffectiveTheme | null
}

/**
 * Resolves Cinema Filmroom theme (`dark` | `light`) from user's 3-way preference.
 * - `dark` -> Dark Filmroom
 * - `light` -> Light Ivory
 * - `system` -> Dark if OS prefers dark OR host Bilibili page is dark; otherwise Light Ivory.
 */
export function resolveEffectiveTheme(
  mode: ThemeMode,
  options: ResolveThemeOptions = {}
): EffectiveTheme {
  if (mode === "dark") return "dark"
  if (mode === "light") return "light"

  const sysDark = options.systemDark ?? prefersSystemDark()
  if (sysDark) return "dark"

  if (options.considerHostPage) {
    const pageTheme =
      options.hostPageTheme !== undefined
        ? options.hostPageTheme
        : typeof document !== "undefined"
          ? detectHostPageTheme(document)
          : null
    if (pageTheme === "dark") return "dark"
  }

  return "light"
}

export function applyDocumentTheme(
  mode: ThemeMode,
  doc: Document = document,
  explicitEffective?: EffectiveTheme
): EffectiveTheme {
  const effective = explicitEffective ?? resolveEffectiveTheme(mode)
  if (doc.documentElement) {
    doc.documentElement.dataset.theme = effective
    doc.documentElement.dataset.themeMode = mode
    doc.documentElement.style.colorScheme = effective
  }
  return effective
}

/**
 * Watches `prefers-color-scheme` changes and invokes listener. Returns cleanup function.
 */
export function watchSystemThemeChange(listener: () => void): () => void {
  try {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return () => {}
    }
    const mql = window.matchMedia("(prefers-color-scheme: dark)")
    const onChange = () => listener()
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange)
      return () => mql.removeEventListener("change", onChange)
    }
    if (typeof mql.addListener === "function") {
      mql.addListener(onChange)
      return () => mql.removeListener(onChange)
    }
  } catch {
    // ignore
  }
  return () => {}
}
