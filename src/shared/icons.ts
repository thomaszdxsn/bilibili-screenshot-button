// Cinema Filmroom 1.75px precision instrument SVG icon library (zero native emoji).
// Uses `currentColor` + semantic CSS variables (`--bs-amber`, `--bs-teal`, `--bs-accent`)
// so every icon adapts cleanly across Dark Filmroom and Light Ivory themes.

export type BiliShotIconName =
  | "camera"
  | "clipboard"
  | "png"
  | "jpg"
  | "filmstrip"
  | "scissors"
  | "sliders"
  | "addFrame"
  | "captureMode"
  | "rewind"
  | "undo"
  | "cc"
  | "collapse"
  | "trash"
  | "shield"
  | "play"
  | "stop"
  | "loop"
  | "lock"
  | "chevronDown"
  | "chevronRight"
  | "arrowLeft"
  | "close"
  | "check"
  | "plus"
  | "info"

const ICON_BODY: Record<BiliShotIconName, string> = {
  camera:
    '<path d="M21 18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h3l1.6-2.4A1.5 1.5 0 0 1 10.85 4h2.3a1.5 1.5 0 0 1 1.25.6L16 7h3a2 2 0 0 1 2 2z"/>' +
    '<circle cx="12" cy="13" r="3.6"/>' +
    '<circle cx="17.2" cy="10" r="0.8" fill="var(--bs-amber, currentColor)" stroke="none"/>',

  clipboard:
    '<rect x="5" y="4.5" width="14" height="16.5" rx="2.2"/>' +
    '<path d="M9 4.5V3.5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1"/>' +
    '<path d="M8.8 13l2.2 2.2 4.3-4.5" stroke="var(--bs-teal, currentColor)"/>',

  png:
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2.2"/>' +
    '<path d="M4.2 16.5l4.3-4.6a1 1 0 0 1 1.45 0l2.85 3 2.1-2.1a1 1 0 0 1 1.42 0l3.48 3.7"/>' +
    '<circle cx="15.5" cy="9.2" r="1.4" fill="var(--bs-amber, currentColor)" stroke="none"/>',

  jpg:
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2.2"/>' +
    '<path d="M12 8.2v6.2"/>' +
    '<path d="M9.2 12.1L12 15l2.8-2.9"/>' +
    '<path d="M7.5 17h9" stroke="var(--bs-amber, currentColor)"/>',

  filmstrip:
    '<rect x="4" y="3.8" width="16" height="16.4" rx="2.2"/>' +
    '<path d="M4 11.2h16"/>' +
    '<path d="M4 15.6h16"/>' +
    '<path d="M8.2 13.4h7.6" stroke="var(--bs-amber, currentColor)"/>' +
    '<path d="M9.4 17.8h5.2" stroke="var(--bs-accent, currentColor)"/>',

  scissors:
    '<circle cx="6.8" cy="7.2" r="2.4"/>' +
    '<circle cx="6.8" cy="16.8" r="2.4"/>' +
    '<path d="M8.9 8.7L19.5 16"/>' +
    '<path d="M8.9 15.3L19.5 8"/>' +
    '<circle cx="13.6" cy="12" r="1.15" fill="var(--bs-accent, currentColor)" stroke="none"/>',

  sliders:
    '<path d="M4 7h16M4 12h16M4 17h16"/>' +
    '<circle cx="8.5" cy="7" r="1.8" fill="var(--bs-amber, currentColor)" stroke="none"/>' +
    '<circle cx="15.5" cy="12" r="1.8" fill="var(--bs-amber, currentColor)" stroke="none"/>' +
    '<circle cx="10.5" cy="17" r="1.8" fill="var(--bs-amber, currentColor)" stroke="none"/>',

  addFrame:
    '<rect x="4" y="4" width="16" height="16" rx="2.5"/>' +
    '<path d="M12 8.5v7M8.5 12h7"/>',

  captureMode:
    '<circle cx="12" cy="12" r="6.8"/>' +
    '<path d="M12 3v2.4M12 18.6V21M3 12h2.4M18.6 12H21"/>' +
    '<circle cx="12" cy="12" r="2.1" fill="var(--bs-amber, currentColor)" stroke="none"/>',

  rewind:
    '<path d="M7.5 8.5H4.2V5.2"/>' +
    '<path d="M4.5 8.4A8 8 0 1 1 5.6 16.6" stroke="var(--bs-amber, currentColor)"/>' +
    '<path d="M12 8.8v3.6l2.5 1.5"/>',

  undo:
    '<path d="M8 7.5L4 11.2 8 15"/>' +
    '<path d="M4.6 11.2h9.2a4.6 4.6 0 1 1 0 9.2H11"/>',

  cc:
    '<rect x="3.2" y="5.2" width="17.6" height="13.6" rx="2.4"/>' +
    '<path d="M10.4 10.1a2.1 2.1 0 1 0 0 3.8" stroke="var(--bs-amber, currentColor)"/>' +
    '<path d="M16.2 10.1a2.1 2.1 0 1 0 0 3.8" stroke="var(--bs-amber, currentColor)"/>',

  collapse: '<path d="M6.5 9.5L12 15l5.5-5.5"/>',

  trash:
    '<path d="M4.5 6.8h15"/>' +
    '<path d="M9.2 6.8V5a1 1 0 0 1 1-1h3.6a1 1 0 0 1 1 1v1.8"/>' +
    '<path d="M6.5 6.8l.9 12a1.6 1.6 0 0 0 1.6 1.5h6a1.6 1.6 0 0 0 1.6-1.5l.9-12"/>' +
    '<path d="M10 10.8v5.6M14 10.8v5.6"/>',

  shield:
    '<path d="M12 3.2l7 2.8v5.5c0 4.6-2.9 8.2-7 9.5-4.1-1.3-7-4.9-7-9.5V6l7-2.8z"/>' +
    '<path d="M9.1 12.1l2 2 4-4.2" stroke="var(--bs-teal, currentColor)"/>',

  play: '<path d="M7.5 5.6l10.8 6.4-10.8 6.4z" fill="currentColor" stroke="none"/>',

  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>',

  loop:
    '<path d="M17 7.5H8.5A4.2 4.2 0 0 0 4.3 11.7v.5"/>' +
    '<path d="M14.6 5.2L17.2 7.5l-2.6 2.4"/>' +
    '<path d="M7 16.5h8.5a4.2 4.2 0 0 0 4.2-4.2v-.5" stroke="var(--bs-amber, currentColor)"/>' +
    '<path d="M9.4 18.8L6.8 16.5l2.6-2.4" stroke="var(--bs-amber, currentColor)"/>',

  lock:
    '<rect x="5.2" y="10.8" width="13.6" height="9.4" rx="2.2" stroke="var(--bs-amber, currentColor)"/>' +
    '<path d="M8.5 10.8V8.1a3.5 3.5 0 0 1 7 0v2.7" stroke="var(--bs-amber, currentColor)"/>' +
    '<circle cx="12" cy="15.4" r="1.2" fill="var(--bs-amber, currentColor)" stroke="none"/>',

  chevronDown: '<path d="M6.5 9.2L12 14.7l5.5-5.5"/>',

  chevronRight: '<path d="M9.2 6.5L14.7 12l-5.5 5.5"/>',

  arrowLeft: '<path d="M15.5 12H5.5M10.2 7.2L5.4 12l4.8 4.8"/>',

  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',

  check: '<path d="M5.2 12.4l4.4 4.4 9.2-9.4"/>',

  plus: '<path d="M12 5.5v13M5.5 12h13"/>',

  info:
    '<circle cx="12" cy="12" r="8.2"/>' +
    '<path d="M12 10.6v5"/>' +
    '<circle cx="12" cy="7.7" r="0.95" fill="currentColor" stroke="none"/>'
}

export function iconSvgMarkup(name: BiliShotIconName, size = 16): string {
  return (
    `<svg class="bs-svg-icon" viewBox="0 0 24 24" width="${size}" height="${size}" ` +
    `fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" ` +
    `aria-hidden="true" style="display:block;flex-shrink:0">${ICON_BODY[name]}</svg>`
  )
}

export function createIconElement(name: BiliShotIconName, size = 16): HTMLSpanElement {
  const span = document.createElement("span")
  span.className = "bs-icon-slot"
  span.setAttribute("aria-hidden", "true")
  span.style.display = "inline-flex"
  span.style.alignItems = "center"
  span.style.justifyContent = "center"
  span.style.width = `${size}px`
  span.style.height = `${size}px`
  span.style.flexShrink = "0"
  span.innerHTML = iconSvgMarkup(name, size)
  return span
}
