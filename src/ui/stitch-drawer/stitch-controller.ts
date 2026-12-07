import {
  buildStitchFilename,
  copyPngPromiseToClipboard,
  downloadBlob,
  formatDisplayTime
} from "../../core/exporter"
import {
  captureVideoFrameSnapshot,
  getVideoMetadata,
  resolvePlayerSubtitleRoot,
  type CapturedFrameBlobSnapshot
} from "../../core/frame-capturer"
import {
  computeStitchLayout,
  DEFAULT_STITCH_CONFIG,
  MAX_STITCH_FRAMES,
  MIN_SUBTITLE_SLICE_PCT,
  renderSingleFrameSliceToCanvas,
  renderStitchedBlob,
  renderStitchedPreviewIntoCanvas,
  resolveFrameCropRange,
  StitchBitmapCache,
  type ExportWidthMode,
  type GapStyle,
  type StitchConfig,
  type StitchFrame,
  type StitchLayoutResult
} from "../../core/stitch-engine"
import {
  extractVisibleSubtitle,
  getExplicitPlayerCcControlState as sharedGetExplicitPlayerCcControlState
} from "../../core/subtitle-adapter"
import {
  AdaptiveSubtitleChangeDetector,
  startVideoFrameCadence,
  type AutoCaptureDecision,
  type VideoFrameDriverHandle
} from "../../core/subtitle-change-detector"
import {
  getPlatformKeys,
  getUiLocale,
  t,
  toFriendlyImageError
} from "../../shared/i18n"
import { createIconElement } from "../../shared/icons"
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
  getSettings: () => Pick<
    BiliShotSettings,
    "stitchSubtitleHeightPct" | "stitchBottomOffsetPct"
  > &
    Partial<BiliShotSettings>
  showToast: (
    message: string,
    variant?: "success" | "info" | "error",
    options?: ToastOptions
  ) => void
  dismissProtectedToast?: (protectedId: string) => void
  onExpandPrimaryPanel?: () => boolean | void
  onOverlayPanelStateChange?: () => void
  isExternalVideoPreviewActive?: () => boolean
  waitForExternalPreviewIdle?: () => Promise<void>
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

export const MAX_RECENT_CC_ENTRIES = 6
const RETRO_DUPLICATE_TOLERANCE_SEC = 0.25

interface RecentCcEntry {
  key: string
  timestampSec: number
  text: string
}

export type VideoTxIdleOutcome =
  | "completed-restored"
  | "preempted-by-user"
  | "source-changed"
  | "cancelled"

export const POST_YIELD_ATTEMPT_CHECK_MS = 80
export const MAX_POST_YIELD_SEEKING_DEFERRALS = 8

/**
 * Schedules non-wall-clock post-yield fallback cleanup for an internal `<video>` media action attempt
 * (`seek` / `play` / `pause`) in case the browser never dispatches a matching DOM event:
 * - Waits across two `setTimeout(..., 0)` macrotask yields before starting any timer budget, so
 *   synchronous main-thread stalls (e.g. 680ms+) consume zero budget ahead of queued media tasks.
 * - Then runs an `80ms` check; for `seek` attempts while `video.seeking` remains true, defers up to
 *   `MAX_POST_YIELD_SEEKING_DEFERRALS` (8) times (at most 9 post-yield 80ms checks = 720ms yielded
 *   cap so a permanently stuck `video.seeking` state cannot leak) before calling `onEvict()`.
 */
export function schedulePostYieldMediaAttemptEviction(options: {
  kind: "seek" | "play" | "pause"
  video: HTMLVideoElement
  isSettled: () => boolean
  onEvict: () => void
}): () => void {
  let timerId: ReturnType<typeof globalThis.setTimeout> | null = null
  let seekingDeferrals = 0
  const cancel = () => {
    if (timerId !== null) {
      globalThis.clearTimeout(timerId)
      timerId = null
    }
  }
  const scheduleCheck = () => {
    timerId = globalThis.setTimeout(() => {
      timerId = null
      if (options.isSettled()) return
      if (
        options.kind === "seek" &&
        options.video.seeking &&
        seekingDeferrals < MAX_POST_YIELD_SEEKING_DEFERRALS
      ) {
        seekingDeferrals++
        scheduleCheck()
        return
      }
      options.onEvict()
    }, POST_YIELD_ATTEMPT_CHECK_MS)
  }
  timerId = globalThis.setTimeout(() => {
    timerId = globalThis.setTimeout(() => {
      timerId = null
      if (!options.isSettled()) {
        scheduleCheck()
      }
    }, 0)
  }, 0)
  return cancel
}

interface StitchInternalMediaAttempt {
  readonly kind: "seek" | "play" | "pause"
  readonly video: HTMLVideoElement
  readonly targetSec?: number
  consumed: boolean
  cleanup: () => void
}

