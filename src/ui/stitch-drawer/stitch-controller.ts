import {
  buildStitchFilename,
  canvasToBlob,
  copyCanvasToClipboard,
  downloadBlob,
  formatDisplayTime
} from "../../core/exporter"
import { captureVideoFrame, getVideoMetadata } from "../../core/frame-capturer"
import {
  DEFAULT_STITCH_CONFIG,
  MAX_STITCH_FRAMES,
  MIN_SUBTITLE_SLICE_PCT,
  renderStitchedCanvas,
  resolveFrameCropRange,
  type ExportWidthMode,
  type GapStyle,
  type StitchConfig,
  type StitchFrame
} from "../../core/stitch-engine"
import { clampNumber, type SubtitleRenderStyle } from "../../shared/settings"

export interface StitchControllerDeps {
  getVideo: () => HTMLVideoElement | null
  getOverlayRoot: () => ShadowRoot
  showToast: (message: string, variant?: "success" | "info" | "error") => void
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function seekVideoAndWait(video: HTMLVideoElement, targetTime: number): Promise<void> {
  return new Promise((resolve) => {
    const safeTarget = Math.max(
      0,
      Math.min(Number.isFinite(video.duration) ? video.duration : targetTime, targetTime)
    )
    if (Math.abs(video.currentTime - safeTarget) < 0.03) {
      window.requestAnimationFrame(() => resolve())
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      video.removeEventListener("seeked", onSeeked)
      window.requestAnimationFrame(() => resolve())
    }
    const onSeeked = () => finish()
    video.addEventListener("seeked", onSeeked, { once: true })
    video.currentTime = safeTarget
    window.setTimeout(finish, 1800)
  })
}

export class StitchWorkbenchController {
  private frames: StitchFrame[] = []
  private config: StitchConfig = { ...DEFAULT_STITCH_CONFIG }
  private sourceVideoKey = ""
  private sourceTitle = ""
  private sourceUpName = ""
  private videoChangedNotice = false
  private capsuleVisible = false
  private modalOpen = false

  private capsuleEl: HTMLDivElement | null = null
  private modalEl: HTMLDivElement | null = null
  private previewRenderToken = 0
  private previewTimer: number | null = null
  private dragFrameId: string | null = null

  constructor(private readonly deps: StitchControllerDeps) {}

  public getFrameCount(): number {
    return this.frames.length
  }

  public isModalOpen(): boolean {
    return this.modalOpen
  }

  public async addCurrentFrame(): Promise<void> {
    const video = this.deps.getVideo()
    if (!video) {
      this.deps.showToast("未找到视频播放器", "error")
      return
    }
    if (this.frames.length >= MAX_STITCH_FRAMES) {
      this.deps.showToast(`台词队列已满（上限 ${MAX_STITCH_FRAMES} 帧），请先编辑或删减`, "info")
      this.capsuleVisible = true
      this.renderCapsule()
      return
    }

    try {
      const captured = captureVideoFrame(video, { overlaySubtitle: false })
      const blob = await canvasToBlob(captured.canvas, "png")
      const objectUrl = URL.createObjectURL(blob)
      const meta = getVideoMetadata()

      if (this.frames.length === 0) {
        this.sourceVideoKey = meta.videoKey
        this.sourceTitle = meta.title
        this.sourceUpName = meta.upName
        this.videoChangedNotice = false
        this.updateAttributionDefault(captured.currentTimeSec)
      }

      const frame: StitchFrame = {
        id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        blob,
        objectUrl,
        width: captured.width,
        height: captured.height,
        timestampSec: captured.currentTimeSec,
        subtitleText: captured.detectedSubtitle,
        subtitleEnabled: captured.detectedSubtitle.length > 0,
        isMain: this.frames.length === 0,
        hidden: false,
        customCrop: null
      }

      this.frames.push(frame)
      this.capsuleVisible = true
      this.renderCapsule()
      if (this.modalOpen) {
        this.renderModalContent()
        this.schedulePreviewRender()
      }

      const subHint = captured.detectedSubtitle ? "（已检测到外挂字幕）" : ""
      this.deps.showToast(
        `已加入台词队列 (${this.frames.length}/${MAX_STITCH_FRAMES})${subHint}`,
        "success"
      )
    } catch (err) {
      this.deps.showToast(
        err instanceof Error ? err.message : "抓取当前帧失败",
        "error"
      )
    }
  }

