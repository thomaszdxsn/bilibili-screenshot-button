import {
  buildStitchFilename,
  canvasToBlob,
  copyPngPromiseToClipboard,
  downloadBlob,
  formatDisplayTime
} from "../../core/exporter"
import { captureVideoFrame, getVideoMetadata } from "../../core/frame-capturer"
import {
  computeStitchLayout,
  DEFAULT_STITCH_CONFIG,
  MAX_STITCH_FRAMES,
  MIN_SUBTITLE_SLICE_PCT,
  renderSingleFrameSliceToCanvas,
  renderStitchedCanvas,
  resolveFrameCropRange,
  type ExportWidthMode,
  type GapStyle,
  type StitchConfig,
  type StitchFrame
} from "../../core/stitch-engine"
import {
  SubtitleChangeDetector,
  VideoSubtitleSampler
} from "../../core/subtitle-change-detector"
import {
  clampNumber,
  saveSettings,
  type BiliShotSettings,
  type SubtitleRenderStyle
} from "../../shared/settings"

export interface StitchControllerDeps {
  getVideo: () => HTMLVideoElement | null
  getOverlayRoot: () => ShadowRoot
  getSettings: () => BiliShotSettings
  showToast: (message: string, variant?: "success" | "info" | "error") => void
}

function seekVideoAndWait(video: HTMLVideoElement, targetTime: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const safeTarget = Math.max(
      0,
      Math.min(Number.isFinite(video.duration) ? video.duration : targetTime, targetTime)
    )
    if (Math.abs(video.currentTime - safeTarget) < 0.03) {
      window.requestAnimationFrame(() => resolve())
      return
    }
    let settled = false
    let timer: number | null = null
    const cleanup = () => {
      if (timer !== null) window.clearTimeout(timer)
      video.removeEventListener("seeked", onSeeked)
      video.removeEventListener("error", onError)
    }
    const onSeeked = () => {
      if (settled) return
      settled = true
      cleanup()
      window.requestAnimationFrame(() => resolve())
    }
    const onError = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("视频定位失败"))
    }
    video.addEventListener("seeked", onSeeked, { once: true })
    video.addEventListener("error", onError, { once: true })
    timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }, 2000)
    video.currentTime = safeTarget
  })
}

export class StitchWorkbenchController {
  private frames: StitchFrame[] = []
  private config: StitchConfig = { ...DEFAULT_STITCH_CONFIG }
  private queueGeneration = 0
  private reservedSlots = 0
  private exportInFlight = false

  private sourceVideoKey = ""
  private sourceTitle = ""
  private sourceUpName = ""
  private videoChangedNotice = false
  private capsuleVisible = false
  private modalOpen = false

  // P1-7: Auto hard-subtitle capture with strict generation & video lifecycle bindings
  private autoCaptureActive = false
  private autoCaptureGeneration = 0
  private autoCaptureTimer: number | null = null
  private autoCaptureInFlight = false
  private autoCaptureBoundVideo: HTMLVideoElement | null = null
  private readonly changeDetector = new SubtitleChangeDetector()
  private readonly sampler = new VideoSubtitleSampler()
  private readonly onAutoStopLifecycleBound = () => this.stopAutoCapture()

  // P1-8: True single-flight + dirty coalescing mini-preview using a persistent <canvas>
  private capsuleEl: HTMLDivElement | null = null
  private persistentMiniCanvas: HTMLCanvasElement | null = null
  private miniPreviewRunning = false
  private miniPreviewDirty = false
  private miniPreviewTimer: number | null = null

  // P1-9: Single-canvas WYSIWYG workbench state + pointer capture cleanup + drag reorder
  private modalEl: HTMLDivElement | null = null
  private wysiwygRenderAbort: AbortController | null = null
  private activePointerCleanup: (() => void) | null = null
  private dragFrameId: string | null = null
  private persistTimer: number | null = null

  constructor(private readonly deps: StitchControllerDeps) {}

  public applyPersistedDefaults(settings: BiliShotSettings): void {
    this.config.globalSubtitleHeightPct = settings.stitchSubtitleHeightPct
    this.config.globalBottomOffsetPct = settings.stitchBottomOffsetPct
  }

  public getFrameCount(): number {
    return this.frames.length
  }

  public isModalOpen(): boolean {
    return this.modalOpen
  }

  public hasFrames(): boolean {
    return this.frames.length > 0
  }

  public async addCurrentFrame(
    options: { silent?: boolean; expectedAutoGen?: number } = {}
  ): Promise<boolean> {
    const video = this.deps.getVideo()
    if (!video) {
      if (!options.silent) this.deps.showToast("未找到视频播放器", "error")
      return false
    }

    const meta = getVideoMetadata()
    if (
      this.frames.length > 0 &&
      this.sourceVideoKey &&
      meta.videoKey !== this.sourceVideoKey
    ) {
      this.videoChangedNotice = true
      this.stopAutoCapture()
      this.capsuleVisible = true
      this.renderCapsule()
      if (!options.silent) {
        this.deps.showToast(
          "当前队列来自上一个视频，请先导出或清空后再抓取新视频画面",
          "info"
        )
      }
      return false
    }

    if (this.frames.length + this.reservedSlots >= MAX_STITCH_FRAMES) {
      this.stopAutoCapture()
      this.capsuleVisible = true
      this.renderCapsule()
      if (!options.silent) {
        this.deps.showToast(
          `台词队列已满（上限 ${MAX_STITCH_FRAMES} 帧），可直接复制或点击微调`,
          "info"
        )
      }
      return false
    }

    const gen = this.queueGeneration
    this.reservedSlots++
    let createdUrl: string | null = null

    try {
      const captured = captureVideoFrame(video, { overlaySubtitle: false })
      const blob = await canvasToBlob(captured.canvas, "png")

      // P1-7: Verify queue generation, auto-capture generation (if auto), and video identity after async await
      if (gen !== this.queueGeneration) {
        return false
      }
      if (
        options.expectedAutoGen !== undefined &&
        options.expectedAutoGen !== this.autoCaptureGeneration
      ) {
        return false
      }
      const postMeta = getVideoMetadata()
      if (
        this.frames.length > 0 &&
        this.sourceVideoKey &&
        postMeta.videoKey !== this.sourceVideoKey
      ) {
        return false
      }
      if (this.frames.length >= MAX_STITCH_FRAMES) {
        return false
      }

      createdUrl = URL.createObjectURL(blob)

      if (this.frames.length === 0) {
        const s = this.deps.getSettings()
        this.config.globalSubtitleHeightPct = s.stitchSubtitleHeightPct
        this.config.globalBottomOffsetPct = s.stitchBottomOffsetPct
        this.sourceVideoKey = meta.videoKey
        this.sourceTitle = meta.title
        this.sourceUpName = meta.upName
        this.videoChangedNotice = false
        this.updateAttributionDefault(captured.currentTimeSec)
      }

      const frame: StitchFrame = {
        id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        blob,
        objectUrl: createdUrl,
        width: captured.width,
        height: captured.height,
        timestampSec: captured.currentTimeSec,
        subtitleText: captured.detectedSubtitle,
        subtitleEnabled: captured.detectedSubtitle.length > 0,
        isMain: this.frames.length === 0,
        hidden: false,
        customCrop: null
      }
      createdUrl = null

      this.frames.push(frame)
      this.capsuleVisible = true
      this.renderCapsule()
      this.requestMiniPreviewRender()

      if (this.modalOpen) {
        this.renderWysiwygCanvas()
      }

      if (this.frames.length >= MAX_STITCH_FRAMES && this.autoCaptureActive) {
        this.stopAutoCapture()
        this.deps.showToast(`自动捕台词已达上限 (${MAX_STITCH_FRAMES} 帧) 并自动停止`, "info")
      } else if (!options.silent) {
        const subHint = captured.detectedSubtitle ? "（已识别外挂字幕）" : ""
        this.deps.showToast(
          `已加入台词拼图 (${this.frames.length}/${MAX_STITCH_FRAMES})${subHint}`,
          "success"
        )
      }
      return true
    } catch (err) {
      if (createdUrl) URL.revokeObjectURL(createdUrl)
      if (!options.silent) {
        this.deps.showToast(
          err instanceof Error ? err.message : "抓取当前帧失败",
          "error"
        )
      }
      return false
    } finally {
      this.reservedSlots = Math.max(0, this.reservedSlots - 1)
    }
  }