interface RetroCaptureTransaction {
  txId: number
  queueGeneration: number
  sourceVideoKey: string
  video: HTMLVideoElement
  videoSrc: string
  originTime: number
  wasPaused: boolean
  cancelled: boolean
  invalidationReason: "none" | "manual-user" | "source-change" | "cancelled"
  abortCtrl: AbortController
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

/**
 * Inserts a back-captured frame chronologically among subtitle strips without
 * ever displacing the existing cover (`isMain`) or reshuffling manually reordered frames.
 * Returns `{ inserted, earlierThanCover }`.
 */
export function insertRetroFrameChronologically<
  T extends { timestampSec: number; isMain: boolean }
>(
  frames: T[],
  newFrame: T
): { inserted: boolean; earlierThanCover: boolean; duplicate: boolean } {
  const duplicate = frames.some(
    (f) => Math.abs(f.timestampSec - newFrame.timestampSec) <= RETRO_DUPLICATE_TOLERANCE_SEC
  )
  if (duplicate) {
    return { inserted: false, earlierThanCover: false, duplicate: true }
  }

  if (frames.length === 0) {
    newFrame.isMain = true
    frames.push(newFrame)
    return { inserted: true, earlierThanCover: false, duplicate: false }
  }

  newFrame.isMain = false
  const coverIdx = frames.findIndex((f) => f.isMain)
  const coverFrame = coverIdx >= 0 ? frames[coverIdx] : frames[0]
  const earlierThanCover = newFrame.timestampSec < coverFrame.timestampSec

  if (earlierThanCover) {
    // Keep existing cover intact; insert chronologically after cover among earlier strips
    const startIdx = coverIdx >= 0 ? coverIdx + 1 : 1
    let insertAt = startIdx
    while (
      insertAt < frames.length &&
      !frames[insertAt].isMain &&
      frames[insertAt].timestampSec <= newFrame.timestampSec
    ) {
      insertAt++
    }
    frames.splice(insertAt, 0, newFrame)
    return { inserted: true, earlierThanCover: true, duplicate: false }
  }

  for (let i = 0; i < frames.length; i++) {
    if (frames[i].isMain) continue
    if (frames[i].timestampSec > newFrame.timestampSec) {
      frames.splice(i, 0, newFrame)
      return { inserted: true, earlierThanCover: false, duplicate: false }
    }
  }

  frames.push(newFrame)
  return { inserted: true, earlierThanCover: false, duplicate: false }
}

function seekVideoAndWait(
  video: HTMLVideoElement,
  targetTime: number,
  signal?: AbortSignal,
  onBeforeSeek?: (clampedTarget: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Seek aborted", "AbortError"))
      return
    }
    const safeTarget = Math.max(
      0,
      Math.min(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetTime, targetTime)
    )
    if (Math.abs(video.currentTime - safeTarget) < 0.03) {
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        let frameSettled = false
        let rafId: number | null = null
        let fbTimer: number | null = null
        const finishReady = () => {
          if (frameSettled) return
          frameSettled = true
          if (rafId !== null) window.cancelAnimationFrame(rafId)
          if (fbTimer !== null) window.clearTimeout(fbTimer)
          if (signal?.aborted) {
            reject(new DOMException("Seek aborted", "AbortError"))
          } else {
            resolve()
          }
        }
        rafId = window.requestAnimationFrame(finishReady)
        fbTimer = window.setTimeout(finishReady, 32)
      } else {
        resolve()
      }
      return
    }
    let settled = false
    let timer: number | null = null
    const cleanup = () => {
      if (timer !== null) window.clearTimeout(timer)
      video.removeEventListener("seeked", onSeeked)
      video.removeEventListener("error", onError)
      video.removeEventListener("emptied", onAbort)
      signal?.removeEventListener("abort", onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new DOMException("Seek aborted", "AbortError"))
    }
    const onSeeked = () => {
      if (settled) return
      if (signal?.aborted) {
        onAbort()
        return
      }
      // Verify the video actually landed near our intended target (reject user manual seek elsewhere!)
      if (Math.abs(video.currentTime - safeTarget) >= 0.6) {
        settled = true
        cleanup()
        reject(new DOMException("Seek target superseded", "AbortError"))
        return
      }
      settled = true
      cleanup()
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        let frameSettled = false
        let rafId: number | null = null
        let fbTimer: number | null = null
        const finishLanded = () => {
          if (frameSettled) return
          frameSettled = true
          if (rafId !== null) window.cancelAnimationFrame(rafId)
          if (fbTimer !== null) window.clearTimeout(fbTimer)
          if (signal?.aborted || Math.abs(video.currentTime - safeTarget) >= 0.6) {
            reject(new DOMException("Seek aborted", "AbortError"))
          } else {
            resolve()
          }
        }
        rafId = window.requestAnimationFrame(finishLanded)
        fbTimer = window.setTimeout(finishLanded, 32)
      } else {
        resolve()
      }
    }
    const onError = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("Seek failed"))
    }
    video.addEventListener("seeked", onSeeked)
    video.addEventListener("error", onError, { once: true })
    video.addEventListener("emptied", onAbort, { once: true })
    signal?.addEventListener("abort", onAbort, { once: true })
    timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("Seek timed out"))
    }, 2200)
    onBeforeSeek?.(safeTarget)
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
  private exportGeneration = 0
  private activeExportAbortCtrl: AbortController | null = null
  private activeRecaptureTx: {
    invalidationReason:
      | "none"
      | "export"
      | "manual-seek"
      | "source-change"
      | "superseded"
      | "cancelled"
    startedAtExportGen: number
    abortCtrl: AbortController
    restoreAbortCtrl: AbortController
    originTimeSec?: number
  } | null = null
  private externalVideoPreviewLocked = false
  private externalPreviewEpoch = 0
  private lastVideoTxOutcome: VideoTxIdleOutcome = "completed-restored"
  private videoTxIdleWaiters: Array<(outcome: VideoTxIdleOutcome) => void> = []
  private internalMediaAttempts: StitchInternalMediaAttempt[] = []
  private readonly claimedInternalEvents = new WeakSet<Event>()

  private sourceVideoKey = ""
  private sourceTitle = ""
  private sourceUpName = ""
  private destroyed = false
  private capsuleVisible = false
  private compactMode = false
  private userCollapsed = false
  private modalOpen = false
  private modalReturnFocusEl: HTMLElement | null = null
  private modalReturnFocusRole: string | null = null
  private modalKeydownCleanup: (() => void) | null = null

  // Capsule popover panels (never expand the fixed 3-control main row!)
  private capturePanelOpen = false
  private exportMenuOpen = false

  // Undo buffers (1-step clear undo + 1-step workbench edit undo)
  private undoClearedSnapshot: ClearedUndoSnapshot | null = null
  private nextUndoSnapshotId = 1
  private lastEditUndo: EditUndoStep | null = null

  // Cancellable silent round-trip back-capture & real CC observation (max 6 entries)
  private retroInFlight = false
  private activeRetroTx: RetroCaptureTransaction | null = null
  private nextRetroTxId = 1
  private failedReturnTimeSec: number | null = null
  private recentCcEntries: RecentCcEntry[] = []
  private nextCcEntryId = 1
  private lastVisibleCcLine = ""
  private hasObservedCcThisVideo = false
  private currentVisibleCcText = ""
  private ccPollTimer: number | null = null
  private ccMutationObserver: MutationObserver | null = null
  private ccMutationObservedNode: Node | null = null
  private ccMutationObservedCtrlNode: Node | null = null
  private ccMutationScheduled = false
  private ccVideoDriver: VideoFrameDriverHandle | null = null
  private ccBoundVideoEl: HTMLVideoElement | null = null
  private ccBoundVideoKey = ""

  // Real readable CC auto-capture + automatic WebGPU/CPU visual subtitle fallback + rVFC cadence
  private autoCaptureArmed = false
  private autoCaptureGeneration = 0
  private autoCaptureTimer: number | null = null
  private autoFrameDriver: VideoFrameDriverHandle | null = null
  private autoCaptureInFlight = false
  private activeAutoCaptureToken = 0
  private autoVisualEvalInFlight = false
  private activeVisualEvalToken = 0
  private autoVisualEvalGen = 0
  private autoCcPriorityActive = false
  private lastCommittedVisualCapture: {
    frameId: string
    queueGen: number
    videoEl: HTMLVideoElement
    timestampSec: number
    committedWallMs: number
  } | null = null
  private lastCcCaptureVideoTimeSec: number | null = null
  private lastCcCaptureWallMs = -Infinity
  private autoCaptureBoundVideo: HTMLVideoElement | null = null
  private lastAutoCcText = ""
  private readonly onAutoVideoPlayPauseBound = () => this.handleAutoVideoPlaybackState()
  private readonly onAutoVideoEndedBound = () => this.stopAutoCapture()
  private readonly onAutoVideoEmptiedBound = () =>
    this.onSameRouteVideoReplaced(this.deps.getVideo())
  private hardSubtitleDetector: AdaptiveSubtitleChangeDetector | null = null
  private clipBarDockInfo: {
    open: boolean
    dockEdge: "top" | "bottom" | "external"
    topPx: number
    bottomPx: number
  } = {
    open: false,
    dockEdge: "bottom",
    topPx: 0,
    bottomPx: 0
  }
  private overlayResizeBound = false
  private readonly onOverlayViewportResizeBound = () => {
    if (this.destroyed) return
    if (
      this.capsuleVisible &&
      !this.compactMode &&
      !this.userCollapsed &&
      this.capsuleEl &&
      this.capsuleEl.isConnected
    ) {
      const active = this.deps.getOverlayRoot().activeElement
      if (!this.capturePanelOpen && !this.exportMenuOpen && !active) {
        this.renderCapsule()
        return
      }
      this.syncOverlayPositioning()
      const shell = this.capsuleEl.querySelector<HTMLDivElement>(
        '[data-role="stitch-capsule-shell"]'
      )
      const addBtn = this.capsuleEl.querySelector<HTMLButtonElement>(
        '[data-role="stitch-add-btn"]'
      )
      const modeBtn = this.capsuleEl.querySelector<HTMLButtonElement>(
        '[data-role="stitch-capture-mode-btn"]'
      )
      const splitCta = this.capsuleEl.querySelector<HTMLDivElement>(".bs-split-cta")
      if (shell && addBtn && modeBtn && splitCta) {
        this.ensureCapsuleZeroOverflow(shell, addBtn, modeBtn, splitCta, getUiLocale())
      }
      return
    }
    this.syncOverlayPositioning()
  }

  // Bounded RGBA ImageBitmap cache (strict .close() on delete/recapture/clear/destroy)
  private readonly bitmapCache = new StitchBitmapCache()
  private sliceRefreshRafId: number | null = null

  // Single-flight mini-preview & responsive narrow check
  private capsuleEl: HTMLDivElement | null = null
  private compactBadgeEl: HTMLDivElement | null = null
  private confirmModalEl: HTMLDivElement | null = null
  private confirmModalOptions: {
    startNewAfterClear?: boolean
    returnFocusEl?: HTMLElement | null
    returnFocusRole?: string | null
  } | null = null
  private persistentMiniCanvas: HTMLCanvasElement | null = null
  private miniPreviewRunning = false
  private miniPreviewDirty = false
  private miniPreviewTimer: number | null = null

  // WYSIWYG workbench state (supports incremental in-place redraws without destroying textareas!)
  private modalEl: HTMLDivElement | null = null
  private sliceCanvases = new Map<string, HTMLCanvasElement>()
  private sliceTags = new Map<string, HTMLElement>()
  private sliceSeams = new Map<
    string,
    { top: HTMLElement; bottom: HTMLElement; pxLabel: HTMLElement }
  >()
  private wysiwygRenderAbort: AbortController | null = null
  private activePointerCleanup: (() => void) | null = null
  private dragFrameId: string | null = null
  private persistTimer: number | null = null

  constructor(private readonly deps: StitchControllerDeps) {}

  public applyPersistedDefaults(
    settings: Pick<BiliShotSettings, "stitchSubtitleHeightPct" | "stitchBottomOffsetPct">
  ): void {
    this.config.globalSubtitleHeightPct = settings.stitchSubtitleHeightPct
    this.config.globalBottomOffsetPct = settings.stitchBottomOffsetPct
  }

  private isExternalPreviewActive(): boolean {
    return this.externalVideoPreviewLocked || Boolean(this.deps.isExternalVideoPreviewActive?.())
  }

  /**
   * Returns any pre-seek origin playback timestamp currently held by an in-flight Stitch
   * back-capture or frame-recapture transaction that will still restore its origin,
   * so ClipBar never snapshots a transient seek time nor a stale preempted origin.
   */
  public getTransientSeekOriginTime(): number | null {
    if (
      this.activeRetroTx &&
      !this.activeRetroTx.cancelled &&
      this.activeRetroTx.invalidationReason === "none" &&
      Number.isFinite(this.activeRetroTx.originTime)
    ) {
      return this.activeRetroTx.originTime
    }
    if (
      this.activeRecaptureTx &&
      (this.activeRecaptureTx.invalidationReason === "none" ||
        this.activeRecaptureTx.invalidationReason === "export") &&
      typeof this.activeRecaptureTx.originTimeSec === "number" &&
      Number.isFinite(this.activeRecaptureTx.originTimeSec)
    ) {
      return this.activeRecaptureTx.originTimeSec
    }
    return null
  }

  public isRecaptureInFlight(): boolean {
    return this.activeRecaptureTx !== null
  }

  public isVideoTxInFlight(): boolean {
    return this.activeRecaptureTx !== null || this.retroInFlight || this.activeRetroTx !== null
  }

  public getLastVideoTxOutcome(): VideoTxIdleOutcome {
    return this.lastVideoTxOutcome
  }

  private registerInternalMediaAttempt(
    kind: "seek" | "play" | "pause",
    video: HTMLVideoElement,
    targetSec?: number
  ): StitchInternalMediaAttempt {
    let cancelFallback: (() => void) | null = null
    const attempt: StitchInternalMediaAttempt = {
      kind,
      video,
      targetSec,
      consumed: false,
      cleanup: () => {
        if (cancelFallback) {
          const fn = cancelFallback
          cancelFallback = null
          fn()
        }
        attempt.consumed = true
        const idx = this.internalMediaAttempts.indexOf(attempt)
        if (idx >= 0) {
          this.internalMediaAttempts.splice(idx, 1)
        }
      }
    }
    this.internalMediaAttempts.push(attempt)
    cancelFallback = schedulePostYieldMediaAttemptEviction({
      kind,
      video,
      isSettled: () => attempt.consumed,
      onEvict: () => attempt.cleanup()
    })
    return attempt
  }

  private clearUnconsumedInternalMediaAttempts(): void {
    for (const attempt of [...this.internalMediaAttempts]) {
      attempt.cleanup()
    }
  }

  /**
   * Order-independent recognition of Stitch's own internal `seeking` / `play` / `pause` DOM events.
   * Uses `WeakSet<Event>` so even across Blink's per-listener C++ microtask checkpoints when
   * dispatching native media events, every co-registered listener inspecting the same `Event`
   * instance sees `true`, while any subsequent user-initiated `Event` sees `false`.
   */
  public isInternalVideoEvent(event: Event, video: HTMLVideoElement): boolean {
    if (this.claimedInternalEvents.has(event)) {
      return true
    }
    for (const attempt of this.internalMediaAttempts) {
      if (attempt.consumed || attempt.video !== video) {
        continue
      }
      const matchesKind =
        (event.type === "seeking" &&
          attempt.kind === "seek" &&
          typeof attempt.targetSec === "number" &&
          Math.abs(video.currentTime - attempt.targetSec) < 0.05) ||
        (event.type === "play" && attempt.kind === "play") ||
        (event.type === "pause" && attempt.kind === "pause")
      if (!matchesKind) continue
      this.claimedInternalEvents.add(event)
      attempt.cleanup()
      return true
    }
    return false
  }

  public async waitForVideoTxIdle(): Promise<VideoTxIdleOutcome> {
    let outcome: VideoTxIdleOutcome = this.lastVideoTxOutcome
    while (this.isVideoTxInFlight() && !this.destroyed) {
      outcome = await new Promise<VideoTxIdleOutcome>((resolve) => {
        this.videoTxIdleWaiters.push(resolve)
      })
    }
    return this.destroyed ? "cancelled" : outcome
  }

  private notifyVideoTxIdleWaiters(
    outcome: VideoTxIdleOutcome,
    forceFlush = false
  ): void {
    this.lastVideoTxOutcome = outcome
    if ((!forceFlush && this.isVideoTxInFlight()) || this.videoTxIdleWaiters.length === 0) return
    const waiters = this.videoTxIdleWaiters.splice(0, this.videoTxIdleWaiters.length)
    for (const fn of waiters) {
      fn(outcome)
    }
  }

  public onPageHide(): void {
    if (this.activePointerCleanup) {
      const fn = this.activePointerCleanup
      this.activePointerCleanup = null
      fn()
    }
    this.dragFrameId = null
    this.cancelActiveRecaptureTx("source-change", false)
    this.cancelActiveRetroTx("source-change", false)
    this.notifyVideoTxIdleWaiters("source-changed", true)
  }

  /**
   * Isolates Stitch auto-capture (both CC DOM observer and WebGPU/CPU visual hard-subtitle diff)
   * and recent-CC history from ClipBar frame-preview / range-preview / restore seeks.
   */
  public setExternalVideoPreviewActive(active: boolean): void {
    const prev = this.externalVideoPreviewLocked
    this.externalVideoPreviewLocked = active
    if (active) {
      // P2-2: Advance lock epoch & auto-capture generation so any in-flight automatic or pre-lock
      // async addCurrentFrame is strictly rejected before queue commit, while NEVER silently aborting
      // an in-progress recaptureFrame with "manual-seek"!
      this.externalPreviewEpoch++
      this.autoCaptureGeneration++
      this.activeAutoCaptureToken++
      this.autoCaptureInFlight = false
      this.autoVisualEvalGen++
      this.activeVisualEvalToken++
      this.autoVisualEvalInFlight = false
      this.hardSubtitleDetector?.clearPending()
      return
    }
    if (prev && !active && !this.destroyed && this.autoCaptureArmed) {
      const video = this.deps.getVideo()
      if (video) {
        const subtitleRoot = resolvePlayerSubtitleRoot(video)
        const visibleNow = this.extractEffectiveCcText(subtitleRoot, video)
        this.currentVisibleCcText = visibleNow
        const latestFrame = this.frames[this.frames.length - 1]
        if (this.autoCcPriorityActive) {
          if (visibleNow && latestFrame && latestFrame.subtitleText.trim() === visibleNow) {
            this.lastAutoCcText = visibleNow
          }
        } else if (this.hardSubtitleDetector) {
          this.hardSubtitleDetector.reset()
          if (
            latestFrame &&
            Number.isFinite(video.currentTime) &&
            Math.abs(video.currentTime - latestFrame.timestampSec) < 0.6
          ) {
            void this.hardSubtitleDetector.seedCapturedVideo(video)
          }
        }
      }
    }
  }

  public refreshLocale(): void {
    if (this.destroyed) return
    if (this.capsuleEl && this.capsuleEl.isConnected) {
      this.renderCapsule()
      this.requestMiniPreviewRender(true)
    }
    if (this.compactBadgeEl && this.compactBadgeEl.isConnected) {
      this.renderCompactBadge()
    }
    if (this.modalOpen && this.modalEl && this.modalEl.isConnected) {
      const prevStage = this.modalEl.querySelector<HTMLElement>(".bs-wysiwyg-stage")
      const prevScrollTop = prevStage?.scrollTop ?? 0
      this.renderModal()
      const nextStage = this.modalEl?.querySelector<HTMLElement>(".bs-wysiwyg-stage")
      if (nextStage && prevScrollTop > 0) {
        nextStage.scrollTop = prevScrollTop
      }
    }
    if (this.confirmModalEl && this.confirmModalEl.isConnected && this.frames.length > 0) {
      this.openClearConfirmModal(this.confirmModalOptions ?? {})
    }
  }

  public getFrameCount(): number {
    return this.frames.length
  }

  public getBitmapCacheStats(): { count: number; bytes: number } {
    return {
      count: this.bitmapCache.getCachedCount(),
      bytes: this.bitmapCache.getTotalBytes()
    }
  }

  public async evaluateHardSubtitleFrame(nowMs?: number): Promise<AutoCaptureDecision> {
    const video = this.deps.getVideo()
    if (this.destroyed || !video || this.isModalOpen() || this.isExternalPreviewActive()) {
      return "idle"
    }
    if (!this.hardSubtitleDetector) {
      this.hardSubtitleDetector = new AdaptiveSubtitleChangeDetector()
    }
    return this.hardSubtitleDetector.evaluateVideo(video, nowMs)
  }

  public getEditRevision(): number {
    return this.editRevision
  }

  public isModalOpen(): boolean {
    return this.modalOpen || Boolean(this.confirmModalEl)
  }

  public hasActivePanel(): boolean {
    return (
      this.isModalOpen() ||
      Boolean(
        this.capsuleVisible &&
          !this.compactMode &&
          !this.userCollapsed &&
          (this.capturePanelOpen || this.exportMenuOpen)
      )
    )
  }

  private cancelActiveRecaptureTx(
    reason: "manual-seek" | "source-change" | "superseded" | "cancelled" = "source-change",
    notifyIdle = true
  ): void {
    const rtx = this.activeRecaptureTx
    if (rtx) {
      if (rtx.invalidationReason === "none" || rtx.invalidationReason === "export") {
        rtx.invalidationReason = reason
      }
      this.activeRecaptureTx = null
      this.clearUnconsumedInternalMediaAttempts()
      rtx.abortCtrl.abort()
      rtx.restoreAbortCtrl.abort()
    }
    if (notifyIdle) {
      const outcome: VideoTxIdleOutcome =
        reason === "manual-seek"
          ? "preempted-by-user"
          : reason === "source-change"
            ? "source-changed"
            : "cancelled"
      this.notifyVideoTxIdleWaiters(outcome)
    }
  }

  private preemptRecaptureForExport(): void {
    const rtx = this.activeRecaptureTx
    if (rtx && rtx.invalidationReason === "none") {
      rtx.invalidationReason = "export"
      rtx.abortCtrl.abort()
    }
  }

  public hasFrames(): boolean {
    return this.frames.length > 0
  }

  public isAutoCaptureArmed(): boolean {
    return this.autoCaptureArmed
  }

  public hasObservedReadableCc(): boolean {
    return this.hasObservedCcThisVideo || this.recentCcEntries.length > 0
  }

  public getRecentCcEntries(): readonly RecentCcEntry[] {
    return this.recentCcEntries
  }

  public isCrossVideoLocked(): boolean {
    if (this.frames.length === 0 || !this.sourceVideoKey) return false
    const currentKey = getVideoMetadata().videoKey
    return Boolean(currentKey && currentKey !== this.sourceVideoKey)
  }

  public isRetroInFlight(): boolean {
    return this.retroInFlight
  }

  private cancelActiveRetroTx(
    reason: "manual-user" | "source-change" | "cancelled" = "source-change",
    notifyIdle = true
  ): void {
    const tx = this.activeRetroTx
    if (tx) {
      tx.cancelled = true
      if (tx.invalidationReason === "none") {
        tx.invalidationReason = reason
      }
      this.activeRetroTx = null
      this.clearUnconsumedInternalMediaAttempts()
      tx.abortCtrl.abort()
    }
    this.retroInFlight = false
    if (notifyIdle) {
      const outcome: VideoTxIdleOutcome =
        reason === "manual-user"
          ? "preempted-by-user"
          : reason === "source-change"
            ? "source-changed"
            : "cancelled"
      this.notifyVideoTxIdleWaiters(outcome)
    }
  }

  private isRetroTxValid(tx: RetroCaptureTransaction): boolean {
    if (this.destroyed || tx.cancelled || tx.abortCtrl.signal.aborted) return false
    if (this.activeRetroTx !== tx) return false
    if (this.queueGeneration !== tx.queueGeneration) return false
    const curVideo = this.deps.getVideo()
    if (!curVideo || curVideo !== tx.video) return false
    const curSrc = curVideo.currentSrc || curVideo.src || ""
    if (curSrc !== tx.videoSrc) return false
    const curKey = getVideoMetadata().videoKey
    if (curKey !== tx.sourceVideoKey) return false
    if (this.isCrossVideoLocked()) return false
    return true
  }

  public getFailedReturnTimeSec(): number | null {
    return this.failedReturnTimeSec
  }

  public setCompactMode(compact: boolean): void {
    if (this.compactMode === compact) return
    this.compactMode = compact
    if (compact) {
      this.capturePanelOpen = false
      this.exportMenuOpen = false
      this.removeCapsule()
      if (this.frames.length > 0 || this.autoCaptureArmed) {
        this.renderCompactBadge()
      }
    } else {
      this.removeCompactBadge()
      if (!this.userCollapsed && this.capsuleVisible && (this.frames.length > 0 || this.autoCaptureArmed)) {
        this.renderCapsule()
        this.requestMiniPreviewRender(true)
      } else if (this.userCollapsed && (this.frames.length > 0 || this.autoCaptureArmed)) {
        this.renderCompactBadge()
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
    const seenIds = new Set<string>()
    for (const st of snap.frameStates) {
      const f = byId.get(st.id)
      if (!f) continue
      f.isMain = st.isMain
      f.hidden = st.hidden
      f.subtitleText = st.subtitleText
      f.subtitleEnabled = st.subtitleEnabled
      f.customCrop = st.customCrop ? { ...st.customCrop } : null
      reordered.push(f)
      seenIds.add(f.id)
    }
    // Preserve any frames captured after the edit snapshot so undo NEVER silently drops newer frames or leaks URLs
    for (const f of this.frames) {
      if (!seenIds.has(f.id)) {
        reordered.push(f)
      }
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
    // P2-6: Never pollute recent CC history during retro seek round-trip, ClipBar preview seek, cross-video lock, or when idle/destroyed
    if (
      this.destroyed ||
      this.retroInFlight ||
      this.isExternalPreviewActive() ||
      this.isCrossVideoLocked()
    ) {
      return
    }
    if (this.frames.length === 0 && !this.autoCaptureArmed) {
      this.stopCcObserver()
      return
    }
    const video = this.deps.getVideo()
    if (!video || !Number.isFinite(video.currentTime)) return
    const currentVideoKey = getVideoMetadata().videoKey
    if (
      (this.ccBoundVideoEl && this.ccBoundVideoEl !== video) ||
      (this.ccBoundVideoKey && currentVideoKey && this.ccBoundVideoKey !== currentVideoKey)
    ) {
      this.recentCcEntries = []
      this.lastVisibleCcLine = ""
      this.hasObservedCcThisVideo = false
      this.currentVisibleCcText = ""
      this.failedReturnTimeSec = null
    }
    this.ccBoundVideoEl = video
    this.ccBoundVideoKey = currentVideoKey
    this.ensureCcMutationScope(video)

    const subtitleRoot = resolvePlayerSubtitleRoot(video)
    const txt = this.extractEffectiveCcText(subtitleRoot, video)
    this.currentVisibleCcText = txt
    if (!txt) {
      // Blank gap resets lastVisibleCcLine so a repeated sentence appearing later can re-enter recent CC history
      this.lastVisibleCcLine = ""
      return
    }

    this.hasObservedCcThisVideo = true
    if (txt === this.lastVisibleCcLine) return
    this.lastVisibleCcLine = txt
    this.recentCcEntries.push({
      key: `cc_${this.nextCcEntryId++}`,
      timestampSec: video.currentTime,
      text: txt
    })
    if (this.recentCcEntries.length > MAX_RECENT_CC_ENTRIES) {
      this.recentCcEntries.shift()
    }
    // P2-2: Incrementally update CC panel in place without destroying keyboard focus!
    if (this.capsuleVisible && !this.compactMode && !this.userCollapsed && this.capturePanelOpen) {
      this.syncCapturePanelInPlace()
    }
  }

  private resolveNarrowSubtitleObserveNode(video: HTMLVideoElement): Node | null {
    const subtitleRoot = resolvePlayerSubtitleRoot(video)
    const narrow =
      subtitleRoot instanceof Element
        ? subtitleRoot.querySelector(
            ".bpx-player-subtitle-wrap, .bili-subtitle-x-subtitle-panel"
          )
        : typeof document !== "undefined"
          ? document.querySelector(
              ".bpx-player-subtitle-wrap, .bili-subtitle-x-subtitle-panel"
            )
          : null
    if (narrow) return narrow
    return subtitleRoot instanceof Element ? subtitleRoot : null
  }

  private resolveSubtitleCtrlObserveNode(video: HTMLVideoElement): Node | null {
    const playerContainer =
      video.closest?.("#bilibili-player, .bpx-player-container, .bilibili-player") ??
      resolvePlayerSubtitleRoot(video)
    const scope: ParentNode =
      playerContainer instanceof Element
        ? playerContainer
        : typeof document !== "undefined"
          ? document
          : (playerContainer as ParentNode)
    if (!scope || typeof scope.querySelector !== "function") return null
    return (
      scope.querySelector(
        ".bpx-player-ctrl-subtitle, .bilibili-player-video-btn-subtitle"
      ) ?? null
    )
  }

  private ensureCcMutationScope(video: HTMLVideoElement): void {
    if (typeof MutationObserver !== "function") return
    const targetNode = this.resolveNarrowSubtitleObserveNode(video)
    const ctrlNode = this.resolveSubtitleCtrlObserveNode(video)
    if (!targetNode && !ctrlNode) return
    if (
      this.ccMutationObserver &&
      this.ccMutationObservedNode === targetNode &&
      this.ccMutationObservedCtrlNode === ctrlNode
    ) {
      return
    }
    this.ccMutationObserver?.disconnect()
    this.ccMutationObservedNode = targetNode
    this.ccMutationObservedCtrlNode = ctrlNode
    this.ccMutationObserver = new MutationObserver(() => {
      if (this.destroyed || this.ccMutationScheduled) return
      this.ccMutationScheduled = true
      queueMicrotask(() => {
        this.ccMutationScheduled = false
        if (this.destroyed) return
        this.pollVisibleCcSubtitle()
        if (this.autoCaptureArmed) {
          this.pollAutoCcTick()
        }
      })
    })
    const observeOpts: MutationObserverInit = {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class", "hidden", "aria-checked", "aria-pressed", "data-lan"]
    }
    if (targetNode) {
      this.ccMutationObserver.observe(targetNode, observeOpts)
    }
    if (ctrlNode && ctrlNode !== targetNode) {
      this.ccMutationObserver.observe(ctrlNode, observeOpts)
    }
  }

  private startCcObserver(): void {
    this.pollVisibleCcSubtitle()
    const video = this.deps.getVideo()
    if (!video) return

    this.ensureCcMutationScope(video)

    // Bind rVFC cadence (0 wakeups/sec when paused!) and rebind whenever <video> instance changes
    if (
      !this.ccVideoDriver ||
      !this.ccVideoDriver.isActive() ||
      this.ccVideoDriver.video !== video
    ) {
      this.ccVideoDriver?.stop()
      this.ccVideoDriver = startVideoFrameCadence(
        video,
        () => {
          this.pollVisibleCcSubtitle()
        },
        { minIntervalMs: 320 }
      )
    }

    // Fallback interval ONLY when neither MutationObserver nor rVFC exists in the environment
    const hasRvfc =
      typeof (video as HTMLVideoElement & { requestVideoFrameCallback?: unknown })
        .requestVideoFrameCallback === "function"
    if (!this.ccMutationObserver && !hasRvfc && this.ccPollTimer === null && !video.paused) {
      this.ccPollTimer = window.setInterval(() => {
        if (video.paused || video.ended) return
        this.pollVisibleCcSubtitle()
      }, 350)
    }
  }

  private stopCcObserver(): void {
    if (this.ccPollTimer !== null) {
      window.clearInterval(this.ccPollTimer)
      this.ccPollTimer = null
    }
    if (this.ccVideoDriver) {
      this.ccVideoDriver.stop()
      this.ccVideoDriver = null
    }
    if (this.ccMutationObserver) {
      this.ccMutationObserver.disconnect()
      this.ccMutationObserver = null
    }
    this.ccMutationObservedNode = null
    this.ccMutationObservedCtrlNode = null
    this.ccMutationScheduled = false
  }

  private disposeUndoClearedSnapshot(): void {
    this.deps.dismissProtectedToast?.("undo-clear")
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
    this.lastEditUndo = null
    this.userCollapsed = false
    this.capsuleVisible = true
    this.startCcObserver()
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
    options: {
      silent?: boolean
      expectedAutoGen?: number
      visualAutoCapture?: boolean
      insertChronologically?: boolean
      retroTx?: RetroCaptureTransaction
    } = {}
  ): Promise<boolean> {
    const locale = getUiLocale()
    if (this.destroyed) return false
    // P2-2: Pre-capture external preview lock & epoch boundary check
    if (this.isExternalPreviewActive()) {
      if (!options.silent) {
        this.deps.showToast(
          t(
            "切片预览正在使用画面，请先退出预览再加入长图",
            "Clip preview is active; exit preview before adding a stitch frame.",
            locale
          ),
          "info"
        )
      }
      return false
    }
    // P1-A: Uniform mutual exclusion — block Shift+S, micro-menu, and manual clicks while retro back-capture is active!
    if (this.retroInFlight && (!options.retroTx || this.activeRetroTx !== options.retroTx)) {
      if (!options.silent) {
        this.deps.showToast(
          t("正在补截画面，请稍候", "Back-capture in progress, please wait.", locale),
          "info"
        )
      }
      return false
    }
    if (options.retroTx && !this.isRetroTxValid(options.retroTx)) {
      return false
    }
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
      this.stopAutoCapture()
      this.userCollapsed = false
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
      if (!this.userCollapsed && !this.compactMode) {
        this.capsuleVisible = true
        this.renderCapsule()
      } else {
        this.renderCompactBadge()
      }
      if (!options.silent) {
        this.deps.showToast(
          t(
            `已满 ${MAX_STITCH_FRAMES} 张，可复制或进编辑台移除画面`,
            `Reached ${MAX_STITCH_FRAMES} frames. Copy or open editor to remove frames.`,
            locale
          ),
          "info"
        )
      }
      return false
    }

    const gen = this.queueGeneration
    const prePreviewEpoch = this.externalPreviewEpoch
    const preSrc = video.currentSrc || video.src || ""
    this.reservedSlots++
    let createdUrl: string | null = null
    let snap: CapturedFrameBlobSnapshot | null = null
    let bitmapCommitted = false

    try {
      snap = captureVideoFrameSnapshot(video, "png", 92, {
        overlaySubtitle: false,
        retainBitmap: true
      })
      const blob = await snap.blobPromise
      const retainedBmp = await snap.takeBitmap()
      bitmapCommitted = true

      // P1-A & P2-2: Atomic commit validation after async PNG encoding + bitmap decode — drop late/dirty frame
      // if external preview lock engaged (or toggled across prePreviewEpoch), cancelled, destroyed, or source changed!
      const dropWithBitmapCleanup = (): false => {
        retainedBmp?.close()
        return false
      }
      if (this.destroyed) return dropWithBitmapCleanup()
      if (this.isExternalPreviewActive() || this.externalPreviewEpoch !== prePreviewEpoch) {
        return dropWithBitmapCleanup()
      }
      if (options.retroTx && !this.isRetroTxValid(options.retroTx)) return dropWithBitmapCleanup()
      if (gen !== this.queueGeneration) return dropWithBitmapCleanup()
      if (
        options.expectedAutoGen !== undefined &&
        (options.expectedAutoGen !== this.autoCaptureGeneration || this.isModalOpen())
      ) {
        return dropWithBitmapCleanup()
      }
      const curVideo = this.deps.getVideo()
      if (!curVideo || curVideo !== video) return dropWithBitmapCleanup()
      const curSrc = curVideo.currentSrc || curVideo.src || ""
      if (preSrc && curSrc !== preSrc) return dropWithBitmapCleanup()
      const postMeta = getVideoMetadata()
      if (
        this.frames.length > 0 &&
        this.sourceVideoKey &&
        postMeta.videoKey !== this.sourceVideoKey
      ) {
        return dropWithBitmapCleanup()
      }
      if (this.frames.length >= MAX_STITCH_FRAMES) return dropWithBitmapCleanup()

      const captureSubRoot = resolvePlayerSubtitleRoot(video)
      const effectiveDetectedSubtitle =
        this.getExplicitPlayerCcControlState(captureSubRoot, video) === "off"
          ? ""
          : snap.detectedSubtitle

      if (effectiveDetectedSubtitle.trim()) {
        this.hasObservedCcThisVideo = true
      }

      createdUrl = URL.createObjectURL(blob)

      if (this.frames.length === 0) {
        const s = this.deps.getSettings()
        this.config.globalSubtitleHeightPct = s.stitchSubtitleHeightPct
        this.config.globalBottomOffsetPct = s.stitchBottomOffsetPct
        this.sourceVideoKey = meta.videoKey
        this.sourceTitle = meta.title
        this.sourceUpName = meta.upName
        this.updateAttributionDefault(snap.currentTimeSec)
      }

      const frame: StitchFrame = {
        id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        blob,
        objectUrl: createdUrl,
        width: snap.width,
        height: snap.height,
        timestampSec: snap.currentTimeSec,
        subtitleText: effectiveDetectedSubtitle,
        subtitleEnabled: effectiveDetectedSubtitle.length > 0,
        isMain: this.frames.length === 0,
        hidden: false,
        customCrop: null
      }

      let earlierThanCover = false
      if (options.insertChronologically && this.frames.length > 0) {
        const res = insertRetroFrameChronologically(this.frames, frame)
        if (res.duplicate) {
          URL.revokeObjectURL(createdUrl)
          createdUrl = null
          retainedBmp?.close()
          if (!options.silent) {
            this.deps.showToast(
              t("这一时刻已在长图中，无需重复添加", "This moment is already in the stitch.", locale),
              "info"
            )
          }
          return false
        }
        earlierThanCover = res.earlierThanCover
      } else {
        this.frames.push(frame)
      }
      createdUrl = null

      if (options.visualAutoCapture) {
        this.lastCommittedVisualCapture = {
          frameId: frame.id,
          queueGen: gen,
          videoEl: video,
          timestampSec: snap.currentTimeSec,
          committedWallMs:
            typeof performance !== "undefined" ? performance.now() : Date.now()
        }
      }

      if (retainedBmp) {
        this.bitmapCache.put(frame.id, retainedBmp, frame.width, frame.height, frame.blob)
      }

      this.disposeUndoClearedSnapshot()
      // P1-2: Queue structure changed -> invalidate any stale pre-capture workbench edit undo snapshot!
      this.lastEditUndo = null
      this.editRevision++
      this.startCcObserver()

      // Contract: Collapsed badge stays collapsed when Shift+S adds a frame silently!
      if (this.userCollapsed || this.compactMode) {
        this.removeCapsule()
        this.renderCompactBadge()
      } else {
        this.capsuleVisible = true
        if (this.requestExpandPrimaryPanel()) {
          this.removeCompactBadge()
          this.renderCapsule()
          this.requestMiniPreviewRender()
        } else {
          this.compactMode = true
          this.removeCapsule()
          this.renderCompactBadge()
        }
      }

      if (this.modalOpen) {
        this.renderWysiwygCanvas()
      }

      if (this.frames.length >= MAX_STITCH_FRAMES && this.autoCaptureArmed) {
        this.stopAutoCapture()
        this.deps.showToast(
          t(
            `已满 ${MAX_STITCH_FRAMES} 张，可复制或进编辑台移除画面`,
            `Reached ${MAX_STITCH_FRAMES} frames. Copy or open editor to remove frames.`,
            locale
          ),
          "info"
        )
      } else if (!options.silent) {
        if (earlierThanCover) {
          this.deps.showToast(
            t(
              "已加入字幕条；可在编辑中设为封面",
              "Added as subtitle strip; you can set it as cover in Edit.",
              locale
            ),
            "success"
          )
        } else {
          const subHint = effectiveDetectedSubtitle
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
      if (!bitmapCommitted && snap) {
        snap.disposeBitmap()
      }
      this.reservedSlots = Math.max(0, this.reservedSlots - 1)
    }
  }

  /**
   * Cancellable Silent Auto-Round-Trip Back-Capture (P1-1):
   * - Creates a unique media transaction bound to video element, currentSrc, URL/P, queueGeneration, and original paused state.
   * - Validates actual landed currentTime on every seeked event (`|currentTime - target| < 0.6`).
   * - Immediately cancels transaction and relinquishes playback control upon user manual seek/play/pause, source reset, queue clear, route change, or destroy().
   * - Only shows persistent fallback bar `未回到 MM:SS [返回 MM:SS]` if return-trip genuinely fails while the transaction is still valid!
   */
  public async retroCaptureAt(targetSec: number): Promise<boolean> {
    const locale = getUiLocale()
    const video = this.deps.getVideo()
    if (
      this.destroyed ||
      !video ||
      this.isCrossVideoLocked() ||
      this.retroInFlight ||
      this.isExternalPreviewActive() ||
      this.activeRecaptureTx !== null
    ) {
      return false
    }
    if (this.frames.length >= MAX_STITCH_FRAMES) return false

    const originTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
    const wasPaused = video.paused
    const originVideoKey = getVideoMetadata().videoKey
    const originSrc = video.currentSrc || video.src || ""
    const safeTarget = Math.max(0, targetSec)

    const tx: RetroCaptureTransaction = {
      txId: this.nextRetroTxId++,
      queueGeneration: this.queueGeneration,
      sourceVideoKey: originVideoKey,
      video,
      videoSrc: originSrc,
      originTime,
      wasPaused,
      cancelled: false,
      invalidationReason: "none",
      abortCtrl: new AbortController()
    }

    this.activeRetroTx = tx
    this.retroInFlight = true
    this.failedReturnTimeSec = null

    const cancelTx = (reason: "manual-user" | "source-change" | "cancelled") => {
      if (this.activeRetroTx === tx) {
        this.cancelActiveRetroTx(reason)
      } else {
        tx.cancelled = true
        if (tx.invalidationReason === "none") {
          tx.invalidationReason = reason
        }
        tx.abortCtrl.abort()
      }
    }

    const onSeeking = (ev: Event) => {
      // P1-A & P1-R2-1: Consume at most ONE async `seeking` event belonging to our own `video.currentTime` write.
      // Any second `seeking` or any `seeking` away from our exact target (even 0.5s away) is a user seek -> abort immediately!
      if (this.isInternalVideoEvent(ev, video)) {
        return
      }
      cancelTx("manual-user")
    }
    const onPause = (ev: Event) => {
      // HTMLMediaElement dispatches `pause` asynchronously in a queued task after `video.pause()`.
      if (this.isInternalVideoEvent(ev, video)) {
        return
      }
      cancelTx("manual-user")
    }
    const onPlay = (ev: Event) => {
      if (this.isInternalVideoEvent(ev, video)) {
        return
      }
      cancelTx("manual-user")
    }
    const onSourceReset = () => {
      cancelTx("source-change")
    }

    video.addEventListener("seeking", onSeeking)
    video.addEventListener("pause", onPause)
    video.addEventListener("play", onPlay)
    video.addEventListener("emptied", onSourceReset)
    video.addEventListener("loadedmetadata", onSourceReset)
    this.refreshCapsuleOrBadge()

    let capturedOk = false
    let forwardFailed = false
    let forwardSeekAttempt: StitchInternalMediaAttempt | null = null

    try {
      if (!wasPaused && !video.paused) {
        const pauseAttempt = this.registerInternalMediaAttempt("pause", video)
        video.pause()
        if (!video.paused) {
          pauseAttempt.cleanup()
        }
      }

      if (!this.isRetroTxValid(tx)) return false

      await seekVideoAndWait(video, safeTarget, tx.abortCtrl.signal, (clamped) => {
        forwardSeekAttempt = this.registerInternalMediaAttempt("seek", video, clamped)
      })

      if (this.isRetroTxValid(tx) && Math.abs(video.currentTime - safeTarget) < 0.6) {
        capturedOk = await this.addCurrentFrame({
          silent: false,
          insertChronologically: true,
          retroTx: tx
        })
      }
    } catch (err) {
      if (forwardSeekAttempt && !(forwardSeekAttempt as StitchInternalMediaAttempt).consumed) {
        ;(forwardSeekAttempt as StitchInternalMediaAttempt).cleanup()
      }
      const isAborted = err instanceof DOMException && err.name === "AbortError"
      if (!isAborted && this.isRetroTxValid(tx)) {
        forwardFailed = true
        this.deps.showToast(
          t("未能跳转到目标位置，已尝试返回原处", "Could not seek to target; returning to original spot.", locale),
          "error"
        )
      }
    } finally {
      // ONLY attempt return-trip if this transaction is STILL valid (not superseded by user seek/pause/play/src swap/clear/destroy!)
      let restoredOk = false
      if (this.isRetroTxValid(tx)) {
        let returnSeekAttempt: StitchInternalMediaAttempt | null = null
        try {
          await seekVideoAndWait(video, originTime, tx.abortCtrl.signal, (clamped) => {
            returnSeekAttempt = this.registerInternalMediaAttempt("seek", video, clamped)
          })
          if (this.isRetroTxValid(tx)) {
            restoredOk = true
            if (!wasPaused && video.paused) {
              const playAttempt = this.registerInternalMediaAttempt("play", video)
              void video.play().catch(() => {
                playAttempt.cleanup()
              })
            }
            this.failedReturnTimeSec = null
          }
        } catch (retErr) {
          if (returnSeekAttempt && !(returnSeekAttempt as StitchInternalMediaAttempt).consumed) {
            ;(returnSeekAttempt as StitchInternalMediaAttempt).cleanup()
          }
          const isAborted = retErr instanceof DOMException && retErr.name === "AbortError"
          if (!isAborted && this.isRetroTxValid(tx)) {
            this.failedReturnTimeSec = originTime
          }
        }
      }

      video.removeEventListener("seeking", onSeeking)
      video.removeEventListener("pause", onPause)
      video.removeEventListener("play", onPlay)
      video.removeEventListener("emptied", onSourceReset)
      video.removeEventListener("loadedmetadata", onSourceReset)
      if (this.activeRetroTx === tx) {
        this.activeRetroTx = null
        this.retroInFlight = false
        const curVideo = this.deps.getVideo()
        const curSrc = curVideo ? curVideo.currentSrc || curVideo.src || "" : ""
        const outcome: VideoTxIdleOutcome =
          tx.invalidationReason === "manual-user"
            ? "preempted-by-user"
            : tx.invalidationReason === "source-change" ||
                this.destroyed ||
                curVideo !== video ||
                curSrc !== originSrc ||
                getVideoMetadata().videoKey !== originVideoKey
              ? "source-changed"
              : restoredOk && tx.invalidationReason === "none"
                ? "completed-restored"
                : "cancelled"
        this.notifyVideoTxIdleWaiters(outcome)
      }
      if (!this.destroyed) {
        this.refreshCapsuleOrBadge()
      }
    }

    return capturedOk && !forwardFailed
  }

  public async jumpBackAndCapture(deltaSec = 5): Promise<boolean> {
    const video = this.deps.getVideo()
    if (!video) return false
    const now = Number.isFinite(video.currentTime) ? video.currentTime : 0
    return this.retroCaptureAt(Math.max(0, now - deltaSec))
  }

  public async jumpToTimestampAndCapture(targetSec: number): Promise<boolean> {
    return this.retroCaptureAt(targetSec)
  }

  public async retryFailedReturn(): Promise<void> {
    const video = this.deps.getVideo()
    if (!video || this.failedReturnTimeSec === null) return
    const target = this.failedReturnTimeSec
    try {
      await seekVideoAndWait(video, target)
      this.failedReturnTimeSec = null
    } catch {
      // keep fallback bar visible
    }
    this.refreshCapsuleOrBadge()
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
    this.userCollapsed = false
    this.removeCompactBadge()
    this.startCcObserver()
    if (this.frames.length === 0) {
      if (this.isExternalPreviewActive() && this.deps.waitForExternalPreviewIdle) {
        void this.deps.waitForExternalPreviewIdle().then(() => {
          if (!this.destroyed && this.frames.length === 0) {
            void this.addCurrentFrame()
          }
        })
      } else {
        void this.addCurrentFrame()
      }
      return
    }
    this.capsuleVisible = true
    this.renderCapsule()
    this.requestMiniPreviewRender(true)
  }

  public collapseCapsule(): void {
    // Collapse NEVER deletes frames and NEVER stops auto-capture!
    this.userCollapsed = true
    this.capsuleVisible = false
    this.capturePanelOpen = false
    this.exportMenuOpen = false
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
      this.userCollapsed = false
      this.capsuleVisible = true
      this.compactMode = false
      this.removeCompactBadge()
      this.renderCapsule()
      this.deps.showToast(
        t("请先点「+ 截图加入」截取封面画面", "Add a frame first before opening the editor.", locale),
        "info"
      )
      return
    }
    const activeEl =
      (this.deps.getOverlayRoot().activeElement as HTMLElement | null) ??
      (document.activeElement as HTMLElement | null)
    this.modalReturnFocusEl = activeEl
    this.modalReturnFocusRole = triggerRole ?? activeEl?.dataset?.role ?? "stitch-preview-card"
    this.capturePanelOpen = false
    this.exportMenuOpen = false
    this.stopAutoCapture()
    this.modalOpen = true
    this.renderModal()
    this.deps.onOverlayPanelStateChange?.()
  }

  private detachModalKeydownGuard(): void {
    if (this.modalKeydownCleanup) {
      this.modalKeydownCleanup()
      this.modalKeydownCleanup = null
    }
  }

  private resolveConfirmReturnFocusTarget(
    restoreFocusTo?: HTMLElement | null,
    returnFocusRole?: string | null
  ): HTMLElement | null {
    const isFocusableConnected = (el: HTMLElement | null | undefined): boolean =>
      Boolean(
        el &&
          el.isConnected &&
          !el.hidden &&
          !(el as HTMLButtonElement).disabled &&
          !el.closest("[hidden]")
      )

    if (restoreFocusTo && isFocusableConnected(restoreFocusTo)) {
      return restoreFocusTo
    }

    const root = this.deps.getOverlayRoot()
    const roleCandidates = [
      returnFocusRole ?? restoreFocusTo?.dataset.role ?? null,
      "compact-close-btn",
      "stitch-close-btn",
      "workbench-clear-btn",
      "cross-start-new-btn",
      "compact-expand-btn",
      "stitch-preview-card"
    ].filter((role): role is string => Boolean(role))

    for (const role of roleCandidates) {
      const candidate = root.querySelector<HTMLElement>(`[data-role="${role}"]`)
      if (candidate && isFocusableConnected(candidate)) {
        return candidate
      }
    }

    const fallbackContainers = [this.compactBadgeEl, this.capsuleEl, this.modalEl]
    for (const container of fallbackContainers) {
      if (!container || !container.isConnected) continue
      const btn = container.querySelector<HTMLElement>("button:not(:disabled)")
      if (btn && isFocusableConnected(btn)) {
        return btn
      }
    }
    return null
  }

  private closeConfirmModal(restoreFocus = false): void {
    const savedOptions = this.confirmModalOptions
    if (this.confirmModalEl) {
      this.confirmModalEl.remove()
      this.confirmModalEl = null
    }
    this.confirmModalOptions = null
    if (restoreFocus) {
      const target = this.resolveConfirmReturnFocusTarget(
        savedOptions?.returnFocusEl,
        savedOptions?.returnFocusRole
      )
      target?.focus({ preventScroll: true })
    }
    this.deps.onOverlayPanelStateChange?.()
  }

  /**
   * Unified close/clear entry for both collapsed badge and expanded stitch capsule:
   * - With captured frames: opens the 2-step `openClearConfirmModal` safeguard (with Esc cancel
   *   returning focus to the trigger and Undo toast on confirm).
   * - In empty-queue auto-capture waiting state: stops auto-capture and closes immediately.
   */
  public requestCloseAndClear(returnFocusEl?: HTMLElement | null): void {
    if (this.frames.length > 0) {
      this.openClearConfirmModal({ returnFocusEl })
      return
    }
    this.stopAutoCapture()
    this.stopCcObserver()
    this.capturePanelOpen = false
    this.exportMenuOpen = false
    this.capsuleVisible = false
    this.userCollapsed = false
    this.removeCapsule()
    this.removeCompactBadge()
  }

  /**
   * Unified 2-step Clear Confirmation Dialog (`清空这张长图?`).
   * Default keyboard focus ALWAYS lands on `保留长图` (`Keep stitch`).
   * Used both by Workbench `清空这张长图…` and Cross-video `开始新长图…`.
   */
  public openClearConfirmModal(options: {
    startNewAfterClear?: boolean
    returnFocusEl?: HTMLElement | null
    returnFocusRole?: string | null
  } = {}): void {
    if (this.frames.length === 0) return
    this.autoVisualEvalGen++
    this.hardSubtitleDetector?.clearPending()
    const root = this.deps.getOverlayRoot()
    const locale = getUiLocale()
    const returnFocusRole = options.returnFocusRole ?? options.returnFocusEl?.dataset.role ?? null
    this.closeConfirmModal(false)
    this.confirmModalOptions = {
      ...options,
      returnFocusRole
    }

    const count = this.frames.length
    const backdrop = document.createElement("div")
    backdrop.className = "bs-confirm-backdrop"
    backdrop.dataset.role = "clear-confirm-backdrop"

    const cancel = () => {
      this.closeConfirmModal(true)
    }

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) cancel()
    })
    backdrop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        cancel()
        return
      }
      // P2-3: Strict Tab / Shift+Tab focus trap inside Clear Confirmation modal!
      if (e.key === "Tab") {
        const focusables = [keepBtn, clearBtn]
        const active =
          (this.deps.getOverlayRoot().activeElement as HTMLElement | null) ??
          (document.activeElement as HTMLElement | null)
        e.preventDefault()
        if (e.shiftKey) {
          const next = active === focusables[0] ? focusables[1] : focusables[0]
          next.focus()
        } else {
          const next = active === focusables[1] ? focusables[0] : focusables[1]
          next.focus()
        }
        e.stopPropagation()
        return
      }
      e.stopPropagation()
    })

    const dialog = document.createElement("div")
    dialog.className = "bs-confirm-modal"
    dialog.setAttribute("role", "alertdialog")
    dialog.setAttribute("aria-modal", "true")
    dialog.setAttribute("aria-label", t("清空这张长图？", "Clear this stitched image?", locale))

    const title = document.createElement("div")
    title.className = "bs-confirm-title"
    title.textContent = t("清空这张长图？", "Clear this stitched image?", locale)

    const desc = document.createElement("div")
    desc.className = "bs-confirm-body"
    desc.textContent = t(
      `将移除本次长图中的 ${count} 张截图素材，不会删除你已下载到本地的文件。`,
      `This removes all ${count} captured frames from this stitch. Downloaded files are untouched.`,
      locale
    )

    const actions = document.createElement("div")
    actions.className = "bs-confirm-actions"

    const keepBtn = document.createElement("button")
    keepBtn.type = "button"
    keepBtn.className = "bs-btn"
    keepBtn.dataset.role = "confirm-keep-btn"
    keepBtn.textContent = t("保留长图", "Keep stitch", locale)
    keepBtn.title = t("取消清空", "Cancel clear", locale)
    keepBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      cancel()
    })

    const clearBtn = document.createElement("button")
    clearBtn.type = "button"
    clearBtn.className = "bs-btn danger-ghost"
    clearBtn.dataset.role = "confirm-clear-btn"
    clearBtn.textContent = t(`清空 ${count} 张`, `Clear ${count}`, locale)
    clearBtn.title = t("清空本次素材", "Clear captured frames", locale)
    clearBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.closeConfirmModal()
      this.clearQueue({ allowUndo: true })
      if (options.startNewAfterClear) {
        void this.addCurrentFrame()
      }
    })

    const hint = document.createElement("div")
    hint.className = "bs-confirm-hint"
    hint.textContent = t("按 Esc 直接关闭并保留全部素材", "Press Esc to cancel and keep frames", locale)

    actions.append(keepBtn, clearBtn)
    dialog.append(title, desc, actions, hint)
    backdrop.appendChild(dialog)
    root.appendChild(backdrop)
    this.confirmModalEl = backdrop

    // Default keyboard focus strictly on "保留长图"
    keepBtn.focus()
  }

  public closeWorkbenchForOtherPanel(): void {
    this.closeConfirmModal()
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
    this.deps.onOverlayPanelStateChange?.()
  }

  public closeWorkbench(): void {
    this.closeConfirmModal()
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
      this.userCollapsed = false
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
      this.capsuleEl?.querySelector<HTMLElement>('[data-role="stitch-preview-card"]') ??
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
    this.deps.onOverlayPanelStateChange?.()
  }

  public clearQueue(options: { allowUndo?: boolean; silent?: boolean } = {}): void {
    const locale = getUiLocale()
    const clearedCount = this.frames.length
    const hadFrames = clearedCount > 0
    if (this.activeExportAbortCtrl) {
      this.activeExportAbortCtrl.abort()
      this.activeExportAbortCtrl = null
      this.exportInFlight = false
    }
    this.closeConfirmModal()
    this.cancelActiveRetroTx("cancelled")
    this.cancelActiveRecaptureTx("cancelled")
    this.queueGeneration++
    const clearedAtGen = this.queueGeneration
    this.editRevision++
    this.stopAutoCapture()
    this.stopCcObserver()
    this.cancelMiniPreviewTimer()
    this.cancelScheduledSliceRefresh()
    this.cancelWysiwygRender()
    this.cleanupActivePointer()
    this.detachModalKeydownGuard()
    this.bitmapCache.clear()
    this.lastCommittedVisualCapture = null
    this.failedReturnTimeSec = null
    this.capturePanelOpen = false
    this.exportMenuOpen = false
    this.lastEditUndo = null
    this.lastVisibleCcLine = ""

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
    this.capsuleVisible = false
    this.userCollapsed = false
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
      this.deps.showToast(
        t(`已清空 ${clearedCount} 张`, `Cleared ${clearedCount} frames`, locale),
        "info",
        {
          protectedId: "undo-clear",
          actions: [
            {
              label: t("撤销清空", "Undo clear", locale),
              primary: true,
              onClick: () => {
                this.restoreClearedQueue(capturedSnapshotId)
              }
            }
          ]
        }
      )
    }
  }

  private acquireExportSingleFlight(): { gen: number; abortCtrl: AbortController } | null {
    if (this.destroyed || this.exportInFlight) return null
    this.exportGeneration++
    this.exportInFlight = true
    this.preemptRecaptureForExport()
    const abortCtrl = new AbortController()
    this.activeExportAbortCtrl = abortCtrl
    this.syncExportBusyState()
    return { gen: this.exportGeneration, abortCtrl }
  }

  private releaseExportSingleFlight(lease: { gen: number; abortCtrl: AbortController }): void {
    if (this.activeExportAbortCtrl === lease.abortCtrl) {
      this.activeExportAbortCtrl = null
      this.exportInFlight = false
    } else if (!this.activeExportAbortCtrl && this.exportGeneration === lease.gen) {
      this.exportInFlight = false
    }
    this.syncExportBusyState()
  }

  /**
   * Copies stitched image synchronously inside user gesture.
   * Stops auto-capture FIRST so output reflects exact frames at click moment, never auto-clears!
   */
  public copyCurrentStitch(): void {
    const locale = getUiLocale()
    if (this.frames.length === 0) return
    if (this.exportInFlight || this.destroyed) return

    this.exportMenuOpen = false
    if (this.autoCaptureArmed) {
      this.stopAutoCapture()
    }

    const initialLease = this.acquireExportSingleFlight()
    if (!initialLease) return

    const framesSnapshot = this.frames.map((f) => ({
      ...f,
      customCrop: f.customCrop ? { ...f.customCrop } : null
    }))
    const configSnapshot = { ...this.config }

    let resolvedLayout: StitchLayoutResult | null = null
    let cachedPngBlob: Blob | null = null

    const getAttemptBlob = async (lease: {
      gen: number
      abortCtrl: AbortController
    }): Promise<Blob> => {
      if (lease.abortCtrl.signal.aborted) {
        throw new DOMException("Export aborted", "AbortError")
      }
      if (cachedPngBlob) {
        await Promise.resolve()
        if (lease.abortCtrl.signal.aborted) {
          throw new DOMException("Export aborted", "AbortError")
        }
        return cachedPngBlob
      }
      const { blob, layout } = await renderStitchedBlob(
        framesSnapshot,
        configSnapshot,
        "png",
        92,
        {
          bitmapCache: this.bitmapCache,
          signal: lease.abortCtrl.signal,
          forExport: true
        }
      )
      if (lease.abortCtrl.signal.aborted) {
        throw new DOMException("Export aborted", "AbortError")
      }
      resolvedLayout = layout
      if (layout.slices.length === 0) {
        throw new Error(t("至少保留一张画面", "Keep at least one visible frame.", locale))
      }
      cachedPngBlob = blob
      return blob
    }

    const notifyExportBusy = () => {
      if (!this.destroyed) {
        this.deps.showToast(
          t(
            "当前正在导出长图，请稍候再试",
            "Another stitch export is in progress; please try again shortly.",
            locale
          ),
          "info"
        )
      }
    }

    const saveFallback = () => {
      if (this.destroyed) return
      const lease = this.acquireExportSingleFlight()
      if (!lease) {
        notifyExportBusy()
        return
      }
      void getAttemptBlob(lease)
        .then((blob) => {
          if (
            this.destroyed ||
            lease.abortCtrl.signal.aborted ||
            this.exportGeneration !== lease.gen
          ) {
            return
          }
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
        .catch((err) => {
          if (
            lease.abortCtrl.signal.aborted ||
            (err as { name?: string } | null)?.name === "AbortError"
          ) {
            if (!this.destroyed) {
              this.deps.showToast(
                t("长图已清空，已取消正在进行的导出", "Stitch cleared; cancelled in-progress export.", locale),
                "info"
              )
            }
            return
          }
          if (!this.destroyed && this.exportGeneration === lease.gen) {
            const friendly = toFriendlyImageError(err, "stitch", locale)
            this.deps.showToast(friendly.summary, "error", { detail: friendly.detail })
          }
        })
        .finally(() => {
          this.releaseExportSingleFlight(lease)
        })
    }

    const doCopy = (existingLease?: { gen: number; abortCtrl: AbortController }) => {
      if (this.destroyed) return
      const lease = existingLease ?? this.acquireExportSingleFlight()
      if (!lease) {
        notifyExportBusy()
        return
      }
      const attemptBlobPromise = getAttemptBlob(lease)
      void copyPngPromiseToClipboard(attemptBlobPromise)
        .then(() => {
          if (
            this.destroyed ||
            lease.abortCtrl.signal.aborted ||
            this.exportGeneration !== lease.gen
          ) {
            return
          }
          const layout = resolvedLayout ?? computeStitchLayout(framesSnapshot, configSnapshot)
          const limitNote = layout.wasScaledForLimit
            ? t("（已等比例缩小至安全高度）", " (scaled proportionally to safe height)", locale)
            : ""
          this.deps.showToast(
            t(`长图已复制，可粘贴${limitNote}`, `Stitched image copied, ready to paste${limitNote}`, locale),
            "success"
          )
        })
        .catch((err) => {
          if (
            lease.abortCtrl.signal.aborted ||
            (err as { name?: string } | null)?.name === "AbortError"
          ) {
            if (!this.destroyed) {
              this.deps.showToast(
                t("长图已清空，已取消正在进行的复制", "Stitch cleared; cancelled in-progress copy.", locale),
                "info"
              )
            }
            return
          }
          if (this.destroyed || this.exportGeneration !== lease.gen) {
            return
          }
          const friendly = toFriendlyImageError(err, "copy", locale)
          this.deps.showToast(friendly.summary, "error", {
            persistent: true,
            detail: friendly.detail,
            actions: [
              { label: t("重试复制", "Retry copy", locale), onClick: () => doCopy() },
              {
                label: t("下载长图（PNG）", "Download PNG", locale),
                primary: true,
                onClick: saveFallback
              }
            ]
          })
        })
        .finally(() => {
          this.releaseExportSingleFlight(lease)
        })
    }

    doCopy(initialLease)
  }

  public async saveCurrentStitch(format: "jpeg" | "png"): Promise<void> {
    const locale = getUiLocale()
    if (this.frames.length === 0 || this.exportInFlight || this.destroyed) return

    this.exportMenuOpen = false
    if (this.autoCaptureArmed) {
      this.stopAutoCapture()
    }

    const lease = this.acquireExportSingleFlight()
    if (!lease) return
    const framesSnapshot = this.frames.map((f) => ({
      ...f,
      customCrop: f.customCrop ? { ...f.customCrop } : null
    }))
    const configSnapshot = { ...this.config }

    try {
      const { blob, layout } = await renderStitchedBlob(
        framesSnapshot,
        configSnapshot,
        format,
        92,
        {
          bitmapCache: this.bitmapCache,
          signal: lease.abortCtrl.signal,
          forExport: true
        }
      )
      if (
        this.destroyed ||
        lease.abortCtrl.signal.aborted ||
        this.exportGeneration !== lease.gen
      ) {
        return
      }
      if (layout.slices.length === 0) {
        this.deps.showToast(t("至少保留一张画面", "Keep at least one visible frame.", locale), "error")
        return
      }
      const filename = buildStitchFilename(
        this.sourceTitle || getVideoMetadata().title,
        format
      )
      downloadBlob(blob, filename)
      const limitNote = layout.wasScaledForLimit
        ? t("（已等比例缩小）", " (scaled to fit)", locale)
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
      if (
        lease.abortCtrl.signal.aborted ||
        (err as { name?: string } | null)?.name === "AbortError"
      ) {
        if (!this.destroyed) {
          this.deps.showToast(
            t("长图已清空，已取消正在进行的导出", "Stitch cleared; cancelled in-progress export.", locale),
            "info"
          )
        }
        return
      }
      if (!this.destroyed && this.exportGeneration === lease.gen) {
        const f = toFriendlyImageError(err, "stitch", locale)
        this.deps.showToast(f.summary, "error", { detail: f.detail })
      }
    } finally {
      this.releaseExportSingleFlight(lease)
    }
  }

  private getCopyButtonLabel(compact = false): string {
    const locale = getUiLocale()
    if (this.exportInFlight) {
      return compact ? t("生成中", "Saving", locale) : t("生成中...", "Creating...", locale)
    }
    if (compact) {
      return t("复制", "Copy", locale)
    }
    return this.frames.length === 1
      ? t("复制封面", "Copy cover", locale)
      : t("复制长图", "Copy stitch", locale)
  }

  private syncExportBusyState(): void {
    const btns = [
      ...(this.capsuleEl
        ? Array.from(this.capsuleEl.querySelectorAll<HTMLButtonElement>('[data-role="stitch-copy-btn"]'))
        : []),
      ...(this.modalEl
        ? Array.from(this.modalEl.querySelectorAll<HTMLButtonElement>('[data-role="stitch-copy-btn"]'))
        : [])
    ]
    for (const b of btns) {
      b.disabled = this.exportInFlight || this.frames.length === 0
      const isCompact = Boolean(b.closest?.(".bs-capsule-shell.is-ultra-narrow"))
      const label = this.getCopyButtonLabel(isCompact)
      const txtEl = b.querySelector<HTMLElement>('[data-role="copy-label"]')
      if (txtEl) {
        txtEl.textContent = label
      } else {
        b.textContent = label
      }
    }
    if (this.modalEl) {
      const recaptureBtns = this.modalEl.querySelectorAll<HTMLButtonElement>(
        '[data-role="slice-recapture-btn"]'
      )
      const locked = this.isCrossVideoLocked()
      for (const rb of Array.from(recaptureBtns)) {
        rb.disabled = locked || this.exportInFlight
      }
    }
  }

  public onVideoRouteChanged(newVideoKey: string): void {
    this.cancelActiveRetroTx("source-change")
    this.cancelActiveRecaptureTx("source-change")
    this.stopAutoCapture()
    this.hardSubtitleDetector?.reset()
    this.recentCcEntries = []
    this.lastVisibleCcLine = ""
    this.hasObservedCcThisVideo = false
    this.currentVisibleCcText = ""
    this.capturePanelOpen = false
    this.exportMenuOpen = false
    this.failedReturnTimeSec = null
    if (this.frames.length === 0 || !this.sourceVideoKey) {
      this.stopCcObserver()
      return
    }
    const locked = Boolean(newVideoKey && newVideoKey !== this.sourceVideoKey)
    if (locked) {
      this.stopCcObserver()
      this.capsuleVisible = true
      this.userCollapsed = false
    } else {
      // P1-5: Returned to original BV/P -> automatically unlock and restart CC observation!
      this.startCcObserver()
    }
    if (!this.compactMode && !this.userCollapsed) {
      this.removeCompactBadge()
      this.renderCapsule()
      if (!locked) {
        this.requestMiniPreviewRender(true)
      }
    } else {
      this.renderCompactBadge()
    }
    if (this.modalOpen) {
      this.renderWysiwygCanvas()
    }
  }

  public onSameRouteVideoReplaced(newVideo: HTMLVideoElement | null): void {
    if (this.destroyed) return
    this.cancelActiveRetroTx()
    this.failedReturnTimeSec = null
    this.capturePanelOpen = false
    if (this.isCrossVideoLocked()) {
      this.stopAutoCapture()
      this.stopCcObserver()
      this.refreshCapsuleOrBadge()
      return
    }

    // Bump generations & flight tokens (`R2-P2-3`) so any in-flight evaluation/capture from the old <video> element is dropped cleanly
    this.autoCaptureGeneration++
    this.autoVisualEvalGen++
    this.activeAutoCaptureToken++
    this.activeVisualEvalToken++
    this.autoCaptureInFlight = false
    this.autoVisualEvalInFlight = false
    this.lastCommittedVisualCapture = null

    if (this.autoCaptureTimer !== null) {
      window.clearInterval(this.autoCaptureTimer)
      this.autoCaptureTimer = null
    }
    if (this.autoFrameDriver) {
      this.autoFrameDriver.stop()
      this.autoFrameDriver = null
    }
    if (this.ccVideoDriver) {
      this.ccVideoDriver.stop()
      this.ccVideoDriver = null
    }
    this.detachAutoCaptureVideoListeners()
    this.hardSubtitleDetector?.reset()
    this.lastVisibleCcLine = ""
    this.currentVisibleCcText = ""
    this.ccBoundVideoEl = null

    if (this.autoCaptureArmed) {
      if (newVideo) {
        this.bindAutoCaptureVideoListeners(newVideo)
        const subtitleRoot = resolvePlayerSubtitleRoot(newVideo)
        const visibleNow = this.extractEffectiveCcText(subtitleRoot, newVideo)
        this.currentVisibleCcText = visibleNow
        this.autoCcPriorityActive = this.isPlayerCcTrackActive(subtitleRoot, newVideo)
        const latestFrame = this.frames[this.frames.length - 1]
        if (this.autoCcPriorityActive) {
          this.lastAutoCcText =
            visibleNow && latestFrame && latestFrame.subtitleText.trim() === visibleNow
              ? visibleNow
              : ""
        } else {
          this.lastAutoCcText = ""
          if (!this.hardSubtitleDetector) {
            this.hardSubtitleDetector = new AdaptiveSubtitleChangeDetector()
          }
          if (
            latestFrame &&
            Number.isFinite(newVideo.currentTime) &&
            Math.abs(newVideo.currentTime - latestFrame.timestampSec) < 0.35
          ) {
            void this.hardSubtitleDetector.seedCapturedVideo(newVideo)
          }
        }
        this.startCcObserver()
        this.ensureAutoFrameDriver(newVideo)
        if (!newVideo.paused && !newVideo.ended) {
          this.pollAutoCcTick()
        }
      }
    } else if (this.frames.length > 0 && newVideo) {
      this.startCcObserver()
    } else {
      this.stopCcObserver()
    }

    this.refreshCapsuleOrBadge()
  }

  public onVideoSourceInvalidated(): void {
    this.cancelActiveRetroTx()
    this.stopAutoCapture()
    this.hardSubtitleDetector?.reset()
    this.recentCcEntries = []
    this.lastVisibleCcLine = ""
    this.hasObservedCcThisVideo = false
    this.currentVisibleCcText = ""
    this.capturePanelOpen = false
    this.failedReturnTimeSec = null
    this.ccBoundVideoEl = null
    this.ccBoundVideoKey = ""
    if (this.frames.length > 0 && !this.isCrossVideoLocked() && this.deps.getVideo()) {
      this.startCcObserver()
    } else {
      this.stopCcObserver()
    }
    this.refreshCapsuleOrBadge()
  }

  public destroy(): void {
    this.destroyed = true
    if (this.activeExportAbortCtrl) {
      this.activeExportAbortCtrl.abort()
      this.activeExportAbortCtrl = null
      this.exportInFlight = false
    }
    this.detachOverlayResizeListener()
    this.cancelActiveRecaptureTx("source-change", false)
    this.cancelActiveRetroTx("source-change", false)
    this.clearUnconsumedInternalMediaAttempts()
    this.notifyVideoTxIdleWaiters("cancelled", true)
    this.stopCcObserver()
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.hardSubtitleDetector?.destroy()
    this.hardSubtitleDetector = null
    this.clearQueue({ allowUndo: false, silent: true })
    this.bitmapCache.destroy()
  }

  // ---- Real Readable CC Auto-Capture (v1.1: triggered strictly by new player CC text!) ----

  public toggleAutoCapture(): void {
    const locale = getUiLocale()
    if (this.autoCaptureArmed) {
      this.stopAutoCapture()
      this.deps.showToast(
        t(
          `已停止自动截图（保留已加的 ${this.frames.length} 张）`,
          `Auto-capture stopped (kept ${this.frames.length} frames)`,
          locale
        ),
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
    this.autoCaptureBoundVideo.removeEventListener("ended", this.onAutoVideoEndedBound)
    this.autoCaptureBoundVideo.removeEventListener("emptied", this.onAutoVideoEmptiedBound)
    this.autoCaptureBoundVideo = null
  }

  private isElementShownInDom(node: Element, stopAt: Document | Element): boolean {
    if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
      return !(node as HTMLElement).hidden
    }
    let cur: Element | null = node
    while (cur) {
      if ((cur as HTMLElement).hidden) return false
      const st = window.getComputedStyle(cur)
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
        return false
      }
      if (cur === stopAt) break
      cur = cur.parentElement
    }
    return true
  }

  /**
   * Reads explicit Bilibili player `.bpx-player-ctrl-subtitle` switch / active-language state (`R2-P2-8`):
   * - Gives explicit player control state FIRST priority over subtitle DOM text presence!
   * - Returns `"off"` immediately when the close-switch is active (even if stale text nodes linger during fade-out).
   * - Returns `"on"` immediately when a language track or subtitle button is active (even before the first CC line mounts).
   * - Returns `"unknown"` when player control bar markup is absent (synthetic/standalone environments).
   */
  private getExplicitPlayerCcControlState(
    subtitleRoot: Document | Element,
    video?: HTMLVideoElement | null
  ): "on" | "off" | "unknown" {
    return sharedGetExplicitPlayerCcControlState(subtitleRoot, video)
  }

  private extractEffectiveCcText(
    subtitleRoot: Document | Element,
    video?: HTMLVideoElement | null
  ): string {
    if (this.getExplicitPlayerCcControlState(subtitleRoot, video) === "off") {
      return ""
    }
    return extractVisibleSubtitle(subtitleRoot).trim()
  }

  /**
   * Reliably determines whether Bilibili's player subtitle (CC) track is currently active (`P1-2` & `R2-P2-8`):
   * 1. Explicit `.bpx-player-ctrl-subtitle` switch / active-language state ALWAYS wins (`"on"` -> true, `"off"` -> false).
   * 2. Falls back to visible subtitle text nodes or mounted visible `.bpx-player-subtitle-wrap`
   *    ONLY when control state is `"unknown"` (e.g. standalone/synthetic test pages without Bilibili control bar).
   */
  private isPlayerCcTrackActive(
    subtitleRoot: Document | Element,
    video?: HTMLVideoElement | null
  ): boolean {
    const explicit = this.getExplicitPlayerCcControlState(subtitleRoot, video)
    if (explicit === "off") return false
    if (explicit === "on") return true

    if (extractVisibleSubtitle(subtitleRoot).trim().length > 0) {
      return true
    }

    const textNodes = subtitleRoot.querySelectorAll(
      ".bpx-player-subtitle-panel-text, .bili-subtitle-x-subtitle-panel-text, .bpx-player-subtitle-panel-major-group"
    )
    if (textNodes.length > 0) {
      if (!this.hasObservedReadableCc()) return false
      for (const node of Array.from(textNodes)) {
        if (this.isElementShownInDom(node, subtitleRoot)) {
          return true
        }
      }
      return false
    }

    if (this.hasObservedReadableCc()) {
      const wrapNodes = subtitleRoot.querySelectorAll(
        ".bpx-player-subtitle-wrap, .bili-subtitle-x-subtitle-panel"
      )
      for (const wrap of Array.from(wrapNodes)) {
        if (this.isElementShownInDom(wrap, subtitleRoot)) {
          return true
        }
      }
    }

    return false
  }

  private bindAutoCaptureVideoListeners(video: HTMLVideoElement): void {
    this.detachAutoCaptureVideoListeners()
    this.autoCaptureBoundVideo = video
    video.addEventListener("play", this.onAutoVideoPlayPauseBound)
    video.addEventListener("pause", this.onAutoVideoPlayPauseBound)
    video.addEventListener("ended", this.onAutoVideoEndedBound, { once: true })
    video.addEventListener("emptied", this.onAutoVideoEmptiedBound)
  }

  private rebindAutoCaptureVideoIfSameRoute(video: HTMLVideoElement): boolean {
    if (this.isCrossVideoLocked()) {
      this.stopAutoCapture()
      return false
    }
    const curKey = getVideoMetadata().videoKey
    if (this.sourceVideoKey && curKey && curKey !== this.sourceVideoKey) {
      this.stopAutoCapture()
      return false
    }
    this.bindAutoCaptureVideoListeners(video)
    this.hardSubtitleDetector?.reset()
    this.startCcObserver()
    this.ensureAutoFrameDriver(video)
    return true
  }

  private handleAutoVideoPlaybackState(): void {
    if (!this.autoCaptureArmed) return
    const video = this.deps.getVideo()
    if (!video) {
      this.stopAutoCapture()
      return
    }
    if (video !== this.autoCaptureBoundVideo) {
      if (!this.rebindAutoCaptureVideoIfSameRoute(video)) return
    }
    if (video.paused || video.ended) {
      if (this.autoCaptureTimer !== null) {
        window.clearInterval(this.autoCaptureTimer)
        this.autoCaptureTimer = null
      }
    } else {
      this.ensureAutoFrameDriver(video)
    }
    if (!this.confirmModalEl) {
      this.refreshCapsuleOrBadge()
    }
  }

  private ensureAutoFrameDriver(video: HTMLVideoElement): void {
    this.ensureCcMutationScope(video)
    if (
      !this.autoFrameDriver ||
      !this.autoFrameDriver.isActive() ||
      this.autoFrameDriver.video !== video
    ) {
      this.autoFrameDriver?.stop()
      this.autoFrameDriver = startVideoFrameCadence(
        video,
        (nowMs) => {
          this.pollAutoCcTick(nowMs)
        },
        { minIntervalMs: 140 }
      )
    }
    const hasRvfc =
      typeof (video as HTMLVideoElement & { requestVideoFrameCallback?: unknown })
        .requestVideoFrameCallback === "function"
    // When running visual subtitle fallback without rVFC, we also need frame ticks (MutationObserver only sees DOM!)
    const needsTimerFallback =
      !hasRvfc && (!this.ccMutationObserver || !this.autoCcPriorityActive)
    if (needsTimerFallback && this.autoCaptureTimer === null && !video.paused && !video.ended) {
      this.autoCaptureTimer = window.setInterval(() => {
        this.pollAutoCcTick()
      }, 220)
    } else if (!needsTimerFallback && this.autoCaptureTimer !== null) {
      window.clearInterval(this.autoCaptureTimer)
      this.autoCaptureTimer = null
    }
  }

  private startAutoCapture(): void {
    const locale = getUiLocale()
    const video = this.deps.getVideo()
    if (!video) {
      this.deps.showToast(
        t("等画面出现后，再开启自动截图", "Wait for the video to appear first.", locale),
        "error"
      )
      return
    }
    if (this.isCrossVideoLocked()) {
      this.deps.showToast(
        t("这些画面来自上一条视频，请先开始新长图", "These frames are from the previous video. Start a new stitch first.", locale),
        "info"
      )
      return
    }
    if (this.frames.length >= MAX_STITCH_FRAMES) {
      this.deps.showToast(
        t(
          `已满 ${MAX_STITCH_FRAMES} 张，可复制或进编辑台移除画面`,
          `Reached ${MAX_STITCH_FRAMES} frames.`,
          locale
        ),
        "info"
      )
      return
    }

    // Refresh CC observation right before checking whether CC priority or visual subtitle fallback starts
    this.pollVisibleCcSubtitle()

    this.autoCaptureGeneration++
    this.autoVisualEvalGen++
    this.autoCaptureArmed = true
    this.capturePanelOpen = false
    this.lastCommittedVisualCapture = null
    this.lastCcCaptureVideoTimeSec = null
    this.lastCcCaptureWallMs = -Infinity
    this.bindAutoCaptureVideoListeners(video)

    const subtitleRoot = resolvePlayerSubtitleRoot(video)
    const visibleNow = this.extractEffectiveCcText(subtitleRoot, video)
    this.currentVisibleCcText = visibleNow
    const ccAvailable = this.isPlayerCcTrackActive(subtitleRoot, video)
    this.autoCcPriorityActive = ccAvailable

    const latestFrame = this.frames[this.frames.length - 1]
    if (ccAvailable) {
      // If the currently visible CC line is already captured in our latest frame, wait for the NEXT line
      if (visibleNow && latestFrame && latestFrame.subtitleText.trim() === visibleNow) {
        this.lastAutoCcText = visibleNow
      } else {
        this.lastAutoCcText = ""
      }
      this.hardSubtitleDetector?.reset()
    } else {
      this.lastAutoCcText = ""
      if (!this.hardSubtitleDetector) {
        this.hardSubtitleDetector = new AdaptiveSubtitleChangeDetector()
      }
      this.hardSubtitleDetector.reset()
      if (
        latestFrame &&
        Number.isFinite(video.currentTime) &&
        Math.abs(video.currentTime - latestFrame.timestampSec) < 0.35
      ) {
        void this.hardSubtitleDetector.seedCapturedVideo(video)
      }
    }

    this.startCcObserver()
    this.ensureAutoFrameDriver(video)
    if (!video.paused && !video.ended) {
      this.pollAutoCcTick()
    }

    if (!this.userCollapsed && !this.compactMode) {
      this.capsuleVisible = true
    }
    this.refreshCapsuleOrBadge()
  }

  public stopAutoCapture(): void {
    this.autoCaptureGeneration++
    this.autoVisualEvalGen++
    this.activeAutoCaptureToken++
    this.activeVisualEvalToken++
    if (this.autoCaptureTimer !== null) {
      window.clearInterval(this.autoCaptureTimer)
      this.autoCaptureTimer = null
    }
    if (this.autoFrameDriver) {
      this.autoFrameDriver.stop()
      this.autoFrameDriver = null
    }
    this.detachAutoCaptureVideoListeners()
    this.lastAutoCcText = ""
    this.autoCaptureInFlight = false
    this.autoVisualEvalInFlight = false
    this.autoCcPriorityActive = false
    this.hardSubtitleDetector?.reset()
    if (this.autoCaptureArmed) {
      this.autoCaptureArmed = false
      this.refreshCapsuleOrBadge()
    }
  }

  private pollAutoCcTick(
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): void {
    if (
      !this.autoCaptureArmed ||
      this.autoCaptureInFlight ||
      this.retroInFlight ||
      this.isExternalPreviewActive() ||
      this.isModalOpen()
    ) {
      return
    }
    const video = this.deps.getVideo()
    if (!video) {
      this.stopAutoCapture()
      return
    }
    if (video !== this.autoCaptureBoundVideo) {
      if (!this.rebindAutoCaptureVideoIfSameRoute(video)) return
    }
    if (video.paused || video.ended) {
      this.handleAutoVideoPlaybackState()
      return
    }
    if (this.frames.length + this.reservedSlots >= MAX_STITCH_FRAMES) {
      this.stopAutoCapture()
      return
    }

    const subtitleRoot = resolvePlayerSubtitleRoot(video)
    const txt = this.extractEffectiveCcText(subtitleRoot, video)
    const prevWasBlank = this.currentVisibleCcText === ""
    const prevCcPriority = this.autoCcPriorityActive
    this.currentVisibleCcText = txt

    if (txt) {
      this.hasObservedCcThisVideo = true
      this.autoCcPriorityActive = true
      this.autoVisualEvalGen++
      this.activeVisualEvalToken++
      this.autoVisualEvalInFlight = false
      this.hardSubtitleDetector?.reset()

      // Smooth Visual -> CC handoff (P2-4): strictly verify an actually committed visual frame
      // on the same queueGeneration & <video>, enrich its subtitleText, and enable subtitle burn-in!
      const vCap = this.lastCommittedVisualCapture
      if (
        !prevCcPriority &&
        vCap !== null &&
        vCap.queueGen === this.queueGeneration &&
        vCap.videoEl === video &&
        Math.abs(video.currentTime - vCap.timestampSec) < 0.45 &&
        nowMs - vCap.committedWallMs < 1200
      ) {
        const committedFrame = this.frames.find((f) => f.id === vCap.frameId)
        if (committedFrame && !committedFrame.subtitleText.trim()) {
          this.lastAutoCcText = txt
          this.lastCommittedVisualCapture = null
          committedFrame.subtitleText = txt
          if (!committedFrame.userDisabledSubtitle) {
            committedFrame.subtitleEnabled = true
          }
          this.editRevision++
          this.requestMiniPreviewRender()
          this.updateAutoStatusSlotInPlace()
          return
        }
      }

      if (txt === this.lastAutoCcText) {
        if ((prevWasBlank || !prevCcPriority) && this.capsuleVisible && !this.compactMode && !this.userCollapsed) {
          this.updateAutoStatusSlotInPlace()
        }
        return
      }

      this.lastAutoCcText = txt
      this.lastCcCaptureVideoTimeSec = video.currentTime
      this.lastCcCaptureWallMs = nowMs
      if (!prevCcPriority) {
        this.updateAutoStatusSlotInPlace()
      }
      const autoGen = this.autoCaptureGeneration
      const captureToken = ++this.activeAutoCaptureToken
      this.autoCaptureInFlight = true
      void this.addCurrentFrame({ silent: true, expectedAutoGen: autoGen }).finally(() => {
        if (this.activeAutoCaptureToken === captureToken) {
          this.autoCaptureInFlight = false
          if (this.autoCaptureArmed && !this.destroyed) {
            this.pollAutoCcTick()
          }
        }
      })
      return
    }

    // `txt` is empty: check explicit player CC switch first (`R2-P2-8`), covering BOTH:
    // - CC turned ON with delayed first text mount -> immediately enter CC priority & skip visual diff
    // - CC turned OFF with delayed last text unmount -> `txt` was already coerced to "" above -> hand back to visual diff!
    this.lastAutoCcText = ""
    const ccTrackActiveNow = this.isPlayerCcTrackActive(subtitleRoot, video)
    if (ccTrackActiveNow) {
      if (!this.autoCcPriorityActive) {
        this.autoCcPriorityActive = true
        this.autoVisualEvalGen++
        this.activeVisualEvalToken++
        this.autoVisualEvalInFlight = false
        this.hardSubtitleDetector?.reset()
        this.ensureAutoFrameDriver(video)
        this.updateAutoStatusSlotInPlace()
        if (this.capturePanelOpen) {
          this.syncCapturePanelInPlace()
        }
      } else if (!prevWasBlank && this.capsuleVisible && !this.compactMode && !this.userCollapsed) {
        this.updateAutoStatusSlotInPlace()
      }
      return
    }

    if (this.autoCcPriorityActive) {
      // Player CC was turned off mid-playback -> smoothly hand back to visual subtitle monitoring!
      this.autoCcPriorityActive = false
      if (!this.hardSubtitleDetector) {
        this.hardSubtitleDetector = new AdaptiveSubtitleChangeDetector()
      }
      this.hardSubtitleDetector.reset()
      if (
        this.lastCcCaptureVideoTimeSec !== null &&
        Math.abs(video.currentTime - this.lastCcCaptureVideoTimeSec) < 0.8 &&
        nowMs - this.lastCcCaptureWallMs < 1500
      ) {
        void this.hardSubtitleDetector.seedCapturedVideo(video, nowMs)
      }
      this.ensureAutoFrameDriver(video)
      this.updateAutoStatusSlotInPlace()
      if (this.capturePanelOpen) {
        this.syncCapturePanelInPlace()
      }
    }

    // Visual hard-subtitle frame-diff fallback (WebGPU Compute Shader -> automatic CPU fallback)
    if (this.autoVisualEvalInFlight) return
    if (!this.hardSubtitleDetector) {
      this.hardSubtitleDetector = new AdaptiveSubtitleChangeDetector()
    }
    const autoGen = this.autoCaptureGeneration
    const visualGen = this.autoVisualEvalGen
    const evalToken = ++this.activeVisualEvalToken
    const evalVideo = video
    this.autoVisualEvalInFlight = true

    void this.hardSubtitleDetector
      .evaluateVideo(evalVideo, nowMs)
      .then((decision) => {
        if (
          decision !== "capture" ||
          this.destroyed ||
          !this.autoCaptureArmed ||
          autoGen !== this.autoCaptureGeneration ||
          visualGen !== this.autoVisualEvalGen ||
          this.activeVisualEvalToken !== evalToken ||
          this.autoCcPriorityActive ||
          this.autoCaptureInFlight ||
          this.retroInFlight ||
          this.isExternalPreviewActive() ||
          this.isModalOpen()
        ) {
          return
        }
        const curVideo = this.deps.getVideo()
        if (!curVideo || curVideo !== evalVideo || curVideo.paused || curVideo.ended) {
          return
        }
        if (this.frames.length + this.reservedSlots >= MAX_STITCH_FRAMES) {
          this.stopAutoCapture()
          return
        }
        // Re-verify player CC wasn't turned ON (or mounted) while async GPU readback was in flight
        const curSubRoot = resolvePlayerSubtitleRoot(curVideo)
        if (
          this.isPlayerCcTrackActive(curSubRoot, curVideo) ||
          this.extractEffectiveCcText(curSubRoot, curVideo).length > 0
        ) {
          this.pollAutoCcTick(nowMs)
          return
        }
        const captureToken = ++this.activeAutoCaptureToken
        this.autoCaptureInFlight = true
        void this.addCurrentFrame({
          silent: true,
          expectedAutoGen: autoGen,
          visualAutoCapture: true
        }).finally(() => {
          if (this.activeAutoCaptureToken === captureToken) {
            this.autoCaptureInFlight = false
            if (this.autoCaptureArmed && !this.destroyed) {
              this.pollAutoCcTick()
            }
          }
        })
      })
      .finally(() => {
        if (this.activeVisualEvalToken === evalToken) {
          this.autoVisualEvalInFlight = false
        }
      })
  }

  private updateAutoStatusSlotInPlace(): void {
    if (!this.capsuleEl) return
    const sub = this.capsuleEl.querySelector<HTMLElement>('[data-role="auto-waiting-sub"]')
    if (!sub) return
    const locale = getUiLocale()
    if (this.autoCcPriorityActive) {
      sub.textContent = t("等待下一句播放器字幕", "Waiting for next player subtitle", locale)
      sub.hidden = this.currentVisibleCcText.length > 0
    } else {
      sub.textContent = t("正在监测画面字幕变化", "Watching on-screen subtitle changes", locale)
      sub.hidden = false
    }
  }

  private refreshCapsuleOrBadge(): void {
    if (this.frames.length === 0 && !this.autoCaptureArmed) {
      this.removeCapsule()
      this.removeCompactBadge()
      return
    }
    if (this.compactMode || this.userCollapsed) {
      this.removeCapsule()
      this.renderCompactBadge()
    } else if (this.capsuleVisible) {
      this.removeCompactBadge()
      this.renderCapsule()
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

  public onClipBarDockLayoutChanged(info: {
    open: boolean
    dockEdge: "top" | "bottom" | "external"
    topPx: number
    bottomPx: number
  }): void {
    this.clipBarDockInfo = info
    this.syncOverlayPositioning()
  }

  private ensureOverlayResizeListener(): void {
    if (this.overlayResizeBound || typeof window === "undefined") return
    this.overlayResizeBound = true
    window.addEventListener("resize", this.onOverlayViewportResizeBound, { passive: true })
    window.addEventListener("scroll", this.onOverlayViewportResizeBound, {
      passive: true,
      capture: true
    })
  }

  private detachOverlayResizeListener(): void {
    if (!this.overlayResizeBound || typeof window === "undefined") return
    this.overlayResizeBound = false
    window.removeEventListener("resize", this.onOverlayViewportResizeBound)
    window.removeEventListener("scroll", this.onOverlayViewportResizeBound, true)
  }

  private getVisibleClientWidth(): number {
    const rawW =
      typeof window !== "undefined" && typeof window.innerWidth === "number" && window.innerWidth > 0
        ? window.innerWidth
        : 0
    const docW =
      typeof document !== "undefined" &&
      document.documentElement &&
      typeof document.documentElement.clientWidth === "number" &&
      document.documentElement.clientWidth > 0
        ? document.documentElement.clientWidth
        : 0
    return rawW > 0 && docW > 0 ? Math.min(rawW, docW) : docW || rawW
  }

  private syncOverlayPositioning(): void {
    if (!this.capsuleEl && !this.compactBadgeEl) {
      this.detachOverlayResizeListener()
      return
    }
    this.ensureOverlayResizeListener()

    let cWidth = 0
    let cHeight = 0
    let rightOverflowPx = 0
    let visibleWidth = 0
    try {
      const root = this.deps.getOverlayRoot() as ShadowRoot & { host?: HTMLElement }
      const container = root?.host?.parentElement ?? root?.host ?? null
      if (container && typeof container.getBoundingClientRect === "function") {
        const r = container.getBoundingClientRect()
        cWidth = r.width
        cHeight = r.height
        const vw = this.getVisibleClientWidth()
        if (vw > 0 && r.width > 0) {
          rightOverflowPx = Math.max(0, Math.ceil(r.right - vw))
          const visLeft = Math.max(0, r.left)
          const visRight = Math.min(vw, r.right)
          visibleWidth = Math.max(160, Math.floor(visRight - visLeft))
        }
      }
    } catch {
      // ignore
    }

    if (this.capsuleEl && this.capsuleEl.isConnected) {
      this.capsuleEl.style.right = rightOverflowPx > 0 ? `${rightOverflowPx + 8}px` : ""
      this.capsuleEl.style.maxWidth =
        rightOverflowPx > 0 && visibleWidth > 0
          ? `${Math.max(160, visibleWidth - 16)}px`
          : ""
    }

    if (this.compactBadgeEl && this.compactBadgeEl.isConnected) {
      this.compactBadgeEl.style.right =
        rightOverflowPx > 0 ? `${rightOverflowPx + 8}px` : ""
      this.compactBadgeEl.style.maxWidth =
        rightOverflowPx > 0 && visibleWidth > 0
          ? `${Math.max(150, visibleWidth - 16)}px`
          : ""

      let customTopPx: number | null = null
      if (this.clipBarDockInfo.open && this.clipBarDockInfo.dockEdge !== "external") {
        const badgeH = Math.max(
          32,
          Math.ceil(this.compactBadgeEl.getBoundingClientRect?.().height || 34)
        )
        const defaultTop = 52
        const defaultBottom = defaultTop + badgeH
        const barTop = this.clipBarDockInfo.topPx
        const barBottom = this.clipBarDockInfo.bottomPx
        const overlapsVertically = !(
          defaultBottom <= barTop - 4 || defaultTop >= barBottom + 4
        )
        if (overlapsVertically && barBottom > barTop) {
          const belowTop = barBottom + 8
          const aboveTop = Math.max(6, barTop - badgeH - 6)
          if (
            this.clipBarDockInfo.dockEdge === "top" &&
            (cHeight <= 0 || belowTop + badgeH <= cHeight - 52)
          ) {
            customTopPx = belowTop
          } else if (barTop >= badgeH + 12) {
            customTopPx = aboveTop
          } else {
            customTopPx = belowTop
          }
        }
      }
      this.compactBadgeEl.style.top =
        customTopPx !== null ? `${Math.round(customTopPx)}px` : ""
      void cWidth
    }
  }

  private removeCompactBadge(): void {
    if (this.compactBadgeEl) {
      this.compactBadgeEl.remove()
      this.compactBadgeEl = null
    }
    if (!this.capsuleEl) {
      this.detachOverlayResizeListener()
    }
  }

  private renderCompactBadge(): void {
    const root = this.deps.getOverlayRoot()
    const locale = getUiLocale()
    if (this.frames.length === 0 && !this.autoCaptureArmed) {
      this.removeCompactBadge()
      this.deps.onOverlayPanelStateChange?.()
      return
    }
    if (!this.compactBadgeEl || !this.compactBadgeEl.isConnected) {
      const badge = document.createElement("div")
      badge.className = "bs-stitch-compact-badge"
      badge.dataset.role = "stitch-compact-badge"
      root.appendChild(badge)
      this.compactBadgeEl = badge
    }

    this.compactBadgeEl.classList.toggle("is-auto", this.autoCaptureArmed)
    this.compactBadgeEl.replaceChildren()

    const label = document.createElement("span")
    label.className = "bs-compact-label"
    if (this.autoCaptureArmed) {
      const dot = document.createElement("span")
      dot.className = "bs-dot teal"
      label.append(
        dot,
        document.createTextNode(
          t(`自动截图 · ${this.frames.length} 张`, `Auto · ${this.frames.length}`, locale)
        )
      )
    } else {
      label.append(
        createIconElement("filmstrip", 15),
        document.createTextNode(
          t(`台词长图 · ${this.frames.length} 张`, `Stitch · ${this.frames.length}`, locale)
        )
      )
    }

    const expandBtn = document.createElement("button")
    expandBtn.type = "button"
    expandBtn.className = "bs-compact-expand-btn"
    expandBtn.dataset.role = "compact-expand-btn"
    expandBtn.textContent = t("展开", "Expand", locale)
    expandBtn.title = t("展开采集条，不新增截图", "Expand stitch bar without capturing", locale)
    expandBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.openOrStart()
    })

    this.compactBadgeEl.append(label, expandBtn)

    if (this.autoCaptureArmed) {
      const stopBtn = document.createElement("button")
      stopBtn.type = "button"
      stopBtn.className = "bs-status-stop-btn"
      stopBtn.dataset.role = "compact-stop-btn"
      stopBtn.textContent = t("停止", "Stop", locale)
      stopBtn.title = t(
        `停止自动截图，保留已加的 ${this.frames.length} 张`,
        `Stop auto-capture and keep ${this.frames.length} frames`,
        locale
      )
      stopBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.stopAutoCapture()
      })
      this.compactBadgeEl.appendChild(stopBtn)
    }

    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-compact-close-btn"
    closeBtn.dataset.role = "compact-close-btn"
    const closeLabel =
      this.frames.length > 0
        ? t("关闭并清空长图", "Close and clear stitch", locale)
        : t("停止并关闭长图条", "Stop and close stitch bar", locale)
    closeBtn.title = closeLabel
    closeBtn.setAttribute("aria-label", closeLabel)
    closeBtn.appendChild(createIconElement("close", 13))
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.requestCloseAndClear(closeBtn)
    })
    this.compactBadgeEl.appendChild(closeBtn)
    this.syncOverlayPositioning()
  }

  private removeCapsule(): void {
    this.cancelMiniPreviewTimer()
    if (this.capsuleEl) {
      this.capsuleEl.remove()
      this.capsuleEl = null
    }
    if (!this.compactBadgeEl) {
      this.detachOverlayResizeListener()
    }
    if (this.persistentMiniCanvas) {
      this.persistentMiniCanvas.width = 0
      this.persistentMiniCanvas.height = 0
      this.persistentMiniCanvas = null
    }
  }

  private requestMiniPreviewRender(immediate = false): void {
    if (!this.capsuleVisible || this.compactMode || this.userCollapsed || this.frames.length === 0) {
      return
    }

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
    if (
      this.miniPreviewRunning ||
      !this.capsuleVisible ||
      this.compactMode ||
      this.userCollapsed ||
      this.frames.length === 0
    ) {
      return
    }
    this.miniPreviewRunning = true
    this.miniPreviewDirty = false

    try {
      const framesSnapshot = [...this.frames]
      const configSnapshot = { ...this.config }
      if (this.persistentMiniCanvas && this.persistentMiniCanvas.isConnected) {
        await renderStitchedPreviewIntoCanvas(
          framesSnapshot,
          configSnapshot,
          this.persistentMiniCanvas,
          160,
          { bitmapCache: this.bitmapCache }
        )
      }
    } catch {
      // ignore transient preview errors
    } finally {
      this.miniPreviewRunning = false
      if (
        this.miniPreviewDirty &&
        this.capsuleVisible &&
        !this.compactMode &&
        !this.userCollapsed &&
        this.frames.length > 0
      ) {
        this.miniPreviewDirty = false
        void this.runSingleFlightMiniPreview()
      }
    }
  }

  private getPlayerContainerWidth(): number {
    try {
      const root = this.deps.getOverlayRoot() as ShadowRoot & { host?: HTMLElement }
      const parent = root?.host?.parentElement
      if (parent && typeof parent.getBoundingClientRect === "function") {
        const r = parent.getBoundingClientRect()
        if (r.width > 0) {
          const vw = this.getVisibleClientWidth()
          if (vw > 0 && r.right > vw) {
            const visLeft = Math.max(0, r.left)
            const visRight = Math.min(vw, r.right)
            const visW = Math.floor(visRight - visLeft)
            if (visW > 0) return Math.min(r.width, visW)
          }
          return r.width
        }
      }
    } catch {
      // ignore
    }
    return 900
  }

  private isNarrowPlayer(): boolean {
    return this.getPlayerContainerWidth() < 560
  }

  private isUltraNarrowPlayer(): boolean {
    const w = this.getPlayerContainerWidth()
    return w < (getUiLocale() === "en" ? 410 : 360)
  }

  private ensureCapsuleZeroOverflow(
    shell: HTMLDivElement,
    addBtn: HTMLButtonElement,
    modeBtn: HTMLButtonElement,
    splitCta: HTMLDivElement,
    locale: "zh" | "en"
  ): void {
    if (
      typeof shell.getBoundingClientRect !== "function" ||
      typeof shell.scrollWidth !== "number" ||
      typeof shell.clientWidth !== "number"
    ) {
      return
    }
    const copyBtn = splitCta.querySelector<HTMLButtonElement>('[data-role="stitch-copy-btn"]')
    const collapseBtn = shell.querySelector<HTMLButtonElement>(
      '[data-role="stitch-collapse-btn"]'
    )
    const titleSpan = shell.querySelector<HTMLElement>(".bs-capsule-title")
    const hasInternalClip = (el: HTMLElement | null | undefined): boolean =>
      Boolean(
        el &&
           typeof el.scrollWidth === "number" &&
           typeof el.clientWidth === "number" &&
           el.clientWidth > 0 &&
           el.scrollWidth > el.clientWidth + 1
      )
    const isOverflowing = () => {
      const shellW = shell.clientWidth
      if (shellW <= 0) return false
      if (shell.scrollWidth > shellW + 1) return true
      if (
        hasInternalClip(addBtn) ||
        hasInternalClip(modeBtn) ||
        hasInternalClip(copyBtn) ||
        hasInternalClip(collapseBtn) ||
        hasInternalClip(titleSpan)
      ) {
        return true
      }
      const shellRect = shell.getBoundingClientRect()
      if (shellRect.width <= 0) return false
      const ctaRect = splitCta.getBoundingClientRect()
      return ctaRect.right > shellRect.right + 0.5
    }

    if (!isOverflowing()) return
    shell.classList.add("is-narrow")
    const kbdEl = addBtn.querySelector(".bs-cap-kbd")
    if (kbdEl) kbdEl.remove()
    if (!isOverflowing()) return

    shell.classList.add("is-ultra-narrow")
    addBtn.replaceChildren(
      createIconElement("plus", 12),
      document.createTextNode(t("加入", "Add", locale))
    )
    modeBtn.replaceChildren(
      document.createTextNode(t("采集", "Mode", locale)),
      createIconElement("chevronDown", 12)
    )
    const copyLabel = splitCta.querySelector<HTMLElement>('[data-role="copy-label"]')
    if (copyLabel) {
      copyLabel.textContent = this.getCopyButtonLabel(true)
    }
    if (titleSpan) {
      titleSpan.textContent = t(
        `长图 · ${this.frames.length} 张`,
        `Stitch · ${this.frames.length}`,
        locale
      )
    }
    if (isOverflowing()) {
      shell.classList.add("is-stacked-actions")
    }
  }

  private buildSplitExportCta(locale: "zh" | "en", compact = false): HTMLDivElement {
    const splitCta = document.createElement("div")
    splitCta.className = "bs-split-cta"

    const copyBtn = document.createElement("button")
    copyBtn.type = "button"
    copyBtn.className = "bs-split-cta-main"
    copyBtn.dataset.role = "stitch-copy-btn"
    copyBtn.disabled = this.exportInFlight || this.frames.length === 0
    copyBtn.title =
      this.frames.length === 1
        ? t("当前只有一张，将复制完整封面", "Only 1 frame; copies full cover image", locale)
        : t("复制当前成品，可直接粘贴；不清空截图", "Copy stitched image; keeps captured frames", locale)
    const copyLabel = document.createElement("span")
    copyLabel.dataset.role = "copy-label"
    copyLabel.textContent = this.getCopyButtonLabel(compact)
    copyBtn.append(createIconElement("clipboard", 14), copyLabel)
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.copyCurrentStitch()
    })

    const caretBtn = document.createElement("button")
    caretBtn.type = "button"
    caretBtn.className = "bs-split-cta-caret"
    caretBtn.dataset.role = "stitch-export-menu-btn"
    caretBtn.disabled = this.exportInFlight || this.frames.length === 0
    caretBtn.setAttribute("aria-label", t("下载长图", "Download stitched image", locale))
    caretBtn.setAttribute("aria-expanded", String(this.exportMenuOpen))
    caretBtn.title = t("选择下载格式", "Choose download format", locale)
    caretBtn.appendChild(createIconElement("chevronDown", 13))
    caretBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.exportMenuOpen = !this.exportMenuOpen
      if (this.exportMenuOpen) this.capturePanelOpen = false
      this.renderCapsule()
    })

    splitCta.append(copyBtn, caretBtn)
    return splitCta
  }

  private buildExportFormatMenu(locale: "zh" | "en"): HTMLDivElement {
    const menu = document.createElement("div")
    menu.className = "bs-export-menu"
    menu.dataset.role = "stitch-export-menu"
    menu.setAttribute("role", "menu")

    const addFmt = (
      fmt: "jpeg" | "png",
      icon: "jpg" | "png",
      titleTxt: string,
      subTxt: string
    ) => {
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = "bs-export-menu-item"
      btn.setAttribute("role", "menuitem")
      btn.dataset.exportFormat = fmt
      const textWrap = document.createElement("span")
      const strong = document.createElement("strong")
      strong.textContent = titleTxt
      const small = document.createElement("small")
      small.textContent = subTxt
      textWrap.append(strong, small)
      btn.append(createIconElement(icon, 16), textWrap)
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.exportMenuOpen = false
        this.renderCapsule()
        void this.saveCurrentStitch(fmt)
      })
      menu.appendChild(btn)
    }

    addFmt(
      "jpeg",
      "jpg",
      t("下载长图（JPG）", "Download Stitch (JPG)", locale),
      t("下载整张拼图，文件较小", "Download full stitch, smaller file", locale)
    )
    addFmt(
      "png",
      "png",
      t("下载长图（PNG）", "Download Stitch (PNG)", locale),
      t("无损下载整张拼图", "Lossless full stitch download", locale)
    )

    return menu
  }

  private buildCaptureModePanel(locale: "zh" | "en"): HTMLDivElement {
    const panel = document.createElement("div")
    panel.className = "bs-capture-panel"
    panel.dataset.role = "stitch-capture-panel"

    const head = document.createElement("div")
    head.className = "bs-capture-panel-head"
    const title = document.createElement("span")
    title.className = "bs-capture-panel-title"
    title.textContent = t("补回错过的画面", "Recover missed moments", locale)
    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-capture-close-btn"
    closeBtn.dataset.role = "capture-panel-close-btn"
    closeBtn.textContent = t("关闭", "Close", locale)
    closeBtn.title = t("返回采集条，不更改长图", "Return to bar without changing stitch", locale)
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.capturePanelOpen = false
      this.renderCapsule()
    })
    head.append(title, closeBtn)
    panel.appendChild(head)

    // 1) Time back-capture card
    const video = this.deps.getVideo()
    const nowSec = video && Number.isFinite(video.currentTime) ? video.currentTime : 0
    const isNearStart = nowSec < 5
    const targetSec = isNearStart ? 0 : nowSec - 5
    const atLimit = this.frames.length >= MAX_STITCH_FRAMES

    const timeCard = document.createElement("div")
    timeCard.className = "bs-retro-time-card"
    const timeInfo = document.createElement("div")
    timeInfo.className = "bs-retro-time-info"
    const timeTitle = document.createElement("strong")
    timeTitle.textContent = isNearStart
      ? t("补截开头的画面", "Capture from start", locale)
      : t("补截 5 秒前的画面", "Capture 5s earlier", locale)
    const timeSub = document.createElement("small")
    timeSub.textContent = t(
      `跳至 ${formatDisplayTime(targetSec)} 截 1 张后自动返回 ${formatDisplayTime(nowSec)}`,
      `Jump to ${formatDisplayTime(targetSec)}, capture 1 frame, then return to ${formatDisplayTime(nowSec)}`,
      locale
    )
    timeInfo.append(timeTitle, timeSub)

    const retroBtn = document.createElement("button")
    retroBtn.type = "button"
    retroBtn.className = "bs-btn"
    retroBtn.dataset.role = "retro-back5-btn"
    retroBtn.textContent = this.retroInFlight ? t("补截中...", "Capturing...", locale) : t("补截", "Capture", locale)
    retroBtn.title = t(
      "截取当前播放位置前 5 秒的画面，然后返回此处",
      "Capture the frame 5 seconds earlier and return automatically",
      locale
    )
    retroBtn.disabled = this.retroInFlight || atLimit || !video
    retroBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      void this.retroCaptureAt(targetSec)
    })
    timeCard.append(timeInfo, retroBtn)
    panel.appendChild(timeCard)

    // 2) Recent readable player CC subtitles (strictly real observed CC, max 6; static note when none!)
    const ccHeader = document.createElement("div")
    ccHeader.className = "bs-cc-section-title"
    ccHeader.textContent = t(
      `最近读到的播放器字幕（最多显示最近 ${MAX_RECENT_CC_ENTRIES} 条）`,
      `Recent player subtitles (up to ${MAX_RECENT_CC_ENTRIES})`,
      locale
    )
    panel.appendChild(ccHeader)

    const ccSlot = document.createElement("div")
    ccSlot.dataset.role = "recent-cc-slot"
    this.populateCapturePanelCcSlot(ccSlot, locale, atLimit)
    panel.appendChild(ccSlot)

    const autoSlot = document.createElement("div")
    autoSlot.dataset.role = "auto-cc-slot"
    this.populateCapturePanelAutoSlot(autoSlot, locale, atLimit)
    panel.appendChild(autoSlot)

    return panel
  }

  private populateCapturePanelCcSlot(
    ccSlot: HTMLElement,
    locale: "zh" | "en",
    atLimit: boolean
  ): void {
    const activeEl = this.deps.getOverlayRoot().activeElement as HTMLElement | null
    const wasFocusedInsideSlot = Boolean(activeEl && ccSlot.contains(activeEl))
    const focusedCcKey = wasFocusedInsideSlot ? activeEl?.dataset.ccKey ?? null : null
    let focusedCcIndex = -1
    if (wasFocusedInsideSlot && activeEl) {
      const oldRows = Array.from(ccSlot.querySelectorAll<HTMLElement>(".bs-cc-row"))
      focusedCcIndex = oldRows.indexOf(activeEl)
    }
    ccSlot.replaceChildren()

    if (this.recentCcEntries.length > 0) {
      const ccList = document.createElement("div")
      ccList.className = "bs-cc-list"
      ccList.dataset.role = "recent-cc-list"
      const newRows: HTMLButtonElement[] = []
      for (const entry of [...this.recentCcEntries].reverse().slice(0, MAX_RECENT_CC_ENTRIES)) {
        const row = document.createElement("button")
        row.type = "button"
        row.className = "bs-cc-row"
        row.dataset.ccKey = entry.key
        row.disabled = this.retroInFlight || atLimit
        row.title = t("截取此句出现时的画面，再回到原位置", "Capture this line and return automatically", locale)
        const ts = document.createElement("span")
        ts.className = "bs-cc-ts"
        ts.textContent = formatDisplayTime(entry.timestampSec)
        const txt = document.createElement("span")
        txt.className = "bs-cc-txt"
        txt.textContent = `「${entry.text}」`
        const act = document.createElement("span")
        act.className = "bs-cc-action-tag"
        act.textContent = t("补截", "Capture", locale)
        row.append(ts, txt, act)
        row.addEventListener("click", (e) => {
          e.stopPropagation()
          void this.retroCaptureAt(entry.timestampSec)
        })
        ccList.appendChild(row)
        newRows.push(row)
      }
      ccSlot.appendChild(ccList)
      if (wasFocusedInsideSlot) {
        // P2-A: Restore focus to same CC key, or seamlessly hand off to adjacent row / back5 button when evicted!
        const match = focusedCcKey
          ? ccList.querySelector<HTMLButtonElement>(`[data-cc-key="${focusedCcKey}"]`)
          : null
        const enabledRows = newRows.filter((r) => !r.disabled)
        if (match && !match.disabled) {
          match.focus({ preventScroll: true })
        } else if (enabledRows.length > 0) {
          const fallbackIdx =
            focusedCcIndex >= 0
              ? Math.min(focusedCcIndex, enabledRows.length - 1)
              : 0
          enabledRows[fallbackIdx].focus({ preventScroll: true })
        } else {
          const panel = ccSlot.closest<HTMLElement>('[data-role="stitch-capture-panel"]')
          const fallbackBtn =
            panel?.querySelector<HTMLButtonElement>('[data-role="retro-back5-btn"]:not(:disabled)') ??
            panel?.querySelector<HTMLButtonElement>('[data-role="capture-panel-close-btn"]')
          fallbackBtn?.focus({ preventScroll: true })
        }
      }
    } else {
      const emptyBox = document.createElement("div")
      emptyBox.className = "bs-cc-empty-box"
      emptyBox.dataset.role = "recent-cc-empty"
      const emptyTitle = document.createElement("strong")
      emptyTitle.textContent = t(
        "尚未读到播放器字幕，仍可按时间补截。",
        "No player subtitles detected yet; you can still capture by time.",
        locale
      )
      const emptySub = document.createElement("small")
      emptySub.textContent = t(
        "画面里的字可直接截屏保留，不需要识别文字。",
        "Text already in the video stays in your screenshots.",
        locale
      )
      emptyBox.append(emptyTitle, emptySub)
      ccSlot.appendChild(emptyBox)
      if (wasFocusedInsideSlot) {
        const panel = ccSlot.closest<HTMLElement>('[data-role="stitch-capture-panel"]')
        const fallbackBtn =
          panel?.querySelector<HTMLButtonElement>('[data-role="retro-back5-btn"]:not(:disabled)') ??
          panel?.querySelector<HTMLButtonElement>('[data-role="capture-panel-close-btn"]')
        fallbackBtn?.focus({ preventScroll: true })
      }
    }
  }

  private populateCapturePanelAutoSlot(
    autoSlot: HTMLElement,
    locale: "zh" | "en",
    atLimit: boolean
  ): void {
    const activeEl = this.deps.getOverlayRoot().activeElement as HTMLElement | null
    const wasFocused = Boolean(activeEl && autoSlot.contains(activeEl))
    autoSlot.replaceChildren()

    const liveVideo = this.deps.getVideo()
    const hasCc = Boolean(
      liveVideo && this.isPlayerCcTrackActive(resolvePlayerSubtitleRoot(liveVideo))
    )
    const isDisabled = !this.autoCaptureArmed && atLimit
    const autoCard = document.createElement("button")
    autoCard.type = "button"
    autoCard.dataset.role = "auto-cc-toggle-btn"
    autoCard.className = `bs-auto-card${isDisabled ? " is-disabled" : ""}`
    autoCard.disabled = isDisabled

    const autoHead = document.createElement("div")
    autoHead.className = "bs-auto-card-head"
    const autoTitle = document.createElement("span")
    autoTitle.className = "bs-auto-card-title"
    if (!isDisabled) {
      const dot = document.createElement("span")
      dot.className = "bs-dot teal"
      autoTitle.appendChild(dot)
    }
    autoTitle.appendChild(
      document.createTextNode(
        this.autoCaptureArmed
          ? t("停止自动按字幕截图", "Stop auto-capture by subtitles", locale)
          : hasCc
            ? t("自动按播放器字幕截图", "Auto-capture by player subtitles", locale)
            : t("自动按画面字幕截图", "Auto-capture on-screen subtitles", locale)
      )
    )
    autoHead.appendChild(autoTitle)

    const autoDesc = document.createElement("span")
    autoDesc.className = "bs-auto-card-desc"
    autoDesc.textContent = hasCc
      ? t(
          `开启后，每读到一句新的播放器字幕就截一张，最多 ${MAX_STITCH_FRAMES} 张`,
          `Captures a frame whenever a new player subtitle line appears (up to ${MAX_STITCH_FRAMES})`,
          locale
        )
      : t(
          `未读到播放器字幕时，自动监测画面底部字幕变化并截图（最多 ${MAX_STITCH_FRAMES} 张）`,
          `Watches bottom subtitle changes when player subtitles are off (up to ${MAX_STITCH_FRAMES})`,
          locale
        )

    autoCard.append(autoHead, autoDesc)
    autoCard.addEventListener("click", (e) => {
      e.stopPropagation()
      this.toggleAutoCapture()
    })
    autoSlot.appendChild(autoCard)
    if (wasFocused && !autoCard.disabled) {
      autoCard.focus({ preventScroll: true })
    }
  }

  private syncCapturePanelInPlace(): void {
    if (!this.capsuleEl) return
    const panel = this.capsuleEl.querySelector<HTMLElement>('[data-role="stitch-capture-panel"]')
    if (!panel) return
    const locale = getUiLocale()
    const atLimit = this.frames.length >= MAX_STITCH_FRAMES
    const ccSlot = panel.querySelector<HTMLElement>('[data-role="recent-cc-slot"]')
    if (ccSlot) this.populateCapturePanelCcSlot(ccSlot, locale, atLimit)
    const autoSlot = panel.querySelector<HTMLElement>('[data-role="auto-cc-slot"]')
    if (autoSlot) this.populateCapturePanelAutoSlot(autoSlot, locale, atLimit)
  }

  // ---- v1.1 Capsule Renderer ("One Result Card + Two Primary Actions", Fixed 3-Slot Row) ----

  private renderCapsule(): void {
    const root = this.deps.getOverlayRoot()
    const locale = getUiLocale()
    const keys = getPlatformKeys()

    if (
      !this.capsuleVisible ||
      this.compactMode ||
      this.userCollapsed ||
      (this.frames.length === 0 && !this.autoCaptureArmed)
    ) {
      this.removeCapsule()
      return
    }

    if (!this.capsuleEl || !this.capsuleEl.isConnected) {
      this.capsuleEl = document.createElement("div")
      this.capsuleEl.className = "bs-stitch-capsule-wrap"
      this.capsuleEl.dataset.role = "stitch-capsule-wrap"
      root.appendChild(this.capsuleEl)
    }

    if (!this.persistentMiniCanvas) {
      const c = document.createElement("canvas")
      c.className = "bs-mini-preview-canvas"
      c.dataset.role = "mini-preview"
      this.persistentMiniCanvas = c
    }

    // Capture focus inside capsule before rebuilding so keyboard navigation never drops to null!
    const prevActive = this.deps.getOverlayRoot().activeElement as HTMLElement | null
    const restoreFocusRole =
      prevActive && this.capsuleEl.contains(prevActive) ? prevActive.dataset.role ?? null : null
    const restoreFocusCcKey =
      prevActive && this.capsuleEl.contains(prevActive) ? prevActive.dataset.ccKey ?? null : null
    const restoreFocusCcIndex =
      prevActive && restoreFocusCcKey && this.capsuleEl.contains(prevActive)
        ? Array.from(this.capsuleEl.querySelectorAll<HTMLElement>(".bs-cc-row")).indexOf(prevActive)
        : -1

    const restoreCapsuleFocus = () => {
      if (!this.capsuleEl) return
      if (restoreFocusCcKey) {
        const ccMatch = this.capsuleEl.querySelector<HTMLElement>(`[data-cc-key="${restoreFocusCcKey}"]`)
        if (ccMatch && !ccMatch.hasAttribute("disabled")) {
          ccMatch.focus({ preventScroll: true })
          return
        }
        const enabledCcRows = Array.from(
          this.capsuleEl.querySelectorAll<HTMLButtonElement>(".bs-cc-row:not(:disabled)")
        )
        if (enabledCcRows.length > 0) {
          const idx =
            restoreFocusCcIndex >= 0
              ? Math.min(restoreFocusCcIndex, enabledCcRows.length - 1)
              : 0
          enabledCcRows[idx].focus({ preventScroll: true })
          return
        }
        const back5 = this.capsuleEl.querySelector<HTMLButtonElement>(
          '[data-role="retro-back5-btn"]:not(:disabled)'
        )
        if (back5) {
          back5.focus({ preventScroll: true })
          return
        }
      }
      if (restoreFocusRole) {
        const roleMatch = this.capsuleEl.querySelector<HTMLElement>(`[data-role="${restoreFocusRole}"]`)
        if (roleMatch && !roleMatch.hasAttribute("disabled")) {
          roleMatch.focus({ preventScroll: true })
        }
      }
    }

    this.capsuleEl.replaceChildren()

    // P1-5: Dynamic cross-video protection state (auto-unlocks when returning to original BV/P!)
    if (this.isCrossVideoLocked()) {
      const card = document.createElement("div")
      card.className = "bs-cross-video-card"
      card.dataset.role = "cross-video-card"

      const head = document.createElement("div")
      head.className = "bs-cross-head"
      const badge = document.createElement("span")
      badge.className = "bs-cross-badge"
      const dot = document.createElement("span")
      dot.className = "bs-dot amber"
      badge.append(dot, document.createTextNode(t("来自上一条视频", "From previous video", locale)))
      const headRight = document.createElement("div")
      headRight.className = "bs-cross-head-right"
      const hint = document.createElement("span")
      hint.className = "bs-cross-hint"
      hint.textContent = t("已停止自动 · 防止画面混入", "Auto stopped · frames isolated", locale)
      const crossCloseBtn = document.createElement("button")
      crossCloseBtn.type = "button"
      crossCloseBtn.className = "bs-compact-close-btn"
      crossCloseBtn.dataset.role = "stitch-close-btn"
      const crossCloseLabel = t("关闭并清空长图", "Close and clear stitch", locale)
      crossCloseBtn.title = crossCloseLabel
      crossCloseBtn.setAttribute("aria-label", crossCloseLabel)
      crossCloseBtn.appendChild(createIconElement("close", 13))
      crossCloseBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.requestCloseAndClear(crossCloseBtn)
      })
      headRight.append(hint, crossCloseBtn)
      head.append(badge, headRight)

      const summaryCard = document.createElement("button")
      summaryCard.type = "button"
      summaryCard.className = "bs-capsule-result-card"
      summaryCard.dataset.role = "stitch-preview-card"
      const thumbWrap = document.createElement("span")
      thumbWrap.className = "bs-capsule-thumb-wrap"
      thumbWrap.appendChild(this.persistentMiniCanvas)
      const countPill = document.createElement("span")
      countPill.className = "bs-capsule-count-pill"
      countPill.textContent = String(this.frames.length)
      thumbWrap.appendChild(countPill)
      const meta = document.createElement("span")
      meta.className = "bs-capsule-meta"
      const title = document.createElement("span")
      title.className = "bs-capsule-title"
      title.textContent = t(
        `上一条视频的长图 · ${this.frames.length} 张`,
        `Previous stitch · ${this.frames.length}`,
        locale
      )
      const sub = document.createElement("span")
      sub.className = "bs-status-sub"
      sub.textContent = t("仍可直接复制、下载或进编辑台调整", "Copy, download, or open in editor", locale)
      meta.append(title, sub)
      summaryCard.append(thumbWrap, meta)
      summaryCard.addEventListener("click", (e) => {
        e.stopPropagation()
        this.openWorkbench("stitch-preview-card")
      })

      const actions = document.createElement("div")
      actions.className = "bs-cross-actions"

      const editBtn = document.createElement("button")
      editBtn.type = "button"
      editBtn.className = "bs-btn"
      editBtn.dataset.role = "cross-edit-btn"
      editBtn.textContent = t("预览与编辑", "Edit", locale)
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.openWorkbench("cross-edit-btn")
      })

      const startNewBtn = document.createElement("button")
      startNewBtn.type = "button"
      startNewBtn.className = "bs-btn"
      startNewBtn.dataset.role = "cross-start-new-btn"
      startNewBtn.textContent = t("开始新长图…", "Start new…", locale)
      startNewBtn.title = t("清空旧素材后开始", "Clear previous frames and start new", locale)
      startNewBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.openClearConfirmModal({
          startNewAfterClear: true,
          returnFocusEl: startNewBtn
        })
      })

      const splitCta = this.buildSplitExportCta(locale)
      actions.append(editBtn, startNewBtn, splitCta)
      card.append(head, summaryCard, actions)
      this.capsuleEl.appendChild(card)

      if (this.exportMenuOpen) {
        this.capsuleEl.appendChild(this.buildExportFormatMenu(locale))
      }
      restoreCapsuleFocus()
      return
    }

    const narrow = this.isNarrowPlayer()
    const ultraNarrow = this.isUltraNarrowPlayer()
    const shell = document.createElement("div")
    shell.className = `bs-capsule-shell${narrow ? " is-narrow" : ""}${ultraNarrow ? " is-ultra-narrow" : ""}`
    shell.dataset.role = "stitch-capsule-shell"

    // Top Row: Unified Result Card + Independent Lossless Collapse Button (ALWAYS pinned at top of shell -> 0px shift!)
    const topRow = document.createElement("div")
    topRow.className = "bs-capsule-top-row"

    const resultCard = document.createElement("button")
    resultCard.type = "button"
    resultCard.className = "bs-capsule-result-card"
    resultCard.dataset.role = "stitch-preview-card"
    resultCard.title = t(
      "查看完整长图；可调整顺序、裁切和播放器字幕",
      "View full stitch; reorder, adjust crop, or edit subtitles",
      locale
    )

    const thumbWrap = document.createElement("span")
    thumbWrap.className = "bs-capsule-thumb-wrap"
    thumbWrap.appendChild(this.persistentMiniCanvas)
    const countPill = document.createElement("span")
    countPill.className = "bs-capsule-count-pill"
    countPill.textContent = String(this.frames.length)
    thumbWrap.appendChild(countPill)

    const metaCol = document.createElement("span")
    metaCol.className = "bs-capsule-meta"
    const titleSpan = document.createElement("span")
    titleSpan.className = "bs-capsule-title"
    titleSpan.textContent = ultraNarrow
      ? t(`长图 · ${this.frames.length} 张`, `Stitch · ${this.frames.length}`, locale)
      : t(
          `台词长图 · ${this.frames.length} 张`,
          `Subtitle Stitch · ${this.frames.length}`,
          locale
        )
    const editCue = document.createElement("span")
    editCue.className = "bs-capsule-edit-cue"
    editCue.append(
      document.createTextNode(t("预览与编辑", "Preview & Edit", locale)),
      createIconElement("chevronRight", 13)
    )
    metaCol.append(titleSpan, editCue)
    resultCard.append(thumbWrap, metaCol)
    resultCard.addEventListener("click", (e) => {
      e.stopPropagation()
      this.openWorkbench("stitch-preview-card")
    })

    const topActions = document.createElement("div")
    topActions.className = "bs-capsule-top-actions"

    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-capsule-close-btn"
    closeBtn.dataset.role = "stitch-close-btn"
    const closeLabel =
      this.frames.length > 0
        ? t("关闭并清空长图", "Close and clear stitch", locale)
        : t("停止并关闭长图条", "Stop and close stitch bar", locale)
    closeBtn.title = closeLabel
    closeBtn.setAttribute("aria-label", closeLabel)
    closeBtn.appendChild(createIconElement("close", 13))
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.requestCloseAndClear(closeBtn)
    })

    const collapseBtn = document.createElement("button")
    collapseBtn.type = "button"
    collapseBtn.className = "bs-capsule-collapse-btn"
    collapseBtn.dataset.role = "stitch-collapse-btn"
    const collapseTip = t("收起（保留素材）", "Hide bar (keep frames)", locale)
    collapseBtn.title = collapseTip
    collapseBtn.setAttribute("aria-label", collapseTip)
    collapseBtn.append(
      createIconElement("collapse", 13),
      document.createTextNode(t("收起", "Hide", locale))
    )
    collapseBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.collapseCapsule()
    })

    topActions.append(closeBtn, collapseBtn)
    topRow.append(resultCard, topActions)
    shell.appendChild(topRow)

    // Bottom Main Row: PERMANENTLY FIXED 3 CONTROLS at fixed Y coordinate (ZERO vertical shift when status slots appear!)
    const mainRow = document.createElement("div")
    mainRow.className = "bs-capsule-main-row"
    mainRow.dataset.role = "stitch-main-row"

    // Slot 1: [+ 截图加入]
    const addBtn = document.createElement("button")
    addBtn.type = "button"
    addBtn.className = "bs-cap-slot-btn"
    addBtn.dataset.role = "stitch-add-btn"
    addBtn.disabled = this.frames.length >= MAX_STITCH_FRAMES || this.retroInFlight
    const addAria = t(
      `把当前画面加入这张长图，不暂停视频（${keys.addStitch}）`,
      `Add current video frame without pausing (${keys.addStitch})`,
      locale
    )
    addBtn.title = addAria
    addBtn.setAttribute("aria-label", addAria)
    addBtn.append(
      createIconElement("plus", 12),
      document.createTextNode(
        ultraNarrow ? t("加入", "Add", locale) : t("截图加入", "Add frame", locale)
      )
    )
    if (this.deps.getSettings().shortcutsEnabled && !narrow) {
      const kbd = document.createElement("span")
      kbd.className = "bs-cap-kbd"
      kbd.textContent = keys.addStitch
      addBtn.appendChild(kbd)
    }
    addBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      void this.addCurrentFrame()
    })

    // Slot 2: [采集方式 v]
    const modeBtn = document.createElement("button")
    modeBtn.type = "button"
    modeBtn.className = `bs-cap-slot-btn${this.capturePanelOpen ? " active" : ""}`
    modeBtn.dataset.role = "stitch-capture-mode-btn"
    modeBtn.setAttribute("aria-expanded", String(this.capturePanelOpen))
    modeBtn.title = t(
      "补回错过的画面，或按播放器字幕 / 画面字幕自动截图",
      "Back-capture missed moments or auto-capture player & on-screen subtitles",
      locale
    )
    modeBtn.append(
      document.createTextNode(narrow ? t("采集", "Mode", locale) : t("采集方式", "Capture", locale)),
      createIconElement("chevronDown", 12)
    )
    modeBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.capturePanelOpen = !this.capturePanelOpen
      if (this.capturePanelOpen) {
        this.exportMenuOpen = false
        this.pollVisibleCcSubtitle()
      }
      this.renderCapsule()
    })

    // Slot 3: Unique Sakura primary split CTA [复制长图 | v]
    const splitCta = this.buildSplitExportCta(locale, ultraNarrow)

    mainRow.append(addBtn, modeBtn, splitCta)
    shell.appendChild(mainRow)

    // P2-2: Status slots render BELOW mainRow so the 3 fixed buttons NEVER shift vertically (deltaY === 0)!
    if (this.autoCaptureArmed) {
      const video = this.deps.getVideo()
      const isPaused = Boolean(!video || video.paused || video.ended)
      const slot = document.createElement("div")
      slot.className = `bs-capsule-status-slot ${isPaused ? "amber" : "teal"}`
      slot.dataset.role = "auto-status-slot"

      const left = document.createElement("div")
      left.className = "bs-status-left"
      const headline = document.createElement("span")
      headline.className = "bs-status-headline"
      const dot = document.createElement("span")
      dot.className = `bs-dot ${isPaused ? "amber" : "teal"}`
      headline.append(
        dot,
        document.createTextNode(
          isPaused
            ? t("已暂停，播放后继续", "Paused, resumes on play", locale)
            : t(
                `正在按字幕截图 · ${this.frames.length}/${MAX_STITCH_FRAMES}`,
                `Capturing by subtitles · ${this.frames.length}/${MAX_STITCH_FRAMES}`,
                locale
              )
        )
      )
      left.appendChild(headline)

      if (!isPaused) {
        const waitingSub = document.createElement("span")
        waitingSub.className = "bs-status-sub"
        waitingSub.dataset.role = "auto-waiting-sub"
        if (this.autoCcPriorityActive) {
          waitingSub.textContent = t("等待下一句播放器字幕", "Waiting for next player subtitle", locale)
          waitingSub.hidden = this.currentVisibleCcText.length > 0
        } else {
          waitingSub.textContent = t("正在监测画面字幕变化", "Watching on-screen subtitle changes", locale)
          waitingSub.hidden = false
        }
        left.appendChild(waitingSub)
      }

      const stopBtn = document.createElement("button")
      stopBtn.type = "button"
      stopBtn.className = "bs-status-stop-btn"
      stopBtn.dataset.role = "auto-stop-btn"
      stopBtn.textContent = t("停止", "Stop", locale)
      stopBtn.title = t(
        `停止自动截图，保留已加的 ${this.frames.length} 张`,
        `Stop auto-capture and keep ${this.frames.length} frames`,
        locale
      )
      stopBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.stopAutoCapture()
      })

      slot.append(left, stopBtn)
      shell.appendChild(slot)
    }

    if (this.failedReturnTimeSec !== null) {
      const fmt = formatDisplayTime(this.failedReturnTimeSec)
      const slot = document.createElement("div")
      slot.className = "bs-capsule-status-slot amber"
      slot.dataset.role = "return-fallback-slot"

      const txt = document.createElement("span")
      txt.className = "bs-status-headline"
      txt.textContent = t(`未回到 ${fmt}`, `Did not return to ${fmt}`, locale)

      const backBtn = document.createElement("button")
      backBtn.type = "button"
      backBtn.className = "bs-status-return-btn"
      backBtn.dataset.role = "return-fallback-btn"
      backBtn.textContent = t(`返回 ${fmt}`, `Return ${fmt}`, locale)
      backBtn.title = t("重试跳回补截前的位置", "Retry returning to position before back-capture", locale)
      backBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        void this.retryFailedReturn()
      })

      slot.append(txt, backBtn)
      shell.appendChild(slot)
    }

    if (this.frames.length >= MAX_STITCH_FRAMES) {
      const slot = document.createElement("div")
      slot.className = "bs-capsule-status-slot crimson"
      slot.dataset.role = "limit-reached-slot"
      slot.textContent = t(
        `已满 ${MAX_STITCH_FRAMES} 张，可复制或进编辑台移除画面`,
        `Limit reached (${MAX_STITCH_FRAMES}). Copy or edit to remove frames.`,
        locale
      )
      shell.appendChild(slot)
    }

    this.capsuleEl.appendChild(shell)
    this.syncOverlayPositioning()

    // Zero-overflow runtime guard for English / large system fonts / tight player containers
    this.ensureCapsuleZeroOverflow(shell, addBtn, modeBtn, splitCta, locale)

    // Popover panels (below capsule, never shifts main row)
    if (this.exportMenuOpen) {
      this.capsuleEl.appendChild(this.buildExportFormatMenu(locale))
    } else if (this.capturePanelOpen) {
      this.capsuleEl.appendChild(this.buildCaptureModePanel(locale))
    } else if (this.frames.length === 1 && !this.autoCaptureArmed) {
      const hint = document.createElement("div")
      hint.className = "bs-capsule-first-hint"
      hint.dataset.role = "capsule-first-hint"
      const dot = document.createElement("span")
      dot.className = "bs-dot amber"
      const txt = document.createElement("span")
      txt.textContent = t(
        `第一张做封面，下一张只拼字幕区 · ${keys.addStitch} 继续加`,
        `1st frame is the cover; next frames stack subtitles · ${keys.addStitch} to add`,
        locale
      )
      hint.append(dot, txt)
      this.capsuleEl.appendChild(hint)
    }
    restoreCapsuleFocus()
    this.deps.onOverlayPanelStateChange?.()
  }

  // ---- WYSIWYG Single-Canvas Editor (03 & 03B) ----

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

  private cancelScheduledSliceRefresh(): void {
    if (this.sliceRefreshRafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.sliceRefreshRafId)
      this.sliceRefreshRafId = null
    }
  }

  private scheduleSliceCanvasesRefresh(): void {
    if (!this.modalOpen || !this.modalEl) return
    if (typeof window.requestAnimationFrame !== "function") {
      this.refreshSliceCanvasesInPlace()
      return
    }
    if (this.sliceRefreshRafId !== null) return
    this.sliceRefreshRafId = window.requestAnimationFrame(() => {
      this.sliceRefreshRafId = null
      if (!this.modalOpen || !this.modalEl) return
      this.refreshSliceCanvasesInPlace()
    })
  }

  private computeSliceHeightPx(frame: StitchFrame): number {
    const range = resolveFrameCropRange(frame, this.config)
    const srcH = Math.max(1, Math.round((frame.height * (range.bottomPct - range.topPct)) / 100))
    const modeCap = this.config.exportWidthMode === "original" ? 1920 : 1280
    const outW = Math.max(1, Math.min(modeCap, frame.width))
    return Math.max(1, Math.round((srcH * outW) / Math.max(1, frame.width)))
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
        if (this.confirmModalEl) {
          this.closeConfirmModal(true)
        } else {
          this.closeWorkbench()
        }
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
    modal.setAttribute("aria-label", t("台词长图编辑台", "Subtitle Stitch Workbench", locale))

    const header = document.createElement("header")
    header.className = "bs-modal-header"

    const titleWrap = document.createElement("div")
    titleWrap.className = "bs-modal-title"

    const backBtn = document.createElement("button")
    backBtn.type = "button"
    backBtn.className = "bs-btn"
    backBtn.dataset.role = "modal-close-btn"
    backBtn.title = t("回到采集条，保留全部修改", "Return to video bar and keep all edits", locale)
    backBtn.append(
      createIconElement("arrowLeft", 15),
      document.createTextNode(t("返回视频", "Back to video", locale))
    )
    backBtn.addEventListener("click", () => this.closeWorkbench())

    const titleText = document.createElement("span")
    titleText.textContent = t("台词长图编辑台", "Subtitle Stitch Editor", locale)

    const metaBadge = document.createElement("span")
    metaBadge.className = "bs-amber-pill"
    metaBadge.dataset.role = "workbench-meta-badge"

    const warnBadge = document.createElement("span")
    warnBadge.className = "bs-preview-warn"
    warnBadge.dataset.role = "warn-badge"
    warnBadge.hidden = true

    titleWrap.append(backBtn, titleText, metaBadge, warnBadge)

    const headerActions = document.createElement("div")
    headerActions.className = "bs-modal-header-actions"

    const undoBtn = document.createElement("button")
    undoBtn.type = "button"
    undoBtn.className = "bs-btn"
    undoBtn.dataset.role = "undo-edit-btn"
    undoBtn.disabled = !this.lastEditUndo
    undoBtn.append(
      createIconElement("undo", 14),
      document.createTextNode(t("撤销", "Undo", locale))
    )
    undoBtn.addEventListener("click", () => {
      this.undoLastEdit()
    })

    const captureMoreBtn = document.createElement("button")
    captureMoreBtn.type = "button"
    captureMoreBtn.className = "bs-btn"
    captureMoreBtn.disabled = this.isCrossVideoLocked() || this.frames.length >= MAX_STITCH_FRAMES
    captureMoreBtn.append(
      createIconElement("plus", 14),
      document.createTextNode(t("加当前画面", "Add frame", locale))
    )
    captureMoreBtn.addEventListener("click", () => void this.addCurrentFrame())

    const clearAllBtn = document.createElement("button")
    clearAllBtn.type = "button"
    clearAllBtn.className = "bs-btn danger-ghost"
    clearAllBtn.dataset.role = "workbench-clear-btn"
    clearAllBtn.title = t(
      `移除本次长图中的 ${this.frames.length} 张截图，不删除已下载文件`,
      "Remove all captured frames from this stitch (downloaded files stay intact)",
      locale
    )
    clearAllBtn.append(
      createIconElement("trash", 14),
      document.createTextNode(t("清空这张长图…", "Clear stitch…", locale))
    )
    clearAllBtn.addEventListener("click", () => {
      this.openClearConfirmModal({ returnFocusEl: clearAllBtn })
    })

    // Window capture-phase Escape safety net
    this.detachModalKeydownGuard()
    const onWindowModalKeydown = (e: KeyboardEvent) => {
      if (!this.modalOpen || !this.modalEl) return
      if (e.key !== "Escape") return
      if (this.confirmModalEl) {
        e.preventDefault()
        e.stopPropagation()
        this.closeConfirmModal(true)
        return
      }
      const active =
        (this.deps.getOverlayRoot().activeElement as HTMLElement | null) ??
        (document.activeElement as HTMLElement | null)
      if (active && active.classList.contains("bs-inline-sub-edit")) {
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

    headerActions.append(undoBtn, captureMoreBtn, clearAllBtn)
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
    backBtn.focus()
  }

  private syncToolbarControls(): void {
    if (!this.modalEl) return
    const hInput = this.modalEl.querySelector<HTMLInputElement>('[data-role="tb-height-input"]')
    const hVal = this.modalEl.querySelector<HTMLElement>('[data-role="tb-height-val"]')
    const oInput = this.modalEl.querySelector<HTMLInputElement>('[data-role="tb-offset-input"]')
    const oVal = this.modalEl.querySelector<HTMLElement>('[data-role="tb-offset-val"]')
    const undoBtn = this.modalEl.querySelector<HTMLButtonElement>('[data-role="undo-edit-btn"]')

    if (hInput) hInput.value = String(this.config.globalSubtitleHeightPct)
    if (hVal) {
      const sampleFrame = this.frames.find((f) => !f.isMain) ?? this.frames[0]
      const px = sampleFrame
        ? Math.round((sampleFrame.height * this.config.globalSubtitleHeightPct) / 100)
        : 0
      hVal.textContent = px > 0 ? `${px}px` : `${this.config.globalSubtitleHeightPct}%`
    }
    if (oInput) oInput.value = String(this.config.globalBottomOffsetPct)
    if (oVal) oVal.textContent = `${this.config.globalBottomOffsetPct}%`
    if (undoBtn) undoBtn.disabled = !this.lastEditUndo

    for (const preset of STITCH_PRESETS) {
      const btn = this.modalEl.querySelector<HTMLButtonElement>(`[data-preset="${preset.id}"]`)
      if (btn) {
        const isActive =
          this.config.globalSubtitleHeightPct === preset.heightPct &&
          this.config.globalBottomOffsetPct === preset.bottomOffsetPct
        btn.classList.toggle("active", isActive)
        btn.setAttribute("aria-pressed", String(isActive))
      }
    }
  }

  private renderWysiwygToolbar(): void {
    if (!this.modalEl) return
    const locale = getUiLocale()
    const toolbar = this.modalEl.querySelector<HTMLElement>('[data-role="wysiwyg-toolbar"]')
    if (!toolbar) return
    toolbar.replaceChildren()

    // ---- Row 1: Studio Parameters (Inset Segmented Presets + Sliders + Selects + Switches) ----
    const topRow = document.createElement("div")
    topRow.className = "bs-tb-row-top"

    const presetWell = document.createElement("div")
    presetWell.className = "bs-seg-well"
    const presetLabels: Record<StitchPreset["id"], string> = {
      standard: t("标准单行", "Standard", locale),
      bilingual: t("双行字幕", "Two-line", locale),
      vertical: t("竖屏适配", "Portrait", locale)
    }
    for (const preset of STITCH_PRESETS) {
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = "bs-seg-btn"
      btn.dataset.preset = preset.id
      btn.textContent = presetLabels[preset.id]
      btn.addEventListener("click", () => this.applyPreset(preset.id))
      presetWell.appendChild(btn)
    }

    const hWrap = document.createElement("label")
    hWrap.className = "bs-tb-slider"
    const hLabel = document.createElement("span")
    hLabel.textContent = t("字幕高度", "Height", locale)
    const hInput = document.createElement("input")
    hInput.type = "range"
    hInput.dataset.role = "tb-height-input"
    hInput.min = "8"
    hInput.max = "35"
    hInput.step = "1"
    hInput.value = String(this.config.globalSubtitleHeightPct)
    const hVal = document.createElement("span")
    hVal.className = "bs-tb-slider-val"
    hVal.dataset.role = "tb-height-val"
    hInput.addEventListener("pointerdown", () => this.pushEditUndo())
    hInput.addEventListener("input", () => {
      this.config.globalSubtitleHeightPct = Number(hInput.value)
      this.editRevision++
      this.persistCropDefaultsDebounced()
      this.syncToolbarControls()
      this.scheduleSliceCanvasesRefresh()
    })
    hWrap.append(hLabel, hInput, hVal)

    const oWrap = document.createElement("label")
    oWrap.className = "bs-tb-slider"
    const oLabel = document.createElement("span")
    oLabel.textContent = t("底部偏移", "Offset", locale)
    const oInput = document.createElement("input")
    oInput.type = "range"
    oInput.dataset.role = "tb-offset-input"
    oInput.min = "0"
    oInput.max = "15"
    oInput.step = "1"
    oInput.value = String(this.config.globalBottomOffsetPct)
    const oVal = document.createElement("span")
    oVal.className = "bs-tb-slider-val"
    oVal.dataset.role = "tb-offset-val"
    oInput.addEventListener("pointerdown", () => this.pushEditUndo())
    oInput.addEventListener("input", () => {
      this.config.globalBottomOffsetPct = Number(oInput.value)
      this.editRevision++
      this.persistCropDefaultsDebounced()
      this.syncToolbarControls()
      this.scheduleSliceCanvasesRefresh()
    })
    oWrap.append(oLabel, oInput, oVal)

    const gapSel = document.createElement("select")
    gapSel.className = "bs-select"
    gapSel.setAttribute("aria-label", t("画面缝隙", "Gap", locale))
    for (const [val, text] of [
      ["none", t("缝隙 无", "Gap: 0px", locale)],
      ["thin", t("缝隙 1px", "Gap: 1px", locale)],
      ["card", t("缝隙 4px", "Gap: 4px", locale)]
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
    widthSel.className = "bs-select"
    widthSel.setAttribute("aria-label", t("输出宽幅", "Export width", locale))
    for (const [val, text] of [
      ["social1280", t("宽 1280px", "1280px", locale)],
      ["original", t("宽 原画", "Original", locale)]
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

    const makeToggleChip = (
      labelText: string,
      checked: boolean,
      onChange: (next: boolean) => void
    ) => {
      const chip = document.createElement("label")
      chip.className = "bs-tb-toggle-chip"
      const sp = document.createElement("span")
      sp.textContent = labelText
      const sw = document.createElement("span")
      sw.className = "bs-switch"
      const input = document.createElement("input")
      input.type = "checkbox"
      input.checked = checked
      input.addEventListener("change", () => onChange(input.checked))
      const track = document.createElement("span")
      track.className = "bs-switch-track"
      sw.append(input, track)
      chip.append(sp, sw)
      return chip
    }

    const subChip = makeToggleChip(
      t("外挂字幕", "Subtitles", locale),
      this.config.burnExternalSubtitles,
      (v) => {
        this.config.burnExternalSubtitles = v
        this.editRevision++
        this.refreshSliceCanvasesInPlace()
      }
    )

    const subStyleSel = document.createElement("select")
    subStyleSel.className = "bs-select"
    subStyleSel.setAttribute("aria-label", t("字幕外观", "Subtitle style", locale))
    for (const [val, text] of [
      ["outline", t("描边", "Outline", locale)],
      ["capsule", t("深底", "Pill", locale)]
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

    const footerChip = makeToggleChip(
      t("出处落款", "Credit footer", locale),
      this.config.showAttributionFooter,
      (v) => {
        this.config.showAttributionFooter = v
        this.editRevision++
        this.renderWysiwygToolbar()
        this.renderWysiwygCanvas()
      }
    )

    topRow.append(presetWell, hWrap, oWrap, gapSel, widthSel, subChip, subStyleSel, footerChip)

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
      topRow.appendChild(footerInput)
    }

    // ---- Row 2: Local Processing Pill + Export Actions (JPG / PNG / Unique Sakura Primary) ----
    const bottomRow = document.createElement("div")
    bottomRow.className = "bs-tb-row-bottom"

    const localPill = document.createElement("div")
    localPill.className = "bs-teal-pill"
    const lDot = document.createElement("span")
    lDot.className = "bs-dot teal"
    const lTxt = document.createElement("span")
    lTxt.textContent = t(
      "所有修改实时生效 · 本地合成，不上传画面",
      "Live preview · composed locally on your device",
      locale
    )
    localPill.append(lDot, lTxt)

    const exportGroup = document.createElement("div")
    exportGroup.className = "bs-tb-right"

    const jpgBtn = document.createElement("button")
    jpgBtn.type = "button"
    jpgBtn.className = "bs-btn"
    jpgBtn.append(
      createIconElement("jpg", 14),
      document.createTextNode(t("保存 JPG", "Save JPG", locale))
    )
    jpgBtn.addEventListener("click", () => void this.saveCurrentStitch("jpeg"))

    const pngBtn = document.createElement("button")
    pngBtn.type = "button"
    pngBtn.className = "bs-btn"
    pngBtn.append(
      createIconElement("png", 14),
      document.createTextNode(t("保存 PNG", "Save PNG", locale))
    )
    pngBtn.addEventListener("click", () => void this.saveCurrentStitch("png"))

    const copyBtn = document.createElement("button")
    copyBtn.type = "button"
    copyBtn.dataset.role = "stitch-copy-btn"
    copyBtn.className = "bs-btn primary"
    const copyLabel = document.createElement("span")
    copyLabel.dataset.role = "copy-label"
    copyLabel.textContent = this.getCopyButtonLabel()
    copyBtn.append(createIconElement("clipboard", 14), copyLabel)
    copyBtn.addEventListener("click", () => this.copyCurrentStitch())

    exportGroup.append(jpgBtn, pngBtn, copyBtn)
    bottomRow.append(localPill, exportGroup)

    toolbar.append(topRow, bottomRow)
    this.syncToolbarControls()
  }

  private updateHeaderBadges(precomputedLayout?: StitchLayoutResult): void {
    if (!this.modalEl) return
    const locale = getUiLocale()
    const metaBadge = this.modalEl.querySelector<HTMLElement>('[data-role="workbench-meta-badge"]')
    const warnBadge = this.modalEl.querySelector<HTMLElement>('[data-role="warn-badge"]')
    const undoBtn = this.modalEl.querySelector<HTMLButtonElement>('[data-role="undo-edit-btn"]')
    const layout = precomputedLayout ?? computeStitchLayout(this.frames, this.config)

    if (metaBadge) {
      metaBadge.textContent =
        layout.slices.length > 0
          ? t(
              `${this.frames.length} 张 · ${layout.outputWidth}×${layout.outputHeight}`,
              `${this.frames.length} frames · ${layout.outputWidth}×${layout.outputHeight}`,
              locale
            )
          : t("至少保留一张画面", "Keep at least one frame", locale)
    }
    if (warnBadge) {
      if (layout.wasScaledForLimit) {
        warnBadge.hidden = false
        warnBadge.textContent = t("已自动等比例缩小至安全高度", "Scaled proportionally to fit", locale)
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
   * Incremental in-place redraw of existing slice canvases + sheet gap + pixel rulers.
   * Preserves focus and any open inline subtitle `<textarea>` drafts!
   */
  public refreshSliceCanvasesInPlace(): void {
    if (!this.modalEl) return
    this.cancelScheduledSliceRefresh()
    const layout = computeStitchLayout(this.frames, this.config)
    this.updateHeaderBadges(layout)
    const sheet = this.modalEl.querySelector<HTMLElement>(".bs-wysiwyg-sheet")
    if (sheet) {
      sheet.style.gap = `${layout.gapPx}px`
      sheet.style.background = this.config.gapStyle === "card" ? "#0d0b0e" : "#18151b"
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
        seams.pxLabel.textContent = `${this.computeSliceHeightPx(frame)} px`
      }
      if (canvas) {
        tasks.push(() =>
          renderSingleFrameSliceToCanvas(
            frame,
            this.config,
            canvas,
            680,
            renderCtrl.signal,
            this.bitmapCache
          )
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
        `封面 · ${formatDisplayTime(frame.timestampSec)}`,
        `Cover · ${formatDisplayTime(frame.timestampSec)}`,
        locale
      )
    }
    return `#${index + 1} · ${formatDisplayTime(frame.timestampSec)}`
  }

  private renderWysiwygCanvas(): void {
    if (!this.modalEl) return
    const locale = getUiLocale()
    const stage = this.modalEl.querySelector<HTMLElement>('[data-role="wysiwyg-stage"]')
    if (!stage) return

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
    sheet.style.background = this.config.gapStyle === "card" ? "#0d0b0e" : "#18151b"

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
          renderCtrl.signal,
          this.bitmapCache
        )
      )

      // Top hover bar (avoids bottom subtitle zone!)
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
            t("设为封面", "Set cover", locale),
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
        t("修改字幕", "Edit subtitle", locale),
        t("仅修改播放器外挂字幕，不会擦除画面里原有的文字", "Edits player subtitle overlay only", locale),
        () => this.openInlineSubtitleEditor(sliceEl, frame),
        "accent-text"
      )
      editSubBtn.dataset.role = "slice-edit-sub-btn"
      btnGroup.appendChild(editSubBtn)

      const isLocked = this.isCrossVideoLocked()
      const recaptureBtn = makeBtn(
        t(`重截 ${formatDisplayTime(frame.timestampSec)}`, `Recapture`, locale),
        isLocked
          ? t("回到原视频可重新截图", "Return to original video to recapture", locale)
          : t(
              `回到 ${formatDisplayTime(frame.timestampSec)} 重新截这张`,
              `Jump to ${formatDisplayTime(frame.timestampSec)} and recapture`,
              locale
            ),
        () => void this.recaptureFrame(frame.id),
        "",
        isLocked || this.exportInFlight
      )
      recaptureBtn.dataset.role = "slice-recapture-btn"
      btnGroup.appendChild(recaptureBtn)

      if (!frame.isMain && frame.customCrop) {
        btnGroup.appendChild(
          makeBtn(
            t("重置裁切", "Reset", locale),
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
          t("删除", "Delete", locale),
          t("删除这张", "Delete frame", locale),
          () => this.deleteFrame(frame.id),
          "danger"
        )
      )

      hoverBar.append(tag, btnGroup)
      viewport.appendChild(hoverBar)

      // Red crop seam lines with left real-time pixel ruler & right drag pill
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

        const pxLabel = document.createElement("span")
        pxLabel.className = "bs-seam-px"
        pxLabel.dataset.role = "seam-px-ruler"
        pxLabel.textContent = `${this.computeSliceHeightPx(frame)} px`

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
          seam.addEventListener("click", (e) => {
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

          if (edge === "top") {
            seam.appendChild(pxLabel)
          }
          const grip = document.createElement("span")
          grip.className = "bs-seam-grip"
          grip.dataset.role = edge === "top" ? "seam-top-grip" : "seam-bottom-grip"
          grip.textContent =
            edge === "top"
              ? t("↕ 拖动裁切", "↕ Drag crop", locale)
              : t("↕ 下边界", "↕ Bottom", locale)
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
            stage.classList.add("is-dragging-seam")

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
            const dragRenderCtrl = new AbortController()
            let redrawScheduled = false
            let didMove = false

            this.pushEditUndo()

            try {
              seam.setPointerCapture(pointerId)
            } catch {
              // ignore
            }

            let latestClientY = startY
            const applyLatestDragState = () => {
              const deltaPct = ((latestClientY - startY) / fullImageHeightPx) * 100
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
                pair.pxLabel.textContent = `${this.computeSliceHeightPx(frame)} px`
              }
            }

            const onMove = (moveEvent: PointerEvent) => {
              if (moveEvent.pointerId !== pointerId) return
              didMove = true
              latestClientY = moveEvent.clientY
              applyLatestDragState()
              if (!redrawScheduled) {
                redrawScheduled = true
                window.requestAnimationFrame(() => {
                  redrawScheduled = false
                  if (dragRenderCtrl.signal.aborted) return
                  this.updateHeaderBadges()
                  void renderSingleFrameSliceToCanvas(
                    frame,
                    this.config,
                    sliceCanvas,
                    680,
                    dragRenderCtrl.signal,
                    this.bitmapCache
                  )
                })
              }
            }

            const onCommit = () => {
              this.cleanupActivePointer()
              sliceEl.draggable = true
              if (didMove) {
                applyLatestDragState()
                this.editRevision++
                this.updateHeaderBadges()
                void renderSingleFrameSliceToCanvas(
                  frame,
                  this.config,
                  sliceCanvas,
                  680,
                  undefined,
                  this.bitmapCache
                )
                this.requestMiniPreviewRender()
              }
            }

            const onCancel = () => {
              frame.customCrop = preDragCustomCrop
              this.cleanupActivePointer()
              sliceEl.draggable = true
              this.refreshSliceCanvasesInPlace()
            }

            window.addEventListener("pointermove", onMove)
            window.addEventListener("pointerup", onCommit)
            window.addEventListener("pointercancel", onCancel)

            this.activePointerCleanup = () => {
              stage.classList.remove("is-dragging-seam")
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
        this.sliceSeams.set(frame.id, { top: topSeam, bottom: bottomSeam, pxLabel })
      }

      viewport.addEventListener("dblclick", (e) => {
        e.stopPropagation()
        this.openInlineSubtitleEditor(sliceEl, frame)
      })

      sliceEl.appendChild(viewport)

      // P2-3: Attach red seam handles to sliceEl (overflow: visible) instead of viewport (overflow: hidden)
      // so the pixel ruler (e.g. `112 px`) and drag pill are NEVER sliced in half!
      if (!frame.isMain) {
        const pair = this.sliceSeams.get(frame.id)
        if (pair) {
          sliceEl.append(pair.top, pair.bottom)
        }
      }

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
        delBtn.textContent = t("删除", "Delete", locale)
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

    const head = document.createElement("div")
    head.className = "bs-inline-sub-head"
    const badge = document.createElement("span")
    badge.className = "bs-cc-edit-badge"
    badge.textContent = t("修改字幕", "Edit subtitle", locale)
    const note = document.createElement("span")
    note.className = "bs-sub-note"
    note.textContent = t(
      "仅播放器字幕可改字 · 硬字幕请用红线裁切",
      "Edits player subtitle overlay only · crop burned-in text with red lines",
      locale
    )
    head.append(badge, note)

    const textarea = document.createElement("textarea")
    textarea.rows = 2
    textarea.className = "bs-inline-sub-edit"
    textarea.dataset.frameId = frame.id
    textarea.value = options.draftText !== undefined ? options.draftText : frame.subtitleText
    textarea.placeholder = t("输入播放器外挂字幕（可换行）", "Type player subtitle text (multiline)", locale)

    const btnRow = document.createElement("div")
    btnRow.style.display = "flex"
    btnRow.style.justifyContent = "flex-end"
    btnRow.style.gap = "6px"
    btnRow.style.marginTop = "6px"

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
      frame.userDisabledSubtitle = frame.subtitleText.length === 0
      this.editRevision++
      editorBar.remove()
      restoreFocusInsideModal()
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
    cancelBtn.className = "bs-btn"
    cancelBtn.textContent = t("取消", "Cancel", locale)
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      cancel()
    })

    const saveBtn = document.createElement("button")
    saveBtn.type = "button"
    saveBtn.className = "bs-btn primary"
    saveBtn.textContent = t("保存字幕", "Save", locale)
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
    editorBar.append(head, textarea, btnRow)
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
    this.bitmapCache.evict(removed.id)
    this.lastEditUndo = null
    this.editRevision++

    if (removed.isMain && !this.frames.some((f) => f.isMain)) {
      this.frames[0].isMain = true
    }
    this.refreshCapsuleOrBadge()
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
            this.refreshCapsuleOrBadge()
            this.requestMiniPreviewRender(true)
            if (this.modalOpen) this.renderWysiwygCanvas()
          }
        }
      ]
    })

    window.setTimeout(() => {
      revokeIfUnused()
    }, 10_000)
  }

  private async recaptureFrame(frameId: string): Promise<void> {
    const locale = getUiLocale()
    if (this.exportInFlight) {
      this.deps.showToast(
        t("正在导出长图，请稍候再重截", "Export in progress; please wait before recapturing.", locale),
        "info"
      )
      return
    }
    if (this.isExternalPreviewActive()) {
      this.deps.showToast(
        t("切片预览正在使用画面，请先退出预览再重截", "Clip preview is active; exit preview before recapturing.", locale),
        "info"
      )
      return
    }
    if (this.retroInFlight) {
      this.deps.showToast(
        t("正在补截画面，请稍候再重截", "Back-capture in progress; please wait before recapturing.", locale),
        "info"
      )
      return
    }
    if (this.isCrossVideoLocked()) {
      this.deps.showToast(
        t("回到原视频可重新截图", "Return to the original video to recapture this frame.", locale),
        "info"
      )
      return
    }
    const frame = this.frames.find((f) => f.id === frameId)
    const video = this.deps.getVideo()
    if (!frame || !video) return

    this.cancelActiveRecaptureTx("superseded", false)
    const tx: NonNullable<StitchWorkbenchController["activeRecaptureTx"]> = {
      invalidationReason: "none",
      startedAtExportGen: this.exportGeneration,
      abortCtrl: new AbortController(),
      restoreAbortCtrl: new AbortController()
    }
    this.activeRecaptureTx = tx

    const gen = this.queueGeneration
    const expectedVideoKey = this.sourceVideoKey
    const preSrc = video.currentSrc || video.src || ""
    const rawPrevTime = video.currentTime
    const clampedPrevTime = Math.max(
      0,
      Math.min(
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : rawPrevTime,
        rawPrevTime
      )
    )
    tx.originTimeSec = clampedPrevTime
    const rawTarget = Math.max(0, frame.timestampSec)
    let ownSeekIssued = false
    let forwardSeekAttempt: StitchInternalMediaAttempt | null = null
    let newUrl: string | null = null
    let snap: CapturedFrameBlobSnapshot | null = null
    let bitmapCommitted = false

    const isTxStillCommitValid = (): boolean => {
      if (
        tx.invalidationReason !== "none" ||
        tx.startedAtExportGen !== this.exportGeneration ||
        this.activeRecaptureTx !== tx ||
        this.destroyed ||
        this.exportInFlight ||
        this.retroInFlight ||
        gen !== this.queueGeneration
      ) {
        return false
      }
      const curVideo = this.deps.getVideo()
      if (curVideo !== video) return false
      const curSrc = curVideo.currentSrc || curVideo.src || ""
      if (preSrc ? curSrc !== preSrc : Boolean(curSrc)) return false
      if (getVideoMetadata().videoKey !== expectedVideoKey) return false
      if (!this.frames.includes(frame)) return false
      return true
    }

    const preemptByUser = () => {
      if (this.activeRecaptureTx === tx) {
        this.cancelActiveRecaptureTx("manual-seek")
      } else if (tx.invalidationReason === "none" || tx.invalidationReason === "export") {
        tx.invalidationReason = "manual-seek"
        tx.abortCtrl.abort()
        tx.restoreAbortCtrl.abort()
      }
    }

    const onSeeking = (ev: Event) => {
      if (this.isInternalVideoEvent(ev, video)) {
        return
      }
      preemptByUser()
    }
    const onPlay = (ev: Event) => {
      if (this.isInternalVideoEvent(ev, video)) {
        return
      }
      preemptByUser()
    }
    const onPause = (ev: Event) => {
      // HTMLMediaElement dispatches `pause` asynchronously in a queued task after `video.pause()`.
      if (this.isInternalVideoEvent(ev, video)) {
        return
      }
      preemptByUser()
    }
    const onSourceInvalidated = () => {
      if (this.activeRecaptureTx === tx) {
        this.cancelActiveRecaptureTx("source-change")
      } else if (tx.invalidationReason === "none" || tx.invalidationReason === "export") {
        tx.invalidationReason = "source-change"
        tx.abortCtrl.abort()
        tx.restoreAbortCtrl.abort()
      }
    }
    video.addEventListener("seeking", onSeeking)
    video.addEventListener("play", onPlay)
    video.addEventListener("pause", onPause)
    video.addEventListener("emptied", onSourceInvalidated)
    video.addEventListener("loadedmetadata", onSourceInvalidated)

    try {
      await seekVideoAndWait(video, rawTarget, tx.abortCtrl.signal, (clampedTarget) => {
        ownSeekIssued = true
        forwardSeekAttempt = this.registerInternalMediaAttempt("seek", video, clampedTarget)
      })
      if (!isTxStillCommitValid()) {
        return
      }
      snap = captureVideoFrameSnapshot(video, "png", 92, {
        overlaySubtitle: false,
        retainBitmap: true
      })
      const blob = await snap.blobPromise

      if (!isTxStillCommitValid()) {
        return
      }

      const retainedBmp = await snap.takeBitmap()
      bitmapCommitted = true
      if (!isTxStillCommitValid()) {
        retainedBmp?.close()
        return
      }

      this.bitmapCache.evict(frame.id)
      newUrl = URL.createObjectURL(blob)
      URL.revokeObjectURL(frame.objectUrl)
      frame.blob = blob
      frame.objectUrl = newUrl
      newUrl = null
      frame.width = snap.width
      frame.height = snap.height
      frame.timestampSec = snap.currentTimeSec
      const recapSubRoot = resolvePlayerSubtitleRoot(video)
      const effectiveRecapSub =
        this.getExplicitPlayerCcControlState(recapSubRoot, video) === "off"
          ? ""
          : snap.detectedSubtitle
      if (!frame.subtitleText && effectiveRecapSub) {
        frame.subtitleText = effectiveRecapSub
        frame.subtitleEnabled = true
      }

      if (retainedBmp) {
        this.bitmapCache.put(frame.id, retainedBmp, frame.width, frame.height, frame.blob)
      }

      this.editRevision++

      if (this.modalOpen) {
        this.refreshSliceCanvasesInPlace()
      }
      this.requestMiniPreviewRender(true)
      this.deps.showToast(
        t("已重新截取这一张", "Recaptured this frame", locale),
        "success"
      )
    } catch (err) {
      if (forwardSeekAttempt && !(forwardSeekAttempt as StitchInternalMediaAttempt).consumed) {
        ;(forwardSeekAttempt as StitchInternalMediaAttempt).cleanup()
      }
      if (newUrl) URL.revokeObjectURL(newUrl)
      if (tx.invalidationReason === "none" && !this.destroyed) {
        const f = toFriendlyImageError(err, "capture", locale)
        this.deps.showToast(f.summary, "error", { detail: f.detail })
      }
    } finally {
      if (!bitmapCommitted && snap) {
        snap.disposeBitmap()
      }
      let restoreCompleted = false
      try {
        // R3-P2-4, R4-P2-3, R5-P2-2 & P1-R2-1: Restore `clampedPrevTime` in unified `finally` on normal completion
        // OR when preempted by export (`invalidationReason === "export"`), while keeping internal seek ownership
        // registered so co-listening ClipBar never mistakes restore seek for user seek and user preemption during
        // restore is still detected immediately.
        const shouldRestorePrevTime =
          tx.invalidationReason === "none" || tx.invalidationReason === "export"
        const curVideo = this.deps.getVideo()
        const curSrc = curVideo ? curVideo.currentSrc || curVideo.src || "" : ""
        const sameSrc = preSrc ? curSrc === preSrc : !curSrc
        const canStillRestore =
          shouldRestorePrevTime &&
          !this.destroyed &&
          !this.retroInFlight &&
          !this.isExternalPreviewActive() &&
          curVideo === video &&
          sameSrc &&
          getVideoMetadata().videoKey === expectedVideoKey
        if (!ownSeekIssued) {
          restoreCompleted = canStillRestore
        } else if (canStillRestore) {
          if (Math.abs(video.currentTime - clampedPrevTime) <= 0.05) {
            restoreCompleted = true
          } else {
            let restoreSeekAttempt: StitchInternalMediaAttempt | null = null
            try {
              await seekVideoAndWait(
                video,
                clampedPrevTime,
                tx.restoreAbortCtrl.signal,
                (clamped) => {
                  restoreSeekAttempt = this.registerInternalMediaAttempt("seek", video, clamped)
                }
              )
              if (tx.invalidationReason === "none" || tx.invalidationReason === "export") {
                restoreCompleted = true
              }
            } catch {
              if (
                restoreSeekAttempt &&
                !(restoreSeekAttempt as StitchInternalMediaAttempt).consumed
              ) {
                ;(restoreSeekAttempt as StitchInternalMediaAttempt).cleanup()
              }
            }
          }
        }
      } finally {
        video.removeEventListener("seeking", onSeeking)
        video.removeEventListener("play", onPlay)
        video.removeEventListener("pause", onPause)
        video.removeEventListener("emptied", onSourceInvalidated)
        video.removeEventListener("loadedmetadata", onSourceInvalidated)
        if (this.activeRecaptureTx === tx) {
          this.activeRecaptureTx = null
          const curVideo = this.deps.getVideo()
          const curSrc = curVideo ? curVideo.currentSrc || curVideo.src || "" : ""
          const sameSrc = preSrc ? curSrc === preSrc : !curSrc
          const outcome: VideoTxIdleOutcome =
            tx.invalidationReason === "manual-seek"
              ? "preempted-by-user"
              : tx.invalidationReason === "source-change" ||
                  this.destroyed ||
                  curVideo !== video ||
                  !sameSrc ||
                  getVideoMetadata().videoKey !== expectedVideoKey
                ? "source-changed"
                : restoreCompleted &&
                    (tx.invalidationReason === "none" || tx.invalidationReason === "export")
                  ? "completed-restored"
                  : "cancelled"
          this.notifyVideoTxIdleWaiters(outcome)
        }
      }
    }
  }
}