  public openOrStart(): void {
    if (this.frames.length === 0) {
      void this.addCurrentFrame()
      return
    }
    this.openWorkbench()
  }

  public openWorkbench(): void {
    if (this.frames.length === 0) {
      this.capsuleVisible = true
      this.renderCapsule()
      this.deps.showToast("请先按 Shift+S 或点击「+ 抓当前帧」收集画面", "info")
      return
    }
    this.modalOpen = true
    this.renderModal()
    this.schedulePreviewRender(true)
  }

  public closeWorkbench(): void {
    this.modalOpen = false
    if (this.modalEl) {
      this.modalEl.remove()
      this.modalEl = null
    }
    if (this.frames.length > 0) {
      this.capsuleVisible = true
      this.renderCapsule()
    }
  }

  public clearQueue(): void {
    for (const frame of this.frames) {
      URL.revokeObjectURL(frame.objectUrl)
    }
    this.frames = []
    this.sourceVideoKey = ""
    this.videoChangedNotice = false
    this.capsuleVisible = false
    this.closeWorkbench()
    this.removeCapsule()
  }

  public onVideoRouteChanged(newVideoKey: string): void {
    if (this.frames.length === 0 || !this.sourceVideoKey) return
    if (newVideoKey && newVideoKey !== this.sourceVideoKey) {
      this.videoChangedNotice = true
      this.capsuleVisible = true
      this.renderCapsule()
    }
  }

  public destroy(): void {
    this.clearQueue()
  }

  private updateAttributionDefault(firstTimeSec: number): void {
    const parts: string[] = []
    if (this.sourceTitle) parts.push(`《${this.sourceTitle}》`)
    if (this.sourceUpName) parts.push(this.sourceUpName)
    parts.push(formatDisplayTime(firstTimeSec))
    this.config.attributionText = parts.join(" · ")
  }

  private removeCapsule(): void {
    if (this.capsuleEl) {
      this.capsuleEl.remove()
      this.capsuleEl = null
    }
  }

  private renderCapsule(): void {
    const root = this.deps.getOverlayRoot()
    if (!this.capsuleVisible || this.frames.length === 0) {
      this.removeCapsule()
      return
    }

    if (!this.capsuleEl || !this.capsuleEl.isConnected) {
      this.capsuleEl = document.createElement("div")
      this.capsuleEl.className = "bs-stitch-capsule-wrap"
      root.appendChild(this.capsuleEl)
    }

    const noticeHtml = this.videoChangedNotice
      ? `<div class="bs-capsule-notice">
          <span>队列来自上一个视频</span>
          <button type="button" data-action="edit">继续编辑</button>
          <button type="button" data-action="clear" class="danger">清空</button>
        </div>`
      : ""

    this.capsuleEl.innerHTML = `
      ${noticeHtml}
      <div class="bs-stitch-capsule">
        <span class="bs-capsule-label">🎞 台词队列 <strong>${this.frames.length}/${MAX_STITCH_FRAMES}</strong></span>
        <button type="button" class="bs-cap-btn" data-action="add" title="抓取当前画面 (Shift+S)">+ 抓当前帧</button>
        <button type="button" class="bs-cap-btn primary" data-action="edit">编辑拼图 →</button>
        <button type="button" class="bs-cap-icon" data-action="clear" title="清空并关闭">✕</button>
      </div>
    `

    this.capsuleEl.onclick = (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]")
      if (!btn) return
      e.stopPropagation()
      const action = btn.dataset.action
      if (action === "add") {
        void this.addCurrentFrame()
      } else if (action === "edit") {
        this.videoChangedNotice = false
        this.openWorkbench()
      } else if (action === "clear") {
        this.clearQueue()
        this.deps.showToast("已清空台词队列并释放内存", "info")
      }
    }
  }

