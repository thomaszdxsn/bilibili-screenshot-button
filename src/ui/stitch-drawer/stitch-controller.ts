import {
  buildStitchFilename,
  canvasToBlob,
  copyPngPromiseToClipboard,
  downloadBlob,
  formatDisplayTime
} from "../../core/exporter"
import {
  captureVideoFrame,
  getVideoMetadata,
  resolvePlayerSubtitleRoot
} from "../../core/frame-capturer"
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
import { extractVisibleSubtitle } from "../../core/subtitle-adapter"
import {
  SubtitleChangeDetector,
  VideoSubtitleSampler
} from "../../core/subtitle-change-detector"
import {
  getPlatformKeys,
  getUiLocale,
  t,
  toFriendlyImageError
} from "../../shared/i18n"
import {
  clampNumber,
  saveSettings,
  type BiliShotSettings,
  type SubtitleRenderStyle
} from "../../shared/settings"
import type { ToastOptions } from "../../content/player/player-controller"

export interface StitchControllerDeps {
  getVideo: () => HTMLVideoElement | null
  getOverlayRoot: () => ShadowRoot
  getSettings: () => BiliShotSettings
  showToast: (
    message: string,
    variant?: "success" | "info" | "error",
    options?: ToastOptions
  ) => void
  onExpandPrimaryPanel?: () => boolean | void
}

export interface StitchPreset {
  id: "standard" | "bilingual" | "vertical"
  heightPct: number
  bottomOffsetPct: number
}

export const STITCH_PRESETS: readonly StitchPreset[] = [
  { id: "standard", heightPct: 18, bottomOffsetPct: 0 },
  { id: "bilingual", heightPct: 26, bottomOffsetPct: 0 },
  { id: "vertical", heightPct: 22, bottomOffsetPct: 6 }
]

interface RecentCcEntry {
  timestampSec: number
  text: string
}

interface ClearedUndoSnapshot {
  snapshotId: number
  clearedAtQueueGen: number
  frames: StitchFrame[]
  sourceVideoKey: string
  sourceTitle: string
  sourceUpName: string
  config: StitchConfig
}

interface EditUndoStep {
  config: StitchConfig
  frameStates: Array<{
    id: string
    isMain: boolean
    hidden: boolean
    subtitleText: string
    subtitleEnabled: boolean
    customCrop: { topPct: number; bottomPct: number } | null
  }>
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
      reject(new Error("Seek failed"))
    }
    video.addEventListener("seeked", onSeeked, { once: true })
    video.addEventListener("error", onError, { once: true })
    timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("Seek timed out"))
    }, 2000)
    video.currentTime = safeTarget
  })
}

export class StitchWorkbenchController {
  private frames: StitchFrame[] = []
  private config: StitchConfig = { ...DEFAULT_STITCH_CONFIG }
  private queueGeneration = 0
  private editRevision = 0
  private reservedSlots = 0
  private exportInFlight = false

  private sourceVideoKey = ""
  private sourceTitle = ""
  private sourceUpName = ""
  private videoChangedNotice = false
  private capsuleVisible = false
  private compactMode = false
  private modalOpen = false
  private modalReturnFocusEl: HTMLElement | null = null
  private modalReturnFocusRole: string | null = null
  private modalKeydownCleanup: (() => void) | null = null

  // Undo buffers (1-step clear/delete undo + 1-step workbench edit undo)
  private undoClearedSnapshot: ClearedUndoSnapshot | null = null
  private nextUndoSnapshotId = 1
  private lastEditUndo: EditUndoStep | null = null

  // Retrospective capture ("退 5 秒补一句" + "回到刚才" + recent CC timestamps)
  private returnTimeSec: number | null = null
  private recentCcEntries: RecentCcEntry[] = []
  private recentCcOpen = false
  private ccPollTimer: number | null = null
  private ccBoundVideoEl: HTMLVideoElement | null = null
  private ccBoundVideoKey = ""

  // Auto-capture (works even when armed while paused!)
  private autoCaptureArmed = false
  private autoCaptureGeneration = 0
  private autoCaptureTimer: number | null = null
  private autoCaptureInFlight = false
  private autoCaptureBoundVideo: HTMLVideoElement | null = null
  private readonly changeDetector = new SubtitleChangeDetector()
  private readonly sampler = new VideoSubtitleSampler()
  private readonly onAutoVideoPlayPauseBound = () => this.handleAutoVideoPlaybackState()
  private readonly onAutoVideoResetBound = () => this.stopAutoCapture()

  // Single-flight mini-preview
  private capsuleEl: HTMLDivElement | null = null
  private compactBadgeEl: HTMLButtonElement | null = null
  private persistentMiniCanvas: HTMLCanvasElement | null = null
  private miniPreviewRunning = false
  private miniPreviewDirty = false
  private miniPreviewTimer: number | null = null

  // WYSIWYG workbench state (supports incremental in-place redraws without destroying textareas!)
  private modalEl: HTMLDivElement | null = null
  private sliceCanvases = new Map<string, HTMLCanvasElement>()
  private sliceTags = new Map<string, HTMLElement>()
  private sliceSeams = new Map<string, { top: HTMLElement; bottom: HTMLElement }>()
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

  public getEditRevision(): number {
    return this.editRevision
  }

  public isModalOpen(): boolean {
    return this.modalOpen
  }

  public hasFrames(): boolean {
    return this.frames.length > 0
  }

  public isAutoCaptureArmed(): boolean {
    return this.autoCaptureArmed
  }

  public setCompactMode(compact: boolean): void {
    if (this.compactMode === compact) return
    this.compactMode = compact
    if (compact) {
      this.recentCcOpen = false
      this.removeCapsule()
      if (this.frames.length > 0 || this.autoCaptureArmed) {
        this.renderCompactBadge()
      }
    } else {
      this.removeCompactBadge()
      if (this.capsuleVisible && (this.frames.length > 0 || this.autoCaptureArmed)) {
        this.renderCapsule()
        this.requestMiniPreviewRender(true)
      }
    }
  }

  public applyPreset(presetId: StitchPreset["id"]): void {
    const preset = STITCH_PRESETS.find((p) => p.id === presetId)
    if (!preset) return
    this.pushEditUndo()
    this.config.globalSubtitleHeightPct = preset.heightPct
    this.config.globalBottomOffsetPct = preset.bottomOffsetPct
    this.editRevision++
    this.persistCropDefaultsDebounced()
    if (this.modalOpen) {
      this.syncToolbarControls()
      this.refreshSliceCanvasesInPlace()
    }
    this.requestMiniPreviewRender()
  }

  public undoLastEdit(): boolean {
    if (!this.lastEditUndo) return false
    const snap = this.lastEditUndo
    this.lastEditUndo = null
    this.config = { ...snap.config }
    const byId = new Map(this.frames.map((f) => [f.id, f]))
    const reordered: StitchFrame[] = []
    for (const st of snap.frameStates) {
      const f = byId.get(st.id)
      if (!f) continue
      f.isMain = st.isMain
      f.hidden = st.hidden
      f.subtitleText = st.subtitleText
      f.subtitleEnabled = st.subtitleEnabled
      f.customCrop = st.customCrop ? { ...st.customCrop } : null
      reordered.push(f)
    }
    if (reordered.length > 0) {
      this.frames = reordered
    }
    this.editRevision++
    this.persistCropDefaultsDebounced()
    if (this.modalOpen) {
      this.syncToolbarControls()
      this.renderWysiwygCanvas()
    }
    this.requestMiniPreviewRender(true)
    return true
  }

  private pushEditUndo(): void {
    this.lastEditUndo = {
      config: { ...this.config },
      frameStates: this.frames.map((f) => ({
        id: f.id,
        isMain: f.isMain,
        hidden: f.hidden,
        subtitleText: f.subtitleText,
        subtitleEnabled: f.subtitleEnabled,
        customCrop: f.customCrop ? { ...f.customCrop } : null
      }))
    }
  }

  private requestExpandPrimaryPanel(): boolean {
    const allowed = this.deps.onExpandPrimaryPanel?.()
    return allowed !== false
  }

  private pollVisibleCcSubtitle(): void {
    const video = this.deps.getVideo()
    if (!video || !Number.isFinite(video.currentTime)) return
    const currentVideoKey = getVideoMetadata().videoKey
    if (
      (this.ccBoundVideoEl && this.ccBoundVideoEl !== video) ||
      (this.ccBoundVideoKey && currentVideoKey && this.ccBoundVideoKey !== currentVideoKey)
    ) {
      this.recentCcEntries = []
      this.recentCcOpen = false
      this.returnTimeSec = null
    }
    this.ccBoundVideoEl = video
    this.ccBoundVideoKey = currentVideoKey

    const subtitleRoot = resolvePlayerSubtitleRoot(video)
    const txt = extractVisibleSubtitle(subtitleRoot).trim()
    if (!txt) return
    const last = this.recentCcEntries[this.recentCcEntries.length - 1]
    if (last && last.text === txt) return
    this.recentCcEntries.push({ timestampSec: video.currentTime, text: txt })
    if (this.recentCcEntries.length > 12) {
      this.recentCcEntries.shift()
    }
    if (this.capsuleVisible && !this.compactMode) {
      this.renderCapsule()
    }
  }

  private startCcObserver(): void {
    this.pollVisibleCcSubtitle()
    if (this.ccPollTimer !== null) return
    this.ccPollTimer = window.setInterval(() => {
      this.pollVisibleCcSubtitle()
    }, 400)
  }

  private stopCcObserver(): void {
    if (this.ccPollTimer !== null) {
      window.clearInterval(this.ccPollTimer)
      this.ccPollTimer = null
    }
  }

  private disposeUndoClearedSnapshot(): void {
    if (!this.undoClearedSnapshot) return
    for (const f of this.undoClearedSnapshot.frames) {
      URL.revokeObjectURL(f.objectUrl)
    }
    this.undoClearedSnapshot = null
  }

