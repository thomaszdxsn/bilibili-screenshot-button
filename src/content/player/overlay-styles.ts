export const OVERLAY_SHADOW_CSS = `
:host {
  all: initial;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  color: #f3f5f8;
  font-size: 13px;
  line-height: 1.45;
  pointer-events: none;
  position: absolute;
  inset: 0;
  z-index: 2147483000;
  overflow: visible;
}

*, *::before, *::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

/* Toast (mounted inside fullscreen/player container) */
.bs-toast-stack {
  position: absolute;
  top: 16px;
  right: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 90;
  pointer-events: none;
  max-width: min(390px, calc(100% - 32px));
}

.bs-toast {
  background: rgba(18, 21, 28, 0.94);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: #f8fafc;
  padding: 9px 14px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
  font-size: 13px;
  font-weight: 500;
  opacity: 0;
  transform: translateY(-6px);
  transition: opacity 0.18s ease, transform 0.18s ease;
  display: flex;
  flex-direction: column;
  gap: 6px;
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

.bs-toast-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.bs-toast-btn {
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(255, 255, 255, 0.1);
  color: #f8fafc;
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.bs-toast-btn.primary {
  background: #d93b6a;
  border-color: #d93b6a;
  color: #ffffff;
}

.bs-toast-btn:hover {
  filter: brightness(1.08);
}

.bs-toast-close {
  border: none;
  background: transparent;
  color: rgba(226, 232, 240, 0.72);
  cursor: pointer;
  padding: 0 4px;
  font-size: 13px;
}

.bs-toast-detail {
  font-size: 11px;
  color: #cbd5e1;
}

.bs-toast-detail summary {
  cursor: pointer;
  color: #94a3b8;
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
  border-color: rgba(34, 197, 94, 0.45);
}

.bs-toast.error {
  border-color: rgba(248, 113, 113, 0.55);
  color: #fecaca;
}

.bs-toast.info {
  border-color: rgba(56, 189, 248, 0.45);
}

/* One-time gentle onboarding tip above split control button */
.bs-onboard-tip {
  position: fixed;
  box-sizing: border-box;
  background: rgba(20, 22, 29, 0.96);
  color: #f8fafc;
  border: 1px solid rgba(251, 114, 153, 0.55);
  border-radius: 9px;
  padding: 8px 11px;
  font-size: 12px;
  line-height: 1.4;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.48);
  pointer-events: auto;
  z-index: 82;
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: min(290px, calc(100vw - 16px));
}

.bs-onboard-tip span {
  min-width: 0;
  flex: 1 1 auto;
  overflow-wrap: anywhere;
}

.bs-onboard-tip button {
  flex: 0 0 auto;
  border: none;
  background: #d93b6a;
  color: #fff;
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

/* Micro-menu above player button (with continuous bottom hover bridge) */
.bs-micro-menu {
  position: fixed;
  min-width: 236px;
  background: rgba(20, 22, 29, 0.96);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 10px;
  padding: 6px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.52);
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
  padding: 7px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: #f1f5f9;
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
  transition: background 0.12s ease;
}

.bs-menu-item:hover:not(:disabled) {
  background: rgba(251, 114, 153, 0.18);
  color: #ffffff;
}

.bs-menu-item.is-disabled {
  opacity: 0.5;
}

.bs-menu-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bs-menu-kbd {
  font-size: 11px;
  color: rgba(226, 232, 240, 0.62);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.bs-menu-divider {
  height: 1px;
  background: rgba(255, 255, 255, 0.1);
  margin: 5px 4px;
}

/* Floating Stitch Capsule with Live Mini-Preview (docked top-right to keep bottom-center subtitles & player bar clear) */
.bs-stitch-capsule-wrap {
  position: absolute;
  right: 14px;
  top: 56px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  pointer-events: auto;
  z-index: 65;
  max-width: calc(100% - 28px);
}

.bs-capsule-notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  background: rgba(30, 41, 59, 0.94);
  border: 1px solid rgba(251, 191, 36, 0.42);
  color: #fef3c7;
  font-size: 12px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
}

.bs-capsule-notice button {
  border: none;
  border-radius: 5px;
  padding: 3px 8px;
  font-size: 11.5px;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.14);
  color: #fff;
}

.bs-capsule-notice button.danger {
  background: rgba(239, 68, 68, 0.32);
  color: #fecaca;
}

.bs-mini-preview-card {
  width: 214px;
  background: rgba(18, 21, 28, 0.94);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 10px;
  overflow: hidden;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.48);
  cursor: pointer;
  transition: border-color 0.15s ease;
}

.bs-mini-preview-card:hover {
  border-color: rgba(251, 114, 153, 0.65);
}

.bs-mini-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 8px;
  font-size: 11px;
  color: #cbd5e1;
  background: rgba(255, 255, 255, 0.04);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.bs-mini-dim {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #94a3b8;
  font-size: 10.5px;
}

.bs-mini-preview-scroll {
  max-height: 156px;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  justify-content: center;
  background: #0b0d12;
}

.bs-mini-preview-canvas {
  width: 100%;
  height: auto;
  display: block;
  border-radius: 4px;
}

.bs-stitch-capsule {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 999px;
  background: rgba(18, 21, 28, 0.94);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.15);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}

.bs-cap-btn {
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease;
}

.bs-cap-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.18);
}

.bs-cap-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.bs-cap-btn.primary {
  background: #d93b6a;
  border-color: #d93b6a;
  color: #ffffff;
  font-weight: 600;
}

.bs-cap-btn.primary:hover:not(:disabled) {
  background: #c5305c;
}

.bs-cap-btn.recording {
  background: rgba(239, 68, 68, 0.88);
  border-color: #f87171;
  color: #fff;
  font-weight: 600;
  animation: bs-pulse 1.2s ease-in-out infinite;
}

@keyframes bs-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.55); }
  50% { box-shadow: 0 0 0 6px rgba(239, 68, 68, 0); }
}

.bs-cap-icon {
  border: none;
  background: transparent;
  color: rgba(226, 232, 240, 0.72);
  width: 24px;
  height: 24px;
  border-radius: 50%;
  cursor: pointer;
}

.bs-cap-icon:hover {
  background: rgba(255, 255, 255, 0.14);
  color: #fff;
}

/* Shared Buttons */
.bs-btn {
  border: 1px solid rgba(255, 255, 255, 0.15);
  background: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
  border-radius: 7px;
  padding: 6px 12px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, opacity 0.15s ease;
}

.bs-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.16);
}

.bs-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.bs-btn.primary {
  background: #fb7299;
  border-color: #fb7299;
  color: #fff;
  font-weight: 600;
}

.bs-btn.primary:hover:not(:disabled) {
  background: #f55c88;
}

.bs-btn.danger-ghost {
  border-color: rgba(248, 113, 113, 0.35);
  color: #fca5a5;
}

.bs-btn.danger-ghost:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.22);
}

.bs-btn-icon {
  border: none;
  background: rgba(255, 255, 255, 0.08);
  color: #e2e8f0;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  cursor: pointer;
}

.bs-btn-icon:hover {
  background: rgba(255, 255, 255, 0.18);
  color: #fff;
}

.bs-link-btn {
  border: none;
  background: transparent;
  color: #38bdf8;
  font-size: 12px;
  cursor: pointer;
  padding: 0 4px;
  text-decoration: underline;
}

/* Modal Backdrop & Single-Canvas WYSIWYG Workbench */
.bs-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(8, 10, 14, 0.76);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  pointer-events: auto;
  z-index: 100;
}

.bs-stitch-modal.bs-wysiwyg-modal {
  width: min(980px, 96vw);
  height: min(88vh, 880px);
  background: #13161e;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 14px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.62);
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
  background: #181c26;
  border-bottom: 1px solid rgba(255, 255, 255, 0.09);
}

.bs-modal-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
}

.bs-badge {
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(251, 114, 153, 0.2);
  color: #fb7299;
}

.bs-preview-meta {
  font-size: 12px;
  color: #94a3b8;
  font-weight: 400;
}

.bs-preview-warn {
  font-size: 11px;
  color: #fcd34d;
  background: rgba(245, 158, 11, 0.16);
  border: 1px solid rgba(245, 158, 11, 0.35);
  border-radius: 6px;
  padding: 2px 7px;
  font-weight: 400;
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
  padding: 20px 18px 28px;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  background-color: #0e1117;
  background-image: radial-gradient(rgba(255, 255, 255, 0.06) 1px, transparent 1px);
  background-size: 16px 16px;
}

.bs-wysiwyg-sheet {
  width: min(680px, 100%);
  display: flex;
  flex-direction: column;
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.58);
}

.bs-wysiwyg-slice {
  position: relative;
  width: 100%;
}

.bs-wysiwyg-slice.is-dragging {
  opacity: 0.42;
}

.bs-wysiwyg-slice.is-drag-over {
  outline: 2px solid #38bdf8;
  outline-offset: -2px;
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
  background: rgba(255, 255, 255, 0.06);
  border: 1px dashed rgba(255, 255, 255, 0.18);
  font-size: 11.5px;
  color: #94a3b8;
}

.bs-slice-viewport {
  position: relative;
  width: 100%;
  overflow: hidden;
  background: #090b10;
  user-select: none;
}

.bs-slice-img {
  position: absolute;
  left: 0;
  width: 100%;
  object-fit: cover;
  display: block;
  pointer-events: none;
}

.bs-slice-sub-preview {
  position: absolute;
  left: 50%;
  bottom: 8%;
  transform: translateX(-50%);
  max-width: 90%;
  text-align: center;
  font-size: 16px;
  font-weight: 600;
  color: #fff;
  white-space: pre-line;
  z-index: 3;
  cursor: text;
}

.bs-slice-sub-preview.outline {
  text-shadow: 0 0 4px #000, 0 1px 4px #000, -1px -1px 0 #000, 1px 1px 0 #000;
}

.bs-slice-sub-preview.capsule {
  background: rgba(10, 12, 16, 0.78);
  padding: 4px 12px;
  border-radius: 8px;
}

.bs-slice-hover-bar {
  position: absolute;
  top: 6px;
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

.bs-wysiwyg-slice:hover .bs-slice-hover-bar,
.bs-wysiwyg-slice:focus-within .bs-slice-hover-bar {
  opacity: 1;
}

.bs-slice-tag {
  background: rgba(15, 18, 25, 0.88);
  color: #f1f5f9;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
}

.bs-slice-btns {
  display: flex;
  align-items: center;
  gap: 4px;
  pointer-events: auto;
  background: rgba(15, 18, 25, 0.88);
  padding: 3px 5px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
}

.bs-mini-btn {
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.08);
  color: #f1f5f9;
  border-radius: 5px;
  padding: 2px 6px;
  font-size: 11px;
  cursor: pointer;
}

.bs-mini-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.2);
}

.bs-mini-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.bs-mini-btn.danger:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.35);
  color: #fecaca;
}

/* Hover red seam drag handles right on each WYSIWYG strip */
.bs-seam-handle {
  position: absolute;
  left: 0;
  right: 0;
  height: 3px;
  background: #ef4444;
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  opacity: 0.78;
  transition: opacity 0.14s ease;
  z-index: 8;
}

.bs-seam-handle::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: -9px;
  bottom: -9px;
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

.bs-seam-handle span {
  position: absolute;
  right: 10px;
  top: 3px;
  background: #dc2626;
  color: #fff;
  font-size: 10.5px;
  font-weight: 600;
  padding: 0 7px;
  border-radius: 3px;
  line-height: 17px;
  pointer-events: none;
}

.bs-seam-handle.bottom span {
  top: auto;
  bottom: 3px;
  left: 10px;
  right: auto;
}

.bs-inline-sub-bar {
  padding: 6px 8px;
  background: #1c212e;
  border-top: 1px solid rgba(251, 114, 153, 0.45);
}

.bs-inline-sub-edit {
  width: 100%;
  background: #0d1016;
  color: #fff;
  border: 1px solid rgba(251, 114, 153, 0.55);
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 12.5px;
}

.bs-wysiwyg-footer {
  background: #101218;
  color: rgba(255, 255, 255, 0.72);
  text-align: center;
  padding: 9px 14px;
  font-size: 12px;
}

/* Compact Single-Row Bottom Toolbar */
.bs-wysiwyg-toolbar {
  padding: 10px 14px;
  background: #181c26;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.bs-tb-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.bs-tb-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.bs-tb-slider {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: #cbd5e1;
}

.bs-tb-slider input[type="range"] {
  width: 72px;
  accent-color: #fb7299;
}

.bs-mini-select {
  background: #0f1218;
  color: #f1f5f9;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 6px;
  padding: 4px 6px;
  font-size: 11.5px;
}

.bs-tb-footer-input {
  width: 170px;
  background: #0f1218;
  color: #f8fafc;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 6px;
  padding: 4px 7px;
  font-size: 11.5px;
}

.bs-check {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: #e2e8f0;
  cursor: pointer;
}

.bs-check input[type="checkbox"] {
  accent-color: #fb7299;
}

/* A-B Clip Bar docked top-center so bottom-center subtitles and bottom player controls are never covered */
.bs-clip-bar {
  position: absolute;
  left: 50%;
  top: 12px;
  transform: translateX(-50%);
  width: min(760px, calc(100% - 28px));
  background: rgba(18, 21, 28, 0.94);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 12px;
  padding: 11px 14px;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.52);
  pointer-events: auto;
  z-index: 70;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

/* External fixed docking for short/narrow players (e.g. 460x205) so subtitles & controls have 0px overlap */
.bs-clip-bar.bs-clip-external {
  position: fixed;
  transform: none;
  width: min(720px, calc(100vw - 24px));
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 9px 12px;
  gap: 7px;
  z-index: 2147483001;
}

/* Compact scrollable internal fallback (e.g. short fullscreen viewport) staying above bottom subtitle/control zone */
.bs-clip-bar.bs-clip-compact {
  top: 6px;
  padding: 7px 10px;
  gap: 5px;
  max-height: calc(58% - 8px);
  overflow-y: auto;
}

.bs-clip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-clip-title {
  font-size: 13px;
  font-weight: 600;
  color: #f8fafc;
}

.bs-clip-title small {
  font-weight: 400;
  color: #94a3b8;
  margin-left: 6px;
}

.bs-clip-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bs-clip-stream {
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(56, 189, 248, 0.16);
  color: #7dd3fc;
}

.bs-clip-close {
  border: none;
  background: rgba(255, 255, 255, 0.08);
  color: #e2e8f0;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  cursor: pointer;
}

.bs-clip-close:hover {
  background: rgba(255, 255, 255, 0.18);
}

.bs-clip-points {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-point-group {
  display: flex;
  align-items: center;
  gap: 5px;
}

.bs-point-label {
  font-size: 12px;
  color: #cbd5e1;
  font-weight: 500;
}

.bs-time-input {
  width: 72px;
  background: #0d1016;
  color: #fff;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 6px;
  padding: 4px 6px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  text-align: center;
}

.bs-step-btn {
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.07);
  color: #f1f5f9;
  border-radius: 6px;
  padding: 4px 7px;
  font-size: 11.5px;
  cursor: pointer;
}

.bs-step-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.16);
}

.bs-step-btn.accent {
  border-color: rgba(251, 114, 153, 0.45);
  color: #fbcfe8;
}

.bs-point-arrow {
  color: #64748b;
  font-size: 12px;
}

.bs-clip-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.bs-clip-status {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: #cbd5e1;
}

.bs-clip-err {
  color: #fca5a5;
}

.bs-clip-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bs-progress-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
}

.bs-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, #fb7299, #38bdf8);
  transition: width 0.15s ease;
}

.bs-progress-text {
  font-size: 11.5px;
  color: #94a3b8;
}

.bs-clip-fallback {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.14);
  border: 1px solid rgba(245, 158, 11, 0.35);
  color: #fde68a;
  font-size: 12px;
}

/* Inline Quick Settings Modal */
.bs-settings-modal {
  width: min(390px, 94vw);
  background: #161a23;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 13px;
  box-shadow: 0 22px 56px rgba(0, 0, 0, 0.6);
  overflow: hidden;
}

.bs-settings-body {
  padding: 14px 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.bs-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.bs-field-label {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #cbd5e1;
}

.bs-field select {
  background: #0f1218;
  color: #f8fafc;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 7px;
  padding: 6px 8px;
  font-size: 12.5px;
}

.bs-field input[type="range"] {
  width: 100%;
  accent-color: #fb7299;
}

.bs-shortcut-box {
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 11.5px;
  color: #94a3b8;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px 10px;
}

/* Focus visibility & high-contrast primary buttons */
.bs-btn.primary {
  background: #d93b6a;
  border-color: #d93b6a;
  color: #ffffff;
  font-weight: 600;
}

.bs-btn.primary:hover:not(:disabled) {
  background: #c5305c;
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
textarea:focus-visible {
  outline: 2px solid #38bdf8;
  outline-offset: 2px;
}

/* Compact Stitch Counter Pill (when Clip Bar is active -> single primary panel) */
.bs-stitch-compact-badge {
  position: absolute;
  right: 16px;
  top: 56px;
  pointer-events: auto;
  z-index: 66;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(18, 21, 28, 0.92);
  color: #f8fafc;
  border-radius: 999px;
  padding: 5px 11px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4);
}

/* Recent CC Subtitles Picker inside Stitch Capsule */
.bs-cc-recent-panel {
  width: 260px;
  max-height: 170px;
  overflow-y: auto;
  background: rgba(18, 21, 28, 0.96);
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 10px;
  padding: 6px;
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.48);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bs-cc-recent-item {
  width: 100%;
  border: none;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.05);
  color: #f1f5f9;
  padding: 5px 8px;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
}

.bs-cc-recent-item:hover {
  background: rgba(217, 59, 106, 0.28);
}

.bs-cc-recent-ts {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #7dd3fc;
  flex-shrink: 0;
}

.bs-cc-recent-txt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Presets row (M2 Workbench & M3 Clip Bar) */
.bs-preset-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.bs-preset-btn {
  border: 1px solid rgba(255, 255, 255, 0.15);
  background: rgba(255, 255, 255, 0.06);
  color: #e2e8f0;
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 11.5px;
  cursor: pointer;
}

.bs-preset-btn.active,
.bs-preset-btn:hover:not(:disabled) {
  background: rgba(217, 59, 106, 0.28);
  border-color: rgba(251, 114, 153, 0.65);
  color: #ffffff;
}

/* M3 Visual Dual-Handle Range Slider with outward non-overlapping thumbs + top move grip */
.bs-range-slider {
  position: relative;
  height: 44px;
  display: flex;
  align-items: center;
  user-select: none;
  touch-action: none;
  padding: 24px 18px 6px;
}

.bs-range-track {
  position: relative;
  width: 100%;
  height: 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
}

.bs-range-selection {
  position: absolute;
  top: 0;
  bottom: 0;
  min-width: 6px;
  border-radius: 999px;
  background: linear-gradient(90deg, #d93b6a, #38bdf8);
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
  background: #f8fafc;
  pointer-events: none;
  border-radius: 2px;
  z-index: 2;
}

.bs-range-thumb {
  position: absolute;
  top: 50%;
  width: 16px;
  height: 20px;
  transform: translateY(-50%);
  border-radius: 5px;
  border: 2px solid #ffffff;
  background: #d93b6a;
  cursor: ew-resize;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
  padding: 0;
  z-index: 3;
}

.bs-range-thumb.start {
  margin-left: -16px;
  border-radius: 5px 2px 2px 5px;
}

.bs-range-thumb.end {
  margin-left: 0;
  border-radius: 2px 5px 5px 2px;
  background: #0284c7;
}

.bs-range-thumb:hover:not(:disabled) {
  filter: brightness(1.12);
}

.bs-range-move-grip {
  position: absolute;
  top: -22px;
  transform: translateX(-50%);
  min-width: 34px;
  height: 14px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.45);
  background: rgba(15, 23, 42, 0.94);
  color: #e2e8f0;
  font-size: 9.5px;
  line-height: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  z-index: 4;
  padding: 0 6px;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
}

.bs-range-move-grip:hover:not(:disabled) {
  border-color: #38bdf8;
  color: #ffffff;
}

.bs-range-move-grip:active:not(:disabled) {
  cursor: grabbing;
}

.bs-inline-field-err {
  font-size: 11px;
  color: #fca5a5;
  margin-left: 4px;
}

.bs-progress-fill.indeterminate {
  width: 40% !important;
  animation: bs-indeterminate 1.2s ease-in-out infinite;
}

@keyframes bs-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(260%); }
}

.bs-clip-details {
  font-size: 11.5px;
  color: #94a3b8;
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

.bs-sub-note {
  font-size: 11px;
  color: #94a3b8;
  margin-top: 4px;
}

.bs-mini-preview-card-btn {
  display: block;
  width: 214px;
  padding: 0;
  text-align: left;
  background: rgba(18, 21, 28, 0.94);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 10px;
  overflow: hidden;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.48);
  cursor: pointer;
  color: inherit;
}

.bs-mini-preview-card-btn:hover {
  border-color: rgba(251, 114, 153, 0.72);
}

.bs-slice-focus-btn {
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(15, 18, 24, 0.85);
  color: #e2e8f0;
  border-radius: 5px;
  padding: 2px 7px;
  font-size: 11px;
  cursor: pointer;
}

@media (max-width: 720px) {
  .bs-clip-bar {
    top: 8px;
    padding: 9px 10px;
    gap: 7px;
  }
  .bs-stitch-capsule-wrap {
    right: 8px;
    top: 48px;
  }
  .bs-mini-preview-card-btn {
    width: 176px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .bs-toast,
  .bs-seam-handle,
  .bs-progress-fill,
  .bs-cap-btn.recording {
    transition: none !important;
    animation: none !important;
  }
}
`