  private renderModal(): void {
    const root = this.deps.getOverlayRoot()
    if (this.modalEl) {
      this.modalEl.remove()
    }

    const modal = document.createElement("div")
    modal.className = "bs-modal-backdrop"
    modal.innerHTML = `
      <div class="bs-stitch-modal" role="dialog" aria-label="BiliShot 字幕叠图工作台">
        <header class="bs-modal-header">
          <div class="bs-modal-title">
            <span>🎞 BiliShot 字幕叠图工作台</span>
            <span class="bs-badge" data-role="count-badge">${this.frames.length}/${MAX_STITCH_FRAMES} 帧</span>
          </div>
          <div class="bs-modal-header-actions">
            <button type="button" class="bs-btn" data-action="capture-more">+ 追加当前帧</button>
            <button type="button" class="bs-btn danger-ghost" data-action="clear-all">清空队列</button>
            <button type="button" class="bs-btn-icon" data-action="close" title="关闭工作台">✕</button>
          </div>
        </header>
        <div class="bs-modal-body">
          <aside class="bs-stitch-left">
            <section class="bs-control-box" data-role="global-controls"></section>
            <div class="bs-frames-header">
              <span>帧列表（可拖拽排序，非主图可单独拖动红线微调裁切）</span>
            </div>
            <div class="bs-frames-list" data-role="frames-list"></div>
          </aside>
          <main class="bs-stitch-right">
            <div class="bs-preview-bar">
              <span class="bs-preview-meta" data-role="preview-meta">正在渲染预览...</span>
              <span class="bs-preview-warn" data-role="preview-warn" hidden></span>
            </div>
            <div class="bs-preview-stage" data-role="preview-stage">
              <canvas class="bs-preview-canvas" data-role="preview-canvas"></canvas>
            </div>
            <footer class="bs-export-bar">
              <button type="button" class="bs-btn primary" data-action="copy-png">📋 复制到剪贴板 (PNG)</button>
              <button type="button" class="bs-btn" data-action="save-jpg">🖼 保存 JPG (92%)</button>
              <button type="button" class="bs-btn" data-action="save-png">📷 保存 PNG</button>
            </footer>
          </main>
        </div>
      </div>
    `

    modal.addEventListener("click", (e) => {
      if (e.target === modal) {
        this.closeWorkbench()
        return
      }
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]")
      if (!btn) return
      e.stopPropagation()
      const action = btn.dataset.action
      if (action === "close") {
        this.closeWorkbench()
      } else if (action === "capture-more") {
        void this.addCurrentFrame()
      } else if (action === "clear-all") {
        this.clearQueue()
        this.deps.showToast("已清空队列并释放所有帧缓存", "info")
      } else if (action === "copy-png") {
        void this.exportStitched("copy")
      } else if (action === "save-jpg") {
        void this.exportStitched("jpeg")
      } else if (action === "save-png") {
        void this.exportStitched("png")
      }
    })