  public openOrStart(): void {
    if (this.frames.length === 0) {
      void this.addCurrentFrame()
      return
    }
    this.capsuleVisible = true
    this.renderCapsule()
    this.requestMiniPreviewRender(true)
  }

  public openWorkbench(): void {
    if (this.frames.length === 0) {
      this.capsuleVisible = true
      this.renderCapsule()
      this.deps.showToast("请先按 Shift+S 抓帧或开启「自动捕台词」", "info")
      return
    }
    this.stopAutoCapture()
    this.modalOpen = true
    this.renderModal()
  }

  public closeWorkbench(): void {
    this.cleanupActivePointer()
    this.cancelWysiwygRender()
    this.modalOpen = false
    if (this.modalEl) {
      this.modalEl.remove()
      this.modalEl = null
    }
    if (this.frames.length > 0) {
      this.capsuleVisible = true
      this.renderCapsule()
      this.requestMiniPreviewRender(true)
    }
  }

  public clearQueue(): void {
    this.queueGeneration++
    this.stopAutoCapture()
    this.cancelMiniPreviewTimer()
    this.cancelWysiwygRender()
    this.cleanupActivePointer()
    for (const frame of this.frames) {
      URL.revokeObjectURL(frame.objectUrl)
    }
    this.frames = []
    this.sourceVideoKey = ""
    this.videoChangedNotice = false
    this.capsuleVisible = false
    this.modalOpen = false
    if (this.modalEl) {
      this.modalEl.remove()
      this.modalEl = null
    }
    this.removeCapsule()
  }

  /**
   * P1-8: Copies current stitched long image synchronously inside user gesture, with re-entry lock
   * and queue-version + frame-ID verification so `clearAfter: true` NEVER clears frames added
   * or queues restarted while clipboard copy was in flight!
   */
  public copyCurrentStitch(options: { clearAfter?: boolean } = {}): void {
    if (this.frames.length === 0) return
    if (this.exportInFlight) {
      this.deps.showToast("正在导出长图，请稍候...", "info")
      return
    }

    this.exportInFlight = true
    const snapshotGen = this.queueGeneration
    const snapshotIds = this.frames.map((f) => f.id)
    const framesSnapshot = [...this.frames]
    const configSnapshot = { ...this.config }

    const pngBlobPromise = (async () => {
      const { canvas, layout } = await renderStitchedCanvas(framesSnapshot, configSnapshot)
      if (layout.slices.length === 0) {
        throw new Error("至少需要 1 张可见帧才能导出")
      }
      return canvasToBlob(canvas, "png")
    })()

    void copyPngPromiseToClipboard(pngBlobPromise)
      .then(() => {
        const layout = computeStitchLayout(framesSnapshot, configSnapshot)
        const limitNote = layout.wasScaledForLimit ? "（已自动限宽防超限）" : ""
        this.deps.showToast(
          `✓ 已复制台词长图到剪贴板 (${layout.outputWidth}×${layout.outputHeight})${limitNote}`,
          "success"
        )
        if (options.clearAfter) {
          const sameQueue =
            this.queueGeneration === snapshotGen &&
            this.frames.length === snapshotIds.length &&
            this.frames.every((f, idx) => f.id === snapshotIds[idx])
          if (sameQueue) {
            this.clearQueue()
          }
        }
      })
      .catch((err) => {
        this.deps.showToast(
          err instanceof Error ? err.message : "复制失败，请点击保存 PNG",
          "error"
        )
      })
      .finally(() => {
        this.exportInFlight = false
      })
  }

  public async saveCurrentStitch(format: "jpeg" | "png"): Promise<void> {
    if (this.frames.length === 0) return
    if (this.exportInFlight) {
      this.deps.showToast("正在导出长图，请稍候...", "info")
      return
    }
    this.exportInFlight = true
    try {
      const { canvas, layout } = await renderStitchedCanvas(this.frames, this.config)
      if (layout.slices.length === 0) {
        this.deps.showToast("至少需要 1 张可见帧才能导出", "error")
        return
      }
      const blob = await canvasToBlob(canvas, format, 92)
      const filename = buildStitchFilename(
        this.sourceTitle || getVideoMetadata().title,
        format
      )
      downloadBlob(blob, filename)
      this.deps.showToast(
        `✓ 已保存台词长图 ${format === "jpeg" ? "JPG" : "PNG"} (${layout.outputWidth}×${layout.outputHeight})`,
        "success"
      )
    } catch (err) {
      this.deps.showToast(err instanceof Error ? err.message : "导出失败", "error")
    } finally {
      this.exportInFlight = false
    }
  }

  public onVideoRouteChanged(newVideoKey: string): void {
    this.stopAutoCapture()
    if (this.frames.length === 0 || !this.sourceVideoKey) return
    if (newVideoKey && newVideoKey !== this.sourceVideoKey) {
      this.videoChangedNotice = true
      this.capsuleVisible = true
      this.renderCapsule()
      if (this.modalOpen) {
        this.renderWysiwygCanvas()
      }
    }
  }

  public onVideoSourceInvalidated(): void {
    this.stopAutoCapture()
  }

  public destroy(): void {
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.clearQueue()
  }

  // ---- P1-7: Auto hard-subtitle capture strictly bound to video pause/ended/emptied ----