  public restoreClearedQueue(expectedSnapshotId?: number): boolean {
    if (!this.undoClearedSnapshot) return false
    if (
      expectedSnapshotId !== undefined &&
      this.undoClearedSnapshot.snapshotId !== expectedSnapshotId
    ) {
      return false
    }
    // Never overwrite newly captured frames after a clear!
    if (
      this.frames.length > 0 ||
      this.queueGeneration !== this.undoClearedSnapshot.clearedAtQueueGen
    ) {
      this.disposeUndoClearedSnapshot()
      this.deps.showToast(
        t(
          "已加入新画面，无法撤销上次清空",
          "New frames already added; previous clear cannot be undone."
        ),
        "info"
      )
      return false
    }
    const snap = this.undoClearedSnapshot
    this.undoClearedSnapshot = null
    this.queueGeneration++
    this.editRevision++
    this.frames = snap.frames
    this.sourceVideoKey = snap.sourceVideoKey
    this.sourceTitle = snap.sourceTitle
    this.sourceUpName = snap.sourceUpName
    this.config = { ...snap.config }
    this.videoChangedNotice =
      Boolean(this.sourceVideoKey) && getVideoMetadata().videoKey !== this.sourceVideoKey
    this.capsuleVisible = true
    if (this.compactMode || !this.requestExpandPrimaryPanel()) {
      this.compactMode = true
      this.removeCapsule()
      this.renderCompactBadge()
    } else {
      this.compactMode = false
      this.removeCompactBadge()
      this.renderCapsule()
      this.requestMiniPreviewRender(true)
    }
    return true
  }