    // Stop keystrokes inside modal from leaking to Bilibili player hotkeys
    modal.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        this.closeWorkbench()
        return
      }
      e.stopPropagation()
    })

    root.appendChild(modal)
    this.modalEl = modal
    this.renderModalContent()
  }

  private renderModalContent(): void {
    if (!this.modalEl) return

    const countBadge = this.modalEl.querySelector<HTMLElement>('[data-role="count-badge"]')
    if (countBadge) {
      countBadge.textContent = `${this.frames.length}/${MAX_STITCH_FRAMES} 帧`
    }

    this.renderGlobalControls()
    this.renderFramesList()
  }

  private renderGlobalControls(): void {
    if (!this.modalEl) return
    const box = this.modalEl.querySelector<HTMLElement>('[data-role="global-controls"]')
    if (!box) return

    box.innerHTML = `
      <div class="bs-ctrl-row">
        <label>字幕条默认高度 <strong data-role="h-val">${this.config.globalSubtitleHeightPct}%</strong></label>
        <input type="range" min="8" max="35" step="1" value="${this.config.globalSubtitleHeightPct}" data-ctrl="height" />
      </div>
      <div class="bs-ctrl-row">
        <label>底部起始偏移 <strong data-role="o-val">${this.config.globalBottomOffsetPct}%</strong></label>
        <input type="range" min="0" max="15" step="1" value="${this.config.globalBottomOffsetPct}" data-ctrl="offset" />
      </div>
      <div class="bs-ctrl-grid">
        <label class="bs-select-label">
          <span>拼接缝隙</span>
          <select data-ctrl="gap">
            <option value="none" ${this.config.gapStyle === "none" ? "selected" : ""}>无缝 (0px)</option>
            <option value="thin" ${this.config.gapStyle === "thin" ? "selected" : ""}>1px 细线 (推荐)</option>
            <option value="card" ${this.config.gapStyle === "card" ? "selected" : ""}>4px 卡片间隔</option>
          </select>
        </label>
        <label class="bs-select-label">
          <span>导出宽度</span>
          <select data-ctrl="width">
            <option value="social1280" ${this.config.exportWidthMode === "social1280" ? "selected" : ""}>1280px 社交推荐</option>
            <option value="original" ${this.config.exportWidthMode === "original" ? "selected" : ""}>原画宽 (≤1920px)</option>
          </select>
        </label>
      </div>
      <div class="bs-ctrl-checks">
        <label class="bs-check">
          <input type="checkbox" data-ctrl="burnSub" ${this.config.burnExternalSubtitles ? "checked" : ""} />
          <span>烧录外挂 CC/AI 字幕</span>
        </label>
        <select data-ctrl="subStyle" class="bs-mini-select" ${this.config.burnExternalSubtitles ? "" : "disabled"}>
          <option value="outline" ${this.config.subtitleStyle === "outline" ? "selected" : ""}>白字黑描边</option>
          <option value="capsule" ${this.config.subtitleStyle === "capsule" ? "selected" : ""}>半透明黑底胶囊</option>
        </select>
      </div>
      <div class="bs-ctrl-checks">
        <label class="bs-check">
          <input type="checkbox" data-ctrl="footer" ${this.config.showAttributionFooter ? "checked" : ""} />
          <span>底部出处落款</span>
        </label>
      </div>
      ${
        this.config.showAttributionFooter
          ? `<input type="text" class="bs-text-input" data-ctrl="footerText" value="${escapeHtml(
              this.config.attributionText
            )}" placeholder="《视频标题》 · UP主 · 02:15" />`
          : ""
      }
    `

    box.oninput = (e) => {
      const target = e.target as HTMLInputElement | HTMLSelectElement
      const ctrl = target.dataset.ctrl
      if (!ctrl) return

      if (ctrl === "height") {
        this.config.globalSubtitleHeightPct = Number(target.value)
        const label = box.querySelector('[data-role="h-val"]')
        if (label) label.textContent = `${this.config.globalSubtitleHeightPct}%`
        this.syncNonCustomCropLines()
        this.schedulePreviewRender()
      } else if (ctrl === "offset") {
        this.config.globalBottomOffsetPct = Number(target.value)
        const label = box.querySelector('[data-role="o-val"]')
        if (label) label.textContent = `${this.config.globalBottomOffsetPct}%`
        this.syncNonCustomCropLines()
        this.schedulePreviewRender()
      } else if (ctrl === "footerText") {
        this.config.attributionText = target.value
        this.schedulePreviewRender()
      }
    }

    box.onchange = (e) => {
      const target = e.target as HTMLInputElement | HTMLSelectElement
      const ctrl = target.dataset.ctrl
      if (!ctrl) return

      if (ctrl === "gap") {
        this.config.gapStyle = target.value as GapStyle
      } else if (ctrl === "width") {
        this.config.exportWidthMode = target.value as ExportWidthMode
      } else if (ctrl === "burnSub") {
        this.config.burnExternalSubtitles = (target as HTMLInputElement).checked
        this.renderGlobalControls()
      } else if (ctrl === "subStyle") {
        this.config.subtitleStyle = target.value as SubtitleRenderStyle
      } else if (ctrl === "footer") {
        this.config.showAttributionFooter = (target as HTMLInputElement).checked
        this.renderGlobalControls()
      }
      this.schedulePreviewRender()
    }
  }

  private syncNonCustomCropLines(): void {
    if (!this.modalEl) return
    for (const frame of this.frames) {
      if (frame.isMain || frame.customCrop) continue
      const card = this.modalEl.querySelector<HTMLElement>(
        `.bs-frame-card[data-frame-id="${frame.id}"]`
      )
      if (!card) continue
      const range = resolveFrameCropRange(frame, this.config)
      this.applyCropOverlayStyles(card, range.topPct, range.bottomPct)
    }
  }

  private applyCropOverlayStyles(card: HTMLElement, topPct: number, bottomPct: number): void {
    const shadeTop = card.querySelector<HTMLElement>('[data-crop="shade-top"]')
    const shadeBottom = card.querySelector<HTMLElement>('[data-crop="shade-bottom"]')
    const lineTop = card.querySelector<HTMLElement>('[data-crop="line-top"]')
    const lineBottom = card.querySelector<HTMLElement>('[data-crop="line-bottom"]')
    const readout = card.querySelector<HTMLElement>('[data-crop="readout"]')
    if (shadeTop) shadeTop.style.height = `${topPct}%`
    if (shadeBottom) shadeBottom.style.height = `${100 - bottomPct}%`
    if (lineTop) lineTop.style.top = `${topPct}%`
    if (lineBottom) lineBottom.style.top = `${bottomPct}%`
    if (readout) {
      readout.textContent = `${Math.round(topPct)}% ~ ${Math.round(bottomPct)}%`
    }
  }

  private renderFramesList(): void {
    if (!this.modalEl) return
    const list = this.modalEl.querySelector<HTMLElement>('[data-role="frames-list"]')
    if (!list) return
    list.innerHTML = ""

    this.frames.forEach((frame, index) => {
      const range = resolveFrameCropRange(frame, this.config)
      const card = document.createElement("div")
      card.className = `bs-frame-card${frame.hidden ? " is-hidden" : ""}${
        frame.isMain ? " is-main" : ""
      }`
      card.dataset.frameId = frame.id
      card.draggable = true

      card.innerHTML = `
        <div class="bs-frame-top">
          <span class="bs-frame-idx" title="拖拽排序">⋮⋮ #${index + 1} · ${formatDisplayTime(
        frame.timestampSec
      )}</span>
          <div class="bs-frame-actions">
            <button type="button" class="bs-mini-btn${
              frame.isMain ? " active" : ""
            }" data-f-action="main" title="设为完整主图">${
        frame.isMain ? "★ 主图" : "设为主图"
      }</button>
            <button type="button" class="bs-mini-btn" data-f-action="recapture" title="回跳至 ${formatDisplayTime(
              frame.timestampSec
            )} 重新抓取替换">↻ 重抓</button>
            <button type="button" class="bs-mini-btn" data-f-action="toggle-hide" title="隐藏或显示该帧">${
              frame.hidden ? "显示" : "隐藏"
            }</button>
            <button type="button" class="bs-mini-btn danger" data-f-action="delete" title="删除此帧">✕</button>
          </div>
        </div>
        <div class="bs-thumb-wrap" data-role="thumb-wrap">
          <img src="${frame.objectUrl}" alt="Frame ${index + 1}" draggable="false" />
          ${
            frame.isMain
              ? `<div class="bs-main-pill">主图（100% 完整保留）</div>`
              : `
                <div class="bs-crop-shade top" data-crop="shade-top" style="height:${range.topPct}%"></div>
                <div class="bs-crop-shade bottom" data-crop="shade-bottom" style="height:${100 - range.bottomPct}%"></div>
                <div class="bs-crop-line top" data-crop="line-top" style="top:${range.topPct}%" title="拖动上裁切红线">
                  <span class="bs-crop-handle">▲ 上线</span>
                </div>
                <div class="bs-crop-line bottom" data-crop="line-bottom" style="top:${range.bottomPct}%" title="拖动下裁切红线">
                  <span class="bs-crop-handle">▼ 下线</span>
                </div>
              `
          }
        </div>
        ${
          !frame.isMain
            ? `<div class="bs-crop-meta">
                <span>裁切区：<strong data-crop="readout">${Math.round(
                  range.topPct
                )}% ~ ${Math.round(range.bottomPct)}%</strong>${
                frame.customCrop ? "（已单帧微调）" : "（跟随全局）"
              }</span>
                ${
                  frame.customCrop
                    ? `<button type="button" class="bs-link-btn" data-f-action="reset-crop">恢复全局</button>`
                    : ""
                }
              </div>`
            : ""
        }
        <div class="bs-sub-editor">
          <input
            type="text"
            class="bs-sub-input"
            data-f-input="subtitle"
            value="${escapeHtml(frame.subtitleText)}"
            placeholder="外挂 CC/AI 字幕（可留空或直接点击修正错别字）"
          />
        </div>
      `

      this.bindCardEvents(card, frame)
      list.appendChild(card)
    })
  }

  private bindCardEvents(card: HTMLElement, frame: StitchFrame): void {
    // Drag-and-drop sorting
    card.addEventListener("dragstart", (e) => {
      if ((e.target as HTMLElement).closest(".bs-crop-line, input")) {
        e.preventDefault()
        return
      }
      this.dragFrameId = frame.id
      card.classList.add("is-dragging")
      e.dataTransfer?.setData("text/plain", frame.id)
    })
    card.addEventListener("dragend", () => {
      this.dragFrameId = null
      card.classList.remove("is-dragging")
    })
    card.addEventListener("dragover", (e) => {
      if (!this.dragFrameId || this.dragFrameId === frame.id) return
      e.preventDefault()
      card.classList.add("is-drag-over")
    })
    card.addEventListener("dragleave", () => {
      card.classList.remove("is-drag-over")
    })
    card.addEventListener("drop", (e) => {
      e.preventDefault()
      card.classList.remove("is-drag-over")
      if (!this.dragFrameId || this.dragFrameId === frame.id) return
      const fromIdx = this.frames.findIndex((f) => f.id === this.dragFrameId)
      const toIdx = this.frames.findIndex((f) => f.id === frame.id)
      if (fromIdx < 0 || toIdx < 0) return
      const [moved] = this.frames.splice(fromIdx, 1)
      this.frames.splice(toIdx, 0, moved)
      this.renderFramesList()
      this.schedulePreviewRender()
    })

    // Frame actions
    card.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-f-action]")
      if (!btn) return
      e.stopPropagation()
      const action = btn.dataset.fAction
      if (action === "main") {
        for (const item of this.frames) {
          item.isMain = item.id === frame.id
        }
        this.renderFramesList()
        this.schedulePreviewRender()
      } else if (action === "toggle-hide") {
        frame.hidden = !frame.hidden
        this.renderFramesList()
        this.schedulePreviewRender()
      } else if (action === "delete") {
        this.deleteFrame(frame.id)
      } else if (action === "reset-crop") {
        frame.customCrop = null
        this.renderFramesList()
        this.schedulePreviewRender()
      } else if (action === "recapture") {
        void this.recaptureFrame(frame.id)
      }
    })

    // Inline subtitle typo editing
    const subInput = card.querySelector<HTMLInputElement>('input[data-f-input="subtitle"]')
    if (subInput) {
      subInput.addEventListener("input", () => {
        frame.subtitleText = subInput.value
        frame.subtitleEnabled = subInput.value.trim().length > 0
        this.schedulePreviewRender()
      })
    }

    // Per-frame draggable top & bottom horizontal red crop lines
    if (!frame.isMain) {
      const thumbWrap = card.querySelector<HTMLElement>('[data-role="thumb-wrap"]')
      const lineTop = card.querySelector<HTMLElement>('[data-crop="line-top"]')
      const lineBottom = card.querySelector<HTMLElement>('[data-crop="line-bottom"]')

      const startCropDrag = (edge: "top" | "bottom", startEvent: PointerEvent) => {
        if (!thumbWrap) return
        startEvent.preventDefault()
        startEvent.stopPropagation()
        card.draggable = false

        const rect = thumbWrap.getBoundingClientRect()
        const initial = resolveFrameCropRange(frame, this.config)
        let topPct = initial.topPct
        let bottomPct = initial.bottomPct

        const onMove = (moveEvent: PointerEvent) => {
          const pct = clampNumber(
            ((moveEvent.clientY - rect.top) / Math.max(1, rect.height)) * 100,
            0,
            100
          )
          if (edge === "top") {
            topPct = clampNumber(pct, 0, bottomPct - MIN_SUBTITLE_SLICE_PCT)
          } else {
            bottomPct = clampNumber(pct, topPct + MIN_SUBTITLE_SLICE_PCT, 100)
          }
          frame.customCrop = {
            topPct: Math.round(topPct * 10) / 10,
            bottomPct: Math.round(bottomPct * 10) / 10
          }
          this.applyCropOverlayStyles(card, frame.customCrop.topPct, frame.customCrop.bottomPct)
          this.schedulePreviewRender()
        }

        const onUp = () => {
          window.removeEventListener("pointermove", onMove)
          window.removeEventListener("pointerup", onUp)
          card.draggable = true
          this.renderFramesList()
          this.schedulePreviewRender()
        }

        window.addEventListener("pointermove", onMove)
        window.addEventListener("pointerup", onUp)
      }

      lineTop?.addEventListener("pointerdown", (e) => startCropDrag("top", e))
      lineBottom?.addEventListener("pointerdown", (e) => startCropDrag("bottom", e))
    }
  }

  private deleteFrame(frameId: string): void {
    const idx = this.frames.findIndex((f) => f.id === frameId)
    if (idx < 0) return
    const [removed] = this.frames.splice(idx, 1)
    URL.revokeObjectURL(removed.objectUrl)

    if (this.frames.length === 0) {
      this.clearQueue()
      this.deps.showToast("队列已空", "info")
      return
    }
    if (removed.isMain && !this.frames.some((f) => f.isMain)) {
      this.frames[0].isMain = true
    }
    this.renderCapsule()
    this.renderModalContent()
    this.schedulePreviewRender()
  }

  private async recaptureFrame(frameId: string): Promise<void> {
    const frame = this.frames.find((f) => f.id === frameId)
    const video = this.deps.getVideo()
    if (!frame || !video) return

    try {
      await seekVideoAndWait(video, frame.timestampSec)
      const captured = captureVideoFrame(video, { overlaySubtitle: false })
      const blob = await canvasToBlob(captured.canvas, "png")
      const newUrl = URL.createObjectURL(blob)

      URL.revokeObjectURL(frame.objectUrl)
      frame.blob = blob
      frame.objectUrl = newUrl
      frame.width = captured.width
      frame.height = captured.height
      frame.timestampSec = captured.currentTimeSec
      if (!frame.subtitleText && captured.detectedSubtitle) {
        frame.subtitleText = captured.detectedSubtitle
        frame.subtitleEnabled = true
      }

      this.renderFramesList()
      this.schedulePreviewRender(true)
      this.deps.showToast(`已回跳至 ${formatDisplayTime(frame.timestampSec)} 并重抓替换`, "success")
    } catch (err) {
      this.deps.showToast(err instanceof Error ? err.message : "回跳重抓失败", "error")
    }
  }

  private schedulePreviewRender(immediate = false): void {
    if (this.previewTimer !== null) {
      window.clearTimeout(this.previewTimer)
      this.previewTimer = null
    }
    if (immediate) {
      void this.renderPreviewNow()
      return
    }
    this.previewTimer = window.setTimeout(() => {
      this.previewTimer = null
      void this.renderPreviewNow()
    }, 80)
  }

  private async renderPreviewNow(): Promise<void> {
    if (!this.modalEl || !this.modalOpen) return
    const token = ++this.previewRenderToken

    const metaEl = this.modalEl.querySelector<HTMLElement>('[data-role="preview-meta"]')
    const warnEl = this.modalEl.querySelector<HTMLElement>('[data-role="preview-warn"]')
    const previewCanvas =
      this.modalEl.querySelector<HTMLCanvasElement>('[data-role="preview-canvas"]')
    if (!previewCanvas) return

    try {
      const { canvas, layout } = await renderStitchedCanvas(this.frames, this.config)
      if (token !== this.previewRenderToken || !this.modalEl) return

      previewCanvas.width = canvas.width
      previewCanvas.height = canvas.height
      const ctx = previewCanvas.getContext("2d")
      if (ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        ctx.drawImage(canvas, 0, 0)
      }

      if (metaEl) {
        metaEl.textContent =
          layout.slices.length > 0
            ? `预览尺寸：${layout.outputWidth} × ${layout.outputHeight} px · ${layout.slices.length} 帧`
            : "当前没有可显示的帧"
      }

      if (warnEl) {
        if (layout.wasScaledForLimit) {
          warnEl.hidden = false
          warnEl.textContent = `长图已超过浏览器画布安全高度，已自动等比限宽至 ${layout.outputWidth}px 以防空白导出`
        } else {
          warnEl.hidden = true
          warnEl.textContent = ""
        }
      }
    } catch (err) {
      if (metaEl) {
        metaEl.textContent = err instanceof Error ? err.message : "渲染预览失败"
      }
    }
  }

  private async exportStitched(mode: "copy" | "png" | "jpeg"): Promise<void> {
    try {
      const { canvas, layout } = await renderStitchedCanvas(this.frames, this.config)
      if (layout.slices.length === 0) {
        this.deps.showToast("至少需要 1 张可见帧才能导出", "error")
        return
      }

      if (mode === "copy") {
        await copyCanvasToClipboard(canvas)
        this.deps.showToast(
          `✓ 已复制台词长图到剪贴板 (${layout.outputWidth}×${layout.outputHeight})`,
          "success"
        )
        return
      }

      const blob = await canvasToBlob(canvas, mode, 92)
      const filename = buildStitchFilename(this.sourceTitle || getVideoMetadata().title, mode)
      downloadBlob(blob, filename)
      this.deps.showToast(
        `✓ 已保存台词长图 ${mode === "jpeg" ? "JPG" : "PNG"} (${layout.outputWidth}×${layout.outputHeight})`,
        "success"
      )
    } catch (err) {
      this.deps.showToast(err instanceof Error ? err.message : "导出失败", "error")
    }
  }
}