  public toggleAutoCapture(): void {
    if (this.autoCaptureActive) {
      this.stopAutoCapture()
      this.deps.showToast(`已停止自动捕台词（当前 ${this.frames.length} 帧）`, "info")
      return
    }
    this.startAutoCapture()
  }

  private detachAutoCaptureVideoListeners(): void {
    if (!this.autoCaptureBoundVideo) return
    this.autoCaptureBoundVideo.removeEventListener("pause", this.onAutoStopLifecycleBound)
    this.autoCaptureBoundVideo.removeEventListener("ended", this.onAutoStopLifecycleBound)
    this.autoCaptureBoundVideo.removeEventListener("emptied", this.onAutoStopLifecycleBound)
    this.autoCaptureBoundVideo = null
  }

  private startAutoCapture(): void {
    const video = this.deps.getVideo()
    if (!video) {
      this.deps.showToast("未找到视频播放器", "error")
      return
    }
    if (video.paused || video.ended) {
      this.deps.showToast("请先开始播放视频后再开启「自动捕台词」", "info")
      return
    }
    if (this.videoChangedNotice) {
      this.deps.showToast("当前队列来自上一个视频，请先导出或清空后再开启自动捕台词", "info")
      return
    }
    if (this.frames.length >= MAX_STITCH_FRAMES) {
      this.deps.showToast(`台词队列已满（${MAX_STITCH_FRAMES} 帧）`, "info")
      return
    }

    this.autoCaptureGeneration++
    this.autoCaptureActive = true
    this.changeDetector.reset()
    this.detachAutoCaptureVideoListeners()
    this.autoCaptureBoundVideo = video
    video.addEventListener("pause", this.onAutoStopLifecycleBound, { once: true })
    video.addEventListener("ended", this.onAutoStopLifecycleBound, { once: true })
    video.addEventListener("emptied", this.onAutoStopLifecycleBound, { once: true })

    if (this.frames.length > 0) {
      try {
        const luma = this.sampler.sample(video)
        if (luma) {
          this.changeDetector.seedCapturedFrame(luma, Date.now())
        }
      } catch {
        // ignore initial seed error; tick guard handles persistent read failures
      }
    }

    this.capsuleVisible = true
    this.renderCapsule()
    this.deps.showToast("🔴 自动捕台词已开启：播放中自动捕捉字幕，暂停或点「完成」即停止", "info")

    this.autoCaptureTimer = window.setInterval(() => {
      this.pollAutoCaptureTick()
    }, 250)
  }

  public stopAutoCapture(): void {
    this.autoCaptureGeneration++
    if (this.autoCaptureTimer !== null) {
      window.clearInterval(this.autoCaptureTimer)
      this.autoCaptureTimer = null
    }
    this.detachAutoCaptureVideoListeners()
    this.sampler.dispose()
    this.changeDetector.reset()
    this.autoCaptureInFlight = false
    if (this.autoCaptureActive) {
      this.autoCaptureActive = false
      if (this.capsuleVisible) {
        this.renderCapsule()
      }
    }
  }

  private pollAutoCaptureTick(): void {
    if (!this.autoCaptureActive || this.autoCaptureInFlight || this.modalOpen) return
    const video = this.deps.getVideo()
    if (!video || video !== this.autoCaptureBoundVideo || video.paused || video.ended) {
      this.stopAutoCapture()
      return
    }
    if (this.frames.length + this.reservedSlots >= MAX_STITCH_FRAMES) {
      this.stopAutoCapture()
      return
    }

    let luma: Uint8Array | null
    try {
      luma = this.sampler.sample(video)
    } catch {
      this.stopAutoCapture()
      this.deps.showToast("画面采样受限，已自动停止捕台词（仍可手动按 Shift+S 抓帧）", "error")
      return
    }
    if (!luma) return

    const decision = this.changeDetector.evaluate(luma, Date.now())
    if (decision === "capture") {
      const autoGen = this.autoCaptureGeneration
      this.autoCaptureInFlight = true
      void this.addCurrentFrame({ silent: true, expectedAutoGen: autoGen }).finally(() => {
        this.autoCaptureInFlight = false
      })
    }
  }