  public async addCurrentFrame(
    options: { silent?: boolean; expectedAutoGen?: number } = {}
  ): Promise<boolean> {
    const locale = getUiLocale()
    const video = this.deps.getVideo()
    if (!video) {
      if (!options.silent) {
        this.deps.showToast(
          t("等画面出现后，再截图", "Wait for the video frame to appear, then capture.", locale),
          "error"
        )
      }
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
      this.compactMode = false
      this.removeCompactBadge()
      this.renderCapsule()
      if (!options.silent) {
        this.deps.showToast(
          t(
            "这些画面来自上一条视频，请先复制或开始新长图",
            "These frames are from the previous video. Copy them or start a new stitch.",
            locale
          ),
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
          t(
            `已加满 ${MAX_STITCH_FRAMES} 张，现在可复制长图`,
            `Reached ${MAX_STITCH_FRAMES} frames. Ready to copy your stitched image.`,
            locale
          ),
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

      if (gen !== this.queueGeneration) return false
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
      if (this.frames.length >= MAX_STITCH_FRAMES) return false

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

      this.disposeUndoClearedSnapshot()
      this.frames.push(frame)
      this.editRevision++
      this.startCcObserver()
      this.capsuleVisible = true

      if (!this.compactMode && this.requestExpandPrimaryPanel()) {
        this.renderCapsule()
        this.requestMiniPreviewRender()
      } else {
        this.compactMode = true
        this.removeCapsule()
        this.renderCompactBadge()
      }

      if (this.modalOpen) {
        this.renderWysiwygCanvas()
      }

      if (this.frames.length >= MAX_STITCH_FRAMES && this.autoCaptureArmed) {
        this.stopAutoCapture()
        this.deps.showToast(
          t(
            `已加满 ${MAX_STITCH_FRAMES} 张，现在可复制长图`,
            `Reached ${MAX_STITCH_FRAMES} frames. Ready to copy your stitched image.`,
            locale
          ),
          "info"
        )
      } else if (!options.silent) {
        const subHint = captured.detectedSubtitle
          ? t(" · 已带上播放器字幕", " · player subtitle included", locale)
          : ""
        this.deps.showToast(
          t(
            `已加 ${this.frames.length} 张${subHint}`,
            `Added frame ${this.frames.length}${subHint}`,
            locale
          ),
          "success"
        )
      }
      return true
    } catch (err) {
      if (createdUrl) URL.revokeObjectURL(createdUrl)
      if (!options.silent) {
        const f = toFriendlyImageError(err, "capture", locale)
        this.deps.showToast(f.summary, "error", { detail: f.detail })
      }
      return false
    } finally {
      this.reservedSlots = Math.max(0, this.reservedSlots - 1)
    }
  }

  public async jumpBackAndCapture(deltaSec = 5): Promise<void> {
    const locale = getUiLocale()
    const video = this.deps.getVideo()
    if (!video || this.videoChangedNotice) return
    if (this.returnTimeSec === null) {
      this.returnTimeSec = video.currentTime
    }
    const target = Math.max(0, video.currentTime - deltaSec)
    try {
      await seekVideoAndWait(video, target)
      await this.addCurrentFrame()
      if (this.capsuleVisible && !this.compactMode) {
        this.renderCapsule()
      }
    } catch {
      this.deps.showToast(
        t("未能回退画面，请手动拖动进度条后再加", "Could not seek back. Scrub manually and add frame.", locale),
        "error"
      )
    }
  }

  public async jumpToTimestampAndCapture(targetSec: number): Promise<void> {
    const locale = getUiLocale()
    const video = this.deps.getVideo()
    if (!video || this.videoChangedNotice) return
    if (this.returnTimeSec === null) {
      this.returnTimeSec = video.currentTime
    }
    try {
      await seekVideoAndWait(video, targetSec)
      await this.addCurrentFrame()
      if (this.capsuleVisible && !this.compactMode) {
        this.renderCapsule()
      }
    } catch {
      this.deps.showToast(
        t("未能跳转到该字幕位置，请手动拖动进度条后再加", "Could not seek to subtitle timestamp. Scrub manually and add frame.", locale),
        "error"
      )
    }
  }

  public async returnToSavedPosition(): Promise<void> {
    const video = this.deps.getVideo()
    if (!video || this.returnTimeSec === null) return
    const backTo = this.returnTimeSec
    this.returnTimeSec = null
    try {
      await seekVideoAndWait(video, backTo)
    } catch {
      // ignore
    }
    if (this.capsuleVisible && !this.compactMode) {
      this.renderCapsule()
    }
  }

  public openOrStart(): void {
    if (!this.requestExpandPrimaryPanel()) {
      this.compactMode = true
      if (this.frames.length > 0 || this.autoCaptureArmed) {
        this.renderCompactBadge()
      }
      return
    }
    this.compactMode = false
    this.removeCompactBadge()
    this.startCcObserver()
    if (this.frames.length === 0) {
      void this.addCurrentFrame()
      return
    }
    this.capsuleVisible = true
    this.renderCapsule()
    this.requestMiniPreviewRender(true)
  }

  public collapseCapsule(): void {
    this.capsuleVisible = false
    this.recentCcOpen = false
    this.removeCapsule()
    if (this.frames.length > 0 || this.autoCaptureArmed) {
      this.renderCompactBadge()
    }
  }

  public openWorkbench(triggerRole?: string): void {
    const locale = getUiLocale()
    if (!this.requestExpandPrimaryPanel()) {
      this.compactMode = true
      if (this.frames.length > 0 || this.autoCaptureArmed) {
        this.renderCompactBadge()
      }
      return
    }
    if (this.frames.length === 0) {
      this.capsuleVisible = true
      this.compactMode = false
      this.removeCompactBadge()
      this.renderCapsule()
      this.deps.showToast(
        t("请先加当前画面，或开启自动加台词", "Add a frame first, or turn on Auto-add subtitles.", locale),
        "info"
      )
      return
    }
    const activeEl =
      (this.deps.getOverlayRoot().activeElement as HTMLElement | null) ??
      (document.activeElement as HTMLElement | null)
    this.modalReturnFocusEl = activeEl
    this.modalReturnFocusRole = triggerRole ?? activeEl?.dataset?.role ?? null
    this.stopAutoCapture()
    this.modalOpen = true
    this.renderModal()
  }

  private detachModalKeydownGuard(): void {
    if (this.modalKeydownCleanup) {
      this.modalKeydownCleanup()
      this.modalKeydownCleanup = null
    }
  }

  public closeWorkbenchForOtherPanel(): void {
    if (!this.modalOpen) return
    this.detachModalKeydownGuard()
    this.cleanupActivePointer()
    this.cancelWysiwygRender()
    this.modalOpen = false
    this.sliceCanvases.clear()
    this.sliceTags.clear()
    this.sliceSeams.clear()
    if (this.modalEl) {
      this.modalEl.remove()
      this.modalEl = null
    }
    this.modalReturnFocusEl = null
    this.modalReturnFocusRole = null
  }

  public closeWorkbench(): void {
    if (!this.modalOpen && !this.modalEl) return
    this.detachModalKeydownGuard()
    this.cleanupActivePointer()
    this.cancelWysiwygRender()
    this.modalOpen = false
    this.sliceCanvases.clear()
    this.sliceTags.clear()
    this.sliceSeams.clear()
    if (this.modalEl) {
      this.modalEl.remove()
      this.modalEl = null
    }
    if (this.frames.length > 0) {
      this.capsuleVisible = true
      this.compactMode = false
      this.removeCompactBadge()
      this.renderCapsule()
      this.requestMiniPreviewRender(true)
    }
    const returnRole = this.modalReturnFocusRole
    const roleMatch = returnRole
      ? this.capsuleEl?.querySelector<HTMLElement>(`[data-role="${returnRole}"]`) ?? null
      : null
    const stableTrigger =
      this.capsuleEl?.querySelector<HTMLElement>('[data-role="stitch-edit-btn"]') ??
      this.compactBadgeEl
    if (roleMatch && roleMatch.isConnected) {
      roleMatch.focus({ preventScroll: true })
    } else if (
      this.modalReturnFocusEl &&
      this.modalReturnFocusEl.isConnected &&
      this.modalReturnFocusEl !== document.body
    ) {
      this.modalReturnFocusEl.focus({ preventScroll: true })
    } else if (stableTrigger && stableTrigger.isConnected) {
      stableTrigger.focus({ preventScroll: true })
    }
    this.modalReturnFocusEl = null
    this.modalReturnFocusRole = null
  }

  public clearQueue(options: { allowUndo?: boolean; silent?: boolean } = {}): void {
    const locale = getUiLocale()
    const hadFrames = this.frames.length > 0
    this.queueGeneration++
    const clearedAtGen = this.queueGeneration
    this.editRevision++
    this.stopAutoCapture()
    this.cancelMiniPreviewTimer()
    this.cancelWysiwygRender()
    this.cleanupActivePointer()
    this.detachModalKeydownGuard()
    this.returnTimeSec = null
    this.recentCcOpen = false
    this.lastEditUndo = null

    let snapshotId: number | null = null
    if (options.allowUndo && hadFrames) {
      this.disposeUndoClearedSnapshot()
      snapshotId = this.nextUndoSnapshotId++
      this.undoClearedSnapshot = {
        snapshotId,
        clearedAtQueueGen: clearedAtGen,
        frames: [...this.frames],
        sourceVideoKey: this.sourceVideoKey,
        sourceTitle: this.sourceTitle,
        sourceUpName: this.sourceUpName,
        config: { ...this.config }
      }
    } else {
      for (const frame of this.frames) {
        URL.revokeObjectURL(frame.objectUrl)
      }
      this.disposeUndoClearedSnapshot()
    }

    this.frames = []
    this.sourceVideoKey = ""
    this.videoChangedNotice = false
    this.capsuleVisible = false
    this.compactMode = false
    this.modalOpen = false
    this.sliceCanvases.clear()
    this.sliceTags.clear()
    this.sliceSeams.clear()
    if (this.modalEl) {
      this.modalEl.remove()
      this.modalEl = null
    }
    this.removeCapsule()
    this.removeCompactBadge()

    if (options.allowUndo && hadFrames && snapshotId !== null && !options.silent) {
      const capturedSnapshotId = snapshotId
      this.deps.showToast(t("已清空长图", "Cleared stitched frames", locale), "info", {
        actions: [
          {
            label: t("撤销", "Undo", locale),
            primary: true,
            onClick: () => {
              this.restoreClearedQueue(capturedSnapshotId)
            }
          }
        ]
      })
    }
  }

  /**
   * Copies stitched image synchronously inside user gesture, with re-entry lock
   * and editRevision check so `clearAfter: true` NEVER drops frames if user edited text/crop!
   */
  public copyCurrentStitch(options: { clearAfter?: boolean } = {}): void {
    const locale = getUiLocale()
    const keys = getPlatformKeys()
    if (this.frames.length === 0) return
    if (this.exportInFlight) return

    this.exportInFlight = true
    this.syncExportBusyState()
    const snapshotGen = this.queueGeneration
    const snapshotRev = this.editRevision
    const snapshotIds = this.frames.map((f) => f.id)
    const framesSnapshot = [...this.frames]
    const configSnapshot = { ...this.config }

    const pngBlobPromise = (async () => {
      const { canvas, layout } = await renderStitchedCanvas(framesSnapshot, configSnapshot)
      if (layout.slices.length === 0) {
        throw new Error(t("至少保留一张画面", "Keep at least one visible frame.", locale))
      }
      return canvasToBlob(canvas, "png")
    })()

    const saveFallback = () => {
      void pngBlobPromise
        .then((blob) => {
          const filename = buildStitchFilename(
            this.sourceTitle || getVideoMetadata().title,
            "png"
          )
          downloadBlob(blob, filename)
          this.deps.showToast(
            t(`图片已交给浏览器保存：${filename}`, `Sent image to browser downloads: ${filename}`, locale),
            "success"
          )
        })
        .catch(() => {})
    }

    const doCopy = () => {
      void copyPngPromiseToClipboard(pngBlobPromise)
        .then(() => {
          const layout = computeStitchLayout(framesSnapshot, configSnapshot)
          const limitNote = layout.wasScaledForLimit
            ? t("（长图太长，已自动等比例缩小）", " (scaled proportionally to fit safe height)", locale)
            : ""
          this.deps.showToast(
            t(
              `已复制长图，按 ${keys.paste} 粘贴${limitNote}`,
              `Stitched image copied. Press ${keys.paste} to paste${limitNote}`,
              locale
            ),
            "success"
          )
          if (options.clearAfter) {
            const unchanged =
              this.queueGeneration === snapshotGen &&
              this.editRevision === snapshotRev &&
              this.frames.length === snapshotIds.length &&
              this.frames.every((f, idx) => f.id === snapshotIds[idx])
            if (unchanged) {
              this.clearQueue({ allowUndo: true, silent: true })
            }
          }
        })
        .catch((err) => {
          const friendly = toFriendlyImageError(err, "copy", locale)
          this.deps.showToast(friendly.summary, "error", {
            persistent: true,
            detail: friendly.detail,
            actions: [
              { label: t("重试", "Retry", locale), onClick: () => doCopy() },
              { label: t("保存图片", "Save image", locale), primary: true, onClick: saveFallback }
            ]
          })
        })
        .finally(() => {
          this.exportInFlight = false
          this.syncExportBusyState()
        })
    }

    doCopy()
  }

  public async saveCurrentStitch(format: "jpeg" | "png"): Promise<void> {
    const locale = getUiLocale()
    if (this.frames.length === 0 || this.exportInFlight) return
    this.exportInFlight = true
    this.syncExportBusyState()
    try {
      const { canvas, layout } = await renderStitchedCanvas(this.frames, this.config)
      if (layout.slices.length === 0) {
        this.deps.showToast(t("至少保留一张画面", "Keep at least one visible frame.", locale), "error")
        return
      }
      const blob = await canvasToBlob(canvas, format, 92)
      const filename = buildStitchFilename(
        this.sourceTitle || getVideoMetadata().title,
        format
      )
      downloadBlob(blob, filename)
      const limitNote = layout.wasScaledForLimit
        ? t("（已自动等比例缩小）", " (scaled to fit)", locale)
        : ""
      this.deps.showToast(
        t(
          `图片已交给浏览器保存：${filename}${limitNote}`,
          `Sent image to browser downloads: ${filename}${limitNote}`,
          locale
        ),
        "success"
      )
    } catch (err) {
      const f = toFriendlyImageError(err, "stitch", locale)
      this.deps.showToast(f.summary, "error", { detail: f.detail })
    } finally {
      this.exportInFlight = false
      this.syncExportBusyState()
    }
  }

  private syncExportBusyState(): void {
    const locale = getUiLocale()
    const btns = [
      ...(this.capsuleEl ? Array.from(this.capsuleEl.querySelectorAll<HTMLButtonElement>('[data-role="stitch-copy-btn"]')) : []),
      ...(this.modalEl ? Array.from(this.modalEl.querySelectorAll<HTMLButtonElement>('[data-role="stitch-copy-btn"]')) : [])
    ]
    for (const b of btns) {
      b.disabled = this.exportInFlight || this.frames.length === 0
      b.textContent = this.exportInFlight
        ? t("正在生成长图...", "Creating image...", locale)
        : t("📋 复制长图", "📋 Copy image", locale)
    }
  }

  public onVideoRouteChanged(newVideoKey: string): void {
    this.stopAutoCapture()
    this.recentCcEntries = []
    this.recentCcOpen = false
    this.returnTimeSec = null
    if (this.frames.length === 0 || !this.sourceVideoKey) return
    if (newVideoKey && newVideoKey !== this.sourceVideoKey) {
      this.videoChangedNotice = true
      this.capsuleVisible = true
      if (!this.compactMode) {
        this.renderCapsule()
      } else {
        this.renderCompactBadge()
      }
      if (this.modalOpen) {
        this.renderWysiwygCanvas()
      }
    }
  }

  public onVideoSourceInvalidated(): void {
    this.stopAutoCapture()
    this.recentCcEntries = []
    this.recentCcOpen = false
    this.returnTimeSec = null
    this.ccBoundVideoEl = null
    this.ccBoundVideoKey = ""
    if (this.capsuleVisible && !this.compactMode) {
      this.renderCapsule()
    }
  }

  public destroy(): void {
    this.stopCcObserver()
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.clearQueue({ allowUndo: false, silent: true })
  }

  // ---- Auto-add subtitles (can be armed while paused; pauses cleanly without dropping arming!) ----

  public toggleAutoCapture(): void {
    const locale = getUiLocale()
    if (this.autoCaptureArmed) {
      this.stopAutoCapture()
      this.deps.showToast(
        t(`已停止自动添加（已加 ${this.frames.length} 张）`, `Auto-add stopped (${this.frames.length} frames)`, locale),
        "info"
      )
      return
    }
    this.startAutoCapture()
  }

  private detachAutoCaptureVideoListeners(): void {
    if (!this.autoCaptureBoundVideo) return
    this.autoCaptureBoundVideo.removeEventListener("play", this.onAutoVideoPlayPauseBound)
    this.autoCaptureBoundVideo.removeEventListener("pause", this.onAutoVideoPlayPauseBound)
    this.autoCaptureBoundVideo.removeEventListener("ended", this.onAutoVideoResetBound)
    this.autoCaptureBoundVideo.removeEventListener("emptied", this.onAutoVideoResetBound)
    this.autoCaptureBoundVideo = null
  }

  private handleAutoVideoPlaybackState(): void {
    if (!this.autoCaptureArmed) return
    const video = this.deps.getVideo()
    if (!video || video !== this.autoCaptureBoundVideo) {
      this.stopAutoCapture()
      return
    }
    if (video.paused || video.ended) {
      // Stop polling while paused (never secretly capture while paused!), keep armed status visible
      if (this.autoCaptureTimer !== null) {
        window.clearInterval(this.autoCaptureTimer)
        this.autoCaptureTimer = null
      }
    } else if (this.autoCaptureTimer === null) {
      this.changeDetector.reset()
      this.autoCaptureTimer = window.setInterval(() => {
        this.pollAutoCaptureTick()
      }, 250)
    }
    if (this.capsuleVisible && !this.compactMode) {
      this.renderCapsule()
    }
  }

  private startAutoCapture(): void {
    const locale = getUiLocale()
    const video = this.deps.getVideo()
    if (!video) {
      this.deps.showToast(
        t("等画面出现后，再开启自动加台词", "Wait for the video to appear first.", locale),
        "error"
      )
      return
    }
    if (this.videoChangedNotice) {
      this.deps.showToast(
        t("这些画面来自上一条视频，请先开始新长图", "These frames are from the previous video. Start a new stitch first.", locale),
        "info"
      )
      return
    }
    if (this.frames.length >= MAX_STITCH_FRAMES) {
      this.deps.showToast(
        t(`已加满 ${MAX_STITCH_FRAMES} 张，现在可复制长图`, `Reached ${MAX_STITCH_FRAMES} frames.`, locale),
        "info"
      )
      return
    }

    this.autoCaptureGeneration++
    this.autoCaptureArmed = true
    this.changeDetector.reset()
    this.detachAutoCaptureVideoListeners()
    this.autoCaptureBoundVideo = video
    video.addEventListener("play", this.onAutoVideoPlayPauseBound)
    video.addEventListener("pause", this.onAutoVideoPlayPauseBound)
    video.addEventListener("ended", this.onAutoVideoResetBound, { once: true })
    video.addEventListener("emptied", this.onAutoVideoResetBound, { once: true })

    if (this.frames.length > 0 && !video.paused) {
      try {
        const luma = this.sampler.sample(video)
        if (luma) this.changeDetector.seedCapturedFrame(luma, Date.now())
      } catch {
        // ignore
      }
    }

    this.capsuleVisible = true
    this.startCcObserver()
    if (!video.paused && !video.ended) {
      this.autoCaptureTimer = window.setInterval(() => {
        this.pollAutoCaptureTick()
      }, 250)
      this.deps.showToast(
        t("已开启自动加台词（播放时自动添加）", "Auto-add subtitles started (captures during playback).", locale),
        "info"
      )
    } else {
      this.deps.showToast(
        t("已准备自动加台词，继续播放后自动添加", "Auto-add armed. Press play to capture subtitles automatically.", locale),
        "info"
      )
    }

    if (!this.compactMode) {
      this.renderCapsule()
    } else {
      this.renderCompactBadge()
    }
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
    if (this.autoCaptureArmed) {
      this.autoCaptureArmed = false
      if (this.capsuleVisible && !this.compactMode) {
        this.renderCapsule()
      } else if (this.compactMode) {
        this.renderCompactBadge()
      }
    }
  }

  private pollAutoCaptureTick(): void {
    if (!this.autoCaptureArmed || this.autoCaptureInFlight || this.modalOpen) return
    const video = this.deps.getVideo()
    if (!video || video !== this.autoCaptureBoundVideo) {
      this.stopAutoCapture()
      return
    }
    if (video.paused || video.ended) {
      this.handleAutoVideoPlaybackState()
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
      const locale = getUiLocale()
      this.stopAutoCapture()
      this.deps.showToast(
        t("无法自动检测画面，你仍可手动点「加当前画面」", "Auto-detect unavailable here. You can still add frames manually.", locale),
        "error"
      )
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
      globalThis.clearTimeout(this.persistTimer)
    }
    this.persistTimer = globalThis.setTimeout(() => {
      this.persistTimer = null
      void saveSettings({
        stitchSubtitleHeightPct: this.config.globalSubtitleHeightPct,
        stitchBottomOffsetPct: this.config.globalBottomOffsetPct
      })
    }, 260) as unknown as number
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

  private removeCompactBadge(): void {
    if (this.compactBadgeEl) {
      this.compactBadgeEl.remove()
      this.compactBadgeEl = null
    }
  }

  private renderCompactBadge(): void {
    const root = this.deps.getOverlayRoot()
    const locale = getUiLocale()
    if (this.frames.length === 0 && !this.autoCaptureArmed) {
      this.removeCompactBadge()
      return
    }
    if (!this.compactBadgeEl || !this.compactBadgeEl.isConnected) {
      const badge = document.createElement("button")
      badge.type = "button"
      badge.className = "bs-stitch-compact-badge"
      badge.addEventListener("click", (e) => {
        e.stopPropagation()
        this.openOrStart()
      })
      root.appendChild(badge)
      this.compactBadgeEl = badge
    }
    this.compactBadgeEl.textContent = t(
      `🎞 已加 ${this.frames.length} 张 · 展开`,
      `🎞 ${this.frames.length} frames · Expand`,
      locale
    )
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

  private requestMiniPreviewRender(immediate = false): void {
    if (!this.capsuleVisible || this.compactMode || this.frames.length === 0) return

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
    if (this.miniPreviewRunning || !this.capsuleVisible || this.compactMode || this.frames.length === 0) {
      return
    }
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
      if (this.miniPreviewDirty && this.capsuleVisible && !this.compactMode && this.frames.length > 0) {
        this.miniPreviewDirty = false
        void this.runSingleFlightMiniPreview()
      }
    }
  }

  // ---- Live Mini-Preview Capsule ----

  private renderCapsule(): void {
    const root = this.deps.getOverlayRoot()
    const locale = getUiLocale()
    if (!this.capsuleVisible || this.compactMode || (this.frames.length === 0 && !this.autoCaptureArmed)) {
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
      span.textContent = t("这些画面来自上一条视频", "These frames are from the previous video", locale)
      const copyPrevBtn = document.createElement("button")
      copyPrevBtn.type = "button"
      copyPrevBtn.textContent = t("复制上一张长图", "Copy previous", locale)
      copyPrevBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.copyCurrentStitch({ clearAfter: false })
      })
      const editBtn = document.createElement("button")
      editBtn.type = "button"
      editBtn.dataset.role = "stitch-notice-edit-btn"
      editBtn.textContent = t("继续编辑", "Continue editing", locale)
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.openWorkbench("stitch-notice-edit-btn")
      })
      const startNewBtn = document.createElement("button")
      startNewBtn.type = "button"
      startNewBtn.className = "danger"
      startNewBtn.textContent = t("开始新长图", "Start new", locale)
      startNewBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.clearQueue({ allowUndo: true })
      })
      notice.append(span, copyPrevBtn, editBtn, startNewBtn)
      this.capsuleEl.appendChild(notice)
    }

    if (this.recentCcOpen && this.recentCcEntries.length > 0 && !this.videoChangedNotice) {
      const ccPanel = document.createElement("div")
      ccPanel.className = "bs-cc-recent-panel"
      for (const entry of [...this.recentCcEntries].reverse().slice(0, 6)) {
        const item = document.createElement("button")
        item.type = "button"
        item.className = "bs-cc-recent-item"
        const ts = document.createElement("span")
        ts.className = "bs-cc-recent-ts"
        ts.textContent = formatDisplayTime(entry.timestampSec)
        const tx = document.createElement("span")
        tx.className = "bs-cc-recent-txt"
        tx.textContent = entry.text
        item.append(ts, tx)
        item.addEventListener("click", (e) => {
          e.stopPropagation()
          void this.jumpToTimestampAndCapture(entry.timestampSec)
        })
        ccPanel.appendChild(item)
      }
      this.capsuleEl.appendChild(ccPanel)
    }

    if (this.frames.length > 0) {
      // Tab-focusable <button> with stable data-role for exact Esc focus return
      const previewCard = document.createElement("button")
      previewCard.type = "button"
      previewCard.dataset.role = "stitch-preview-card"
      previewCard.className = "bs-mini-preview-card-btn"
      previewCard.title = t("点击编辑长图", "Click to edit stitched image", locale)

      const previewHeader = document.createElement("div")
      previewHeader.className = "bs-mini-preview-head"
      const titleSpan = document.createElement("span")
      titleSpan.textContent = t(
        `已加 ${this.frames.length} 张 · 点此编辑`,
        `${this.frames.length} frames · Edit`,
        locale
      )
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
        this.openWorkbench("stitch-preview-card")
      })
      this.capsuleEl.appendChild(previewCard)
    }

    const pill = document.createElement("div")
    pill.className = "bs-stitch-capsule"

    const addBtn = document.createElement("button")
    addBtn.type = "button"
    addBtn.className = "bs-cap-btn"
    addBtn.textContent = t("+ 加当前画面", "+ Add frame", locale)
    addBtn.disabled = this.videoChangedNotice || this.frames.length >= MAX_STITCH_FRAMES
    addBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      void this.addCurrentFrame()
    })

    const backBtn = document.createElement("button")
    backBtn.type = "button"
    backBtn.className = "bs-cap-btn"
    backBtn.textContent = t("↶ 退 5 秒补一句", "↶ Back 5s", locale)
    backBtn.disabled = this.videoChangedNotice || this.frames.length >= MAX_STITCH_FRAMES
    backBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      void this.jumpBackAndCapture(5)
    })

    const video = this.deps.getVideo()
    const isPausedWhileArmed = Boolean(this.autoCaptureArmed && (!video || video.paused || video.ended))
    const autoBtn = document.createElement("button")
    autoBtn.type = "button"
    autoBtn.className =
      this.autoCaptureArmed && !isPausedWhileArmed ? "bs-cap-btn recording" : "bs-cap-btn"
    autoBtn.textContent = !this.autoCaptureArmed
      ? t("自动加台词（播放时）", "Auto-add (while playing)", locale)
      : isPausedWhileArmed
        ? t("⏸ 已暂停 · 停止自动添加", "⏸ Paused · Stop auto-add", locale)
        : t("■ 停止自动添加", "■ Stop auto-add", locale)
    autoBtn.disabled = this.videoChangedNotice
    autoBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.toggleAutoCapture()
    })

    const copyBtn = document.createElement("button")
    copyBtn.type = "button"
    copyBtn.dataset.role = "stitch-copy-btn"
    copyBtn.className = "bs-cap-btn primary"
    copyBtn.textContent = this.exportInFlight
      ? t("正在生成长图...", "Creating image...", locale)
      : t("📋 复制长图", "📋 Copy image", locale)
    copyBtn.disabled = this.exportInFlight || this.frames.length === 0
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.copyCurrentStitch({ clearAfter: false })
    })

    const saveBtn = document.createElement("button")
    saveBtn.type = "button"
    saveBtn.className = "bs-cap-btn"
    saveBtn.textContent = t("保存图片", "Save", locale)
    saveBtn.disabled = this.exportInFlight || this.frames.length === 0
    saveBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      void this.saveCurrentStitch("jpeg")
    })

    const editBtn = document.createElement("button")
    editBtn.type = "button"
    editBtn.dataset.role = "stitch-edit-btn"
    editBtn.className = "bs-cap-btn"
    editBtn.textContent = t("编辑长图", "Edit", locale)
    editBtn.disabled = this.frames.length === 0
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.openWorkbench("stitch-edit-btn")
    })

    pill.append(addBtn, backBtn)

    if (this.returnTimeSec !== null && !this.videoChangedNotice) {
      const returnBtn = document.createElement("button")
      returnBtn.type = "button"
      returnBtn.className = "bs-cap-btn"
      returnBtn.textContent = t("回到刚才", "Back to spot", locale)
      returnBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        void this.returnToSavedPosition()
      })
      pill.appendChild(returnBtn)
    }

    if (this.recentCcEntries.length > 0 && !this.videoChangedNotice) {
      const ccBtn = document.createElement("button")
      ccBtn.type = "button"
      ccBtn.className = "bs-cap-btn"
      ccBtn.textContent = t(
        `最近字幕 (${this.recentCcEntries.length})`,
        `Recent lines (${this.recentCcEntries.length})`,
        locale
      )
      ccBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.recentCcOpen = !this.recentCcOpen
        this.renderCapsule()
      })
      pill.appendChild(ccBtn)
    }

    pill.append(autoBtn, copyBtn, saveBtn, editBtn)

    if (this.frames.length > 0) {
      const clearBtn = document.createElement("button")
      clearBtn.type = "button"
      clearBtn.className = "bs-cap-btn"
      clearBtn.textContent = t("清空…", "Clear…", locale)
      clearBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.clearQueue({ allowUndo: true })
      })
      pill.appendChild(clearBtn)
    }

    // `✕` ALWAYS collapses without losing frames!
    const collapseBtn = document.createElement("button")
    collapseBtn.type = "button"
    collapseBtn.className = "bs-cap-icon"
    collapseBtn.textContent = "✕"
    collapseBtn.title = t("收起（保留已加画面）", "Collapse (keeps frames)", locale)
    collapseBtn.setAttribute("aria-label", t("收起", "Collapse", locale))
    collapseBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.collapseCapsule()
    })

    pill.appendChild(collapseBtn)
    this.capsuleEl.appendChild(pill)
  }

  // ---- WYSIWYG Single-Canvas Editor (Presets + Incremental In-Place Updates + Undo) ----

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
    const locale = getUiLocale()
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
        e.preventDefault()
        e.stopPropagation()
        this.closeWorkbench()
        return
      }
      if (e.key === "Tab") {
        const focusables = Array.from(
          modal.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((el) => !el.hidden && !el.closest("[hidden]"))
        if (focusables.length > 0) {
          const active =
            (this.deps.getOverlayRoot().activeElement as HTMLElement | null) ??
            (document.activeElement as HTMLElement | null)
          if (e.shiftKey) {
            if (!active || active === focusables[0] || !modal.contains(active)) {
              e.preventDefault()
              focusables[focusables.length - 1].focus()
            }
          } else if (
            !active ||
            active === focusables[focusables.length - 1] ||
            !modal.contains(active)
          ) {
            e.preventDefault()
            focusables[0].focus()
          }
        }
      }
      e.stopPropagation()
    })

    const modal = document.createElement("div")
    modal.className = "bs-stitch-modal bs-wysiwyg-modal"
    modal.setAttribute("role", "dialog")
    modal.setAttribute("aria-modal", "true")
    modal.setAttribute("aria-label", t("编辑长图", "Edit stitched image", locale))

    const header = document.createElement("header")
    header.className = "bs-modal-header"

    const titleWrap = document.createElement("div")
    titleWrap.className = "bs-modal-title"
    const titleText = document.createElement("span")
    titleText.textContent = t(
      "🎞 编辑长图 · 拖动排序 · 拉红线调整 · 点字幕改字",
      "🎞 Edit Stitch · Drag to reorder · Drag red lines · Click subtitle to edit",
      locale
    )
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

    const undoBtn = document.createElement("button")
    undoBtn.type = "button"
    undoBtn.className = "bs-btn"
    undoBtn.dataset.role = "undo-edit-btn"
    undoBtn.textContent = t("↶ 撤销一步", "↶ Undo", locale)
    undoBtn.disabled = !this.lastEditUndo
    undoBtn.addEventListener("click", () => {
      this.undoLastEdit()
    })

    const captureMoreBtn = document.createElement("button")
    captureMoreBtn.type = "button"
    captureMoreBtn.className = "bs-btn"
    captureMoreBtn.textContent = t("+ 加当前画面", "+ Add frame", locale)
    captureMoreBtn.disabled = this.videoChangedNotice
    captureMoreBtn.addEventListener("click", () => void this.addCurrentFrame())

    const clearAllBtn = document.createElement("button")
    clearAllBtn.type = "button"
    clearAllBtn.className = "bs-btn danger-ghost"
    clearAllBtn.textContent = t("清空…", "Clear…", locale)
    clearAllBtn.addEventListener("click", () => {
      this.clearQueue({ allowUndo: true })
    })

    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.dataset.role = "modal-close-btn"
    closeBtn.className = "bs-btn-icon"
    closeBtn.textContent = "✕"
    closeBtn.title = t("收起（保留画面）", "Collapse (keeps frames)", locale)
    closeBtn.setAttribute("aria-label", t("收起", "Collapse", locale))
    closeBtn.addEventListener("click", () => this.closeWorkbench())

    // Window capture-phase Escape safety net so Esc ALWAYS closes the workbench
    // even if focus briefly transitioned after removing an inline editor.
    this.detachModalKeydownGuard()
    const onWindowModalKeydown = (e: KeyboardEvent) => {
      if (!this.modalOpen || !this.modalEl) return
      if (e.key !== "Escape") return
      const active =
        (this.deps.getOverlayRoot().activeElement as HTMLElement | null) ??
        (document.activeElement as HTMLElement | null)
      if (active && active.classList.contains("bs-inline-sub-edit")) {
        // Let the inline subtitle editor handle the first Esc (cancels draft & restores focus inside modal)
        return
      }
      e.preventDefault()
      e.stopPropagation()
      this.closeWorkbench()
    }
    window.addEventListener("keydown", onWindowModalKeydown, true)
    this.modalKeydownCleanup = () => {
      window.removeEventListener("keydown", onWindowModalKeydown, true)
    }

    headerActions.append(undoBtn, captureMoreBtn, clearAllBtn, closeBtn)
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
    closeBtn.focus()
  }

  private syncToolbarControls(): void {
    if (!this.modalEl) return
    const hInput = this.modalEl.querySelector<HTMLInputElement>('[data-role="tb-height-input"]')
    const oInput = this.modalEl.querySelector<HTMLInputElement>('[data-role="tb-offset-input"]')
    const undoBtn = this.modalEl.querySelector<HTMLButtonElement>('[data-role="undo-edit-btn"]')
    if (hInput) hInput.value = String(this.config.globalSubtitleHeightPct)
    if (oInput) oInput.value = String(this.config.globalBottomOffsetPct)
    if (undoBtn) undoBtn.disabled = !this.lastEditUndo

    for (const preset of STITCH_PRESETS) {
      const btn = this.modalEl.querySelector<HTMLButtonElement>(`[data-preset="${preset.id}"]`)
      if (btn) {
        const isActive =
          this.config.globalSubtitleHeightPct === preset.heightPct &&
          this.config.globalBottomOffsetPct === preset.bottomOffsetPct
        btn.classList.toggle("active", isActive)
      }
    }
  }

  private renderWysiwygToolbar(): void {
    if (!this.modalEl) return
    const locale = getUiLocale()
    const toolbar = this.modalEl.querySelector<HTMLElement>('[data-role="wysiwyg-toolbar"]')
    if (!toolbar) return
    toolbar.replaceChildren()

    const presetRow = document.createElement("div")
    presetRow.className = "bs-preset-row"
    const presetLabels: Record<StitchPreset["id"], string> = {
      standard: t("标准字幕", "Standard", locale),
      bilingual: t("双行字幕", "Two-line", locale),
      vertical: t("竖屏适配", "Portrait", locale)
    }
    for (const preset of STITCH_PRESETS) {
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = "bs-preset-btn"
      btn.dataset.preset = preset.id
      btn.textContent = presetLabels[preset.id]
      btn.addEventListener("click", () => this.applyPreset(preset.id))
      presetRow.appendChild(btn)
    }

    const hWrap = document.createElement("label")
    hWrap.className = "bs-tb-slider"
    const hLabel = document.createElement("span")
    hLabel.textContent = t("保留更多画面", "Slice height", locale)
    const hInput = document.createElement("input")
    hInput.type = "range"
    hInput.dataset.role = "tb-height-input"
    hInput.min = "8"
    hInput.max = "35"
    hInput.step = "1"
    hInput.value = String(this.config.globalSubtitleHeightPct)
    hInput.addEventListener("pointerdown", () => this.pushEditUndo())
    hInput.addEventListener("input", () => {
      this.config.globalSubtitleHeightPct = Number(hInput.value)
      this.editRevision++
      this.persistCropDefaultsDebounced()
      this.syncToolbarControls()
      // Incremental in-place redraw: preserves any open subtitle <textarea> & focus!
      this.refreshSliceCanvasesInPlace()
    })
    hWrap.append(hLabel, hInput)

    const oWrap = document.createElement("label")
    oWrap.className = "bs-tb-slider"
    const oLabel = document.createElement("span")
    oLabel.textContent = t("字幕区域上移", "Shift up", locale)
    const oInput = document.createElement("input")
    oInput.type = "range"
    oInput.dataset.role = "tb-offset-input"
    oInput.min = "0"
    oInput.max = "15"
    oInput.step = "1"
    oInput.value = String(this.config.globalBottomOffsetPct)
    oInput.addEventListener("pointerdown", () => this.pushEditUndo())
    oInput.addEventListener("input", () => {
      this.config.globalBottomOffsetPct = Number(oInput.value)
      this.editRevision++
      this.persistCropDefaultsDebounced()
      this.syncToolbarControls()
      this.refreshSliceCanvasesInPlace()
    })
    oWrap.append(oLabel, oInput)

    const gapSel = document.createElement("select")
    gapSel.className = "bs-mini-select"
    gapSel.setAttribute("aria-label", t("画面间距", "Spacing", locale))
    for (const [val, text] of [
      ["none", t("画面间距：无", "Spacing: None", locale)],
      ["thin", t("画面间距：窄", "Spacing: Thin", locale)],
      ["card", t("画面间距：宽", "Spacing: Wide", locale)]
    ] as const) {
      const opt = document.createElement("option")
      opt.value = val
      opt.textContent = text
      opt.selected = this.config.gapStyle === val
      gapSel.appendChild(opt)
    }
    gapSel.addEventListener("change", () => {
      this.pushEditUndo()
      this.config.gapStyle = gapSel.value as GapStyle
      this.editRevision++
      this.refreshSliceCanvasesInPlace()
    })

    const widthSel = document.createElement("select")
    widthSel.className = "bs-mini-select"
    widthSel.setAttribute("aria-label", t("图片大小", "Image size", locale))
    for (const [val, text] of [
      ["social1280", t("图片大小：适合分享", "Size: Share-friendly", locale)],
      ["original", t("图片大小：更清晰", "Size: Sharper", locale)]
    ] as const) {
      const opt = document.createElement("option")
      opt.value = val
      opt.textContent = text
      opt.selected = this.config.exportWidthMode === val
      widthSel.appendChild(opt)
    }
    widthSel.addEventListener("change", () => {
      this.config.exportWidthMode = widthSel.value as ExportWidthMode
      this.editRevision++
      this.refreshSliceCanvasesInPlace()
    })

    const subToggle = document.createElement("label")
    subToggle.className = "bs-check"
    const subCheck = document.createElement("input")
    subCheck.type = "checkbox"
    subCheck.checked = this.config.burnExternalSubtitles
    subCheck.addEventListener("change", () => {
      this.config.burnExternalSubtitles = subCheck.checked
      this.editRevision++
      this.refreshSliceCanvasesInPlace()
    })
    const subSpan = document.createElement("span")
    subSpan.textContent = t("带上播放器字幕", "Player subtitles", locale)
    subToggle.append(subCheck, subSpan)

    const subStyleSel = document.createElement("select")
    subStyleSel.className = "bs-mini-select"
    subStyleSel.setAttribute("aria-label", t("字幕外观", "Subtitle style", locale))
    for (const [val, text] of [
      ["outline", t("字幕外观：白字描边", "Style: Outline", locale)],
      ["capsule", t("字幕外观：深色底", "Style: Dark pill", locale)]
    ] as const) {
      const opt = document.createElement("option")
      opt.value = val
      opt.textContent = text
      opt.selected = this.config.subtitleStyle === val
      subStyleSel.appendChild(opt)
    }
    subStyleSel.addEventListener("change", () => {
      this.config.subtitleStyle = subStyleSel.value as SubtitleRenderStyle
      this.editRevision++
      this.refreshSliceCanvasesInPlace()
    })

    const footerToggle = document.createElement("label")
    footerToggle.className = "bs-check"
    const footerCheck = document.createElement("input")
    footerCheck.type = "checkbox"
    footerCheck.checked = this.config.showAttributionFooter
    footerCheck.addEventListener("change", () => {
      this.config.showAttributionFooter = footerCheck.checked
      this.editRevision++
      this.renderWysiwygToolbar()
      this.renderWysiwygCanvas()
    })
    const footerSpan = document.createElement("span")
    footerSpan.textContent = t("显示视频出处", "Show video credit", locale)
    footerToggle.append(footerCheck, footerSpan)

    const controlsGroup = document.createElement("div")
    controlsGroup.className = "bs-tb-left"
    controlsGroup.append(
      presetRow,
      hWrap,
      oWrap,
      gapSel,
      widthSel,
      subToggle,
      subStyleSel,
      footerToggle
    )

    if (this.config.showAttributionFooter) {
      const footerInput = document.createElement("input")
      footerInput.type = "text"
      footerInput.className = "bs-tb-footer-input"
      footerInput.value = this.config.attributionText
      footerInput.placeholder = t("《视频标题》 · 02:15", "Video Title · 02:15", locale)
      footerInput.addEventListener("input", () => {
        this.config.attributionText = footerInput.value
        this.editRevision++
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
    copyBtn.dataset.role = "stitch-copy-btn"
    copyBtn.className = "bs-btn primary"
    copyBtn.textContent = t("📋 复制长图", "📋 Copy image", locale)
    copyBtn.addEventListener("click", () => this.copyCurrentStitch({ clearAfter: false }))

    const saveBtn = document.createElement("button")
    saveBtn.type = "button"
    saveBtn.className = "bs-btn"
    saveBtn.textContent = t("保存图片 (JPG)", "Save JPG", locale)
    saveBtn.addEventListener("click", () => void this.saveCurrentStitch("jpeg"))

    const pngBtn = document.createElement("button")
    pngBtn.type = "button"
    pngBtn.className = "bs-btn"
    pngBtn.textContent = t("保存清晰图 (PNG)", "Save PNG", locale)
    pngBtn.addEventListener("click", () => void this.saveCurrentStitch("png"))

    exportGroup.append(copyBtn, saveBtn, pngBtn)
    toolbar.append(controlsGroup, exportGroup)
    this.syncToolbarControls()
  }

  private updateHeaderBadges(): void {
    if (!this.modalEl) return
    const locale = getUiLocale()
    const countBadge = this.modalEl.querySelector<HTMLElement>('[data-role="count-badge"]')
    const dimBadge = this.modalEl.querySelector<HTMLElement>('[data-role="dim-badge"]')
    const warnBadge = this.modalEl.querySelector<HTMLElement>('[data-role="warn-badge"]')
    const undoBtn = this.modalEl.querySelector<HTMLButtonElement>('[data-role="undo-edit-btn"]')
    const layout = computeStitchLayout(this.frames, this.config)

    if (countBadge) {
      countBadge.textContent = t(
        `已加 ${this.frames.length} 张`,
        `${this.frames.length}/${MAX_STITCH_FRAMES}`,
        locale
      )
    }
    if (dimBadge) {
      dimBadge.textContent =
        layout.slices.length > 0
          ? `${layout.outputWidth} × ${layout.outputHeight}`
          : t("至少保留一张画面", "Keep at least one frame", locale)
    }
    if (warnBadge) {
      if (layout.wasScaledForLimit) {
        warnBadge.hidden = false
        warnBadge.textContent = t("长图太长，已自动等比例缩小", "Scaled proportionally to fit", locale)
      } else {
        warnBadge.hidden = true
        warnBadge.textContent = ""
      }
    }
    if (undoBtn) {
      undoBtn.disabled = !this.lastEditUndo
    }
  }

  private syncSeamAria(
    seam: HTMLElement,
    frame: StitchFrame,
    edge: "top" | "bottom"
  ): void {
    const range = resolveFrameCropRange(frame, this.config)
    const min = edge === "top" ? 0 : Math.round((range.topPct + MIN_SUBTITLE_SLICE_PCT) * 10) / 10
    const max =
      edge === "top" ? Math.round((range.bottomPct - MIN_SUBTITLE_SLICE_PCT) * 10) / 10 : 100
    const now = edge === "top" ? range.topPct : range.bottomPct
    seam.setAttribute("aria-valuemin", String(min))
    seam.setAttribute("aria-valuemax", String(max))
    seam.setAttribute("aria-valuenow", String(now))
    seam.setAttribute("aria-valuetext", `${now}%`)
  }

  /**
   * Incremental in-place redraw of existing slice canvases + sheet gap + badges.
   * Preserves focus and any open inline subtitle `<textarea>` drafts!
   */
  public refreshSliceCanvasesInPlace(): void {
    if (!this.modalEl) return
    this.updateHeaderBadges()
    const sheet = this.modalEl.querySelector<HTMLElement>(".bs-wysiwyg-sheet")
    const layout = computeStitchLayout(this.frames, this.config)
    if (sheet) {
      sheet.style.gap = `${layout.gapPx}px`
      sheet.style.background = this.config.gapStyle === "card" ? "#0d0f14" : "#16181f"
    }

    this.cancelWysiwygRender()
    const renderCtrl = new AbortController()
    this.wysiwygRenderAbort = renderCtrl

    const tasks: Array<() => Promise<void>> = []
    this.frames.forEach((frame, index) => {
      if (frame.hidden) return
      const canvas = this.sliceCanvases.get(frame.id)
      const tag = this.sliceTags.get(frame.id)
      const seams = this.sliceSeams.get(frame.id)
      if (tag) {
        tag.textContent = this.formatSliceTag(frame, index)
      }
      if (seams) {
        this.syncSeamAria(seams.top, frame, "top")
        this.syncSeamAria(seams.bottom, frame, "bottom")
      }
      if (canvas) {
        tasks.push(() =>
          renderSingleFrameSliceToCanvas(frame, this.config, canvas, 680, renderCtrl.signal)
        )
      }
    })

    void (async () => {
      for (const task of tasks) {
        if (renderCtrl.signal.aborted) break
        await task().catch(() => {})
      }
    })()
  }

  private formatSliceTag(frame: StitchFrame, index: number): string {
    const locale = getUiLocale()
    if (frame.isMain) {
      return t(
        `⋮⋮ ★ 封面 · ${formatDisplayTime(frame.timestampSec)}`,
        `⋮⋮ ★ Cover · ${formatDisplayTime(frame.timestampSec)}`,
        locale
      )
    }
    return `⋮⋮ #${index + 1} · ${formatDisplayTime(frame.timestampSec)}`
  }

  private renderWysiwygCanvas(): void {
    if (!this.modalEl) return
    const locale = getUiLocale()
    const stage = this.modalEl.querySelector<HTMLElement>('[data-role="wysiwyg-stage"]')
    if (!stage) return

    // Preserve any uncommitted subtitle textarea draft, focus, and caret selection across structural re-renders!
    const rootActive =
      (this.deps.getOverlayRoot().activeElement as HTMLElement | null) ??
      (document.activeElement as HTMLElement | null)
    const openDrafts = new Map<
      string,
      { value: string; hadFocus: boolean; selStart: number | null; selEnd: number | null }
    >()
    for (const el of Array.from(stage.querySelectorAll<HTMLTextAreaElement>(".bs-inline-sub-edit"))) {
      const fid = el.dataset.frameId
      if (fid) {
        openDrafts.set(fid, {
          value: el.value,
          hadFocus: rootActive === el,
          selStart: el.selectionStart,
          selEnd: el.selectionEnd
        })
      }
    }

    this.cleanupActivePointer()
    this.cancelWysiwygRender()
    const renderCtrl = new AbortController()
    this.wysiwygRenderAbort = renderCtrl
    this.sliceCanvases.clear()
    this.sliceTags.clear()
    this.sliceSeams.clear()
    let restoredFocusTarget: {
      textarea: HTMLTextAreaElement
      selStart: number | null
      selEnd: number | null
    } | null = null

    this.updateHeaderBadges()
    const layout = computeStitchLayout(this.frames, this.config)

    stage.replaceChildren()

    const container = document.createElement("div")
    container.style.width = "min(680px, 100%)"
    container.style.display = "flex"
    container.style.flexDirection = "column"
    container.style.gap = "10px"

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

      const sliceEl = document.createElement("div")
      sliceEl.className = `bs-wysiwyg-slice${frame.isMain ? " is-main" : ""}`
      sliceEl.dataset.frameId = frame.id
      sliceEl.draggable = true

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

      const sliceCanvas = document.createElement("canvas")
      sliceCanvas.style.display = "block"
      sliceCanvas.style.width = "100%"
      sliceCanvas.style.height = "auto"
      viewport.appendChild(sliceCanvas)
      this.sliceCanvases.set(frame.id, sliceCanvas)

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
      tag.textContent = this.formatSliceTag(frame, index)
      this.sliceTags.set(frame.id, tag)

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
          makeBtn(
            t("用这张做封面", "Set as cover", locale),
            t("用这张做完整封面图", "Use this frame as full cover image", locale),
            () => {
              this.pushEditUndo()
              for (const f of this.frames) f.isMain = f.id === frame.id
              this.editRevision++
              this.renderWysiwygCanvas()
            }
          )
        )
      }
      if (index > 0) {
        btnGroup.appendChild(
          makeBtn("↑", t("上移", "Move up", locale), () => this.moveFrame(index, index - 1))
        )
      }
      if (index < this.frames.length - 1) {
        btnGroup.appendChild(
          makeBtn("↓", t("下移", "Move down", locale), () => this.moveFrame(index, index + 1))
        )
      }
      const editSubBtn = makeBtn(
        t("修改播放器字幕", "Edit subtitle", locale),
        t("仅修改播放器外挂字幕，不会擦除画面里原有的文字", "Edits player subtitle overlay only", locale),
        () => this.openInlineSubtitleEditor(sliceEl, frame)
      )
      editSubBtn.dataset.role = "slice-edit-sub-btn"
      btnGroup.appendChild(editSubBtn)
      btnGroup.appendChild(
        makeBtn(
          t("重新截这张", "Recapture", locale),
          this.videoChangedNotice
            ? t("回到原视频可重新截图", "Return to original video to recapture", locale)
            : t(`回到 ${formatDisplayTime(frame.timestampSec)} 重新截这张`, `Jump to ${formatDisplayTime(frame.timestampSec)} and recapture`, locale),
          () => void this.recaptureFrame(frame.id),
          "",
          this.videoChangedNotice
        )
      )
      if (!frame.isMain && frame.customCrop) {
        btnGroup.appendChild(
          makeBtn(
            t("恢复默认裁切", "Reset crop", locale),
            t("恢复默认裁切", "Reset to default slice crop", locale),
            () => {
              this.pushEditUndo()
              frame.customCrop = null
              this.editRevision++
              this.refreshSliceCanvasesInPlace()
              this.renderWysiwygCanvas()
            }
          )
        )
      }
      btnGroup.appendChild(
        makeBtn(
          t("隐藏", "Hide", locale),
          t("暂时隐藏这一张", "Hide this frame", locale),
          () => {
            this.pushEditUndo()
            frame.hidden = true
            this.editRevision++
            this.renderWysiwygCanvas()
          }
        )
      )
      btnGroup.appendChild(
        makeBtn(
          "✕",
          t("删除这张", "Delete frame", locale),
          () => this.deleteFrame(frame.id),
          "danger"
        )
      )

      hoverBar.append(tag, btnGroup)
      viewport.appendChild(hoverBar)

      // Persistent visible keyboard-accessible red seam handles (with pointercancel rollback!)
      if (!frame.isMain) {
        const nudgeCrop = (edge: "top" | "bottom", deltaPct: number) => {
          this.pushEditUndo()
          const cur = resolveFrameCropRange(frame, this.config)
          let nextTop = cur.topPct
          let nextBottom = cur.bottomPct
          if (edge === "top") {
            nextTop = clampNumber(cur.topPct + deltaPct, 0, nextBottom - MIN_SUBTITLE_SLICE_PCT)
          } else {
            nextBottom = clampNumber(cur.bottomPct + deltaPct, nextTop + MIN_SUBTITLE_SLICE_PCT, 100)
          }
          frame.customCrop = {
            topPct: Math.round(nextTop * 10) / 10,
            bottomPct: Math.round(nextBottom * 10) / 10
          }
          this.editRevision++
          this.refreshSliceCanvasesInPlace()
        }

        const makeSeam = (edge: "top" | "bottom") => {
          const seam = document.createElement("div")
          seam.className = `bs-seam-handle ${edge}`
          seam.draggable = false
          seam.tabIndex = 0
          seam.setAttribute("role", "slider")
          seam.addEventListener("mousedown", (e) => {
            e.preventDefault()
            e.stopPropagation()
          })
          seam.addEventListener("dragstart", (e) => {
            e.preventDefault()
            e.stopPropagation()
          })
          seam.setAttribute(
            "aria-label",
            edge === "top"
              ? t("拖红线调整上边界（方向键微调）", "Drag top red line (or use arrow keys)", locale)
              : t("拖红线调整下边界（方向键微调）", "Drag bottom red line (or use arrow keys)", locale)
          )
          this.syncSeamAria(seam, frame, edge)
          const grip = document.createElement("span")
          grip.textContent =
            edge === "top"
              ? t("▲ 拖红线调整保留区域", "▲ Drag red line", locale)
              : t("▼ 拖红线调整下边界", "▼ Drag bottom line", locale)
          seam.appendChild(grip)

          seam.addEventListener("keydown", (e) => {
            if (e.key === "ArrowUp") {
              e.preventDefault()
              e.stopPropagation()
              nudgeCrop(edge, -1)
            } else if (e.key === "ArrowDown") {
              e.preventDefault()
              e.stopPropagation()
              nudgeCrop(edge, 1)
            }
          })

          seam.addEventListener("pointerdown", (startEvent: PointerEvent) => {
            startEvent.preventDefault()
            startEvent.stopPropagation()
            this.cleanupActivePointer()
            sliceEl.draggable = false

            const pointerId = startEvent.pointerId
            const startY = startEvent.clientY
            const canvasRect = sliceCanvas.getBoundingClientRect()
            const preDragCustomCrop = frame.customCrop ? { ...frame.customCrop } : null
            const initialRange = resolveFrameCropRange(frame, this.config)
            const initialFrac = Math.max(
              0.04,
              (initialRange.bottomPct - initialRange.topPct) / 100
            )
            const fullImageHeightPx = Math.max(40, canvasRect.height / initialFrac)
            // Dedicated per-drag AbortController so preset/nudge refreshes NEVER stall live drag redraws!
            const dragRenderCtrl = new AbortController()
            let redrawScheduled = false
            let didMove = false

            this.pushEditUndo()

            try {
              seam.setPointerCapture(pointerId)
            } catch {
              // ignore
            }

            const onMove = (moveEvent: PointerEvent) => {
              if (moveEvent.pointerId !== pointerId) return
              didMove = true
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
              const pair = this.sliceSeams.get(frame.id)
              if (pair) {
                this.syncSeamAria(pair.top, frame, "top")
                this.syncSeamAria(pair.bottom, frame, "bottom")
              } else {
                this.syncSeamAria(seam, frame, edge)
              }
              this.updateHeaderBadges()
              if (!redrawScheduled) {
                redrawScheduled = true
                window.requestAnimationFrame(() => {
                  redrawScheduled = false
                  if (dragRenderCtrl.signal.aborted) return
                  void renderSingleFrameSliceToCanvas(
                    frame,
                    this.config,
                    sliceCanvas,
                    680,
                    dragRenderCtrl.signal
                  )
                })
              }
            }

            const onCommit = () => {
              this.cleanupActivePointer()
              sliceEl.draggable = true
              if (didMove) {
                this.editRevision++
                this.refreshSliceCanvasesInPlace()
              }
            }

            const onCancel = () => {
              // Pointer cancelled -> restore exact pre-drag crop!
              frame.customCrop = preDragCustomCrop
              this.cleanupActivePointer()
              sliceEl.draggable = true
              this.refreshSliceCanvasesInPlace()
            }

            window.addEventListener("pointermove", onMove)
            window.addEventListener("pointerup", onCommit)
            window.addEventListener("pointercancel", onCancel)

            this.activePointerCleanup = () => {
              dragRenderCtrl.abort()
              window.removeEventListener("pointermove", onMove)
              window.removeEventListener("pointerup", onCommit)
              window.removeEventListener("pointercancel", onCancel)
              try {
                if (seam.hasPointerCapture(pointerId)) {
                  seam.releasePointerCapture(pointerId)
                }
              } catch {
                // ignore
              }
            }
          })

          return seam
        }

        const topSeam = makeSeam("top")
        const bottomSeam = makeSeam("bottom")
        this.sliceSeams.set(frame.id, { top: topSeam, bottom: bottomSeam })
        viewport.append(topSeam, bottomSeam)
      }

      viewport.addEventListener("dblclick", (e) => {
        e.stopPropagation()
        this.openInlineSubtitleEditor(sliceEl, frame)
      })

      sliceEl.appendChild(viewport)

      // Restore any open draft editor for this frame (focus is restored AFTER DOM mount!)
      const savedDraft = openDrafts.get(frame.id)
      if (savedDraft !== undefined) {
        const restoredTextarea = this.openInlineSubtitleEditor(sliceEl, frame, {
          draftText: savedDraft.value,
          autoFocus: false
        })
        if (savedDraft.hadFocus && restoredTextarea) {
          restoredFocusTarget = {
            textarea: restoredTextarea,
            selStart: savedDraft.selStart,
            selEnd: savedDraft.selEnd
          }
        }
      }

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

    if (hiddenFrames.length > 0) {
      const hiddenTray = document.createElement("div")
      hiddenTray.className = "bs-hidden-tray"
      for (const { frame, index } of hiddenFrames) {
        const chip = document.createElement("div")
        chip.className = "bs-hidden-chip"
        const label = document.createElement("span")
        label.textContent = t(
          `#${index + 1} (${formatDisplayTime(frame.timestampSec)}) 已隐藏`,
          `#${index + 1} (${formatDisplayTime(frame.timestampSec)}) hidden`,
          locale
        )
        const restoreBtn = document.createElement("button")
        restoreBtn.type = "button"
        restoreBtn.className = "bs-mini-btn"
        restoreBtn.textContent = t("恢复显示", "Show", locale)
        restoreBtn.addEventListener("click", () => {
          this.pushEditUndo()
          frame.hidden = false
          this.editRevision++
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

    const focusTarget = restoredFocusTarget as {
      textarea: HTMLTextAreaElement
      selStart: number | null
      selEnd: number | null
    } | null
    if (focusTarget) {
      const { textarea, selStart, selEnd } = focusTarget
      textarea.focus({ preventScroll: true })
      if (selStart !== null && selEnd !== null) {
        try {
          textarea.setSelectionRange(selStart, selEnd)
        } catch {
          // ignore
        }
      }
    }

    void (async () => {
      for (const task of renderTasks) {
        if (renderCtrl.signal.aborted) break
        await task().catch(() => {})
      }
    })()
  }

  private openInlineSubtitleEditor(
    sliceEl: HTMLElement,
    frame: StitchFrame,
    options: { draftText?: string; autoFocus?: boolean } = {}
  ): HTMLTextAreaElement {
    const locale = getUiLocale()
    const existing = sliceEl.querySelector<HTMLTextAreaElement>(".bs-inline-sub-edit")
    if (existing) {
      if (options.autoFocus !== false) {
        existing.focus()
      }
      return existing
    }

    const editorBar = document.createElement("div")
    editorBar.className = "bs-inline-sub-bar"

    const textarea = document.createElement("textarea")
    textarea.rows = 2
    textarea.className = "bs-inline-sub-edit"
    textarea.dataset.frameId = frame.id
    textarea.value = options.draftText !== undefined ? options.draftText : frame.subtitleText
    textarea.placeholder = t("输入字幕文字（可换行）", "Type subtitle text (multiline supported)", locale)

    const noteRow = document.createElement("div")
    noteRow.style.display = "flex"
    noteRow.style.alignItems = "center"
    noteRow.style.justifyContent = "space-between"
    noteRow.style.gap = "8px"
    noteRow.style.marginTop = "5px"

    const note = document.createElement("span")
    note.className = "bs-sub-note"
    note.style.marginTop = "0"
    note.textContent = t(
      "仅修改播放器外挂字幕，不会擦除画面里原有的文字",
      "Edits player subtitle overlay only; does not erase burned-in text",
      locale
    )

    const btnRow = document.createElement("div")
    btnRow.style.display = "flex"
    btnRow.style.gap = "6px"

    let closed = false
    const restoreFocusInsideModal = () => {
      const editSubBtn = sliceEl.querySelector<HTMLElement>('[data-role="slice-edit-sub-btn"]')
      if (editSubBtn && editSubBtn.isConnected) {
        editSubBtn.focus({ preventScroll: true })
        return
      }
      const closeModalBtn = this.modalEl?.querySelector<HTMLElement>('[data-role="modal-close-btn"]')
      if (closeModalBtn && closeModalBtn.isConnected) {
        closeModalBtn.focus({ preventScroll: true })
      }
    }

    const commit = () => {
      if (closed) return
      closed = true
      this.pushEditUndo()
      frame.subtitleText = textarea.value.trim()
      frame.subtitleEnabled = frame.subtitleText.length > 0
      this.editRevision++
      editorBar.remove()
      restoreFocusInsideModal()
      // Incremental in-place redraw preserves other slices & scroll position!
      this.refreshSliceCanvasesInPlace()
    }

    const cancel = () => {
      if (closed) return
      closed = true
      editorBar.remove()
      restoreFocusInsideModal()
    }

    const cancelBtn = document.createElement("button")
    cancelBtn.type = "button"
    cancelBtn.className = "bs-mini-btn"
    cancelBtn.textContent = t("取消", "Cancel", locale)
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      cancel()
    })

    const saveBtn = document.createElement("button")
    saveBtn.type = "button"
    saveBtn.className = "bs-mini-btn"
    saveBtn.style.background = "#d93b6a"
    saveBtn.style.borderColor = "#d93b6a"
    saveBtn.style.color = "#fff"
    saveBtn.textContent = t("保存", "Save", locale)
    saveBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      commit()
    })

    textarea.addEventListener("keydown", (e) => {
      e.stopPropagation()
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault()
        commit()
      } else if (e.key === "Escape") {
        e.preventDefault()
        cancel()
      }
    })

    btnRow.append(cancelBtn, saveBtn)
    noteRow.append(note, btnRow)
    editorBar.append(textarea, noteRow)
    sliceEl.appendChild(editorBar)
    if (options.autoFocus !== false) {
      textarea.focus()
    }
    return textarea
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
    this.pushEditUndo()
    const [moved] = this.frames.splice(fromIdx, 1)
    this.frames.splice(toIdx, 0, moved)
    this.editRevision++
    this.renderWysiwygCanvas()
  }

  private deleteFrame(frameId: string): void {
    const locale = getUiLocale()
    const idx = this.frames.findIndex((f) => f.id === frameId)
    if (idx < 0) return

    if (this.frames.length === 1) {
      this.clearQueue({ allowUndo: true })
      return
    }

    const [removed] = this.frames.splice(idx, 1)
    this.editRevision++

    if (removed.isMain && !this.frames.some((f) => f.isMain)) {
      this.frames[0].isMain = true
    }
    this.renderCapsule()
    this.requestMiniPreviewRender()
    if (this.modalOpen) {
      this.renderWysiwygCanvas()
    }

    const expectedGen = this.queueGeneration
    const expectedSourceKey = this.sourceVideoKey
    let restored = false
    let revoked = false
    const revokeIfUnused = () => {
      if (!revoked && !restored && !this.frames.includes(removed)) {
        revoked = true
        URL.revokeObjectURL(removed.objectUrl)
      }
    }
    this.deps.showToast(t("已删除一张画面", "Removed one frame", locale), "info", {
      actions: [
        {
          label: t("撤销", "Undo", locale),
          primary: true,
          onClick: () => {
            if (
              restored ||
              revoked ||
              this.queueGeneration !== expectedGen ||
              this.sourceVideoKey !== expectedSourceKey
            ) {
              revokeIfUnused()
              return
            }
            restored = true
            this.frames.splice(Math.min(idx, this.frames.length), 0, removed)
            this.editRevision++
            if (!this.compactMode) {
              this.renderCapsule()
              this.requestMiniPreviewRender(true)
            } else {
              this.renderCompactBadge()
            }
            if (this.modalOpen) this.renderWysiwygCanvas()
          }
        }
      ]
    })

    // Revoke removed frame's blob URL after undo window passes if not restored
    window.setTimeout(() => {
      revokeIfUnused()
    }, 10_000)
  }

  private async recaptureFrame(frameId: string): Promise<void> {
    const locale = getUiLocale()
    if (this.videoChangedNotice) {
      this.deps.showToast(
        t("回到原视频可重新截图", "Return to the original video to recapture this frame.", locale),
        "info"
      )
      return
    }
    const frame = this.frames.find((f) => f.id === frameId)
    const video = this.deps.getVideo()
    if (!frame || !video) return

    const gen = this.queueGeneration
    const expectedVideoKey = this.sourceVideoKey
    const prevTime = video.currentTime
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
      this.editRevision++

      // Restore video playhead gently after recapture
      void seekVideoAndWait(video, prevTime).catch(() => {})

      if (this.modalOpen) {
        this.refreshSliceCanvasesInPlace()
      }
      this.requestMiniPreviewRender(true)
      this.deps.showToast(
        t("已重新截取这一张", "Recaptured this frame", locale),
        "success"
      )
    } catch (err) {
      if (newUrl) URL.revokeObjectURL(newUrl)
      const f = toFriendlyImageError(err, "capture", locale)
      this.deps.showToast(f.summary, "error", { detail: f.detail })
    }
  }
}
