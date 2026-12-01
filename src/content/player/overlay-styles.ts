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
  max-width: min(380px, calc(100% - 32px));
}

.bs-toast {
  background: rgba(18, 21, 28, 0.9);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: #f8fafc;
  padding: 9px 14px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.36);
  font-size: 13px;
  font-weight: 500;
  opacity: 0;
  transform: translateY(-6px);
  transition: opacity 0.18s ease, transform 0.18s ease;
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

/* Micro-menu above player button */
.bs-micro-menu {
  position: fixed;
  min-width: 224px;
  background: rgba(20, 22, 29, 0.94);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  padding: 6px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48);
  pointer-events: auto;
  z-index: 80;
  user-select: none;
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

/* Floating Stitch Capsule (bottom-right) */
.bs-stitch-capsule-wrap {
  position: absolute;
  right: 16px;
  bottom: 66px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  pointer-events: auto;
  z-index: 65;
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

.bs-stitch-capsule {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px 7px 12px;
  border-radius: 999px;
  background: rgba(18, 21, 28, 0.92);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
}

.bs-capsule-label {
  font-size: 12.5px;
  color: #e2e8f0;
  white-space: nowrap;
}

.bs-capsule-label strong {
  color: #fb7299;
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
}

.bs-cap-btn:hover {
  background: rgba(255, 255, 255, 0.16);
}

.bs-cap-btn.primary {
  background: #fb7299;
  border-color: #fb7299;
  color: #fff;
  font-weight: 600;
}

.bs-cap-btn.primary:hover {
  background: #f55c88;
}

.bs-cap-icon {
  border: none;
  background: transparent;
  color: rgba(226, 232, 240, 0.7);
  width: 24px;
  height: 24px;
  border-radius: 50%;
  cursor: pointer;
}

.bs-cap-icon:hover {
  background: rgba(255, 255, 255, 0.12);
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

/* Modal Backdrop & Stitch Workbench */
.bs-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(8, 10, 14, 0.72);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  pointer-events: auto;
  z-index: 100;
}

.bs-stitch-modal {
  width: min(1120px, 96vw);
  height: min(86vh, 840px);
  background: #14171f;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 14px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.bs-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  background: #191d27;
  border-bottom: 1px solid rgba(255, 255, 255, 0.09);
}

.bs-modal-title {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 14.5px;
  font-weight: 600;
}

.bs-badge {
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(251, 114, 153, 0.2);
  color: #fb7299;
}

.bs-modal-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bs-modal-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 380px 1fr;
}

.bs-stitch-left {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid rgba(255, 255, 255, 0.08);
  background: #161a23;
}

.bs-control-box {
  padding: 12px 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bs-ctrl-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.bs-ctrl-row label {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #cbd5e1;
}

.bs-ctrl-row input[type="range"] {
  width: 100%;
  accent-color: #fb7299;
}

.bs-ctrl-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.bs-select-label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  color: #94a3b8;
}

.bs-select-label select,
.bs-mini-select {
  background: #0f1218;
  color: #f1f5f9;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 6px;
  padding: 4px 6px;
  font-size: 12px;
}

.bs-ctrl-checks {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #e2e8f0;
  cursor: pointer;
}

.bs-check input[type="checkbox"] {
  accent-color: #fb7299;
}

.bs-text-input,
.bs-sub-input {
  width: 100%;
  background: #0f1218;
  color: #f8fafc;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 12px;
}

.bs-frames-header {
  padding: 8px 14px 4px;
  font-size: 11.5px;
  color: #94a3b8;
}

.bs-frames-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.bs-frame-card {
  background: #1d222e;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 9px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.bs-frame-card.is-main {
  border-color: rgba(251, 114, 153, 0.5);
}

.bs-frame-card.is-hidden {
  opacity: 0.48;
}

.bs-frame-card.is-dragging {
  opacity: 0.4;
}

.bs-frame-card.is-drag-over {
  border-color: #38bdf8;
  box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.25);
}

.bs-frame-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.bs-frame-idx {
  font-size: 11.5px;
  color: #cbd5e1;
  cursor: grab;
  user-select: none;
}

.bs-frame-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.bs-mini-btn {
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.06);
  color: #e2e8f0;
  border-radius: 5px;
  padding: 2px 6px;
  font-size: 11px;
  cursor: pointer;
}

.bs-mini-btn:hover {
  background: rgba(255, 255, 255, 0.15);
}

.bs-mini-btn.active {
  background: rgba(251, 114, 153, 0.25);
  border-color: rgba(251, 114, 153, 0.6);
  color: #fda4af;
}

.bs-mini-btn.danger:hover {
  background: rgba(239, 68, 68, 0.3);
  color: #fecaca;
}

.bs-thumb-wrap {
  position: relative;
  width: 100%;
  border-radius: 6px;
  overflow: hidden;
  background: #0b0d12;
  user-select: none;
}

.bs-thumb-wrap img {
  display: block;
  width: 100%;
  height: auto;
  max-height: 190px;
  object-fit: contain;
}

.bs-main-pill {
  position: absolute;
  left: 6px;
  top: 6px;
  padding: 2px 7px;
  border-radius: 4px;
  background: rgba(251, 114, 153, 0.88);
  color: #fff;
  font-size: 10.5px;
  font-weight: 600;
}

.bs-crop-shade {
  position: absolute;
  left: 0;
  right: 0;
  background: rgba(0, 0, 0, 0.56);
  pointer-events: none;
}

.bs-crop-shade.top {
  top: 0;
}

.bs-crop-shade.bottom {
  bottom: 0;
}

.bs-crop-line {
  position: absolute;
  left: 0;
  right: 0;
  height: 2px;
  background: #ef4444;
  cursor: ns-resize;
  z-index: 4;
  transform: translateY(-1px);
}

.bs-crop-line::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: -7px;
  bottom: -7px;
}

.bs-crop-handle {
  position: absolute;
  right: 4px;
  top: -10px;
  background: #ef4444;
  color: #fff;
  font-size: 10px;
  padding: 0 5px;
  border-radius: 3px;
  line-height: 16px;
  pointer-events: none;
}

.bs-crop-line.bottom .bs-crop-handle {
  left: 4px;
  right: auto;
}

.bs-crop-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: #94a3b8;
}

.bs-stitch-right {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: #0f1218;
}

.bs-preview-bar {
  padding: 10px 16px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  background: #141821;
}

.bs-preview-meta {
  font-size: 12px;
  color: #cbd5e1;
}

.bs-preview-warn {
  font-size: 11.5px;
  color: #fcd34d;
  background: rgba(245, 158, 11, 0.16);
  border: 1px solid rgba(245, 158, 11, 0.35);
  border-radius: 6px;
  padding: 3px 8px;
}

.bs-preview-stage {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  background-image: radial-gradient(rgba(255, 255, 255, 0.06) 1px, transparent 1px);
  background-size: 16px 16px;
}

.bs-preview-canvas {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
}

.bs-export-bar {
  padding: 12px 16px;
  border-top: 1px solid rgba(255, 255, 255, 0.09);
  background: #171b24;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
}

/* A-B Clip Bar above player progress bar */
.bs-clip-bar {
  position: absolute;
  left: 50%;
  bottom: 64px;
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

@media (max-width: 820px) {
  .bs-modal-body {
    grid-template-columns: 1fr;
    grid-template-rows: 1fr 1fr;
  }
  .bs-stitch-left {
    border-right: none;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }
}
`