  private persistCropDefaultsDebounced(): void {
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer)
    }
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null
      void saveSettings({
        stitchSubtitleHeightPct: this.config.globalSubtitleHeightPct,
        stitchBottomOffsetPct: this.config.globalBottomOffsetPct
      })
    }, 260)
  }

  private updateAttributionDefault(firstTimeSec: number): void {
    const parts: string[] = []
    if (this.sourceTitle) parts.push(`《${this.sourceTitle}》`)
    if (this.sourceUpName) parts.push(this.sourceUpName)
    parts.push(formatDisplayTime(firstTimeSec))
    this.config.attributionText = parts.join(" · ")
  }

  private cancelMiniPreviewTimer(): void {
    if (this.miniPreviewTimer !== null) {
      window.clearTimeout(this.miniPreviewTimer)
      this.miniPreviewTimer = null
    }
    this.miniPreviewDirty = false
  }

  private removeCapsule(): void {
    this.cancelMiniPreviewTimer()
    if (this.capsuleEl) {
      this.capsuleEl.remove()
      this.capsuleEl = null
    }
    if (this.persistentMiniCanvas) {
      this.persistentMiniCanvas.width = 0
      this.persistentMiniCanvas.height = 0
      this.persistentMiniCanvas = null
    }
  }

  /**
   * P1-8: True single-flight + dirty-coalescing mini-preview scheduler.
   * Waits for the active decode/draw (`ImageBitmap.close()`) to finish completely before
   * starting a single latest coalesced pass — never overlaps concurrent image decodes!
   */
  private requestMiniPreviewRender(immediate = false): void {
    if (!this.capsuleVisible || this.frames.length === 0) return

    if (this.miniPreviewRunning) {
      this.miniPreviewDirty = true
      return
    }

    if (this.miniPreviewTimer !== null) {
      window.clearTimeout(this.miniPreviewTimer)
      this.miniPreviewTimer = null
    }

    if (immediate) {
      void this.runSingleFlightMiniPreview()
      return
    }

    this.miniPreviewTimer = window.setTimeout(() => {
      this.miniPreviewTimer = null
      void this.runSingleFlightMiniPreview()
    }, 90)
  }

  private async runSingleFlightMiniPreview(): Promise<void> {
    if (this.miniPreviewRunning || !this.capsuleVisible || this.frames.length === 0) return
    this.miniPreviewRunning = true
    this.miniPreviewDirty = false

    try {
      const framesSnapshot = [...this.frames]
      const configSnapshot = { ...this.config }
      const { canvas } = await renderStitchedCanvas(framesSnapshot, configSnapshot, {
        maxWidthOverride: 196
      })

      if (this.persistentMiniCanvas && this.persistentMiniCanvas.isConnected) {
        this.persistentMiniCanvas.width = canvas.width
        this.persistentMiniCanvas.height = canvas.height
        const ctx = this.persistentMiniCanvas.getContext("2d")
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height)
          ctx.drawImage(canvas, 0, 0)
        }
        const dimLabel = this.capsuleEl?.querySelector<HTMLElement>('[data-role="mini-dim"]')
        if (dimLabel) {
          const fullLayout = computeStitchLayout(framesSnapshot, configSnapshot)
          dimLabel.textContent = `${fullLayout.outputWidth}×${fullLayout.outputHeight}`
        }
      }
      canvas.width = 0
      canvas.height = 0
    } catch {
      // ignore transient preview errors
    } finally {
      this.miniPreviewRunning = false
      if (this.miniPreviewDirty && this.capsuleVisible && this.frames.length > 0) {
        this.miniPreviewDirty = false
        void this.runSingleFlightMiniPreview()
      }
    }
  }

  // ---- UX #1: Live Mini-Preview Capsule (reuses persistent mini-preview <canvas>) ----

  private renderCapsule(): void {
    const root = this.deps.getOverlayRoot()
    if (!this.capsuleVisible || (this.frames.length === 0 && !this.autoCaptureActive)) {
      this.removeCapsule()
      return
    }

    if (!this.capsuleEl || !this.capsuleEl.isConnected) {
      this.capsuleEl = document.createElement("div")
      this.capsuleEl.className = "bs-stitch-capsule-wrap"
      root.appendChild(this.capsuleEl)
    }

    if (!this.persistentMiniCanvas) {
      const c = document.createElement("canvas")
      c.className = "bs-mini-preview-canvas"
      c.dataset.role = "mini-preview"
      this.persistentMiniCanvas = c
    }

    this.capsuleEl.replaceChildren()

    if (this.videoChangedNotice) {
      const notice = document.createElement("div")
      notice.className = "bs-capsule-notice"
      const span = document.createElement("span")
      span.textContent = "队列来自上一个视频（不可混入新帧）"
      const editBtn = document.createElement("button")
      editBtn.type = "button"
      editBtn.textContent = "继续微调"
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.openWorkbench()
      })
      const clearBtn = document.createElement("button")
      clearBtn.type = "button"
      clearBtn.className = "danger"
      clearBtn.textContent = "清空"
      clearBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.clearQueue()
        this.deps.showToast("已清空旧视频队列并释放内存", "info")
      })
      notice.append(span, editBtn, clearBtn)
      this.capsuleEl.appendChild(notice)
    }

    if (this.frames.length > 0) {
      const previewCard = document.createElement("div")
      previewCard.className = "bs-mini-preview-card"
      previewCard.title = "点击进入单画布所见即所得微调"

      const previewHeader = document.createElement("div")
      previewHeader.className = "bs-mini-preview-head"
      const titleSpan = document.createElement("span")
      titleSpan.textContent = `实时长图预览 · ${this.frames.length}/${MAX_STITCH_FRAMES} 帧`
      const dimSpan = document.createElement("span")
      dimSpan.dataset.role = "mini-dim"
      dimSpan.className = "bs-mini-dim"
      const fullLayout = computeStitchLayout(this.frames, this.config)
      dimSpan.textContent = `${fullLayout.outputWidth}×${fullLayout.outputHeight}`
      previewHeader.append(titleSpan, dimSpan)

      const canvasWrap = document.createElement("div")
      canvasWrap.className = "bs-mini-preview-scroll"
      canvasWrap.appendChild(this.persistentMiniCanvas)

      previewCard.append(previewHeader, canvasWrap)
      previewCard.addEventListener("click", (e) => {
        e.stopPropagation()
        this.openWorkbench()
      })
      this.capsuleEl.appendChild(previewCard)
    }

    const pill = document.createElement("div")
    pill.className = "bs-stitch-capsule"

    const addBtn = document.createElement("button")
    addBtn.type = "button"
    addBtn.className = "bs-cap-btn"
    addBtn.textContent = "+ 抓帧"
    addBtn.title = "抓取当前画面 (Shift+S)"
    addBtn.disabled = this.videoChangedNotice || this.frames.length >= MAX_STITCH_FRAMES
    addBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      void this.addCurrentFrame()
    })

    const autoBtn = document.createElement("button")
    autoBtn.type = "button"
    autoBtn.className = this.autoCaptureActive ? "bs-cap-btn recording" : "bs-cap-btn"
    autoBtn.textContent = this.autoCaptureActive ? "■ 完成" : "🔴 自动捕台词"
    autoBtn.title = this.autoCaptureActive
      ? "停止自动捕捉硬字幕变化"
      : "播放时自动检测字幕变化并静默抓帧去重"
    autoBtn.disabled = this.videoChangedNotice
    autoBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.toggleAutoCapture()
    })

    const copyBtn = document.createElement("button")
    copyBtn.type = "button"
    copyBtn.className = "bs-cap-btn primary"
    copyBtn.textContent = "📋 复制长图"
    copyBtn.title = "一键复制拼接长图到剪贴板 (Shift+Enter 复制并清空)"
    copyBtn.disabled = this.frames.length === 0
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.copyCurrentStitch({ clearAfter: false })
    })

    const saveBtn = document.createElement("button")
    saveBtn.type = "button"
    saveBtn.className = "bs-cap-btn"
    saveBtn.textContent = "💾 保存"
    saveBtn.title = "直接保存拼接长图 (JPG 92%)"
    saveBtn.disabled = this.frames.length === 0
    saveBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      void this.saveCurrentStitch("jpeg")
    })

    const editBtn = document.createElement("button")
    editBtn.type = "button"
    editBtn.className = "bs-cap-btn"
    editBtn.textContent = "✎ 微调"
    editBtn.title = "进入单画布所见即所得微调"
    editBtn.disabled = this.frames.length === 0
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.openWorkbench()
    })

    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-cap-icon"
    closeBtn.textContent = "✕"
    closeBtn.title = "清空队列并释放内存"
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.clearQueue()
      this.deps.showToast("已清空台词队列并释放内存", "info")
    })

    pill.append(addBtn, autoBtn, copyBtn, saveBtn, editBtn, closeBtn)
    this.capsuleEl.appendChild(pill)
  }

  // ---- UX #3 & P1-9: True WYSIWYG Single-Canvas Workbench (Shared Export Pipeline + Drag Reorder + Multiline Textarea) ----

  private cleanupActivePointer(): void {
    if (this.activePointerCleanup) {
      this.activePointerCleanup()
      this.activePointerCleanup = null
    }
  }

  private cancelWysiwygRender(): void {
    if (this.wysiwygRenderAbort) {
      this.wysiwygRenderAbort.abort()
      this.wysiwygRenderAbort = null
    }
  }

  private renderModal(): void {
    const root = this.deps.getOverlayRoot()
    if (this.modalEl) {
      this.modalEl.remove()
    }

    const backdrop = document.createElement("div")
    backdrop.className = "bs-modal-backdrop"
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) {
        this.closeWorkbench()
      }
    })
    backdrop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        this.closeWorkbench()
        return
      }
      e.stopPropagation()
    })

    const modal = document.createElement("div")
    modal.className = "bs-stitch-modal bs-wysiwyg-modal"
    modal.setAttribute("role", "dialog")
    modal.setAttribute("aria-label", "BiliShot 单画布所见即所得微调")

    const header = document.createElement("header")
    header.className = "bs-modal-header"

    const titleWrap = document.createElement("div")
    titleWrap.className = "bs-modal-title"
    const titleText = document.createElement("span")
    titleText.textContent = "🎞 单画布微调（拖拽排序 / 悬停拖红线 / 双击改多行字幕）"
    const countBadge = document.createElement("span")
    countBadge.className = "bs-badge"
    countBadge.dataset.role = "count-badge"
    const dimBadge = document.createElement("span")
    dimBadge.className = "bs-preview-meta"
    dimBadge.dataset.role = "dim-badge"
    const warnBadge = document.createElement("span")
    warnBadge.className = "bs-preview-warn"
    warnBadge.dataset.role = "warn-badge"
    warnBadge.hidden = true
    titleWrap.append(titleText, countBadge, dimBadge, warnBadge)

    const headerActions = document.createElement("div")
    headerActions.className = "bs-modal-header-actions"

    const captureMoreBtn = document.createElement("button")
    captureMoreBtn.type = "button"
    captureMoreBtn.className = "bs-btn"
    captureMoreBtn.textContent = "+ 追加当前帧"
    captureMoreBtn.disabled = this.videoChangedNotice
    captureMoreBtn.addEventListener("click", () => void this.addCurrentFrame())

    const clearAllBtn = document.createElement("button")
    clearAllBtn.type = "button"
    clearAllBtn.className = "bs-btn danger-ghost"
    clearAllBtn.textContent = "清空释放"
    clearAllBtn.addEventListener("click", () => {
      this.clearQueue()
      this.deps.showToast("已清空队列并释放所有帧缓存", "info")
    })

    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-btn-icon"
    closeBtn.textContent = "✕"
    closeBtn.title = "收起微调（保留胶囊队列）"
    closeBtn.addEventListener("click", () => this.closeWorkbench())

    headerActions.append(captureMoreBtn, clearAllBtn, closeBtn)
    header.append(titleWrap, headerActions)

    const stage = document.createElement("main")
    stage.className = "bs-wysiwyg-stage"
    stage.dataset.role = "wysiwyg-stage"

    const toolbar = document.createElement("footer")
    toolbar.className = "bs-wysiwyg-toolbar"
    toolbar.dataset.role = "wysiwyg-toolbar"

    modal.append(header, stage, toolbar)
    backdrop.appendChild(modal)
    root.appendChild(backdrop)
    this.modalEl = backdrop

    this.renderWysiwygToolbar()
    this.renderWysiwygCanvas()
  }

  private renderWysiwygToolbar(): void {
    if (!this.modalEl) return
    const toolbar = this.modalEl.querySelector<HTMLElement>('[data-role="wysiwyg-toolbar"]')
    if (!toolbar) return
    toolbar.replaceChildren()

    const hWrap = document.createElement("label")
    hWrap.className = "bs-tb-slider"
    const hLabel = document.createElement("span")
    hLabel.textContent = `字幕高 ${this.config.globalSubtitleHeightPct}%`
    const hInput = document.createElement("input")
    hInput.type = "range"
    hInput.min = "8"
    hInput.max = "35"
    hInput.step = "1"
    hInput.value = String(this.config.globalSubtitleHeightPct)
    hInput.addEventListener("input", () => {
      this.config.globalSubtitleHeightPct = Number(hInput.value)
      hLabel.textContent = `字幕高 ${this.config.globalSubtitleHeightPct}%`
      this.persistCropDefaultsDebounced()
      this.renderWysiwygCanvas()
    })
    hWrap.append(hLabel, hInput)

    const oWrap = document.createElement("label")
    oWrap.className = "bs-tb-slider"
    const oLabel = document.createElement("span")
    oLabel.textContent = `底偏移 ${this.config.globalBottomOffsetPct}%`
    const oInput = document.createElement("input")
    oInput.type = "range"
    oInput.min = "0"
    oInput.max = "15"
    oInput.step = "1"
    oInput.value = String(this.config.globalBottomOffsetPct)
    oInput.addEventListener("input", () => {
      this.config.globalBottomOffsetPct = Number(oInput.value)
      oLabel.textContent = `底偏移 ${this.config.globalBottomOffsetPct}%`
      this.persistCropDefaultsDebounced()
      this.renderWysiwygCanvas()
    })
    oWrap.append(oLabel, oInput)

    const gapSel = document.createElement("select")
    gapSel.className = "bs-mini-select"
    gapSel.title = "拼接缝隙"
    for (const [val, text] of [
      ["none", "无缝 0px"],
      ["thin", "细线 1px"],
      ["card", "卡片 4px"]
    ] as const) {
      const opt = document.createElement("option")
      opt.value = val
      opt.textContent = text
      opt.selected = this.config.gapStyle === val
      gapSel.appendChild(opt)
    }
    gapSel.addEventListener("change", () => {
      this.config.gapStyle = gapSel.value as GapStyle
      this.renderWysiwygCanvas()
    })

    const widthSel = document.createElement("select")
    widthSel.className = "bs-mini-select"
    widthSel.title = "导出宽度"
    for (const [val, text] of [
      ["social1280", "1280px 推荐"],
      ["original", "原画 ≤1920px"]
    ] as const) {
      const opt = document.createElement("option")
      opt.value = val
      opt.textContent = text
      opt.selected = this.config.exportWidthMode === val
      widthSel.appendChild(opt)
    }
    widthSel.addEventListener("change", () => {
      this.config.exportWidthMode = widthSel.value as ExportWidthMode
      this.renderWysiwygCanvas()
    })

    const subToggle = document.createElement("label")
    subToggle.className = "bs-check"
    const subCheck = document.createElement("input")
    subCheck.type = "checkbox"
    subCheck.checked = this.config.burnExternalSubtitles
    subCheck.addEventListener("change", () => {
      this.config.burnExternalSubtitles = subCheck.checked
      this.renderWysiwygCanvas()
    })
    const subSpan = document.createElement("span")
    subSpan.textContent = "CC字幕"
    subToggle.append(subCheck, subSpan)

    const subStyleSel = document.createElement("select")
    subStyleSel.className = "bs-mini-select"
    subStyleSel.title = "外挂字幕样式"
    for (const [val, text] of [
      ["outline", "白字描边"],
      ["capsule", "黑底胶囊"]
    ] as const) {
      const opt = document.createElement("option")
      opt.value = val
      opt.textContent = text
      opt.selected = this.config.subtitleStyle === val
      subStyleSel.appendChild(opt)
    }
    subStyleSel.addEventListener("change", () => {
      this.config.subtitleStyle = subStyleSel.value as SubtitleRenderStyle
      this.renderWysiwygCanvas()
    })

    const footerToggle = document.createElement("label")
    footerToggle.className = "bs-check"
    const footerCheck = document.createElement("input")
    footerCheck.type = "checkbox"
    footerCheck.checked = this.config.showAttributionFooter
    footerCheck.addEventListener("change", () => {
      this.config.showAttributionFooter = footerCheck.checked
      this.renderWysiwygToolbar()
      this.renderWysiwygCanvas()
    })
    const footerSpan = document.createElement("span")
    footerSpan.textContent = "出处落款"
    footerToggle.append(footerCheck, footerSpan)

    const controlsGroup = document.createElement("div")
    controlsGroup.className = "bs-tb-left"
    controlsGroup.append(hWrap, oWrap, gapSel, widthSel, subToggle, subStyleSel, footerToggle)

    if (this.config.showAttributionFooter) {
      const footerInput = document.createElement("input")
      footerInput.type = "text"
      footerInput.className = "bs-tb-footer-input"
      footerInput.value = this.config.attributionText
      footerInput.placeholder = "《视频标题》 · UP主 · 02:15"
      footerInput.addEventListener("input", () => {
        this.config.attributionText = footerInput.value
        const footerPreview = this.modalEl?.querySelector<HTMLElement>(
          '[data-role="wysiwyg-footer-text"]'
        )
        if (footerPreview) footerPreview.textContent = this.config.attributionText
      })
      controlsGroup.appendChild(footerInput)
    }

    const exportGroup = document.createElement("div")
    exportGroup.className = "bs-tb-right"

    const copyBtn = document.createElement("button")
    copyBtn.type = "button"
    copyBtn.className = "bs-btn primary"
    copyBtn.textContent = "📋 复制长图"
    copyBtn.addEventListener("click", () => this.copyCurrentStitch({ clearAfter: false }))

    const jpgBtn = document.createElement("button")
    jpgBtn.type = "button"
    jpgBtn.className = "bs-btn"
    jpgBtn.textContent = "💾 JPG"
    jpgBtn.addEventListener("click", () => void this.saveCurrentStitch("jpeg"))

    const pngBtn = document.createElement("button")
    pngBtn.type = "button"
    pngBtn.className = "bs-btn"
    pngBtn.textContent = "📷 PNG"
    pngBtn.addEventListener("click", () => void this.saveCurrentStitch("png"))

    exportGroup.append(copyBtn, jpgBtn, pngBtn)
    toolbar.append(controlsGroup, exportGroup)
  }

  private renderWysiwygCanvas(): void {
    if (!this.modalEl) return
    const stage = this.modalEl.querySelector<HTMLElement>('[data-role="wysiwyg-stage"]')
    const countBadge = this.modalEl.querySelector<HTMLElement>('[data-role="count-badge"]')
    const dimBadge = this.modalEl.querySelector<HTMLElement>('[data-role="dim-badge"]')
    const warnBadge = this.modalEl.querySelector<HTMLElement>('[data-role="warn-badge"]')
    if (!stage) return

    this.cleanupActivePointer()
    this.cancelWysiwygRender()
    const renderCtrl = new AbortController()
    this.wysiwygRenderAbort = renderCtrl

    const layout = computeStitchLayout(this.frames, this.config)
    if (countBadge) {
      countBadge.textContent = `${this.frames.length}/${MAX_STITCH_FRAMES} 帧`
    }
    if (dimBadge) {
      dimBadge.textContent =
        layout.slices.length > 0
          ? `${layout.outputWidth} × ${layout.outputHeight} px`
          : "无可见帧"
    }
    if (warnBadge) {
      if (layout.wasScaledForLimit) {
        warnBadge.hidden = false
        warnBadge.textContent = `超安全高度，已等比限宽至 ${layout.outputWidth}px`
      } else {
        warnBadge.hidden = true
        warnBadge.textContent = ""
      }
    }

    stage.replaceChildren()

    const container = document.createElement("div")
    container.style.width = "min(680px, 100%)"
    container.style.display = "flex"
    container.style.flexDirection = "column"
    container.style.gap = "10px"

    // Visible assembled WYSIWYG sheet (100% matches exported layout — no hidden-frame gaps!)
    const sheet = document.createElement("div")
    sheet.className = "bs-wysiwyg-sheet"
    sheet.style.gap = `${layout.gapPx}px`
    sheet.style.background = this.config.gapStyle === "card" ? "#0d0f14" : "#16181f"

    const hiddenFrames: Array<{ frame: StitchFrame; index: number }> = []
    const renderTasks: Array<() => Promise<void>> = []

    this.frames.forEach((frame, index) => {
      if (frame.hidden) {
        hiddenFrames.push({ frame, index })
        return
      }

      const range = resolveFrameCropRange(frame, this.config)
      const sliceEl = document.createElement("div")
      sliceEl.className = `bs-wysiwyg-slice${frame.isMain ? " is-main" : ""}`
      sliceEl.draggable = true

      // P1-9: Restore drag-and-drop sorting on every slice
      sliceEl.addEventListener("dragstart", (e) => {
        if ((e.target as HTMLElement).closest(".bs-seam-handle, textarea")) {
          e.preventDefault()
          return
        }
        this.dragFrameId = frame.id
        sliceEl.classList.add("is-dragging")
        e.dataTransfer?.setData("text/plain", frame.id)
      })
      sliceEl.addEventListener("dragend", () => {
        this.dragFrameId = null
        sliceEl.classList.remove("is-dragging")
      })
      sliceEl.addEventListener("dragover", (e) => {
        if (!this.dragFrameId || this.dragFrameId === frame.id) return
        e.preventDefault()
        sliceEl.classList.add("is-drag-over")
      })
      sliceEl.addEventListener("dragleave", () => {
        sliceEl.classList.remove("is-drag-over")
      })
      sliceEl.addEventListener("drop", (e) => {
        e.preventDefault()
        sliceEl.classList.remove("is-drag-over")
        if (!this.dragFrameId || this.dragFrameId === frame.id) return
        const fromIdx = this.frames.findIndex((f) => f.id === this.dragFrameId)
        const toIdx = this.frames.findIndex((f) => f.id === frame.id)
        if (fromIdx >= 0 && toIdx >= 0) {
          this.moveFrame(fromIdx, toIdx)
        }
      })

      const viewport = document.createElement("div")
      viewport.className = "bs-slice-viewport"

      // True WYSIWYG canvas rendered via the EXACT SAME crop + subtitle-burn pipeline as final export!
      const sliceCanvas = document.createElement("canvas")
      sliceCanvas.style.display = "block"
      sliceCanvas.style.width = "100%"
      sliceCanvas.style.height = "auto"
      viewport.appendChild(sliceCanvas)

      renderTasks.push(() =>
        renderSingleFrameSliceToCanvas(
          frame,
          this.config,
          sliceCanvas,
          680,
          renderCtrl.signal
        )
      )

      const hoverBar = document.createElement("div")
      hoverBar.className = "bs-slice-hover-bar"

      const tag = document.createElement("span")
      tag.className = "bs-slice-tag"
      tag.textContent = frame.isMain
        ? `⋮⋮ ★ 主图 · ${formatDisplayTime(frame.timestampSec)}`
        : `⋮⋮ #${index + 1} · ${formatDisplayTime(frame.timestampSec)} (${Math.round(
            range.topPct
          )}%-${Math.round(range.bottomPct)}%)`

      const btnGroup = document.createElement("div")
      btnGroup.className = "bs-slice-btns"

      const makeBtn = (
        label: string,
        title: string,
        onClick: () => void,
        extraClass = "",
        disabled = false
      ) => {
        const b = document.createElement("button")
        b.type = "button"
        b.className = `bs-mini-btn${extraClass ? ` ${extraClass}` : ""}`
        b.textContent = label
        b.title = title
        b.disabled = disabled
        b.addEventListener("click", (e) => {
          e.stopPropagation()
          onClick()
        })
        return b
      }

      if (!frame.isMain) {
        btnGroup.appendChild(
          makeBtn("★ 设为主图", "将该帧设为 100% 完整主图", () => {
            for (const f of this.frames) f.isMain = f.id === frame.id
            this.renderWysiwygCanvas()
          })
        )
      }
      if (index > 0) {
        btnGroup.appendChild(makeBtn("↑", "上移一格", () => this.moveFrame(index, index - 1)))
      }
      if (index < this.frames.length - 1) {
        btnGroup.appendChild(makeBtn("↓", "下移一格", () => this.moveFrame(index, index + 1)))
      }
      btnGroup.appendChild(
        makeBtn("✎ 字幕", "编辑/修正多行 CC/AI 字幕文本", () =>
          this.openInlineSubtitleEditor(sliceEl, frame)
        )
      )
      btnGroup.appendChild(
        makeBtn(
          "↻",
          this.videoChangedNotice
            ? "队列来自上一个视频，已禁用跨源重抓"
            : `回跳至 ${formatDisplayTime(frame.timestampSec)} 重新抓取`,
          () => void this.recaptureFrame(frame.id),
          "",
          this.videoChangedNotice
        )
      )
      if (!frame.isMain && frame.customCrop) {
        btnGroup.appendChild(
          makeBtn("重置裁切", "恢复跟随全局高度与偏移", () => {
            frame.customCrop = null
            this.renderWysiwygCanvas()
          })
        )
      }
      btnGroup.appendChild(
        makeBtn("隐藏", "暂时隐藏该帧（不会出现在导出长图中）", () => {
          frame.hidden = true
          this.renderWysiwygCanvas()
        })
      )
      btnGroup.appendChild(
        makeBtn("✕", "删除此帧并释放内存", () => this.deleteFrame(frame.id), "danger")
      )

      hoverBar.append(tag, btnGroup)
      viewport.appendChild(hoverBar)

      // Draggable top & bottom red seam handles with exact pointerId + lostpointercapture cleanup
      if (!frame.isMain) {
        const topSeam = document.createElement("div")
        topSeam.className = "bs-seam-handle top"
        topSeam.title = "上下拖拽调整该条上裁切红线"
        const topGrip = document.createElement("span")
        topGrip.textContent = "▲ 拖调上边界"
        topSeam.appendChild(topGrip)

        const bottomSeam = document.createElement("div")
        bottomSeam.className = "bs-seam-handle bottom"
        bottomSeam.title = "上下拖拽调整该条下裁切红线"
        const bottomGrip = document.createElement("span")
        bottomGrip.textContent = "▼ 拖调下边界"
        bottomSeam.appendChild(bottomGrip)

        const bindSeamDrag = (handle: HTMLElement, edge: "top" | "bottom") => {
          handle.addEventListener("pointerdown", (startEvent: PointerEvent) => {
            startEvent.preventDefault()
            startEvent.stopPropagation()
            this.cleanupActivePointer()
            sliceEl.draggable = false

            const pointerId = startEvent.pointerId
            const startY = startEvent.clientY
            const canvasRect = sliceCanvas.getBoundingClientRect()
            const initialRange = resolveFrameCropRange(frame, this.config)
            const initialFrac = Math.max(
              0.04,
              (initialRange.bottomPct - initialRange.topPct) / 100
            )
            // Compute full-frame virtual pixel height from rendered slice height
            const fullImageHeightPx = Math.max(40, canvasRect.height / initialFrac)
            let redrawScheduled = false

            try {
              handle.setPointerCapture(pointerId)
            } catch {
              // ignore
            }

            const onMove = (moveEvent: PointerEvent) => {
              if (moveEvent.pointerId !== pointerId) return
              const deltaPct = ((moveEvent.clientY - startY) / fullImageHeightPx) * 100
              let nextTop = initialRange.topPct
              let nextBottom = initialRange.bottomPct
              if (edge === "top") {
                nextTop = clampNumber(
                  initialRange.topPct + deltaPct,
                  0,
                  nextBottom - MIN_SUBTITLE_SLICE_PCT
                )
              } else {
                nextBottom = clampNumber(
                  initialRange.bottomPct + deltaPct,
                  nextTop + MIN_SUBTITLE_SLICE_PCT,
                  100
                )
              }
              frame.customCrop = {
                topPct: Math.round(nextTop * 10) / 10,
                bottomPct: Math.round(nextBottom * 10) / 10
              }
              tag.textContent = `⋮⋮ #${index + 1} · ${formatDisplayTime(
                frame.timestampSec
              )} (${Math.round(frame.customCrop.topPct)}%-${Math.round(
                frame.customCrop.bottomPct
              )}%)`

              if (!redrawScheduled) {
                redrawScheduled = true
                window.requestAnimationFrame(() => {
                  redrawScheduled = false
                  void renderSingleFrameSliceToCanvas(
                    frame,
                    this.config,
                    sliceCanvas,
                    680,
                    renderCtrl.signal
                  )
                })
              }
            }

            const finishDrag = () => {
              this.cleanupActivePointer()
              sliceEl.draggable = true
              this.renderWysiwygCanvas()
            }

            handle.addEventListener("pointermove", onMove)
            handle.addEventListener("pointerup", finishDrag)
            handle.addEventListener("pointercancel", finishDrag)
            handle.addEventListener("lostpointercapture", finishDrag)

            this.activePointerCleanup = () => {
              handle.removeEventListener("pointermove", onMove)
              handle.removeEventListener("pointerup", finishDrag)
              handle.removeEventListener("pointercancel", finishDrag)
              handle.removeEventListener("lostpointercapture", finishDrag)
              try {
                if (handle.hasPointerCapture(pointerId)) {
                  handle.releasePointerCapture(pointerId)
                }
              } catch {
                // ignore
              }
            }
          })
        }

        bindSeamDrag(topSeam, "top")
        bindSeamDrag(bottomSeam, "bottom")
        viewport.append(topSeam, bottomSeam)
      }

      viewport.addEventListener("dblclick", (e) => {
        e.stopPropagation()
        this.openInlineSubtitleEditor(sliceEl, frame)
      })

      sliceEl.appendChild(viewport)
      sheet.appendChild(sliceEl)
    })

    if (this.config.showAttributionFooter && this.config.attributionText.trim()) {
      const footerEl = document.createElement("div")
      footerEl.className = "bs-wysiwyg-footer"
      footerEl.dataset.role = "wysiwyg-footer-text"
      footerEl.textContent = this.config.attributionText.trim()
      sheet.appendChild(footerEl)
    }

    container.appendChild(sheet)

    // Render hidden frames cleanly as collapsed restore pills OUTSIDE the visible canvas sheet (P1-9)
    if (hiddenFrames.length > 0) {
      const hiddenTray = document.createElement("div")
      hiddenTray.className = "bs-hidden-tray"
      for (const { frame, index } of hiddenFrames) {
        const chip = document.createElement("div")
        chip.className = "bs-hidden-chip"
        const label = document.createElement("span")
        label.textContent = `#${index + 1} (${formatDisplayTime(frame.timestampSec)}) 已隐藏`
        const restoreBtn = document.createElement("button")
        restoreBtn.type = "button"
        restoreBtn.className = "bs-mini-btn"
        restoreBtn.textContent = "恢复显示"
        restoreBtn.addEventListener("click", () => {
          frame.hidden = false
          this.renderWysiwygCanvas()
        })
        const delBtn = document.createElement("button")
        delBtn.type = "button"
        delBtn.className = "bs-mini-btn danger"
        delBtn.textContent = "✕"
        delBtn.addEventListener("click", () => this.deleteFrame(frame.id))
        chip.append(label, restoreBtn, delBtn)
        hiddenTray.appendChild(chip)
      }
      container.appendChild(hiddenTray)
    }

    stage.appendChild(container)

    // Decode & render WYSIWYG slice canvases sequentially to keep peak RAM low
    void (async () => {
      for (const task of renderTasks) {
        if (renderCtrl.signal.aborted) break
        await task().catch(() => {})
      }
    })()
  }

  /**
   * P1-9: Multiline `<textarea>` editor preserves bilingual line breaks (`\n`).
   * Ctrl/Cmd+Enter or blur commits; Escape cancels.
   */
  private openInlineSubtitleEditor(sliceEl: HTMLElement, frame: StitchFrame): void {
    const existing = sliceEl.querySelector<HTMLTextAreaElement>(".bs-inline-sub-edit")
    if (existing) {
      existing.focus()
      return
    }

    const editorBar = document.createElement("div")
    editorBar.className = "bs-inline-sub-bar"

    const textarea = document.createElement("textarea")
    textarea.rows = 2
    textarea.className = "bs-inline-sub-edit"
    textarea.value = frame.subtitleText
    textarea.placeholder = "输入或修正外挂 CC/AI 字幕（支持换行保留双语，Ctrl/Cmd+Enter 或点击外部确认）"

    let closed = false
    const commit = () => {
      if (closed) return
      closed = true
      frame.subtitleText = textarea.value.trim()
      frame.subtitleEnabled = frame.subtitleText.length > 0
      editorBar.remove()
      this.renderWysiwygCanvas()
    }

    textarea.addEventListener("keydown", (e) => {
      e.stopPropagation()
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault()
        commit()
      } else if (e.key === "Escape") {
        closed = true
        editorBar.remove()
      }
    })
    textarea.addEventListener("blur", commit)

    editorBar.appendChild(textarea)
    sliceEl.appendChild(editorBar)
    textarea.focus()
    textarea.select()
  }

  private moveFrame(fromIdx: number, toIdx: number): void {
    if (
      fromIdx < 0 ||
      toIdx < 0 ||
      fromIdx >= this.frames.length ||
      toIdx >= this.frames.length
    ) {
      return
    }
    const [moved] = this.frames.splice(fromIdx, 1)
    this.frames.splice(toIdx, 0, moved)
    this.renderWysiwygCanvas()
  }

  private deleteFrame(frameId: string): void {
    const idx = this.frames.findIndex((f) => f.id === frameId)
    if (idx < 0) return
    const [removed] = this.frames.splice(idx, 1)
    URL.revokeObjectURL(removed.objectUrl)

    if (this.frames.length === 0) {
      this.clearQueue()
      this.deps.showToast("队列已空并已释放内存", "info")
      return
    }
    if (removed.isMain && !this.frames.some((f) => f.isMain)) {
      this.frames[0].isMain = true
    }
    this.renderCapsule()
    this.requestMiniPreviewRender()
    if (this.modalOpen) {
      this.renderWysiwygCanvas()
    }
  }

  private async recaptureFrame(frameId: string): Promise<void> {
    if (this.videoChangedNotice) {
      this.deps.showToast("队列来自上一个视频，无法使用当前视频回跳重抓", "info")
      return
    }
    const frame = this.frames.find((f) => f.id === frameId)
    const video = this.deps.getVideo()
    if (!frame || !video) return

    const gen = this.queueGeneration
    const expectedVideoKey = this.sourceVideoKey
    let newUrl: string | null = null

    try {
      await seekVideoAndWait(video, frame.timestampSec)
      if (gen !== this.queueGeneration || getVideoMetadata().videoKey !== expectedVideoKey) {
        return
      }
      const captured = captureVideoFrame(video, { overlaySubtitle: false })
      const blob = await canvasToBlob(captured.canvas, "png")

      if (
        gen !== this.queueGeneration ||
        getVideoMetadata().videoKey !== expectedVideoKey ||
        !this.frames.includes(frame)
      ) {
        return
      }

      newUrl = URL.createObjectURL(blob)
      URL.revokeObjectURL(frame.objectUrl)
      frame.blob = blob
      frame.objectUrl = newUrl
      newUrl = null
      frame.width = captured.width
      frame.height = captured.height
      frame.timestampSec = captured.currentTimeSec
      if (!frame.subtitleText && captured.detectedSubtitle) {
        frame.subtitleText = captured.detectedSubtitle
        frame.subtitleEnabled = true
      }

      if (this.modalOpen) {
        this.renderWysiwygCanvas()
      }
      this.requestMiniPreviewRender(true)
      this.deps.showToast(
        `已回跳至 ${formatDisplayTime(frame.timestampSec)} 并重抓替换`,
        "success"
      )
    } catch (err) {
      if (newUrl) URL.revokeObjectURL(newUrl)
      this.deps.showToast(err instanceof Error ? err.message : "回跳重抓失败", "error")
    }
  }
}
