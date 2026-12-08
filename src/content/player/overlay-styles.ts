export const OVERLAY_SHADOW_CSS = `
:host,
:host([data-theme="dark"]) {
  all: initial;
  --bs-canvas: #121013;
  --bs-surface-1: #1A171C;
  --bs-surface-float: rgba(26, 23, 28, 0.96);
  --bs-surface-2: #252128;
  --bs-inset: #100E11;
  --bs-border: rgba(255, 244, 238, 0.11);
  --bs-border-float: rgba(255, 244, 238, 0.14);
  --bs-border-strong: rgba(255, 244, 238, 0.20);
  --bs-text-primary: #F8F4F0;
  --bs-text-secondary: #ABA2A8;
  --bs-text-muted: #968D94;
  --bs-accent: #C82B54;
  --bs-accent-deep: #B02248;
  --bs-accent-fg: #FF7396;
  --bs-accent-soft: rgba(242, 85, 122, 0.16);
  --bs-accent-border: rgba(242, 85, 122, 0.45);
  --bs-accent-text: #FFFFFF;
  --bs-amber: #F4B860;
  --bs-amber-soft: rgba(244, 184, 96, 0.13);
  --bs-amber-border: rgba(244, 184, 96, 0.36);
  --bs-teal: #2DD4BF;
  --bs-teal-soft: rgba(45, 212, 191, 0.13);
  --bs-teal-border: rgba(45, 212, 191, 0.36);
  --bs-crimson: #FF6B85;
  --bs-crimson-soft: rgba(255, 77, 109, 0.16);
  --bs-crimson-border: rgba(255, 107, 133, 0.46);
  --bs-stage-bg: #121013;
  --bs-stage-dot: rgba(255, 244, 238, 0.055);
  --bs-inline-edit-bg: #18151B;
  --bs-shadow-panel: 0 14px 36px rgba(0, 0, 0, 0.56);
  --bs-shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.72);
  --bs-shadow-inset: inset 0 1px 2px rgba(0, 0, 0, 0.45);
  --bs-focus-ring: #F4B860;
  --bs-backdrop: rgba(10, 8, 12, 0.76);
  --bs-select-chevron: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 16 16' fill='none' stroke='%23ABA2A8' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E");

  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  color: var(--bs-text-primary);
  font-size: 13px;
  line-height: 1.45;
  pointer-events: none;
  position: absolute;
  inset: 0;
  z-index: 2147483000;
  overflow: visible;
}

:host([data-theme="light"]) {
  --bs-canvas: #F5F2EC;
  --bs-surface-1: #FFFFFF;
  --bs-surface-float: rgba(255, 253, 250, 0.95);
  --bs-surface-2: #F8F5F0;
  --bs-inset: #EDE8E0;
  --bs-border: #DFD7CC;
  --bs-border-float: #E4DDD4;
  --bs-border-strong: #C9BEB0;
  --bs-text-primary: #1C1917;
  --bs-text-secondary: #57534E;
  --bs-text-muted: #66605B;
  --bs-accent: #C82550;
  --bs-accent-deep: #AD1E44;
  --bs-accent-fg: #B41E46;
  --bs-accent-soft: #FCE9EE;
  --bs-accent-border: rgba(200, 37, 80, 0.38);
  --bs-accent-text: #FFFFFF;
  --bs-amber: #8F4D06;
  --bs-amber-soft: #FEF3DC;
  --bs-amber-border: #E9C88B;
  --bs-teal: #0B6E62;
  --bs-teal-soft: #E6F7F4;
  --bs-teal-border: #9EDDD3;
  --bs-crimson: #C41E40;
  --bs-crimson-soft: #FDECEF;
  --bs-crimson-border: rgba(196, 30, 64, 0.38);
  --bs-stage-bg: #EFECE6;
  --bs-stage-dot: rgba(28, 25, 23, 0.065);
  --bs-inline-edit-bg: #18151B;
  --bs-shadow-panel: 0 12px 32px rgba(28, 25, 23, 0.16), 0 2px 6px rgba(28, 25, 23, 0.08);
  --bs-shadow-modal: 0 24px 64px rgba(28, 25, 23, 0.24);
  --bs-shadow-inset: inset 0 1px 2px rgba(28, 25, 23, 0.08);
  --bs-focus-ring: #E63F68;
  --bs-backdrop: rgba(28, 25, 23, 0.48);
  --bs-select-chevron: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 16 16' fill='none' stroke='%2357534E' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E");
}

*, *::before, *::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

.bs-mono {
  font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
textarea:focus-visible,
[tabindex]:focus-visible {
  outline: 2px solid var(--bs-focus-ring);
  outline-offset: 2px;
}

/* Status Dots */
.bs-dot {
  width: 7px;
  height: 7px;
  min-width: 7px;
  min-height: 7px;
  border-radius: 50%;
  flex: 0 0 7px;
  flex-shrink: 0;
  align-self: center;
  display: inline-block;
}
.bs-dot.teal { background: var(--bs-teal); }
.bs-dot.amber { background: var(--bs-amber); }
.bs-dot.crimson { background: var(--bs-crimson); }
.bs-dot.accent { background: var(--bs-accent); }

/* Toast (mounted inside fullscreen/player container, top-left clear of top-right capsule & badge!) */
.bs-toast-stack {
  position: absolute;
  top: 14px;
  left: 14px;
  right: auto;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  z-index: 62;
  pointer-events: none;
  max-width: min(360px, calc(50% - 20px));
  max-height: calc(100% - 80px);
  overflow: hidden;
}

:host([data-narrow="1"]) .bs-toast-stack {
  top: auto;
  bottom: 48px;
  left: 8px;
  right: 8px;
  max-width: none;
  max-height: min(176px, calc(100% - 135px));
  overflow: hidden;
  align-items: stretch;
}

.bs-toast {
  background: var(--bs-surface-float);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  color: var(--bs-text-primary);
  padding: 9px 14px;
  border-radius: 10px;
  border: 1px solid var(--bs-border-float);
  box-shadow: var(--bs-shadow-panel);
  font-size: 12.5px;
  font-weight: 500;
  opacity: 0;
  transform: translateY(-6px);
  transition: opacity 0.18s ease, transform 0.18s ease;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.bs-toast.interactive {
  pointer-events: auto;
}

.bs-toast-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.bs-toast-msg {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.bs-toast-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.bs-toast-btn {
  border: 1px solid var(--bs-border-strong);
  background: var(--bs-surface-2);
  color: var(--bs-text-primary);
  border-radius: 7px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.bs-toast-btn.primary {
  background: var(--bs-accent);
  border-color: var(--bs-accent);
  color: var(--bs-accent-text);
}

.bs-toast-btn:hover {
  filter: brightness(1.06);
}

.bs-toast-close {
  border: none;
  background: transparent;
  color: var(--bs-text-secondary);
  cursor: pointer;
  padding: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 5px;
}

.bs-toast-close:hover {
  background: var(--bs-surface-2);
  color: var(--bs-text-primary);
}

.bs-toast-detail {
  font-size: 11px;
  color: var(--bs-text-secondary);
}

.bs-toast-detail summary {
  cursor: pointer;
  color: var(--bs-text-muted);
}

.bs-toast-detail pre {
  margin: 4px 0 0;
  white-space: pre-wrap;
  word-break: break-all;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.bs-toast.visible {
  opacity: 1;
  transform: translateY(0);
}

.bs-toast.success {
  border-color: var(--bs-teal-border);
}

.bs-toast.error {
  border-color: var(--bs-crimson-border);
}

.bs-toast.info {
  border-color: var(--bs-amber-border);
}

/* One-time gentle onboarding tip above split control button */
.bs-onboard-tip {
  position: fixed;
  box-sizing: border-box;
  background: var(--bs-surface-float);
  color: var(--bs-text-primary);
  border: 1px solid var(--bs-amber-border);
  border-radius: 10px;
  padding: 8px 11px;
  font-size: 12px;
  line-height: 1.4;
  box-shadow: var(--bs-shadow-panel);
  pointer-events: auto;
  z-index: 82;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: min(204px, calc(100vw - 24px));
  max-width: min(290px, calc(100vw - 24px));
}

.bs-onboard-tip .bs-dot {
  width: 7px;
  height: 7px;
  min-width: 7px;
  min-height: 7px;
  flex: 0 0 7px;
  align-self: center;
}

.bs-onboard-tip .bs-onboard-text,
.bs-onboard-tip > span:not(.bs-dot) {
  min-width: 0;
  flex: 1 1 auto;
  white-space: normal;
  word-break: normal;
  overflow-wrap: break-word;
}

.bs-onboard-tip button {
  flex: 0 0 auto;
  border: none;
  background: var(--bs-accent);
  color: var(--bs-accent-text);
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.bs-onboard-tip button:hover {
  background: var(--bs-accent-deep);
}

/* Micro-menu above player button (with 2px sakura top accent & exact 4px hover bridge) */
.bs-micro-menu {
  position: fixed;
  min-width: 248px;
  max-width: min(304px, calc(100vw - 16px));
  background: var(--bs-surface-float);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1px solid var(--bs-border-float);
  border-top: 2px solid var(--bs-accent);
  border-radius: 12px;
  padding: 6px;
  box-shadow: var(--bs-shadow-panel);
  pointer-events: auto;
  z-index: 80;
  user-select: none;
}

.bs-micro-menu::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: var(--bs-menu-bridge-bottom, -5px);
  height: var(--bs-menu-bridge-h, 6px);
  background: transparent;
}

.bs-menu-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 9px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--bs-text-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background 0.12s ease, color 0.12s ease;
}

.bs-menu-item:hover:not(:disabled) {
  background: var(--bs-surface-2);
}

.bs-menu-item.is-disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

.bs-menu-left {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.bs-menu-kbd {
  font-size: 10.5px;
  color: var(--bs-text-secondary);
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  border-radius: 5px;
  padding: 1px 6px;
  font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
  flex-shrink: 0;
}

.bs-menu-kbd:empty {
  display: none;
}

.bs-menu-pill-amber {
  font-size: 10.5px;
  color: var(--bs-amber);
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  border-radius: 5px;
  padding: 1px 6px;
  flex-shrink: 0;
  white-space: nowrap;
}

.bs-menu-pill-teal {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--bs-teal);
  background: var(--bs-teal-soft);
  border: 1px solid var(--bs-teal-border);
  border-radius: 5px;
  padding: 1px 6px;
  flex-shrink: 0;
  white-space: nowrap;
}

.bs-menu-pill-muted {
  font-size: 10.5px;
  font-weight: 500;
  color: var(--bs-text-secondary);
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  border-radius: 5px;
  padding: 1px 6px;
  flex-shrink: 0;
  white-space: nowrap;
}

.bs-menu-divider {
  height: 1px;
  background: var(--bs-border);
  margin: 5px 6px;
}

/* =====================================================================
   STITCH CAPSULE (v1.1: One Result Card + Two Primary Actions, Fixed 3-Slot Row)
   ===================================================================== */
.bs-stitch-capsule-wrap {
  position: absolute;
  right: 14px;
  top: 52px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  pointer-events: auto;
  z-index: 80;
  max-width: calc(100% - 28px);
}

.bs-capsule-shell {
  width: fit-content;
  min-width: min(348px, 100%);
  max-width: min(416px, 100%);
  background: var(--bs-surface-float);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid var(--bs-border-float);
  border-radius: 14px;
  padding: 10px;
  box-shadow: var(--bs-shadow-panel);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bs-capsule-shell.is-narrow {
  width: fit-content;
  min-width: min(296px, 100%);
  max-width: min(340px, 100%);
  padding: 7px;
  gap: 6px;
}

.bs-capsule-shell.is-ultra-narrow {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  padding: 6px;
  gap: 5px;
}

/* Fixed top status slots (auto-capture, failed return-trip, limit reached) */
.bs-capsule-status-slot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 9px;
  font-size: 12px;
  font-weight: 500;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.bs-capsule-status-slot.teal {
  background: var(--bs-teal-soft);
  border: 1px solid var(--bs-teal-border);
  color: var(--bs-teal);
}

.bs-capsule-status-slot.amber {
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  color: var(--bs-amber);
}

.bs-capsule-status-slot.crimson {
  background: var(--bs-crimson-soft);
  border: 1px solid var(--bs-crimson-border);
  color: var(--bs-crimson);
}

.bs-status-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.bs-status-headline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  min-width: 0;
  overflow-wrap: anywhere;
}

.bs-status-sub {
  font-size: 11px;
  color: var(--bs-text-secondary);
}

.bs-status-stop-btn {
  border: 1px solid var(--bs-crimson-border);
  background: var(--bs-crimson-soft);
  color: var(--bs-crimson);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.bs-status-stop-btn:hover {
  filter: brightness(1.08);
}

.bs-status-return-btn {
  border: 1px solid var(--bs-amber-border);
  background: var(--bs-surface-1);
  color: var(--bs-amber);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

/* Result Card + Collapse Row */
.bs-capsule-top-row {
  display: flex;
  align-items: stretch;
  gap: 8px;
}

.bs-capsule-result-card {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px 7px 7px;
  border-radius: 10px;
  border: 1px solid var(--bs-border);
  background: var(--bs-surface-2);
  color: var(--bs-text-primary);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.14s ease, background 0.14s ease;
}

.bs-capsule-result-card:hover {
  border-color: var(--bs-accent-border);
}

.bs-capsule-thumb-wrap {
  position: relative;
  width: 72px;
  height: 46px;
  border-radius: 7px;
  overflow: hidden;
  background: #0D0B0E;
  border: 1px solid var(--bs-border);
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  justify-content: center;
}

.bs-mini-preview-canvas {
  width: 100%;
  height: auto;
  display: block;
}

.bs-capsule-count-pill {
  position: absolute;
  right: 4px;
  bottom: 4px;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(18, 16, 19, 0.88);
  border: 1px solid rgba(255, 244, 238, 0.22);
  color: #F8F4F0;
  font-size: 10.5px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
}

.bs-capsule-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.bs-capsule-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--bs-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bs-capsule-edit-cue {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--bs-amber);
}

.bs-capsule-top-actions {
  flex: 0 0 auto;
  width: 58px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bs-capsule-close-btn {
  width: 100%;
  height: 26px;
  border-radius: 8px;
  border: 1px solid var(--bs-border);
  background: var(--bs-surface-2);
  color: var(--bs-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.bs-capsule-close-btn:hover {
  border-color: var(--bs-crimson-border);
  background: var(--bs-crimson-soft);
  color: var(--bs-crimson);
}

.bs-capsule-collapse-btn {
  flex: 1 1 auto;
  width: 100%;
  min-height: 28px;
  border-radius: 8px;
  border: 1px solid var(--bs-border);
  background: var(--bs-surface-2);
  color: var(--bs-text-secondary);
  font-size: 11px;
  font-weight: 500;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.bs-capsule-collapse-btn:hover {
  border-color: var(--bs-border-strong);
  color: var(--bs-text-primary);
}

.bs-capsule-shell.is-narrow .bs-capsule-top-actions {
  width: 50px;
}

.bs-capsule-shell.is-narrow .bs-capsule-collapse-btn {
  font-size: 10.5px;
}

/* PERMANENTLY FIXED 3-SLOT MAIN ROW (zero wrap, zero jumping!) */
.bs-capsule-main-row {
  display: flex;
  flex-wrap: nowrap;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.bs-cap-slot-btn {
  height: 32px;
  border-radius: 8px;
  border: 1px solid var(--bs-border);
  background: var(--bs-surface-2);
  color: var(--bs-text-primary);
  font-size: 12px;
  font-weight: 500;
  padding: 0 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
  white-space: nowrap;
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.bs-cap-slot-btn:hover:not(:disabled) {
  border-color: var(--bs-border-strong);
}

.bs-cap-slot-btn.active {
  border-color: var(--bs-amber-border);
  background: var(--bs-amber-soft);
  color: var(--bs-amber);
}

.bs-cap-slot-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.bs-cap-kbd {
  font-size: 10px;
  color: var(--bs-amber);
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  border-radius: 4px;
  padding: 0 4px;
  line-height: 1.5;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.bs-capsule-shell.is-narrow .bs-cap-kbd {
  display: none;
}

.bs-capsule-shell.is-narrow .bs-cap-slot-btn {
  padding: 0 6px;
  font-size: 11px;
  gap: 3px;
  min-width: 0;
}

.bs-capsule-shell.is-narrow .bs-split-cta-main {
  padding: 0 7px;
  font-size: 11px;
  gap: 4px;
}

.bs-capsule-shell.is-narrow .bs-split-cta-caret {
  width: 22px;
}

.bs-capsule-shell.is-narrow .bs-capsule-main-row {
  gap: 4px;
}

.bs-capsule-shell.is-ultra-narrow .bs-cap-slot-btn .bs-icon-slot {
  display: none !important;
}

.bs-capsule-shell.is-ultra-narrow .bs-split-cta-main .bs-icon-slot {
  display: none !important;
}

.bs-capsule-shell.is-ultra-narrow .bs-capsule-result-card {
  gap: 6px;
  padding: 6px 7px 6px 6px;
}

.bs-capsule-shell.is-ultra-narrow .bs-capsule-thumb-wrap {
  width: 48px;
  height: 34px;
}

.bs-capsule-shell.is-ultra-narrow .bs-capsule-title {
  font-size: 12px;
}

.bs-capsule-shell.is-ultra-narrow .bs-capsule-edit-cue {
  font-size: 11px;
}

.bs-capsule-shell.is-ultra-narrow .bs-cap-slot-btn {
  padding: 0 6px;
  font-size: 11px;
  gap: 2px;
  flex-shrink: 0;
}

.bs-capsule-shell.is-ultra-narrow .bs-split-cta-main {
  padding: 0 7px;
  font-size: 11px;
  gap: 3px;
}

.bs-capsule-shell.is-ultra-narrow .bs-split-cta-caret {
  width: 22px;
}

.bs-capsule-shell.is-ultra-narrow .bs-capsule-top-actions {
  width: 40px;
}

.bs-capsule-shell.is-ultra-narrow .bs-capsule-collapse-btn {
  font-size: 10px;
  padding: 0 2px;
}

.bs-capsule-shell.is-ultra-narrow .bs-capsule-collapse-btn .bs-icon-slot {
  display: none !important;
}

.bs-capsule-shell.is-stacked-actions .bs-capsule-main-row {
  flex-wrap: wrap;
  row-gap: 4px;
}

.bs-capsule-shell.is-stacked-actions .bs-capsule-title {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.25;
}

/* Unique Sakura Split Primary CTA: [Copy | v] */
.bs-split-cta {
  margin-left: auto;
  display: inline-flex;
  align-items: stretch;
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 2px 10px rgba(242, 85, 122, 0.25);
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
}

.bs-split-cta-main {
  height: 32px;
  border: none;
  background: var(--bs-accent);
  color: var(--bs-accent-text);
  font-size: 12px;
  font-weight: 600;
  padding: 0 11px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bs-split-cta-main:hover:not(:disabled) {
  background: var(--bs-accent-deep);
}

.bs-split-cta-caret {
  height: 32px;
  width: 26px;
  border: none;
  border-left: 1px solid rgba(255, 255, 255, 0.24);
  background: var(--bs-accent);
  color: var(--bs-accent-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.bs-split-cta-caret:hover:not(:disabled) {
  background: var(--bs-accent-deep);
}

.bs-split-cta-main:disabled,
.bs-split-cta-caret:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

/* Format Export Dropdown (JPG / PNG) */
.bs-export-menu {
  width: 224px;
  background: var(--bs-surface-float);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid var(--bs-border-float);
  border-radius: 10px;
  padding: 5px;
  box-shadow: var(--bs-shadow-panel);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.bs-export-menu-item {
  width: 100%;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--bs-text-primary);
  padding: 7px 9px;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.bs-export-menu-item:hover:not(:disabled) {
  background: var(--bs-surface-2);
}

.bs-export-menu-item strong {
  display: block;
  font-size: 12px;
  font-weight: 600;
}

.bs-export-menu-item small {
  display: block;
  font-size: 11px;
  color: var(--bs-text-secondary);
}

/* First-time gentle hint below capsule */
.bs-capsule-first-hint {
  width: fit-content;
  min-width: min(348px, 100%);
  max-width: min(416px, 100%);
  background: var(--bs-surface-float);
  border: 1px solid var(--bs-amber-border);
  border-radius: 9px;
  padding: 6px 10px;
  font-size: 11.5px;
  color: var(--bs-text-secondary);
  display: flex;
  align-items: center;
  gap: 7px;
  box-shadow: var(--bs-shadow-panel);
}

.bs-capsule-first-hint > span:not(.bs-dot) {
  min-width: 0;
  flex: 1 1 auto;
}

/* Capture Mode Panel (replaces menu; never expands main row!) */
.bs-capture-panel {
  width: min(368px, 100%);
  max-width: 100%;
  background: var(--bs-surface-float);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1px solid var(--bs-border-float);
  border-radius: 12px;
  padding: 10px;
  box-shadow: var(--bs-shadow-panel);
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.bs-capture-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-capture-panel-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--bs-text-primary);
}

.bs-capture-close-btn {
  border: 1px solid var(--bs-border);
  background: var(--bs-surface-2);
  color: var(--bs-text-secondary);
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11.5px;
  cursor: pointer;
}

.bs-capture-close-btn:hover {
  color: var(--bs-text-primary);
  border-color: var(--bs-border-strong);
}

.bs-retro-time-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
}

.bs-retro-time-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.bs-retro-time-info strong {
  font-size: 12px;
  color: var(--bs-text-primary);
}

.bs-retro-time-info small {
  font-size: 11px;
  color: var(--bs-amber);
}

.bs-cc-section-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--bs-text-secondary);
}

.bs-cc-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 168px;
  overflow-y: auto;
}

.bs-cc-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--bs-border);
  background: var(--bs-inset);
  color: var(--bs-text-primary);
  text-align: left;
  cursor: pointer;
  font-size: 11.5px;
}

.bs-cc-row:hover:not(:disabled) {
  border-color: var(--bs-amber-border);
  background: var(--bs-surface-2);
}

.bs-cc-row:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.bs-cc-ts {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--bs-amber);
  font-size: 11px;
  flex-shrink: 0;
}

.bs-cc-txt {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bs-cc-action-tag {
  font-size: 11px;
  font-weight: 600;
  color: var(--bs-text-secondary);
  background: var(--bs-surface-2);
  border: 1px solid var(--bs-border);
  border-radius: 5px;
  padding: 2px 7px;
  flex-shrink: 0;
}

.bs-cc-empty-box {
  padding: 9px 10px;
  border-radius: 9px;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.bs-cc-empty-box strong {
  font-size: 12px;
  color: var(--bs-text-primary);
}

.bs-cc-empty-box small {
  font-size: 11px;
  color: var(--bs-text-secondary);
}

.bs-auto-card {
  width: 100%;
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid var(--bs-teal-border);
  background: var(--bs-teal-soft);
  color: var(--bs-text-primary);
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.bs-auto-card:hover:not(:disabled) {
  filter: brightness(1.04);
}

.bs-auto-card.is-disabled {
  border-color: var(--bs-border);
  background: var(--bs-inset);
  color: var(--bs-text-muted);
  cursor: not-allowed;
}

.bs-auto-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-auto-card-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--bs-teal);
}

.bs-auto-card.is-disabled .bs-auto-card-title {
  color: var(--bs-text-muted);
}

.bs-auto-card-desc {
  font-size: 11px;
  color: var(--bs-text-secondary);
}

/* Cross-Video Protection Card */
.bs-cross-video-card {
  width: fit-content;
  min-width: min(348px, 100%);
  max-width: min(416px, 100%);
  background: var(--bs-surface-float);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid var(--bs-amber-border);
  border-radius: 14px;
  padding: 10px;
  box-shadow: var(--bs-shadow-panel);
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.bs-cross-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  flex-wrap: wrap;
}

.bs-cross-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: var(--bs-amber);
}

.bs-cross-hint {
  color: var(--bs-text-secondary);
  font-size: 11px;
}

.bs-cross-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.bs-cross-head-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

/* Collapsed Stitch Badge (Lossless; supports independent Stop during Auto-Capture & Clear/Close) */
.bs-stitch-compact-badge {
  position: absolute;
  right: 16px;
  top: 52px;
  max-width: calc(100% - 20px);
  pointer-events: auto;
  z-index: 85;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 6px 5px 10px;
  border-radius: 11px;
  border: 1px solid var(--bs-border-float);
  background: var(--bs-surface-float);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  color: var(--bs-text-primary);
  font-size: 12px;
  font-weight: 600;
  box-shadow: var(--bs-shadow-panel);
}

.bs-stitch-compact-badge.is-auto {
  border-color: var(--bs-teal-border);
}

.bs-compact-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bs-compact-expand-btn {
  border: 1px solid var(--bs-amber-border);
  background: var(--bs-amber-soft);
  color: var(--bs-amber);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
  white-space: nowrap;
}

.bs-compact-close-btn {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--bs-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  padding: 0;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.bs-compact-close-btn:hover {
  border-color: var(--bs-crimson-border);
  background: var(--bs-crimson-soft);
  color: var(--bs-crimson);
}

/* =====================================================================
   SHARED BUTTONS, SEGMENTED WELLS, CUSTOM SELECTS & SWITCHES
   ===================================================================== */
.bs-btn {
  border: 1px solid var(--bs-border);
  background: var(--bs-surface-2);
  color: var(--bs-text-primary);
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  transition: background 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
}

.bs-btn:hover:not(:disabled) {
  border-color: var(--bs-border-strong);
}

.bs-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.bs-btn.primary {
  background: var(--bs-accent);
  border-color: var(--bs-accent);
  color: var(--bs-accent-text);
  font-weight: 600;
  box-shadow: 0 2px 10px rgba(242, 85, 122, 0.24);
}

.bs-btn.primary:hover:not(:disabled) {
  background: var(--bs-accent-deep);
  border-color: var(--bs-accent-deep);
}

.bs-btn.danger-ghost {
  border-color: var(--bs-crimson-border);
  background: var(--bs-crimson-soft);
  color: var(--bs-crimson);
}

.bs-btn.danger-ghost:hover:not(:disabled) {
  filter: brightness(1.06);
}

.bs-btn-icon {
  border: 1px solid var(--bs-border);
  background: var(--bs-surface-2);
  color: var(--bs-text-secondary);
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.bs-btn-icon:hover {
  border-color: var(--bs-border-strong);
  color: var(--bs-text-primary);
}

.bs-link-btn {
  border: none;
  background: transparent;
  color: var(--bs-text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
}

.bs-link-btn:hover {
  color: var(--bs-text-primary);
  background: var(--bs-surface-2);
}

/* Tactile Inset Segmented Well */
.bs-seg-well {
  display: inline-flex;
  align-items: center;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  border-radius: 9px;
  padding: 2px;
  gap: 2px;
  box-shadow: var(--bs-shadow-inset);
}

.bs-seg-well.full {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  width: 100%;
}

.bs-seg-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--bs-text-secondary);
  font-size: 12px;
  font-weight: 500;
  padding: 5px 10px;
  border-radius: 7px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.bs-seg-btn:hover:not(:disabled) {
  color: var(--bs-text-primary);
}

.bs-seg-btn.active {
  background: var(--bs-surface-2);
  border-color: var(--bs-border-strong);
  color: var(--bs-text-primary);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.14);
}

:host([data-theme="light"]) .bs-seg-btn.active {
  background: var(--bs-surface-1);
}

/* Custom Styled Select */
.bs-select {
  appearance: none;
  -webkit-appearance: none;
  background-color: var(--bs-inset);
  background-image: var(--bs-select-chevron);
  background-repeat: no-repeat;
  background-position: right 9px center;
  background-size: 12px 12px;
  color: var(--bs-text-primary);
  border: 1px solid var(--bs-border);
  border-radius: 8px;
  padding: 6px 26px 6px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

:host([data-theme="light"]) .bs-select {
  background-color: var(--bs-surface-1);
}

.bs-select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Custom Pill Toggle Switch */
.bs-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
}

.bs-switch-label {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.bs-switch-label strong {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--bs-text-primary);
}

.bs-switch-label small {
  font-size: 11px;
  color: var(--bs-text-secondary);
}

.bs-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 38px;
  height: 22px;
  flex-shrink: 0;
  cursor: pointer;
}

.bs-switch input {
  position: absolute;
  opacity: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  cursor: pointer;
}

.bs-switch-track {
  width: 38px;
  height: 22px;
  border-radius: 999px;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border-strong);
  transition: background 0.16s ease, border-color 0.16s ease;
  position: relative;
}

.bs-switch-track::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--bs-text-secondary);
  transition: transform 0.16s ease, background 0.16s ease;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
}

.bs-switch input:checked + .bs-switch-track {
  background: var(--bs-accent);
  border-color: var(--bs-accent);
}

.bs-switch input:checked + .bs-switch-track::after {
  transform: translateX(16px);
  background: #FFFFFF;
}

.bs-switch input:focus-visible + .bs-switch-track {
  outline: 2px solid var(--bs-focus-ring);
  outline-offset: 2px;
}

/* =====================================================================
   WYSIWYG SINGLE-CANVAS STITCH WORKBENCH (03 & 03B)
   ===================================================================== */
.bs-modal-backdrop {
  position: fixed;
  inset: 0;
  background: var(--bs-backdrop);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: calc(14px + var(--bs-site-header-offset, 0px)) 18px 14px;
  pointer-events: auto;
  z-index: 100;
}

.bs-stitch-modal.bs-wysiwyg-modal {
  width: min(1000px, 96vw);
  height: min(90vh, 900px, calc(100vh - var(--bs-site-header-offset, 0px) - 28px));
  max-height: 100%;
  background: var(--bs-surface-1);
  border: 1px solid var(--bs-border-strong);
  border-radius: 15px;
  box-shadow: var(--bs-shadow-modal);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.bs-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 16px;
  background: var(--bs-surface-1);
  border-bottom: 1px solid var(--bs-border);
  flex-shrink: 0;
}

.bs-modal-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  font-size: 14px;
  font-weight: 700;
  color: var(--bs-text-primary);
}

.bs-amber-pill {
  font-size: 11.5px;
  font-weight: 600;
  padding: 3px 9px;
  border-radius: 7px;
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  color: var(--bs-amber);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
}

.bs-teal-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--bs-teal-soft);
  border: 1px solid var(--bs-teal-border);
  color: var(--bs-teal);
}

.bs-preview-warn {
  font-size: 11px;
  color: var(--bs-amber);
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  border-radius: 6px;
  padding: 2px 8px;
  font-weight: 500;
}

.bs-modal-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bs-wysiwyg-stage {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 22px 68px 30px;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  background-color: var(--bs-stage-bg);
  background-image: radial-gradient(var(--bs-stage-dot) 1px, transparent 1px);
  background-size: 16px 16px;
}

.bs-wysiwyg-sheet {
  width: min(680px, 100%);
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  overflow: visible;
  box-shadow: 0 16px 44px rgba(0, 0, 0, 0.45);
}

.bs-wysiwyg-slice {
  position: relative;
  width: 100%;
}

.bs-wysiwyg-slice:first-child .bs-slice-viewport {
  border-top-left-radius: 10px;
  border-top-right-radius: 10px;
}

.bs-wysiwyg-slice:last-child .bs-slice-viewport {
  border-bottom-left-radius: 10px;
  border-bottom-right-radius: 10px;
}

.bs-wysiwyg-slice.is-dragging {
  opacity: 0.42;
}

.bs-wysiwyg-slice.is-drag-over {
  outline: 2px solid var(--bs-amber);
  outline-offset: -2px;
}

.bs-slice-viewport {
  position: relative;
  width: 100%;
  overflow: hidden;
  background: #0D0B0E;
  user-select: none;
}

.bs-slice-hover-bar {
  position: absolute;
  top: 7px;
  left: 8px;
  right: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  opacity: 0;
  transition: opacity 0.14s ease;
  z-index: 6;
  pointer-events: none;
}

/* P1-C: Physically separate subtitle slice hover action bar below top crop seam pill (y+4..y+23) */
.bs-wysiwyg-slice:not(.is-main) .bs-slice-hover-bar {
  top: 28px;
}

.bs-wysiwyg-stage.is-dragging-seam .bs-slice-hover-bar,
.bs-wysiwyg-stage.is-dragging-seam .bs-slice-btns {
  pointer-events: none !important;
  opacity: 0 !important;
}

.bs-wysiwyg-slice.is-main .bs-slice-hover-bar {
  opacity: 1;
}

.bs-wysiwyg-slice.is-main .bs-slice-btns {
  opacity: 0;
  transition: opacity 0.14s ease;
}

.bs-wysiwyg-slice.is-main:hover .bs-slice-btns,
.bs-wysiwyg-slice.is-main:focus-within .bs-slice-btns,
.bs-wysiwyg-slice:hover .bs-slice-hover-bar,
.bs-wysiwyg-slice:focus-within .bs-slice-hover-bar {
  opacity: 1;
}

.bs-slice-tag {
  background: var(--bs-surface-float);
  color: var(--bs-amber);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 7px;
  border: 1px solid var(--bs-amber-border);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.bs-slice-btns {
  display: flex;
  align-items: center;
  gap: 3px;
  pointer-events: auto;
  background: var(--bs-surface-float);
  padding: 3px 5px;
  border-radius: 8px;
  border: 1px solid var(--bs-border-strong);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
}

.bs-mini-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--bs-text-primary);
  border-radius: 5px;
  padding: 2px 7px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.bs-mini-btn:hover:not(:disabled) {
  background: var(--bs-surface-2);
  border-color: var(--bs-border);
}

.bs-mini-btn.accent-text {
  color: var(--bs-amber);
  font-weight: 600;
}

.bs-mini-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.bs-mini-btn.danger {
  color: var(--bs-crimson);
}

.bs-mini-btn.danger:hover:not(:disabled) {
  background: var(--bs-crimson-soft);
  border-color: var(--bs-crimson-border);
}

/* Red crop seam lines with left pixel ruler & right crimson drag pill */
.bs-seam-handle {
  position: absolute;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--bs-crimson);
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  opacity: 0.85;
  transition: opacity 0.14s ease;
  z-index: 14;
}

.bs-seam-handle::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: -8px;
  bottom: -8px;
}

.bs-seam-handle.top {
  top: 0;
}

.bs-seam-handle.bottom {
  bottom: 0;
}

.bs-wysiwyg-slice:hover .bs-seam-handle,
.bs-seam-handle:focus-visible {
  opacity: 1;
}

.bs-seam-px {
  position: absolute;
  left: 10px;
  top: 4px;
  background: var(--bs-surface-float);
  color: var(--bs-amber);
  border: 1px solid var(--bs-crimson-border);
  font-size: 10.5px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  padding: 1px 7px;
  border-radius: 5px;
  line-height: 17px;
  pointer-events: auto;
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
}

.bs-seam-grip {
  position: absolute;
  right: 10px;
  top: 4px;
  background: var(--bs-accent);
  color: #FFFFFF;
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 8px;
  border-radius: 5px;
  line-height: 17px;
  pointer-events: auto;
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
}

.bs-seam-handle.bottom .bs-seam-grip {
  top: auto;
  bottom: 4px;
  opacity: 0;
  transition: opacity 0.14s ease;
}

.bs-wysiwyg-slice:hover .bs-seam-handle.bottom .bs-seam-grip,
.bs-seam-handle.bottom:focus-visible .bs-seam-grip {
  opacity: 1;
}

/* Opaque CC Inline Subtitle Editor (zero ghosting!) */
.bs-inline-sub-bar {
  padding: 9px 11px;
  background: var(--bs-surface-1);
  border-top: 1px solid var(--bs-amber-border);
  border-bottom: 1px solid var(--bs-border);
}

.bs-inline-sub-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.bs-cc-edit-badge {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--bs-amber);
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  border-radius: 5px;
  padding: 1px 7px;
}

.bs-inline-sub-edit {
  width: 100%;
  background: var(--bs-inline-edit-bg);
  color: #F8F4F0;
  border: 1.5px solid var(--bs-amber);
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.45;
  resize: vertical;
}

.bs-wysiwyg-footer {
  background: #141216;
  color: rgba(248, 244, 240, 0.78);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 16px;
  font-size: 12px;
  border-bottom-left-radius: 10px;
  border-bottom-right-radius: 10px;
}

.bs-hidden-tray {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.bs-hidden-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 7px;
  background: var(--bs-surface-2);
  border: 1px dashed var(--bs-border-strong);
  font-size: 11.5px;
  color: var(--bs-text-secondary);
}

/* Two-Row Bottom Workbench Control Bar */
.bs-wysiwyg-toolbar {
  padding: 10px 16px 12px;
  background: var(--bs-surface-1);
  border-top: 1px solid var(--bs-border);
  display: flex;
  flex-direction: column;
  gap: 9px;
  flex-shrink: 0;
}

.bs-tb-row-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.bs-tb-row-bottom {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--bs-border);
}

.bs-tb-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bs-tb-slider {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 8px;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  font-size: 11.5px;
  color: var(--bs-text-secondary);
}

.bs-tb-slider input[type="range"] {
  width: 78px;
  accent-color: var(--bs-accent);
  cursor: pointer;
}

.bs-tb-slider-val {
  color: var(--bs-amber);
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  min-width: 34px;
  text-align: right;
}

.bs-tb-footer-input {
  width: 190px;
  background: var(--bs-inset);
  color: var(--bs-text-primary);
  border: 1px solid var(--bs-border);
  border-radius: 7px;
  padding: 5px 8px;
  font-size: 11.5px;
}

.bs-tb-toggle-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 9px;
  border-radius: 8px;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  font-size: 11.5px;
  color: var(--bs-text-primary);
  cursor: pointer;
}

/* Confirmation Modal (Clear Stitch / Start New Stitch) */
.bs-confirm-backdrop {
  position: fixed;
  inset: 0;
  background: var(--bs-backdrop);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: calc(14px + var(--bs-site-header-offset, 0px)) 18px 14px;
  pointer-events: auto;
  z-index: 120;
}

.bs-confirm-modal {
  width: min(360px, 92vw);
  background: var(--bs-surface-1);
  border: 1px solid var(--bs-border-strong);
  border-top: 2px solid var(--bs-accent);
  border-radius: 14px;
  padding: 18px;
  box-shadow: var(--bs-shadow-modal);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.bs-confirm-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--bs-text-primary);
}

.bs-confirm-body {
  font-size: 12.5px;
  color: var(--bs-text-secondary);
  line-height: 1.55;
}

.bs-confirm-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-top: 4px;
}

.bs-confirm-hint {
  font-size: 11px;
  color: var(--bs-text-muted);
  text-align: center;
}

/* =====================================================================
   PUBLIC UGC A-B FILMSTRIP CLIP BAR (04a & 04c: docked right above bottom progress bar!)
   ===================================================================== */
.bs-clip-bar {
  position: absolute;
  left: 50%;
  bottom: 52px;
  top: auto;
  transform: translateX(-50%);
  width: min(760px, calc(100% - 28px));
  background: var(--bs-surface-float);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1px solid var(--bs-border-float);
  border-radius: 14px;
  padding: 7px 12px;
  box-shadow: var(--bs-shadow-panel);
  pointer-events: auto;
  z-index: 70;
  display: flex;
  flex-direction: column;
  gap: 5px;
  overflow: hidden;
}

/* R3-P2-3: 3-zone ClipBar layout — pinned header (Dock/Close) + scrollable middle body + pinned primary Save/Cancel bar */
.bs-clip-head {
  flex-shrink: 0;
}

.bs-clip-scroll-body {
  display: flex;
  flex-direction: column;
  gap: 5px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
}

.bs-clip-primary-bar {
  display: flex;
  flex-direction: column;
  gap: 5px;
  flex-shrink: 0;
}

.bs-clip-bar .bs-seg-well {
  flex-wrap: wrap;
  max-width: 100%;
}

.bs-clip-bar.bs-clip-external {
  position: fixed;
  transform: none;
  right: auto;
  width: min(860px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  overflow: hidden;
  border-top: 2px solid var(--bs-accent);
  border-radius: 12px;
  padding: 7px 12px;
  gap: 4px;
  z-index: 2147483001;
}

.bs-clip-bar.bs-clip-compact {
  width: min(740px, calc(100% - 16px));
  padding: 6px 9px;
  gap: 4px;
  overflow: hidden;
}

.bs-clip-bar.bs-clip-compact .bs-clip-scroll-body {
  gap: 4px;
}

.bs-clip-bar.bs-clip-compact .bs-clip-controls-row,
.bs-clip-bar.bs-clip-compact .bs-clip-points,
.bs-clip-bar.bs-clip-compact .bs-clip-foot {
  gap: 5px;
}

.bs-clip-bar.bs-clip-compact .bs-step-btn {
  padding: 3px 6px;
}

.bs-clip-bar.bs-clip-compact .bs-time-input {
  width: 58px;
  padding: 3px 4px;
}

.bs-clip-bar.bs-clip-ultra-narrow {
  padding: 5px 7px;
  gap: 4px;
  max-width: calc(100vw - 16px);
}

.bs-clip-bar.bs-clip-ultra-narrow .bs-amber-pill {
  display: none;
}

.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-head,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-head-right,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-scroll-body,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-controls-row,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-points,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-actions,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-foot {
  gap: 4px;
}

.bs-clip-bar.bs-clip-ultra-narrow .bs-seg-btn {
  padding: 3px 6px;
  font-size: 11px;
}

.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-primary-bar {
  padding-top: 3px;
  border-top: 1px solid var(--bs-border);
}

.bs-clip-bar.bs-clip-ultra-narrow .bs-btn {
  padding: 4px 8px;
  font-size: 11.5px;
}

.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-stream {
  font-size: 10.5px;
  padding: 2px 6px;
}

.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-quality-select,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-quality-cap-label,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-quality-cap-static {
  font-size: 11px;
  padding: 2px 18px 2px 7px;
}
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-quality-cap-label,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-quality-cap-static {
  min-width: 0;
  padding: 2px 7px;
}

/* P2-R5-3 & P2-R4-3: Ultra-short viewport micro mode (e.g. 930x235 with bottom subtitles):
   - Collapsed (default): single horizontal ribbon (~42px tall) exposing A-B summary, Preview, Save,
     Dock toggle, Expand, and Close on the first screen with ZERO scrolling & ZERO subtitle overlap!
   - Expanded (via Expand button): reveals slider & steppers inside bounded scrollable safe band. */
.bs-micro-range-pill {
  display: none;
  font-size: 11px;
  font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  color: var(--bs-amber);
  white-space: nowrap;
}

.bs-clip-bar.bs-clip-micro {
  padding: 5px 10px;
  gap: 5px;
  overflow: hidden;
}

.bs-clip-bar.bs-clip-micro .bs-micro-range-pill {
  display: inline-flex;
  align-items: center;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) {
  width: min(880px, calc(100% - 20px));
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  overflow: hidden;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-scroll-body {
  display: none !important;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-primary-bar {
  display: contents;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-title {
  font-size: 12px;
  white-space: nowrap;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-head {
  flex: 1 1 auto;
  min-width: 0;
  gap: 6px;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-amber-pill,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-stream,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-stream-group,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) [data-role="clip-toggle-engine-btn"],
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) [data-role="clip-loop-btn"],
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-film-well,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-seg-well,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-presets,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-points,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-foot,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-perm-hint {
  display: none;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-controls-row {
  flex: 0 0 auto;
  gap: 5px;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-actions {
  flex: 0 0 auto;
  width: auto;
  gap: 5px;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-actions .bs-btn.primary {
  margin-left: 0;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-btn.primary,
.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-btn.danger-ghost {
  padding: 4px 10px;
  font-size: 11.5px;
}

.bs-clip-bar.bs-clip-micro:not(.is-micro-expanded) .bs-clip-progress {
  flex: 1 0 100%;
  padding: 4px 8px;
  gap: 3px;
}

/* R4-P2-5: Ultra-narrow + ultra-short fullscreen micro ribbon (e.g. 295x235):
   strictly <= 56px total height across max 2 crisp rows while keeping A-B summary,
   Dock, Expand, Close, Preview, and Save clip (MP4) 100% visible & hit-testable! */
.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) {
  padding: 3px 6px;
  gap: 2px 4px;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-clip-title > svg,
.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-clip-title-text {
  display: none;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-clip-head {
  flex: 1 1 100%;
  flex-wrap: nowrap;
  gap: 4px;
  min-height: 20px;
  min-width: 0;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-clip-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  flex-wrap: nowrap;
  gap: 4px;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-micro-range-pill {
  display: block;
  flex: 0 1 auto;
  font-size: 9.5px;
  padding: 1px 4px;
  line-height: 1.25;
  max-width: 100%;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-clip-head-right {
  flex: 0 0 auto;
  flex-wrap: nowrap;
  gap: 4px;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-link-btn {
  font-size: 10.5px;
  line-height: 1.2;
  padding: 1px 2px;
  white-space: nowrap;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) [data-role="clip-close-btn"] {
  width: 20px;
  height: 20px;
  min-width: 20px;
  min-height: 20px;
  padding: 0;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-clip-actions {
  flex: 1 1 100%;
  width: 100%;
  flex-wrap: nowrap;
  justify-content: flex-end;
  gap: 4px;
}

.bs-clip-bar.bs-clip-micro.bs-clip-ultra-narrow:not(.is-micro-expanded) .bs-clip-actions .bs-btn {
  padding: 2px 7px;
  font-size: 11px;
  line-height: 1.2;
  min-height: 21px;
  white-space: nowrap;
}

.bs-clip-bar.bs-clip-micro .bs-film-well {
  padding: 2px 10px 2px;
}

.bs-clip-bar.bs-clip-micro .bs-range-slider {
  height: 40px;
  padding: 24px 6px 2px;
}

.bs-clip-bar.bs-clip-micro .bs-film-ticks {
  display: none;
}

.bs-clip-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.bs-clip-title {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--bs-text-primary);
}

.bs-clip-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.bs-clip-stream-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.bs-clip-stream {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--bs-teal-soft);
  border: 1px solid var(--bs-teal-border);
  color: var(--bs-teal);
  white-space: nowrap;
}

.bs-clip-quality-select {
  appearance: none;
  -webkit-appearance: none;
  background-color: var(--bs-surface-2);
  background-image: var(--bs-select-chevron);
  background-repeat: no-repeat;
  background-position: right 7px center;
  background-size: 11px 11px;
  color: var(--bs-text-primary);
  border: 1px solid var(--bs-teal-border);
  border-radius: 999px;
  padding: 3px 22px 3px 9px;
  font-size: 11.5px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}

:host([data-theme="light"]) .bs-clip-quality-select,
:host([data-theme="light"]) .bs-clip-quality-cap-label,
:host([data-theme="light"]) .bs-clip-quality-cap-static {
  background-color: var(--bs-surface-1);
}

.bs-clip-quality-select:hover:not(:disabled) {
  border-color: var(--bs-teal);
}

.bs-clip-quality-select:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.bs-clip-quality-cap-label,
.bs-clip-quality-cap-static {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  min-width: 72px;
  background-color: var(--bs-surface-2);
  color: var(--bs-text-primary);
  border: 1px solid var(--bs-teal-border);
  border-radius: 999px;
  padding: 3px 9px;
  font-size: 11.5px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
  opacity: 1;
}

.bs-clip-quality-cap-label {
  cursor: pointer;
}

.bs-clip-quality-cap-static {
  cursor: default;
  pointer-events: none;
}

.bs-clip-quality-cap-label[aria-disabled="true"] {
  cursor: default;
}

.bs-clip-quality-cap-label:hover {
  border-color: var(--bs-teal);
}

.bs-clip-quality-cap-banner {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
  max-width: 100%;
  padding: 0 6px 0 7px;
  height: 20px;
  box-sizing: border-box;
  border-radius: 999px;
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  color: var(--bs-amber);
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
}

.bs-clip-quality-cap-banner.is-compact {
  flex: 0 1 auto;
  margin-left: auto;
}

.bs-clip-quality-cap-banner.is-highlighted {
  box-shadow: 0 0 0 2px var(--bs-amber);
}

.bs-clip-quality-cap-text {
  min-width: 0;
  overflow: visible;
  white-space: nowrap;
  flex: 0 1 auto;
}

.bs-clip-quality-cap-switch {
  flex-shrink: 0;
  appearance: none;
  border: 1px solid var(--bs-accent-border);
  background: var(--bs-accent-soft);
  color: var(--bs-accent-fg);
  border-radius: 999px;
  padding: 0 8px;
  height: 16px;
  font-size: 11px;
  font-weight: 700;
  line-height: 16px;
  cursor: pointer;
  white-space: nowrap;
  font-family: inherit;
}

.bs-clip-quality-cap-switch:hover:not(:disabled) {
  background: var(--bs-accent);
  border-color: var(--bs-accent);
  color: var(--bs-accent-text);
}

.bs-clip-quality-cap-switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.bs-clip-perm-hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--bs-text-muted);
  white-space: nowrap;
  overflow: visible;
}

.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-perm-hint {
  font-size: 10.5px;
  flex: 1 1 auto;
  min-width: 0;
}

.bs-clip-actions .bs-clip-perm-hint:not([hidden]) {
  margin-left: auto;
}

.bs-clip-actions .bs-clip-perm-hint:not([hidden]) + .bs-btn.primary {
  margin-left: 0;
}

/* Filmstrip Ruler Well */
.bs-film-well {
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  border-radius: 10px;
  padding: 4px 12px 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  box-shadow: var(--bs-shadow-inset);
}

.bs-range-slider {
  position: relative;
  height: 48px;
  display: flex;
  align-items: center;
  user-select: none;
  touch-action: none;
  padding: 28px 6px 2px;
}

.bs-range-track {
  position: relative;
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: var(--bs-border-strong);
}

.bs-range-selection {
  position: absolute;
  top: 0;
  bottom: 0;
  min-width: 6px;
  border-radius: 999px;
  background: var(--bs-accent);
  opacity: 0.85;
  cursor: grab;
  z-index: 1;
}

.bs-range-selection:active {
  cursor: grabbing;
}

.bs-range-playhead {
  position: absolute;
  top: -4px;
  bottom: -4px;
  width: 2px;
  background: var(--bs-text-primary);
  pointer-events: none;
  border-radius: 2px;
  z-index: 2;
}

/* Solid A/B Flag Handles (strictly below duration pill -> 0 overlap even on 15s/330s short ranges!) */
.bs-range-thumb {
  position: absolute;
  top: 50%;
  width: 17px;
  height: 24px;
  transform: translate(calc(-50% + var(--bs-thumb-dx, 0px)), -62%);
  border: none;
  background: transparent;
  cursor: ew-resize;
  padding: 0;
  z-index: 4;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.bs-flag-head {
  width: 17px;
  height: 14px;
  border-radius: 4px;
  background: var(--bs-accent);
  color: #FFFFFF;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 14px;
  text-align: center;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
}

.bs-flag-stem {
  width: 3px;
  height: 10px;
  border-radius: 2px;
  background: var(--bs-accent);
  border: 0.5px solid rgba(255, 255, 255, 0.75);
}

.bs-range-thumb:hover:not(:disabled) .bs-flag-head {
  background: var(--bs-accent-deep);
}

.bs-range-thumb.is-preview-focus .bs-flag-head {
  box-shadow: 0 0 0 2px var(--bs-amber), 0 2px 6px rgba(0, 0, 0, 0.35);
}

.bs-range-thumb.is-preview-focus .bs-flag-stem {
  box-shadow: 0 0 0 1px var(--bs-amber);
}

/* Centered Amber Duration Move Grip (strictly above A/B flag heads!) */
.bs-range-move-grip {
  position: absolute;
  top: -36px;
  transform: translateX(-50%);
  min-width: 46px;
  height: 18px;
  border-radius: 6px;
  border: 1px solid var(--bs-amber-border);
  background: var(--bs-amber-soft);
  color: var(--bs-amber);
  font-size: 10.5px;
  font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  z-index: 5;
  padding: 0 7px;
}

.bs-range-move-grip:active:not(:disabled) {
  cursor: grabbing;
}

.bs-film-ticks {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10px;
  color: var(--bs-text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  padding: 0 2px;
}

/* Clip Controls Row */
.bs-clip-controls-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-clip-points {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.bs-point-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}

.bs-point-label {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--bs-text-secondary);
}

.bs-time-input {
  width: 64px;
  background: var(--bs-inset);
  color: var(--bs-text-primary);
  border: 1px solid var(--bs-border);
  border-radius: 6px;
  padding: 4px 5px;
  font-size: 11.5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.bs-step-btn {
  border: 1px solid var(--bs-border);
  background: var(--bs-surface-2);
  color: var(--bs-text-primary);
  border-radius: 6px;
  padding: 4px 7px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.bs-step-btn:hover:not(:disabled) {
  border-color: var(--bs-border-strong);
}

.bs-step-btn.is-active-amber {
  background: var(--bs-amber-soft);
  border-color: var(--bs-amber-border);
  color: var(--bs-amber);
  font-weight: 600;
}

.bs-step-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.bs-clip-actions {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-width: 0;
  width: 100%;
}

.bs-clip-actions .bs-btn.primary {
  margin-left: auto;
  flex-shrink: 0;
}

.bs-clip-bar.bs-clip-compact .bs-clip-actions,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-actions {
  flex-wrap: wrap;
}

.bs-clip-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: nowrap;
  min-width: 0;
}

.bs-point-group.is-preview-focus .bs-point-label {
  color: var(--bs-amber);
}

.bs-point-group.is-preview-focus .bs-time-input {
  border-color: var(--bs-amber-border);
}

.bs-clip-preview-pill {
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  color: var(--bs-amber);
  max-width: 100%;
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  white-space: nowrap;
}

.bs-clip-status {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 8px;
  font-size: 11.5px;
  color: var(--bs-text-secondary);
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  width: 100%;
  min-height: 20px;
}

.bs-clip-status:has(.bs-clip-err) {
  flex-wrap: wrap;
}

.bs-clip-bar.bs-clip-compact .bs-clip-foot,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-foot {
  flex-wrap: wrap;
}

.bs-clip-bar.bs-clip-compact .bs-clip-status,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-status {
  flex-wrap: wrap;
  overflow: visible;
  height: auto;
  row-gap: 4px;
}

.bs-clip-bar.bs-clip-compact .bs-clip-preview-pill,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-preview-pill {
  overflow: visible;
  flex: 0 0 auto;
}

.bs-clip-bar.bs-clip-compact [data-role="clip-frame-preview-restore-btn"],
.bs-clip-bar.bs-clip-ultra-narrow [data-role="clip-frame-preview-restore-btn"] {
  flex: 0 0 auto;
  white-space: nowrap;
}

.bs-clip-bar.bs-clip-compact .bs-clip-quality-cap-banner,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-quality-cap-banner {
  flex: 1 1 100%;
  margin-left: 0;
  height: auto;
  min-height: 20px;
  flex-wrap: wrap;
  row-gap: 4px;
}

.bs-clip-bar.bs-clip-compact .bs-clip-quality-cap-text,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-quality-cap-text {
  white-space: normal;
  overflow: visible;
  flex: 1 1 auto;
}

.bs-clip-bar.bs-clip-compact .bs-clip-quality-cap-switch,
.bs-clip-bar.bs-clip-ultra-narrow .bs-clip-quality-cap-switch {
  flex: 0 0 auto;
}

.bs-clip-err {
  color: var(--bs-crimson);
  font-weight: 600;
}

.bs-inline-field-err {
  font-size: 11px;
  color: var(--bs-crimson);
  margin-left: 2px;
}

.bs-clip-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border-radius: 10px;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
}

.bs-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-progress-pct {
  font-size: 13px;
  font-weight: 700;
  color: var(--bs-accent-fg);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.bs-progress-text {
  font-size: 12px;
  color: var(--bs-text-primary);
}

.bs-progress-track {
  width: 100%;
  height: 7px;
  border-radius: 999px;
  background: var(--bs-border-strong);
  overflow: hidden;
}

.bs-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--bs-accent), var(--bs-amber));
  transition: width 0.15s ease;
  border-radius: 999px;
}

.bs-progress-fill.indeterminate {
  width: 40% !important;
  animation: bs-indeterminate 1.2s ease-in-out infinite;
}

@keyframes bs-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(260%); }
}

.bs-clip-fallback {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 10px;
  background: var(--bs-teal-soft);
  border: 1px solid var(--bs-teal-border);
  color: var(--bs-text-primary);
  font-size: 12px;
}

.bs-clip-compliance-card .bs-clip-head {
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px;
}

.bs-clip-compliance-card .bs-clip-title {
  flex: 1 1 auto;
  min-width: 0;
  flex-wrap: wrap;
  white-space: normal;
}

.bs-clip-compliance-card [data-role="clip-close-btn"] {
  flex-shrink: 0;
}

.bs-compliance-banner {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--bs-amber-soft);
  border: 1px solid var(--bs-amber-border);
  color: var(--bs-amber);
  font-size: 12px;
  line-height: 1.5;
  min-width: 0;
  word-break: normal;
  overflow-wrap: break-word;
}

.bs-compliance-banner svg {
  flex-shrink: 0;
  margin-top: 2px;
}

.bs-clip-details {
  font-size: 11.5px;
  color: var(--bs-text-secondary);
}

.bs-clip-details summary {
  cursor: pointer;
}

.bs-clip-details pre {
  margin: 4px 0 0;
  white-space: pre-wrap;
  word-break: break-all;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

/* =====================================================================
   INLINE QUICK SETTINGS MODAL (04b & 04d)
   ===================================================================== */
.bs-settings-modal {
  width: min(384px, 94vw);
  max-height: min(88vh, calc(100vh - var(--bs-site-header-offset, 0px) - 28px));
  background: var(--bs-surface-1);
  border: 1px solid var(--bs-border-strong);
  border-top: 2px solid var(--bs-accent);
  border-radius: 14px;
  box-shadow: var(--bs-shadow-modal);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.bs-settings-body {
  padding: 14px 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
}

.bs-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.bs-field-label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  font-weight: 500;
  color: var(--bs-text-secondary);
}

.bs-field-label strong {
  color: var(--bs-amber);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.bs-field input[type="range"] {
  width: 100%;
  accent-color: var(--bs-accent);
}

.bs-filename-sample {
  padding: 6px 9px;
  border-radius: 7px;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  font-size: 11px;
  color: var(--bs-amber);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  word-break: break-all;
}

.bs-shortcut-box {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}

.bs-shortcut-chip {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--bs-inset);
  border: 1px solid var(--bs-border);
  font-size: 11.5px;
  color: var(--bs-text-secondary);
}

.bs-shortcut-chip kbd {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--bs-text-primary);
  background: var(--bs-surface-2);
  border: 1px solid var(--bs-border);
  border-radius: 4px;
  padding: 1px 5px;
}

.bs-sub-note {
  font-size: 11px;
  color: var(--bs-text-muted);
  margin-top: 2px;
}

.bs-settings-footer-pill {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 11px;
  border-radius: 9px;
  background: var(--bs-teal-soft);
  border: 1px solid var(--bs-teal-border);
  color: var(--bs-teal);
  font-size: 11.5px;
  font-weight: 600;
}

@media (max-width: 720px) {
  .bs-clip-bar {
    bottom: 44px;
    padding: 8px 10px;
    gap: 5px;
  }
  .bs-stitch-capsule-wrap {
    right: 8px;
    top: 46px;
    max-width: calc(100% - 16px);
  }
  .bs-stitch-compact-badge {
    right: 8px;
    top: 46px;
    max-width: calc(100% - 16px);
  }
  .bs-wysiwyg-stage {
    padding: 16px 14px 24px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .bs-toast,
  .bs-seam-handle,
  .bs-progress-fill,
  .bs-switch-track,
  .bs-switch-track::after {
    transition: none !important;
    animation: none !important;
  }
}
`
