import {
  buildClipFilename,
  downloadBlob,
  formatClipInputTime,
  formatDisplayTime,
  parseDisplayTime
} from "../../core/exporter"
import { getVideoMetadata } from "../../core/frame-capturer"
import {
  evaluateClipCompliance,
  MAX_CLIP_DURATION_SEC,
  validateClipRange,
  type ComplianceCheckResult
} from "../../core/clipper/compliance"
import {
  cancelPendingClipPermissions,
  checkClipPermissions,
  clipDashStreamToMp4,
  isGrantExpiredError,
  requestClipPermissions,
  requestVerifiedPublicMedia,
  type PublicMediaGrantResponse,
  type VerifiedPublicMediaGrantResponse
} from "../../core/clipper/dash-clipper"
import {
  pickSupportedRecorderMime,
  recordVideoClip
} from "../../core/clipper/recorder-clipper"
import {
  formatDashQualityLabel,
  groupBestDashVideoQualities,
  selectBestDashStreams
} from "../../core/clipper/sidx-parser"
import {
  formatFirstQuickSavePermissionHint,
  formatPublicQualityCapBannerText,
  formatPublicQualityCapControlHint,
  formatPublicQualityCapSwitchLabel,
  formatPublicQualityStaticHint,
  resolvePublicQualityCap
} from "../../core/clipper/public-quality-cap"
import type { ClipProgress, DashStreamInfo } from "../../core/clipper/types"
import {
  formatComplianceReason,
  formatRangeReason,
  formatRecordProgress,
  getUiLocale,
  t,
  toFriendlyClipError
} from "../../shared/i18n"
import { createIconElement } from "../../shared/icons"
import { clampNumber, type ClipDockPreference } from "../../shared/settings"
import type { ToastOptions } from "../../content/player/player-controller"
import {
  schedulePostYieldMediaAttemptEviction,
  type VideoTxIdleOutcome
} from "../stitch-drawer/stitch-controller"

export interface MediaIdentitySnapshot {
  videoEl: HTMLVideoElement | null
  videoSrc?: string
  href: string
  videoKey: string
  bvid: string
  routeGeneration: number
}

export interface ClipBarDockLayoutInfo {
  open: boolean
  dockEdge: "top" | "bottom" | "external"
  topPx: number
  bottomPx: number
}

export interface ClipControllerDeps {
  getVideo: () => HTMLVideoElement | null
  getMediaSnapshot: () => MediaIdentitySnapshot
  getOverlayRoot: () => ShadowRoot
  isDrmDetected: () => boolean
  showToast: (
    message: string,
    variant?: "success" | "info" | "error",
    options?: ToastOptions
  ) => void
  onOpenStateChange?: (isOpen: boolean) => void
  onDockLayoutChange?: (info: ClipBarDockLayoutInfo) => void
  onDockPreferenceChange?: (pref: ClipDockPreference) => void
  onVideoPreviewActiveChange?: (active: boolean) => void
  getTransientSeekOriginTime?: () => number | null
  isExternalCaptureBusy?: () => boolean
  isExternalCaptureInternalEvent?: (event: Event, video: HTMLVideoElement) => boolean
  waitForExternalCaptureIdle?: () => Promise<VideoTxIdleOutcome | void>
  /** Injectable hooks for deterministic unit tests */
  verifyPublicMedia?: (
    targetWidth: number,
    targetHeight: number
  ) => Promise<PublicMediaGrantResponse>
  checkPermissions?: typeof checkClipPermissions
  requestPermissions?: typeof requestClipPermissions
  clipDash?: typeof clipDashStreamToMp4
  recordWebm?: typeof recordVideoClip
  downloadClip?: (blob: Blob, filename: string) => void
}

/**
 * Computes the default YouTube/Twitch-Clips style "just watched" selection window:
 * - Freezes `nowSec` and selects `[max(0, now - windowSec), now]` when `now >= 0.5s`
 * - Falls back to `[0, min(windowSec, duration)]` at the very beginning of the video.
 */
export function computeDefaultClipWindow(
  nowSec: number,
  durationSec: number,
  windowSec = 15
): { startSec: number; endSec: number } {
  const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0
  const safeNow = Number.isFinite(nowSec) && nowSec > 0 ? nowSec : 0
  const clampedNow = safeDur > 0 ? Math.min(safeDur, safeNow) : safeNow
  const span = Math.min(windowSec, MAX_CLIP_DURATION_SEC)

  if (clampedNow >= 0.5) {
    const endSec = Math.round(clampedNow * 10) / 10
    const startSec = Math.max(0, Math.round((endSec - span) * 10) / 10)
    return { startSec, endSec }
  }

  const endSec =
    safeDur > 0 ? Math.min(safeDur, Math.max(0.5, span)) : span
  return { startSec: 0, endSec: Math.round(endSec * 10) / 10 }
}

/**
 * Clamps a whole-window shift `[startSec + delta, endSec + delta]` inside `[0, maxDurationSec]`
 * while preserving the exact selected duration.
 */
export function clampMovedClipWindow(
  startSec: number,
  endSec: number,
  deltaSec: number,
  maxDurationSec: number
): { startSec: number; endSec: number } {
  const span = Math.max(0.5, Math.min(MAX_CLIP_DURATION_SEC, endSec - startSec))
  const maxStart = Math.max(0, maxDurationSec - span)
  const nextStart = clampNumber(startSec + deltaSec, 0, maxStart)
  const nextEnd = Math.min(maxDurationSec, nextStart + span)
  return {
    startSec: Math.round(nextStart * 10) / 10,
    endSec: Math.round(nextEnd * 10) / 10
  }
}

function isSameMediaSnapshot(
  a: MediaIdentitySnapshot,
  b: MediaIdentitySnapshot
): boolean {
  if (!a.videoEl || a.videoEl !== b.videoEl) return false
  if ((a.videoSrc ?? "") !== (b.videoSrc ?? "")) return false
  if (a.videoKey !== b.videoKey) return false
  if (a.routeGeneration !== b.routeGeneration) return false
  if (a.bvid.toLowerCase() !== b.bvid.toLowerCase()) return false
  return true
}

interface PreviewRestoreState {
  video: HTMLVideoElement
  snapshot: MediaIdentitySnapshot
  previewGen: number
  currentTime: number
  paused: boolean
  muted: boolean
  playbackRate: number
}

interface ClipMediaActionAttempt {
  readonly attemptId: number
  readonly kind: "seek" | "play" | "pause"
  readonly video: HTMLVideoElement
  readonly targetTime?: number
  effectiveTargetTime?: number
  invalidated: boolean
  consumed: boolean
  cleanup: () => void
}

interface ClipBarRefs {
  titleTextEl: HTMLSpanElement
  limitPillEl: HTMLSpanElement
  streamBadge: HTMLSpanElement
  streamDot: HTMLSpanElement
  streamText: HTMLSpanElement
  qualitySelectEl: HTMLSelectElement
  qualityCapLabelEl: HTMLButtonElement
  qualityCapLabelTextEl: HTMLSpanElement
  qualityCapStaticEl: HTMLSpanElement
  qualityCapNoteEl: HTMLSpanElement
  qualityCapTextEl: HTMLSpanElement
  qualityCapSwitchBtn: HTMLButtonElement
  preset15Btn: HTMLButtonElement
  preset30Btn: HTMLButtonElement
  presetFromNowBtn: HTMLButtonElement
  trackEl: HTMLDivElement
  selectionEl: HTMLDivElement
  playheadEl: HTMLDivElement
  moveGrip: HTMLButtonElement
  startThumb: HTMLButtonElement
  endThumb: HTMLButtonElement
  filmTicksEl: HTMLDivElement
  startGroupEl: HTMLDivElement
  endGroupEl: HTMLDivElement
  startInput: HTMLInputElement
  endInput: HTMLInputElement
  startErrEl: HTMLSpanElement
  endErrEl: HTMLSpanElement
  startMinusBtn: HTMLButtonElement
  startPlusBtn: HTMLButtonElement
  startNowBtn: HTMLButtonElement
  endMinusBtn: HTMLButtonElement
  endPlusBtn: HTMLButtonElement
  endNowBtn: HTMLButtonElement
  previewBtn: HTMLButtonElement
  loopBtn: HTMLButtonElement
  loopTextEl: HTMLSpanElement
  statusTextEl: HTMLSpanElement
  retryVerifyBtn: HTMLButtonElement
  toggleEngineBtn: HTMLButtonElement
  dockToggleBtn: HTMLButtonElement
  closeBtn: HTMLButtonElement
  microSummaryEl: HTMLSpanElement
  microExpandBtn: HTMLButtonElement
  framePreviewPillEl: HTMLSpanElement
  framePreviewTextEl: HTMLSpanElement
  framePreviewRestoreBtn: HTMLButtonElement
  preNoticeEl: HTMLSpanElement
  permHintEl: HTMLSpanElement
  permHintTextEl: HTMLSpanElement
  exportBtn: HTMLButtonElement
  cancelBtn: HTMLButtonElement
  progressWrap: HTMLDivElement
  progressPct: HTMLSpanElement
  progressFill: HTMLDivElement
  progressText: HTMLSpanElement
  noticeWrap: HTMLDivElement
  noticeText: HTMLSpanElement
  noticeActionBtn: HTMLButtonElement
  detailsWrap: HTMLDetailsElement
  detailsSummaryEl: HTMLElement
  detailsPre: HTMLPreElement
}

type ClipDraftErrorKind = "invalid-time"

type ClipVerificationErrorSource =
  | { kind: "video-not-ready" }
  | { kind: "friendly"; err: unknown; reasonCode?: string }

type ClipNoticeSource =
  | { kind: "perm-denied-can-record" }
  | { kind: "perm-denied-no-record" }
  | { kind: "perm-revoked" }
  | { kind: "friendly"; err: unknown }

export class ClipBarController {
  private open = false
  private destroyed = false
  private anchorNowSec = 0
  private startSec = 0
  private endSec = 15
  private activePreset: "last15" | "last30" | "fromNow" | null = "last15"
  private complianceBlockedBanner: HTMLDivElement | null = null
  private startDraftError: ClipDraftErrorKind | null = null
  private endDraftError: ClipDraftErrorKind | null = null
  private startInputDirty = false
  private endInputDirty = false
  private busy = false
  private verifyingMedia = false
  private verifyGeneration = 0
  private verifiedMedia: {
    snapshot: MediaIdentitySnapshot
    grant: VerifiedPublicMediaGrantResponse
  } | null = null
  private verificationErrorSource: ClipVerificationErrorSource | null = null
  private verificationError: string | null = null
  private verificationDetail: string | null = null
  private hasQuickSavePerm: boolean | null = null

  private jobGeneration = 0
  private activeJobController: AbortController | null = null
  private activePermissionWaiterId: string | null = null
  private barEl: HTMLDivElement | null = null
  private refs: ClipBarRefs | null = null
  private progress: (ClipProgress & { indeterminate?: boolean }) | null = null
  private noticeSource: ClipNoticeSource | null = null
  private noticeMessage: string | null = null
  private noticeDetail: string | null = null
  private preferredEngine: "dash" | "recorder" = "dash"
  private selectedVideoStreamId: number | null = null
  private lastQualitySignature = ""

  // Preview playback, live frame-scrub preview & playhead state
  private previewing = false
  private loopPreview = false
  private framePreviewPoint: "start" | "end" | null = null
  private pendingFrameSeekSec: number | null = null
  private frameSeekThrottleTimer: number | null = null
  private lastFrameSeekIssuedAtMs = -Infinity
  private nextMediaAttemptId = 1
  private mediaActionAttempts: ClipMediaActionAttempt[] = []
  private userActionEpoch = 0
  private restoreSeekInFlight = false
  private restoreSeekCleanup: (() => void) | null = null
  private restoreSeekWaiters: Array<() => void> = []
  private dragSessionToken = 0
  private activeDragSession: {
    token: number
    pointerId: number
    video: HTMLVideoElement
    snapshot: MediaIdentitySnapshot
  } | null = null
  private activeDragCleanup: (() => void) | null = null
  private deferredPreviewToken = 0
  private deferredPreviewRequest:
    | {
        kind: "frame"
        token: number
        userActionEpoch: number
        which: "start" | "end"
        targetSec: number
        immediate: boolean
        video: HTMLVideoElement
        snapshot: MediaIdentitySnapshot
      }
    | {
        kind: "range"
        token: number
        userActionEpoch: number
        video: HTMLVideoElement
        snapshot: MediaIdentitySnapshot
      }
    | null = null
  private videoControlActive = false
  private previewGeneration = 0
  private previewRestore: PreviewRestoreState | null = null
  private previewTimer: number | null = null
  private playheadBoundVideo: HTMLVideoElement | null = null
  private readonly onPlayheadTimeUpdateBound = () => this.syncPlayheadPosition()
  private readonly onVideoSeekingBound = (ev: Event) => this.handleVideoSeekingEvent(ev)
  private readonly onVideoSeekedBound = () => this.handleVideoSeekedEvent()
  private readonly onVideoPlayBound = (ev: Event) => this.handleVideoPlayEvent(ev)
  private readonly onVideoPauseBound = (ev: Event) => this.handleVideoPauseEvent(ev)
  private readonly onVideoEmptiedBound = () => this.handleBoundVideoEmptied()
  private readonly onWindowPageHideBound = () => this.onPageHide()
  private readonly onDocumentNativePointerDownBound = (ev: Event) =>
    this.handleDocumentNativePointerDown(ev)
  private readonly onDocumentNativeKeydownBound = (ev: KeyboardEvent) =>
    this.handleDocumentNativeKeydown(ev)
  private layoutResizeObserver: ResizeObserver | null = null
  private subtitleMutationObserver: MutationObserver | null = null
  private dockLayoutRafId: number | null = null
  private dockLayoutFallbackTimer: number | null = null
  public dockPreference: ClipDockPreference = "external"
  private fullscreenInnerDock: "auto" | "top" | "bottom" = "auto"
  private currentDockEdge: "external" | "top" | "bottom" = "external"
  private triedManualBottomDuringDodge = false
  private externalSpacerEl: HTMLDivElement | null = null
  private pendingInitialExternalScroll = false
  private microExpanded = false
  private readonly onViewportLayoutBound = () => this.scheduleDockLayoutUpdate()

  constructor(private readonly deps: ClipControllerDeps) {}

  public isOpen(): boolean {
    return this.open || Boolean(this.complianceBlockedBanner && this.complianceBlockedBanner.isConnected)
  }

  public isBusy(): boolean {
    return this.busy
  }

  public getRange(): { startSec: number; endSec: number } {
    return { startSec: this.startSec, endSec: this.endSec }
  }

  public getCurrentDockEdge(): "external" | "top" | "bottom" {
    return this.currentDockEdge
  }

  public getFramePreviewPoint(): "start" | "end" | null {
    return this.framePreviewPoint
  }

  public isControllingVideo(): boolean {
    return this.videoControlActive
  }

  public applyPersistedDockPreference(pref: ClipDockPreference): void {
    if (pref !== "external" && pref !== "bottom" && pref !== "top") return
    if (this.dockPreference === pref) return
    this.dockPreference = pref
    if (this.open && this.barEl) {
      this.updateBarDockingLayout()
      this.syncDockToggleLabel()
    }
  }

  public getVerifiedGrant(): VerifiedPublicMediaGrantResponse | null {
    if (!this.verifiedMedia) return null
    const cur = this.deps.getMediaSnapshot()
    return isSameMediaSnapshot(this.verifiedMedia.snapshot, cur)
      ? this.verifiedMedia.grant
      : null
  }

  public getPreferredEngine(): "dash" | "recorder" {
    return this.preferredEngine
  }

  public getAvailableQualities(): DashStreamInfo[] {
    const grant = this.getVerifiedGrant()
    if (!grant || !grant.hasDash || !grant.playInfo?.dash) return []
    return groupBestDashVideoQualities(grant.playInfo.dash.video)
  }

  public getSelectedQualityId(): number | null {
    const qualities = this.getAvailableQualities()
    if (qualities.length === 0) return null
    if (
      this.selectedVideoStreamId !== null &&
      qualities.some((q) => q.id === this.selectedVideoStreamId)
    ) {
      return this.selectedVideoStreamId
    }
    return qualities[0].id
  }

  public setSelectedQualityId(streamId: number): boolean {
    if (this.busy) return false
    const qualities = this.getAvailableQualities()
    const match = qualities.find((q) => q.id === streamId)
    if (!match) return false
    this.selectedVideoStreamId = match.id
    this.setNoticeSource(null)
    this.syncDom()
    return true
  }

  private formatDraftError(kind: ClipDraftErrorKind | null, locale: "zh" | "en"): string {
    if (kind === "invalid-time") {
      return t("请填写视频以内的时间，如 01:25", "Enter valid time, e.g. 01:25", locale)
    }
    return ""
  }

  private setVerificationErrorSource(
    source: ClipVerificationErrorSource | null,
    locale: "zh" | "en" = getUiLocale()
  ): void {
    this.verificationErrorSource = source
    if (!source) {
      this.verificationError = null
      this.verificationDetail = null
      return
    }
    if (source.kind === "video-not-ready") {
      this.verificationError = t(
        "还没找到可保存的视频画面，请等视频开始播放",
        "Video player not ready yet.",
        locale
      )
      this.verificationDetail = null
      return
    }
    const friendly = toFriendlyClipError(source.err, locale, source.reasonCode)
    this.verificationError = friendly.summary
    this.verificationDetail = friendly.detail ?? null
  }

  private setNoticeSource(
    source: ClipNoticeSource | null,
    locale: "zh" | "en" = getUiLocale()
  ): void {
    this.noticeSource = source
    if (!source) {
      this.noticeMessage = null
      this.noticeDetail = null
      return
    }
    if (source.kind === "perm-denied-can-record") {
      this.noticeMessage = t(
        "没有授权，无法快速保存。你仍可截图或拼长图；也可点主按钮边播边录。",
        "Permission not granted for Quick Save. Screenshots & Stitch still work, or click Save to record while playing.",
        locale
      )
      this.noticeDetail = null
      return
    }
    if (source.kind === "perm-denied-no-record") {
      this.noticeMessage = t(
        "还没允许快速保存。你仍可随时截图或拼长图。",
        "Quick Save permission not granted. You can still take screenshots or stitch subtitles.",
        locale
      )
      this.noticeDetail = null
      return
    }
    if (source.kind === "perm-revoked") {
      this.noticeMessage = t(
        "还没允许快速保存，请重试或改用边播边录。",
        "Quick Save permission was revoked. Retry or record while playing.",
        locale
      )
      this.noticeDetail = null
      return
    }
    const friendly = toFriendlyClipError(source.err, locale)
    this.noticeMessage = friendly.summary
    this.noticeDetail = friendly.detail ?? null
  }

  private retranslateCachedMessages(locale: "zh" | "en"): void {
    if (this.verificationErrorSource) {
      this.setVerificationErrorSource(this.verificationErrorSource, locale)
    }
    if (this.noticeSource) {
      this.setNoticeSource(this.noticeSource, locale)
    }
  }

  public refreshLocale(): void {
    const locale = getUiLocale()
    if (this.complianceBlockedBanner && this.complianceBlockedBanner.isConnected) {
      const compliance = this.getComplianceStatus()
      if (!compliance.allowed) {
        this.showComplianceBlockedBanner(compliance, locale)
      }
    }
    if (!this.open || !this.barEl || !this.refs) return
    const r = this.refs
    this.barEl.setAttribute("aria-label", t("保存一段视频", "Save video clip", locale))
    r.titleTextEl.textContent = t("保存公开视频片段", "Save public clip", locale)
    r.limitPillEl.textContent = t("最长 5 分钟 · MP4", "Max 5 min · MP4", locale)
    r.qualitySelectEl.setAttribute("aria-label", t("选择保存清晰度", "Select clip quality", locale))
    r.qualitySelectEl.title = t("切换公开快速保存清晰度", "Switch public Quick Save quality", locale)
    r.closeBtn.title = t("关闭", "Close", locale)
    r.closeBtn.setAttribute("aria-label", t("关闭", "Close", locale))
    r.selectionEl.title = t("拖动可整体平移选区", "Drag to shift selected range", locale)
    r.moveGrip.title = t("拖动整体平移选区（方向键可微调）", "Drag to move range (or use arrow keys)", locale)
    r.moveGrip.setAttribute("aria-label", t("整体平移选区把手", "Move clip range handle", locale))
    r.startThumb.setAttribute("aria-label", t("起点 A 把手", "Start A handle", locale))
    r.endThumb.setAttribute("aria-label", t("终点 B 把手", "End B handle", locale))
    r.preset15Btn.textContent = t("刚看完 15 秒", "Last 15s", locale)
    r.preset30Btn.textContent = t("刚看完 30 秒", "Last 30s", locale)
    r.presetFromNowBtn.textContent = t("从此开始", "From here", locale)
    r.startNowBtn.textContent = t("当前", "Now", locale)
    r.startNowBtn.title = t("设为当前播放位置", "Set to current playhead", locale)
    r.endNowBtn.textContent = t("当前", "Now", locale)
    r.endNowBtn.title = t("设为当前播放位置", "Set to current playhead", locale)
    r.loopTextEl.textContent = t("循环", "Loop", locale)
    r.cancelBtn.textContent = t("取消", "Cancel", locale)
    r.retryVerifyBtn.textContent = t("重试", "Retry", locale)
    r.detailsSummaryEl.textContent = t("查看详情", "View details", locale)
    this.retranslateCachedMessages(locale)
    this.syncDockToggleLabel()
    this.syncDom()
  }

  public getComplianceStatus(): ComplianceCheckResult {
    const video = this.deps.getVideo()
    return evaluateClipCompliance({
      url: window.location.href,
      hasMediaKeys: Boolean(
        video && (video as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys
      ),
      isDrmFlag: this.deps.isDrmDetected(),
      hasPlayableVideo: Boolean(video && video.readyState >= 1)
    })
  }

  public toggle(): void {
    if (this.destroyed) return
    if (this.isOpen()) {
      this.close()
      return
    }
    this.show()
  }

  public show(): void {
    if (this.destroyed) return
    this.cleanupActiveDragSession()
    this.cancelDeferredPreview()
    const locale = getUiLocale()
    const compliance = this.getComplianceStatus()
    if (!compliance.allowed) {
      this.showComplianceBlockedBanner(compliance, locale)
      return
    }

    this.removeComplianceBlockedBanner()

    const video = this.deps.getVideo()
    const duration =
      video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
    const transientOrigin = this.deps.getTransientSeekOriginTime?.()
    const now =
      typeof transientOrigin === "number" && Number.isFinite(transientOrigin)
        ? transientOrigin
        : video && Number.isFinite(video.currentTime)
          ? video.currentTime
          : 0

    // Freeze current playback time and default to "just watched 15s" ([max(0, now - 15), now])!
    this.anchorNowSec = now
    const win = computeDefaultClipWindow(now, duration, 15)
    this.startSec = win.startSec
    this.endSec = win.endSec
    this.activePreset = "last15"
    this.startDraftError = null
    this.endDraftError = null
    this.startInputDirty = false
    this.endInputDirty = false

    this.setNoticeSource(null)
    this.progress = null
    this.setVerificationErrorSource(null)
    this.fullscreenInnerDock = "auto"
    this.microExpanded = false
    this.pendingInitialExternalScroll = this.dockPreference === "external"
    this.open = true
    this.attachPlayheadVideoListener(video)
    this.deps.onOpenStateChange?.(true)
    this.ensureBarMounted()
    this.attachLayoutObservers()
    this.syncDom(true)
    this.updateBarDockingLayout()
    void this.verifyCurrentMediaNow()
    void this.refreshQuickSavePermissionHint()
  }

  private removeComplianceBlockedBanner(notifyStateChange = true): void {
    if (this.complianceBlockedBanner) {
      this.complianceBlockedBanner.remove()
      this.complianceBlockedBanner = null
      if (!this.open) {
        this.detachLayoutObservers()
        if (notifyStateChange) {
          this.deps.onOpenStateChange?.(false)
        }
      }
    }
  }

  private updateComplianceBannerLayout(): void {
    const bar = this.complianceBlockedBanner
    if (!bar || !bar.isConnected || typeof bar.getBoundingClientRect !== "function") return
    const container = this.resolvePlayerContainerElement()
    if (!container || typeof container.getBoundingClientRect !== "function") return
    const cRect = container.getBoundingClientRect()
    if (cRect.width <= 0 || cRect.height <= 0) return

    const rawInnerW =
      typeof window !== "undefined" && typeof window.innerWidth === "number" && window.innerWidth > 0
        ? window.innerWidth
        : 0
    const rawDocClientW =
      typeof document !== "undefined" &&
      document.documentElement &&
      typeof document.documentElement.clientWidth === "number" &&
      document.documentElement.clientWidth > 0
        ? document.documentElement.clientWidth
        : 0
    const vw =
      rawInnerW > 0 && rawDocClientW > 0
        ? Math.min(rawInnerW, rawDocClientW)
        : rawDocClientW || rawInnerW
    const visLeft = vw > 0 ? Math.max(0, cRect.left) : cRect.left
    const visRight = vw > 0 ? Math.min(vw, cRect.right) : cRect.right
    const visWidth = vw > 0 ? Math.max(168, Math.floor(visRight - visLeft)) : cRect.width
    const effectiveAvailWidth = Math.min(cRect.width, visWidth)
    const isClipped = vw > 0 && (cRect.right > vw + 0.5 || cRect.left < -0.5)

    bar.classList.toggle("bs-clip-compact", effectiveAvailWidth < 560 || cRect.height < 420)
    bar.classList.toggle("bs-clip-ultra-narrow", effectiveAvailWidth < 430)

    if (!isClipped) {
      bar.style.width = ""
      bar.style.left = ""
      bar.style.right = ""
      bar.style.transform = ""
      return
    }
    const sideMarginPx = 8
    const clampedW = Math.max(
      168,
      Math.min(
        740,
        Math.floor(cRect.width - sideMarginPx * 2),
        Math.floor(visWidth - sideMarginPx * 2)
      )
    )
    const relVisLeft = Math.max(0, -cRect.left)
    const centeredLeft =
      relVisLeft + Math.max(sideMarginPx, Math.floor((visWidth - clampedW) / 2))
    const maxAllowedLeft = Math.max(0, Math.floor(cRect.width - clampedW - sideMarginPx))
    bar.style.width = `${clampedW}px`
    bar.style.left = `${Math.min(centeredLeft, maxAllowedLeft)}px`
    bar.style.right = "auto"
    bar.style.transform = "none"
  }

  private showComplianceBlockedBanner(
    compliance: ComplianceCheckResult,
    locale: "zh" | "en"
  ): void {
    this.removeComplianceBlockedBanner(false)
    const root = this.deps.getOverlayRoot()
    const bar = document.createElement("div")
    bar.className = "bs-clip-bar bs-clip-compliance-card"
    bar.dataset.role = "clip-compliance-banner"
    bar.setAttribute("role", "status")
    bar.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        this.removeComplianceBlockedBanner()
      }
    })

    const head = document.createElement("div")
    head.className = "bs-clip-head"
    const title = document.createElement("span")
    title.className = "bs-clip-title"
    title.append(
      createIconElement("lock", 15),
      document.createTextNode(t("保存视频片段", "Save video clip", locale))
    )
    const pill = document.createElement("span")
    pill.className = "bs-amber-pill"
    pill.textContent = t("仅限公开投稿", "Public videos only", locale)
    title.appendChild(pill)

    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-btn-icon"
    closeBtn.dataset.role = "clip-close-btn"
    closeBtn.setAttribute("aria-label", t("关闭", "Close", locale))
    closeBtn.appendChild(createIconElement("close", 14))
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.removeComplianceBlockedBanner()
    })
    head.append(title, closeBtn)

    const banner = document.createElement("div")
    banner.className = "bs-compliance-banner"
    banner.append(
      createIconElement("lock", 16),
      document.createTextNode(
        compliance.reasonCode === "VIDEO_NOT_READY"
          ? formatComplianceReason(compliance.reasonCode, locale)
          : t(
              "为遵守平台版权规范，仅支持保存普通公开投稿片段（最长 5 分钟）；本页仍可正常使用原画截图与拼长图。",
              "To respect platform copyright rules, clips are only available on public user-uploaded videos (up to 5 min). Screenshots and Subtitle Stitch still work normally on this page.",
              locale
            )
      )
    )

    bar.append(head, banner)
    root.appendChild(bar)
    this.complianceBlockedBanner = bar
    this.attachLayoutObservers()
    this.deps.onOpenStateChange?.(true)
    this.updateComplianceBannerLayout()
  }

  private resolvePlayerContainerElement(): HTMLElement | null {
    const root = this.deps.getOverlayRoot() as ShadowRoot & { host?: HTMLElement }
    const hostParent = root?.host?.parentElement ?? null
    if (hostParent) return hostParent
    const video = this.deps.getVideo()
    if (video && typeof video.closest === "function") {
      return (
        video.closest<HTMLElement>(".bpx-player-container") ||
        video.closest<HTMLElement>(".bpx-player-primary-area") ||
        video.closest<HTMLElement>("#bilibili-player") ||
        video.parentElement
      )
    }
    return null
  }

  private resolveExternalSpacerAnchor(container: HTMLElement): HTMLElement | null {
    if (
      typeof document === "undefined" ||
      container === document.body ||
      container === document.documentElement
    ) {
      return null
    }
    let anchor: HTMLElement = container
    let cur: HTMLElement | null = container.parentElement
    for (let depth = 0; depth < 6 && cur; depth++) {
      if (cur === document.body || cur === document.documentElement) break
      const pid = cur.id || ""
      const isPlayerWrapper =
        pid === "playerWrap" ||
        pid === "bilibili-player" ||
        (typeof cur.classList?.contains === "function" &&
          (cur.classList.contains("player-wrap") ||
            cur.classList.contains("bili-player") ||
            cur.classList.contains("bilibili-player")))
      if (isPlayerWrapper) {
        anchor = cur
      }
      cur = cur.parentElement
    }
    return anchor
  }

  private ensureExternalSpacer(anchor: HTMLElement, heightPx: number): void {
    if (!this.open || this.destroyed || !this.barEl || !this.barEl.isConnected) {
      this.removeExternalSpacer()
      return
    }
    if (typeof document === "undefined" || !anchor.parentElement) return
    if (!this.externalSpacerEl) {
      const sp = document.createElement("div")
      sp.dataset.bilishotClipSpacer = "1"
      sp.setAttribute("aria-hidden", "true")
      sp.style.pointerEvents = "none"
      sp.style.width = "100%"
      sp.style.flexShrink = "0"
      sp.style.transition = "none"
      this.externalSpacerEl = sp
    }
    if (this.externalSpacerEl.previousElementSibling !== anchor) {
      anchor.insertAdjacentElement("afterend", this.externalSpacerEl)
    }
    const safeH = Math.max(0, Math.round(heightPx))
    const targetStr = `${safeH}px`
    if (this.externalSpacerEl.style.height !== targetStr) {
      this.externalSpacerEl.style.height = targetStr
    }
  }

  private removeExternalSpacer(): void {
    const spacer = this.externalSpacerEl
    this.externalSpacerEl = null
    if (spacer) {
      spacer.remove()
    }
  }

  private isFullscreenOrWebFullscreen(
    container: HTMLElement,
    cRect: DOMRect,
    vw: number
  ): boolean {
    const doc =
      typeof document !== "undefined"
        ? (document as Document & { webkitFullscreenElement?: Element | null })
        : null
    if (doc && (doc.fullscreenElement || doc.webkitFullscreenElement)) {
      return true
    }
    const screenMode = (container.getAttribute?.("data-screen") || "").trim().toLowerCase()
    if (screenMode === "web" || screenMode === "full" || screenMode === "fullscreen") {
      return true
    }
    const cl = container.classList
    if (
      cl &&
      (cl.contains("bpx-state-web-fullscreen") ||
        cl.contains("bilibili-player-fullscreen-web") ||
        cl.contains("webfullscreen"))
    ) {
      return true
    }
    if (doc?.body?.classList?.contains?.("player-mode-webfullscreen")) {
      return true
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const cs = window.getComputedStyle(container)
      const vh = typeof window.innerHeight === "number" ? window.innerHeight : 0
      if (
        cs.position === "fixed" &&
        cRect.top <= 2 &&
        vh > 0 &&
        cRect.bottom >= vh - 2 &&
        vw > 0 &&
        cRect.width >= vw - 2
      ) {
        return true
      }
    }
    return false
  }

  private canCurrentlyUseExternalDock(): boolean {
    if (typeof window === "undefined" || typeof window.innerHeight !== "number") return false
    const rawInnerH = window.innerHeight
    const rawDocClientH =
      typeof document !== "undefined" &&
      document.documentElement &&
      typeof document.documentElement.clientHeight === "number" &&
      document.documentElement.clientHeight > 0
        ? document.documentElement.clientHeight
        : 0
    const vh =
      rawInnerH > 0 && rawDocClientH > 0
        ? Math.min(rawInnerH, rawDocClientH)
        : rawDocClientH || rawInnerH
    if (vh < 340) return false
    const container = this.resolvePlayerContainerElement()
    if (!container || typeof container.getBoundingClientRect !== "function") return false
    const cRect = container.getBoundingClientRect()
    if (cRect.width <= 0 || cRect.height <= 0) return false
    const rawInnerW =
      typeof window.innerWidth === "number" && window.innerWidth > 0 ? window.innerWidth : 0
    const rawDocClientW =
      typeof document !== "undefined" &&
      document.documentElement &&
      typeof document.documentElement.clientWidth === "number" &&
      document.documentElement.clientWidth > 0
        ? document.documentElement.clientWidth
        : 0
    const vw =
      rawInnerW > 0 && rawDocClientW > 0
        ? Math.min(rawInnerW, rawDocClientW)
        : rawDocClientW || rawInnerW
    if (this.isFullscreenOrWebFullscreen(container, cRect, vw)) return false
    if (this.externalSpacerEl && this.externalSpacerEl.isConnected) return true
    const anchor = this.resolveExternalSpacerAnchor(container) ?? container
    const anchorRect =
      anchor !== container && typeof anchor.getBoundingClientRect === "function"
        ? anchor.getBoundingClientRect()
        : cRect
    const playerBottom = Math.max(cRect.bottom, anchorRect.bottom)
    const availBelow = Math.floor(vh - Math.ceil(playerBottom) - 10)
    if (availBelow >= 64) return true
    // On scrollable pages where player sits low in the initial viewport, spacer + gentle scroll can accommodate external dock
    const docEl = typeof document !== "undefined" ? document.documentElement : null
    const canScrollPage = Boolean(
      anchor !== document.body &&
        playerBottom > 164 &&
        docEl &&
        typeof window.scrollBy === "function"
    )
    return canScrollPage
  }

  private syncDockToggleLabel(): void {
    if (!this.refs?.dockToggleBtn) return
    const locale = getUiLocale()
    const btn = this.refs.dockToggleBtn
    if (this.currentDockEdge !== "top" || this.dockPreference !== "bottom") {
      this.triedManualBottomDuringDodge = false
    }
    if (this.currentDockEdge === "external") {
      btn.textContent = t("移入画面", "Inside", locale)
      const tip = t(
        "当前停在播放器下方外侧（不挡画面）；点击移入画面内底部",
        "Docked below player (zero video overlap); click to dock inside player",
        locale
      )
      btn.title = tip
      btn.setAttribute("aria-label", tip)
    } else if (this.currentDockEdge === "bottom") {
      btn.textContent = t("移至顶部", "Dock top", locale)
      const tip = t("移至播放器画面内顶部", "Move clip bar to top of player", locale)
      btn.title = tip
      btn.setAttribute("aria-label", tip)
    } else if (
      this.canCurrentlyUseExternalDock() &&
      (this.dockPreference !== "bottom" || this.triedManualBottomDuringDodge)
    ) {
      btn.textContent = t("外置底部", "Outside", locale)
      const tip = t(
        "移回播放器下方外侧（不挡画面）",
        "Dock below player outside video",
        locale
      )
      btn.title = tip
      btn.setAttribute("aria-label", tip)
    } else {
      btn.textContent = t("移至底部", "Dock bottom", locale)
      const tip = t("移至播放器画面内底部", "Move clip bar to bottom of player", locale)
      btn.title = tip
      btn.setAttribute("aria-label", tip)
    }
  }

  private scheduleDockLayoutUpdate(): void {
    if (this.destroyed) {
      this.removeExternalSpacer()
      return
    }
    const hasOpenBar = Boolean(this.open && this.barEl && this.barEl.isConnected)
    const hasComplianceBanner = Boolean(
      this.complianceBlockedBanner && this.complianceBlockedBanner.isConnected
    )
    if (!hasOpenBar && !hasComplianceBanner) {
      if (!this.open) {
        this.removeExternalSpacer()
      }
      return
    }
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      if (this.dockLayoutRafId !== null || this.dockLayoutFallbackTimer !== null) return
      const flush = () => {
        if (this.dockLayoutRafId !== null) {
          window.cancelAnimationFrame(this.dockLayoutRafId)
          this.dockLayoutRafId = null
        }
        if (this.dockLayoutFallbackTimer !== null) {
          window.clearTimeout(this.dockLayoutFallbackTimer)
          this.dockLayoutFallbackTimer = null
        }
        if (this.open && !this.destroyed && this.barEl && this.barEl.isConnected) {
          this.updateBarDockingLayout()
        } else {
          this.removeExternalSpacer()
        }
        if (!this.destroyed && this.complianceBlockedBanner) {
          this.updateComplianceBannerLayout()
        }
      }
      this.dockLayoutRafId = window.requestAnimationFrame(flush)
      // Bounded 24ms timer guarantee so layout updates settle promptly even if rAF is throttled under heavy CPU contention
      this.dockLayoutFallbackTimer = window.setTimeout(flush, 24)
    } else {
      if (this.open && !this.destroyed && this.barEl && this.barEl.isConnected) {
        this.updateBarDockingLayout()
      } else {
        this.removeExternalSpacer()
      }
      if (!this.destroyed && this.complianceBlockedBanner) {
        this.updateComplianceBannerLayout()
      }
    }
  }

  private measureVisibleSubtitleRect(container: HTMLElement): {
    top: number
    bottom: number
    left: number
    right: number
  } | null {
    if (typeof container.querySelectorAll !== "function") return null
    const selectors = [
      ".bpx-player-subtitle-panel-text",
      ".bili-subtitle-x-subtitle-panel-text",
      ".bili-subtitle-x-subtitle-panel-major-group",
      ".bpx-player-subtitle-panel-major-group",
      ".bilibili-player-video-subtitle",
      '[data-testid="cc"]'
    ].join(", ")
    const nodes = container.querySelectorAll<HTMLElement>(selectors)
    let minTop = Infinity
    let maxBottom = -Infinity
    let minLeft = Infinity
    let maxRight = -Infinity
    let found = false
    for (const el of Array.from(nodes)) {
      if (!el.textContent || !el.textContent.trim()) continue
      if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const cs = window.getComputedStyle(el)
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) {
          continue
        }
      }
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      found = true
      if (r.top < minTop) minTop = r.top
      if (r.bottom > maxBottom) maxBottom = r.bottom
      if (r.left < minLeft) minLeft = r.left
      if (r.right > maxRight) maxRight = r.right
    }
    if (!found) return null
    return { top: minTop, bottom: maxBottom, left: minLeft, right: maxRight }
  }

  private attachLayoutObservers(): void {
    this.detachLayoutObservers()
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", this.onViewportLayoutBound, { passive: true })
      window.addEventListener("scroll", this.onViewportLayoutBound, { passive: true, capture: true })
      window.addEventListener("pagehide", this.onWindowPageHideBound, true)
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("pointerdown", this.onDocumentNativePointerDownBound, true)
      document.addEventListener("keydown", this.onDocumentNativeKeydownBound, true)
    }
    const container = this.resolvePlayerContainerElement()
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => this.scheduleDockLayoutUpdate())
      if (container) ro.observe(container)
      if (this.barEl) ro.observe(this.barEl)
      this.layoutResizeObserver = ro
    }
    // P2-R3-2: Observe the stable player container root (NOT a replaceable subtitle child!)
    // so replacing the entire subtitle wrapper DOM still triggers safe-zone recalculation & bottom return!
    if (container && typeof MutationObserver === "function") {
      const mo = new MutationObserver((records) => {
        // Ignore mutations directly on our own overlay host attribute if any
        for (const rec of records) {
          if (
            rec.target instanceof HTMLElement &&
            rec.target.id === "bilishot-overlay-host"
          ) {
            continue
          }
          this.scheduleDockLayoutUpdate()
          return
        }
      })
      mo.observe(container, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["style", "class", "hidden", "data-screen"]
      })
      this.subtitleMutationObserver = mo
    }
  }

  private detachLayoutObservers(): void {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("resize", this.onViewportLayoutBound)
      window.removeEventListener("scroll", this.onViewportLayoutBound, true)
      window.removeEventListener("pagehide", this.onWindowPageHideBound, true)
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("pointerdown", this.onDocumentNativePointerDownBound, true)
      document.removeEventListener("keydown", this.onDocumentNativeKeydownBound, true)
    }
    if (this.dockLayoutRafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.dockLayoutRafId)
      this.dockLayoutRafId = null
    }
    if (this.dockLayoutFallbackTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.dockLayoutFallbackTimer)
      this.dockLayoutFallbackTimer = null
    }
    if (this.layoutResizeObserver) {
      this.layoutResizeObserver.disconnect()
      this.layoutResizeObserver = null
    }
    if (this.subtitleMutationObserver) {
      this.subtitleMutationObserver.disconnect()
      this.subtitleMutationObserver = null
    }
  }

  private isQualityCapLayoutCompact(): boolean {
    if (!this.barEl) return false
    const framePreviewActive =
      !this.busy &&
      !this.previewing &&
      (this.framePreviewPoint === "start" || this.framePreviewPoint === "end") &&
      Boolean(this.previewRestore)
    return (
      framePreviewActive ||
      Boolean(this.barEl.classList?.contains?.("bs-clip-compact")) ||
      Boolean(this.barEl.classList?.contains?.("bs-clip-ultra-narrow"))
    )
  }

  private syncQualityCapRow(): void {
    if (!this.open || this.destroyed || !this.refs) return
    const r = this.refs
    const locale = getUiLocale()
    const grant = this.getVerifiedGrant()
    const dur = this.getEffectiveDuration()
    const validation = validateClipRange(this.startSec, this.endSec, dur > 0 ? dur : undefined)
    const canRecord = this.canRecordLocally()
    const capState = grant ? this.getPublicQualityCapState(locale) : null
    const showCapRow4 = Boolean(capState?.capped && !this.busy && validation.valid)
    const layoutCompact = this.isQualityCapLayoutCompact()
    if (showCapRow4 && capState) {
      r.qualityCapNoteEl.hidden = false
      r.qualityCapNoteEl.classList.toggle("is-compact", layoutCompact)
      r.qualityCapTextEl.textContent = formatPublicQualityCapBannerText(locale, {
        maxPublicLabel: capState.maxPublicLabel,
        higherLabel: capState.higherLabel,
        compact: layoutCompact,
        canRecord
      })
      r.qualityCapSwitchBtn.hidden = !canRecord
      r.qualityCapSwitchBtn.textContent = formatPublicQualityCapSwitchLabel(locale)
      r.qualityCapSwitchBtn.disabled = this.busy || !canRecord
    } else {
      r.qualityCapNoteEl.hidden = true
      r.qualityCapNoteEl.classList.remove("is-compact", "is-highlighted")
      r.qualityCapTextEl.textContent = ""
      r.qualityCapSwitchBtn.hidden = true
    }
    if (!r.permHintEl.hidden) {
      r.permHintTextEl.textContent = formatFirstQuickSavePermissionHint(locale, {
        compact: Boolean(this.barEl?.classList?.contains?.("bs-clip-ultra-narrow"))
      })
    }
  }

  private updateBarDockingLayout(): void {
    if (!this.open || this.destroyed || !this.barEl || !this.barEl.isConnected) {
      this.removeExternalSpacer()
      return
    }
    if (
      typeof this.barEl.getBoundingClientRect !== "function" ||
      typeof window === "undefined" ||
      typeof window.innerHeight !== "number"
    ) {
      return
    }
    const container = this.resolvePlayerContainerElement()
    if (!container || typeof container.getBoundingClientRect !== "function") return

    let cRect = container.getBoundingClientRect()
    if (cRect.width <= 0 || cRect.height <= 0) return

    const barRect = this.barEl.getBoundingClientRect()

    // R3-P2-3: Respect `document.documentElement.clientWidth` so desktop vertical scrollbars (~15px)
    // never clip the right edge of ClipBar or its buttons!
    const rawInnerW =
      typeof window.innerWidth === "number" && window.innerWidth > 0 ? window.innerWidth : 0
    const rawDocClientW =
      typeof document !== "undefined" &&
      document.documentElement &&
      typeof document.documentElement.clientWidth === "number" &&
      document.documentElement.clientWidth > 0
        ? document.documentElement.clientWidth
        : 0
    const vw =
      rawInnerW > 0 && rawDocClientW > 0
        ? Math.min(rawInnerW, rawDocClientW)
        : rawDocClientW || rawInnerW

    const rawInnerH =
      typeof window.innerHeight === "number" && window.innerHeight > 0 ? window.innerHeight : 0
    const rawDocClientH =
      typeof document !== "undefined" &&
      document.documentElement &&
      typeof document.documentElement.clientHeight === "number" &&
      document.documentElement.clientHeight > 0
        ? document.documentElement.clientHeight
        : 0
    const vh =
      rawInnerH > 0 && rawDocClientH > 0
        ? Math.min(rawInnerH, rawDocClientH)
        : rawDocClientH || rawInnerH

    const isFsOrWebFs = this.isFullscreenOrWebFullscreen(container, cRect, vw)

    // === 1) Non-fullscreen External Bottom Dock (default `dockPreference === "external"`) ===
    if (!isFsOrWebFs && this.dockPreference === "external" && vh >= 340) {
      const spacerAnchor = this.resolveExternalSpacerAnchor(container)
      let anchorRect =
        spacerAnchor &&
        spacerAnchor !== container &&
        typeof spacerAnchor.getBoundingClientRect === "function"
          ? spacerAnchor.getBoundingClientRect()
          : cRect
      const gap = 4
      const extVw = vw > 0 ? vw : Math.max(cRect.width, anchorRect.width)
      const computeExternalHoriz = (rect: DOMRect) => {
        const rawLeft = extVw > 0 ? Math.max(0, rect.left) : rect.left
        const rawRight = extVw > 0 ? Math.min(extVw, rect.right) : rect.right
        const touchesEdge = rect.left < 4 || (extVw > 0 && rect.right > extVw - 4)
        const sidePad = touchesEdge ? 6 : 0
        const safeLeft = Math.max(sidePad, Math.round(rawLeft))
        const safeRight =
          extVw > 0 ? Math.min(extVw - sidePad, Math.round(rawRight)) : Math.round(rawRight)
        const maxAllowedW = extVw > 0 ? Math.max(168, extVw - sidePad * 2) : 1200
        const barW = clampNumber(safeRight - safeLeft, 168, maxAllowedW)
        return { safeLeft, barW }
      }

      const prevMaxH = this.barEl.style.maxHeight
      let horiz = computeExternalHoriz(anchorRect.width > 0 ? anchorRect : cRect)
      this.barEl.classList.add("bs-clip-external")
      this.barEl.classList.remove("bs-clip-micro", "is-micro-expanded")
      this.barEl.classList.toggle("bs-clip-compact", horiz.barW < 560)
      this.barEl.classList.toggle("bs-clip-ultra-narrow", horiz.barW < 430)
      this.barEl.style.width = `${Math.round(horiz.barW)}px`
      this.barEl.style.maxHeight = "none"
      const naturalExternalH = Math.ceil(
        this.barEl.getBoundingClientRect().height ||
          this.barEl.scrollHeight ||
          barRect.height ||
          156
      )

      if (spacerAnchor) {
        this.ensureExternalSpacer(spacerAnchor, naturalExternalH + gap + 10)
      }

      let playerBottom = Math.max(cRect.bottom, anchorRect.bottom)
      let topBelow = Math.ceil(playerBottom) + gap
      let availBelow = Math.floor(vh - topBelow - 6)

      // On first open / explicit switch to external on a scrollable widescreen/short-laptop page
      // where the player sits near the bottom of the viewport, insert spacer & nudge scroll once
      // so both the player and the entire external clip dock sit comfortably in view!
      if (
        this.pendingInitialExternalScroll &&
        availBelow < naturalExternalH + 4 &&
        spacerAnchor &&
        typeof window.scrollBy === "function"
      ) {
        if (!this.verifyingMedia) {
          this.pendingInitialExternalScroll = false
        }
        const maxSafeScroll = Math.max(0, Math.floor(playerBottom - 160))
        const desiredScroll = Math.min(
          maxSafeScroll,
          Math.max(0, naturalExternalH + 8 - Math.max(0, availBelow))
        )
        if (desiredScroll > 4) {
          window.scrollBy(0, desiredScroll)
          cRect = container.getBoundingClientRect()
          anchorRect =
            spacerAnchor !== container ? spacerAnchor.getBoundingClientRect() : cRect
          horiz = computeExternalHoriz(anchorRect.width > 0 ? anchorRect : cRect)
          playerBottom = Math.max(cRect.bottom, anchorRect.bottom)
          topBelow = Math.ceil(playerBottom) + gap
          availBelow = Math.floor(vh - topBelow - 6)
        }
      } else if (!this.verifyingMedia) {
        this.pendingInitialExternalScroll = false
      }

      const alreadyMountedExternal = this.currentDockEdge === "external"
      if (availBelow >= 64 || alreadyMountedExternal) {
        this.currentDockEdge = "external"
        this.barEl.dataset.dockEdge = "external"
        if (this.refs?.microExpandBtn) {
          this.refs.microExpandBtn.hidden = true
        }

        const safeMaxH = Math.max(naturalExternalH + 6, vh - 16)
        this.barEl.style.width = `${Math.round(horiz.barW)}px`
        this.barEl.style.left = `${Math.round(horiz.safeLeft)}px`
        this.barEl.style.right = "auto"
        this.barEl.style.transform = "none"
        this.barEl.style.top = `${topBelow}px`
        this.barEl.style.bottom = "auto"
        this.barEl.style.maxHeight = `${safeMaxH}px`

        const actualRect = this.barEl.getBoundingClientRect()
        if (actualRect.width > 0 && actualRect.height > 0) {
          const dx = Math.round(horiz.safeLeft) - Math.round(actualRect.left)
          const dy = topBelow - Math.round(actualRect.top)
          if (Math.abs(dx) > 1) {
            this.barEl.style.left = `${Math.round(horiz.safeLeft + dx)}px`
          }
          if (Math.abs(dy) > 1) {
            this.barEl.style.top = `${Math.round(topBelow + dy)}px`
          }
        }

        if (spacerAnchor) {
          const renderedH = Math.ceil(
            this.barEl.getBoundingClientRect().height || naturalExternalH
          )
          this.ensureExternalSpacer(spacerAnchor, renderedH + gap + 10)
        }
        this.syncDockToggleLabel()
        this.syncThumbSplay()
        this.syncQualityCapRow()
        this.emitDockLayoutInfo(cRect, true)
        return
      }

      this.barEl.style.maxHeight = prevMaxH
      this.removeExternalSpacer()
    }

    this.pendingInitialExternalScroll = false
    this.removeExternalSpacer()

    // P2-R3-2: Measure the HIGHEST top edge across native progress bar & bottom control bar
    // so neither standard nor compact clip bar ever overlaps the progress bar even by 1px!
    let bottomOffsetPx = 54
    if (typeof container.querySelectorAll === "function") {
      const ctrlNodes = container.querySelectorAll<HTMLElement>(
        ".bpx-player-progress-wrap, .bpx-player-progress, .bpx-player-control-bottom, .bpx-player-control-wrap"
      )
      let minCtrlTop = Infinity
      for (const node of Array.from(ctrlNodes)) {
        if (typeof node.getBoundingClientRect !== "function") continue
        if (typeof window.getComputedStyle === "function") {
          const cs = window.getComputedStyle(node)
          if (cs.display === "none" || cs.visibility === "hidden") continue
        }
        const r = node.getBoundingClientRect()
        if (r.height > 0 && r.top > cRect.top + cRect.height * 0.45 && r.top < cRect.bottom) {
          if (r.top < minCtrlTop) minCtrlTop = r.top
        }
      }
      if (Number.isFinite(minCtrlTop)) {
        bottomOffsetPx = Math.round(clampNumber(cRect.bottom - minCtrlTop + 10, 48, 120))
      }
    }
    const visLeft = vw > 0 ? Math.max(0, cRect.left) : cRect.left
    const visRight = vw > 0 ? Math.min(vw, cRect.right) : cRect.right
    const visWidth = vw > 0 ? Math.max(168, Math.floor(visRight - visLeft)) : cRect.width
    const effectiveAvailWidth = Math.min(cRect.width, visWidth)
    const isHorizontalViewportClipped =
      vw > 0 && (cRect.right > vw + 0.5 || cRect.left < -0.5)
    const applyHorizontalViewportClamp = (sideMarginPx: number, maxBarWidth = 740) => {
      if (!this.barEl) return
      if (!isHorizontalViewportClipped) {
        this.barEl.style.width = ""
        this.barEl.style.left = ""
        this.barEl.style.right = ""
        this.barEl.style.transform = ""
        return
      }
      const clampedW = Math.max(
        168,
        Math.min(
          maxBarWidth,
          Math.floor(cRect.width - sideMarginPx * 2),
          Math.floor(visWidth - sideMarginPx * 2)
        )
      )
      const relVisLeft = Math.max(0, -cRect.left)
      const centeredLeft =
        relVisLeft + Math.max(sideMarginPx, Math.floor((visWidth - clampedW) / 2))
      const maxAllowedLeft = Math.max(0, Math.floor(cRect.width - clampedW - sideMarginPx))
      this.barEl.style.width = `${clampedW}px`
      this.barEl.style.left = `${Math.min(centeredLeft, maxAllowedLeft)}px`
      this.barEl.style.right = "auto"
      this.barEl.style.transform = "none"
    }

    const isCompactViewport = effectiveAvailWidth < 560 || cRect.height < 420
    const isUltraNarrowViewport = effectiveAvailWidth < 430
    const subRect = this.measureVisibleSubtitleRect(container)
    const bottomLimit = cRect.bottom - bottomOffsetPx
    const topMargin = isCompactViewport || cRect.height < 300 ? 6 : 12
    const topBarTop = cRect.top + topMargin
    const rawAvailAboveSub = subRect
      ? Math.floor(subRect.top - topBarTop - 6)
      : Math.floor(bottomLimit - topBarTop - 6)
    const rawAvailBelowSub = subRect
      ? Math.floor(bottomLimit - subRect.bottom - 6)
      : Math.floor(bottomLimit - topBarTop - 6)
    const canDockInternally = cRect.height >= 300 && cRect.width >= 260

    // Measure natural bar height after applying/removing compact & horizontal clamp styling when docking internally
    if (canDockInternally) {
      this.barEl.classList.remove("bs-clip-external")
      this.barEl.classList.remove("bs-clip-micro")
      this.barEl.classList.remove("is-micro-expanded")
      if (this.refs?.microExpandBtn) {
        this.refs.microExpandBtn.hidden = true
      }
      this.barEl.classList.toggle("bs-clip-compact", isCompactViewport)
      this.barEl.classList.toggle("bs-clip-ultra-narrow", isUltraNarrowViewport)
      applyHorizontalViewportClamp(8)
      this.barEl.style.maxHeight = ""

      const scrollBodyEl = this.barEl.querySelector<HTMLElement>(".bs-clip-scroll-body")
      const headEl = this.barEl.querySelector<HTMLElement>(".bs-clip-head")
      const primaryBarEl = this.barEl.querySelector<HTMLElement>(".bs-clip-primary-bar")
      const unclippedNaturalH =
        scrollBodyEl && headEl && primaryBarEl
          ? headEl.scrollHeight + scrollBodyEl.scrollHeight + primaryBarEl.scrollHeight + 22
          : 0
      const measuredH = Math.max(
        110,
        unclippedNaturalH ||
          this.barEl.scrollHeight ||
          this.barEl.getBoundingClientRect().height ||
          barRect.height ||
          175
      )
      const maxBottomH = Math.max(48, Math.floor(bottomLimit - cRect.top - 12))
      const effectiveBottomH = Math.min(measuredH, maxBottomH)
      const bottomBarTop = bottomLimit - effectiveBottomH
      const bottomOccludesSub = Boolean(
        subRect && !(bottomLimit <= subRect.top - 2 || bottomBarTop >= subRect.bottom + 2)
      )

      const maxTopH = Math.max(48, rawAvailAboveSub)
      const effectiveTopH = Math.min(measuredH, maxTopH)
      const topBarBottom = topBarTop + effectiveTopH
      const topOccludesSub = Boolean(
        subRect && !(topBarBottom <= subRect.top - 2 || topBarTop >= subRect.bottom + 2)
      )

      // Unified safe-zone policy for BOTH standard and `.bs-clip-compact`:
      // Manual "bottom" is strictly a safe-range preference — if bottom collides with visible
      // subtitles (now or appearing during preview), automatically relocate to top safe-zone!
      const effectiveInnerPref =
        this.dockPreference === "top" || this.dockPreference === "bottom"
          ? this.dockPreference
          : this.fullscreenInnerDock
      let dockEdge: "top" | "bottom" = "bottom"
      if (effectiveInnerPref === "top") {
        dockEdge = !topOccludesSub || bottomOccludesSub ? "top" : "bottom"
      } else if (bottomOccludesSub && !topOccludesSub) {
        dockEdge = "top"
      } else {
        dockEdge = "bottom"
      }

      this.currentDockEdge = dockEdge
      this.barEl.dataset.dockEdge = dockEdge
      const isInternalMicro =
        dockEdge === "top" ? maxTopH < 105 : maxBottomH < 105
      this.barEl.classList.toggle("bs-clip-micro", isInternalMicro)
      this.barEl.classList.toggle("is-micro-expanded", isInternalMicro && this.microExpanded)
      if (this.refs?.microExpandBtn) {
        this.refs.microExpandBtn.hidden = !isInternalMicro
        this.refs.microExpandBtn.setAttribute(
          "aria-expanded",
          String(isInternalMicro && this.microExpanded)
        )
        this.refs.microExpandBtn.textContent =
          isInternalMicro && this.microExpanded
            ? t("收起微调", "Collapse", getUiLocale())
            : t("展开微调", "Expand", getUiLocale())
      }
      applyHorizontalViewportClamp(8, isInternalMicro && !this.microExpanded ? 880 : 740)

      if (dockEdge === "top") {
        this.barEl.style.top = `${topMargin}px`
        this.barEl.style.bottom = "auto"
        this.barEl.style.maxHeight = `${maxTopH}px`
      } else {
        this.barEl.style.top = "auto"
        this.barEl.style.bottom = `${bottomOffsetPx}px`
        this.barEl.style.maxHeight = `${maxBottomH}px`
      }
      this.syncDockToggleLabel()
      this.syncThumbSplay()
      this.syncQualityCapRow()
      this.emitDockLayoutInfo(cRect, false)
      return
    }

    // P2-R5-3 & P2-R4-3: Ultra-short viewport fallback (e.g. 930x235) — strictly respect BOTH visible
    // subtitle rect AND native progress bar, AND honor inner dock preference when no subtitle blocks bottom!
    const effectiveShortInnerPref =
      this.dockPreference === "top" || this.dockPreference === "bottom"
        ? this.dockPreference
        : this.fullscreenInnerDock
    this.barEl.classList.remove("bs-clip-external")
    this.barEl.classList.add("bs-clip-compact")
    this.barEl.classList.toggle("bs-clip-ultra-narrow", isUltraNarrowViewport)

    let useBottomBand: boolean
    let strictMaxH: number
    if (!subRect) {
      // No visible subtitles -> entire band above native progress/control bar is safe!
      const availInside = Math.max(36, Math.floor(bottomLimit - topBarTop - 6))
      useBottomBand = effectiveShortInnerPref !== "top"
      strictMaxH = availInside
    } else if (effectiveShortInnerPref !== "top" && rawAvailBelowSub >= 44) {
      useBottomBand = true
      strictMaxH = rawAvailBelowSub
    } else if (effectiveShortInnerPref === "top" && rawAvailAboveSub >= 36) {
      useBottomBand = false
      strictMaxH = rawAvailAboveSub
    } else {
      useBottomBand = rawAvailBelowSub > rawAvailAboveSub && rawAvailBelowSub >= 40
      strictMaxH = Math.max(36, useBottomBand ? rawAvailBelowSub : rawAvailAboveSub)
    }

    const isMicro = strictMaxH < 130 || cRect.height < 280
    this.barEl.classList.toggle("bs-clip-micro", isMicro)
    this.barEl.classList.toggle("is-micro-expanded", isMicro && this.microExpanded)
    applyHorizontalViewportClamp(8, isMicro && !this.microExpanded ? 880 : 740)
    if (this.refs?.microSummaryEl) {
      const spanSec = Math.max(0, this.endSec - this.startSec)
      this.refs.microSummaryEl.textContent = isUltraNarrowViewport
        ? `${formatDisplayTime(this.startSec)}–${formatDisplayTime(this.endSec)}`
        : `A ${formatDisplayTime(this.startSec)}–${formatDisplayTime(this.endSec)} · ${formatDisplayTime(spanSec)}`
    }
    if (this.refs?.microExpandBtn) {
      this.refs.microExpandBtn.hidden = !isMicro
      this.refs.microExpandBtn.setAttribute("aria-expanded", String(isMicro && this.microExpanded))
      this.refs.microExpandBtn.textContent =
        isMicro && this.microExpanded
          ? t("收起微调", "Collapse", getUiLocale())
          : t("展开微调", "Expand", getUiLocale())
    }

    if (useBottomBand) {
      this.currentDockEdge = "bottom"
      this.barEl.dataset.dockEdge = "bottom"
      this.barEl.style.top = "auto"
      this.barEl.style.bottom = `${bottomOffsetPx}px`
      this.barEl.style.maxHeight = `${strictMaxH}px`
    } else {
      this.currentDockEdge = "top"
      this.barEl.dataset.dockEdge = "top"
      this.barEl.style.top = `${topMargin}px`
      this.barEl.style.bottom = "auto"
      this.barEl.style.maxHeight = `${strictMaxH}px`
    }
    this.syncDockToggleLabel()
    this.syncThumbSplay()
    this.syncQualityCapRow()
    this.emitDockLayoutInfo(cRect, false)
  }

  private emitDockLayoutInfo(cRect: DOMRect, isExternal: boolean): void {
    if (!this.deps.onDockLayoutChange || !this.barEl) return
    if (isExternal) {
      this.deps.onDockLayoutChange({
        open: true,
        dockEdge: "external",
        topPx: 0,
        bottomPx: 0
      })
      return
    }
    const r = this.barEl.getBoundingClientRect()
    const topPx = Math.max(0, Math.round(r.top - cRect.top))
    const bottomPx = Math.max(topPx, Math.round(r.bottom - cRect.top))
    this.deps.onDockLayoutChange({
      open: true,
      dockEdge: this.currentDockEdge,
      topPx,
      bottomPx
    })
  }

  /**
   * P2-R4-3: On narrow players (e.g. 295px) with short selections (e.g. 15s / 330s), splay the A
   * and B flag heads symmetrically outward when their center gap < 20px so A, B, and 00:15 NEVER overlap.
   */
  private syncThumbSplay(): void {
    const r = this.refs
    if (!r) return
    if (
      typeof r.startThumb.style?.setProperty !== "function" ||
      typeof r.endThumb.style?.setProperty !== "function"
    ) {
      return
    }
    const trackW =
      typeof r.trackEl.getBoundingClientRect === "function"
        ? r.trackEl.getBoundingClientRect().width
        : 0
    const startPct = parseFloat(r.startThumb.style.left || "0")
    const endPct = parseFloat(r.endThumb.style.left || "0")
    if (trackW > 0 && Number.isFinite(startPct) && Number.isFinite(endPct)) {
      const gapPx = (Math.max(0, endPct - startPct) / 100) * trackW
      const minCenterGapPx = 20
      if (gapPx < minCenterGapPx) {
        const splayPx = Math.min(10, Math.ceil((minCenterGapPx - gapPx) / 2))
        r.startThumb.style.setProperty("--bs-thumb-dx", `-${splayPx}px`)
        r.endThumb.style.setProperty("--bs-thumb-dx", `${splayPx}px`)
        return
      }
    }
    r.startThumb.style.setProperty("--bs-thumb-dx", "0px")
    r.endThumb.style.setProperty("--bs-thumb-dx", "0px")
  }

  private syncVideoControlActive(): void {
    const next = Boolean(
      !this.destroyed &&
        ((this.open &&
          (this.previewing ||
            this.framePreviewPoint !== null ||
            (this.busy && (this.preferredEngine === "recorder" || !this.hasVerifiedDash())))) ||
          this.restoreSeekInFlight)
    )
    if (this.videoControlActive !== next) {
      this.videoControlActive = next
      this.deps.onVideoPreviewActiveChange?.(next)
    }
  }

  private cleanupActiveDragSession(): void {
    this.dragSessionToken++
    this.activeDragSession = null
    if (this.activeDragCleanup) {
      const cleanup = this.activeDragCleanup
      this.activeDragCleanup = null
      cleanup()
    }
    this.clearFrameSeekThrottle()
  }

  private cancelDeferredPreview(): void {
    this.deferredPreviewToken++
    this.deferredPreviewRequest = null
  }

  private registerMediaActionAttempt(
    kind: "seek" | "play" | "pause",
    video: HTMLVideoElement,
    targetTime?: number
  ): ClipMediaActionAttempt {
    const attemptId = this.nextMediaAttemptId++
    let cancelFallback: (() => void) | null = null
    const attempt: ClipMediaActionAttempt = {
      attemptId,
      kind,
      video,
      targetTime,
      effectiveTargetTime: targetTime,
      invalidated: false,
      consumed: false,
      cleanup: () => {
        if (cancelFallback) {
          const fn = cancelFallback
          cancelFallback = null
          fn()
        }
        attempt.invalidated = true
        const idx = this.mediaActionAttempts.indexOf(attempt)
        if (idx >= 0) {
          this.mediaActionAttempts.splice(idx, 1)
        }
      }
    }
    this.mediaActionAttempts.push(attempt)
    cancelFallback = schedulePostYieldMediaAttemptEviction({
      kind,
      video,
      isSettled: () => attempt.consumed || attempt.invalidated,
      onEvict: () => attempt.cleanup()
    })
    return attempt
  }

  private invalidateMediaAttemptById(attemptId: number): void {
    const match = this.mediaActionAttempts.find((a) => a.attemptId === attemptId)
    if (match) {
      match.cleanup()
    }
  }

  private invalidateMediaAttemptsByKind(kind: "seek" | "play" | "pause"): void {
    for (const attempt of [...this.mediaActionAttempts]) {
      if (attempt.kind === kind) {
        attempt.cleanup()
      }
    }
  }

  private invalidateAllMediaAttempts(): void {
    for (const attempt of [...this.mediaActionAttempts]) {
      attempt.cleanup()
    }
  }

  private hasActiveOwnSeekAttempt(video: HTMLVideoElement): boolean {
    return this.mediaActionAttempts.some(
      (a) => !a.consumed && !a.invalidated && a.kind === "seek" && a.video === video
    )
  }

  private consumeMatchingMediaAttempt(
    kind: "seek" | "play" | "pause",
    video: HTMLVideoElement
  ): boolean {
    for (const attempt of this.mediaActionAttempts) {
      if (
        attempt.consumed ||
        attempt.invalidated ||
        attempt.kind !== kind ||
        attempt.video !== video
      ) {
        continue
      }
      if (kind === "seek") {
        const cur = video.currentTime
        const matchesOriginal =
          typeof attempt.targetTime === "number" && Math.abs(cur - attempt.targetTime) <= 0.05
        const matchesEffective =
          typeof attempt.effectiveTargetTime === "number" &&
          Math.abs(cur - attempt.effectiveTargetTime) <= 0.05
        if (!matchesOriginal && !matchesEffective) {
          continue
        }
      }
      attempt.consumed = true
      attempt.cleanup()
      return true
    }
    return false
  }

  private isEventFromExtensionUi(ev: Event): boolean {
    const overlayRoot = this.deps.getOverlayRoot() as ShadowRoot & { host?: HTMLElement }
    const overlayHost = overlayRoot?.host ?? null
    const path = typeof ev.composedPath === "function" ? ev.composedPath() : []
    for (const node of path) {
      if (!node || typeof node !== "object") continue
      if (
        node === overlayRoot ||
        (overlayHost && node === overlayHost) ||
        (this.barEl && node === this.barEl) ||
        (this.complianceBlockedBanner && node === this.complianceBlockedBanner)
      ) {
        return true
      }
      const el = node as HTMLElement
      if (
        el.id === "bilishot-overlay-host" ||
        (typeof el.classList?.contains === "function" &&
          el.classList.contains("bs-player-anchor-wrap"))
      ) {
        return true
      }
    }
    const target = ev.target as HTMLElement | null
    if (target) {
      if (
        (overlayHost && (target === overlayHost || overlayHost.contains?.(target))) ||
        (this.barEl && (target === this.barEl || this.barEl.contains?.(target))) ||
        target.id === "bilishot-overlay-host" ||
        target.closest?.(".bs-player-anchor-wrap")
      ) {
        return true
      }
    }
    return false
  }

  private invalidateAttemptsOnNativePlayerUserIntent(): void {
    for (const attempt of [...this.mediaActionAttempts]) {
      if (attempt.kind === "play" || attempt.kind === "pause" || !attempt.video.seeking) {
        attempt.cleanup()
      }
    }
  }

  private handleDocumentNativePointerDown(ev: Event): void {
    if (!this.open || this.destroyed || this.isEventFromExtensionUi(ev)) return
    const target = ev.target as Node | null
    const container = this.resolvePlayerContainerElement()
    const video = this.playheadBoundVideo ?? this.deps.getVideo()
    if (
      target &&
      ((container && typeof container.contains === "function" && container.contains(target)) ||
        (video && target === video))
    ) {
      this.invalidateAttemptsOnNativePlayerUserIntent()
    }
  }

  private handleDocumentNativeKeydown(ev: KeyboardEvent): void {
    if (!this.open || this.destroyed || this.isEventFromExtensionUi(ev)) return
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return
    const target = ev.target as HTMLElement | null
    if (target) {
      const tag = target.tagName
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target.isContentEditable
      ) {
        return
      }
    }
    const key = ev.key
    const isPlayerControlKey =
      key === " " ||
      key === "Spacebar" ||
      key === "ArrowLeft" ||
      key === "ArrowRight" ||
      key === "k" ||
      key === "K" ||
      key === "j" ||
      key === "J" ||
      key === "l" ||
      key === "L" ||
      key === "Home" ||
      key === "End" ||
      /^[0-9]$/.test(key)
    if (isPlayerControlKey) {
      this.invalidateAttemptsOnNativePlayerUserIntent()
    }
  }

  public waitForRestoreSeekSettled(): Promise<void> {
    if (!this.restoreSeekInFlight) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.restoreSeekWaiters.push(resolve)
    })
  }

  private notifyRestoreSeekWaiters(): void {
    if (this.restoreSeekWaiters.length === 0) return
    const waiters = this.restoreSeekWaiters.splice(0, this.restoreSeekWaiters.length)
    for (const fn of waiters) {
      fn()
    }
  }

  private clearFrameSeekThrottle(): void {
    if (this.frameSeekThrottleTimer !== null) {
      if (typeof window !== "undefined" && typeof window.clearTimeout === "function") {
        window.clearTimeout(this.frameSeekThrottleTimer)
      } else {
        globalThis.clearTimeout(this.frameSeekThrottleTimer)
      }
      this.frameSeekThrottleTimer = null
    }
    this.pendingFrameSeekSec = null
  }

  private clearRestoreSeekIsolation(): void {
    if (this.restoreSeekCleanup) {
      const fn = this.restoreSeekCleanup
      this.restoreSeekCleanup = null
      fn()
    }
    this.restoreSeekInFlight = false
    this.notifyRestoreSeekWaiters()
  }

  private beginRestoreSeekIsolation(video: HTMLVideoElement): void {
    this.clearRestoreSeekIsolation()
    if (typeof video.addEventListener !== "function") {
      return
    }
    this.restoreSeekInFlight = true
    this.syncVideoControlActive()
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      if (typeof video.removeEventListener === "function") {
        video.removeEventListener("seeked", onSeeked)
      }
      globalThis.clearTimeout(timer)
      this.restoreSeekCleanup = null
      this.restoreSeekInFlight = false
      this.syncVideoControlActive()
      this.notifyRestoreSeekWaiters()
    }
    const onSeeked = () => finish()
    video.addEventListener("seeked", onSeeked, { once: true })
    const timer = globalThis.setTimeout(finish, 360)
    this.restoreSeekCleanup = () => {
      if (settled) return
      settled = true
      if (typeof video.removeEventListener === "function") {
        video.removeEventListener("seeked", onSeeked)
      }
      globalThis.clearTimeout(timer)
    }
  }

  private performOwnVideoSeek(video: HTMLVideoElement, targetSec: number): void {
    const safeDur =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
    const clampedTarget = Math.max(
      0,
      safeDur !== null ? Math.min(safeDur, targetSec) : targetSec
    )
    const prevTime = video.currentTime
    const willSeek =
      !Number.isFinite(prevTime) || Math.abs(prevTime - clampedTarget) >= 0.001
    if (!willSeek) return

    const canDispatchMediaEvents =
      typeof video.addEventListener === "function" &&
      (typeof video.readyState !== "number" || video.readyState >= 1)

    let attempt: ClipMediaActionAttempt | null = null
    if (canDispatchMediaEvents) {
      for (const pending of this.mediaActionAttempts) {
        if (
          !pending.consumed &&
          !pending.invalidated &&
          pending.kind === "seek" &&
          pending.video === video
        ) {
          pending.effectiveTargetTime = clampedTarget
        }
      }
      attempt = this.registerMediaActionAttempt("seek", video, clampedTarget)
    }

    video.currentTime = clampedTarget

    if (
      attempt &&
      video.seeking === false &&
      Number.isFinite(prevTime) &&
      Math.abs(video.currentTime - prevTime) < 0.0005
    ) {
      attempt.cleanup()
    }
  }

  private performOwnVideoPause(video: HTMLVideoElement): void {
    if (video.paused || typeof video.pause !== "function") return
    this.invalidateMediaAttemptsByKind("play")
    const attempt =
      typeof video.addEventListener === "function"
        ? this.registerMediaActionAttempt("pause", video)
        : null
    video.pause()
    if (attempt && !video.paused) {
      attempt.cleanup()
    }
  }

  private performOwnVideoPlay(video: HTMLVideoElement): void {
    if (!video.paused || typeof video.play !== "function") return
    this.invalidateMediaAttemptsByKind("pause")
    const attempt =
      typeof video.addEventListener === "function"
        ? this.registerMediaActionAttempt("play", video)
        : null
    const attemptId = attempt?.attemptId ?? null
    try {
      const maybePromise = video.play()
      if (maybePromise && typeof maybePromise.catch === "function") {
        void maybePromise.catch(() => {
          if (attemptId !== null) {
            this.invalidateMediaAttemptById(attemptId)
          }
        })
      }
    } catch {
      if (attemptId !== null) {
        this.invalidateMediaAttemptById(attemptId)
      }
    }
  }

  private ensurePreviewRestoreCaptured(video: HTMLVideoElement): void {
    const curSnapshot = this.deps.getMediaSnapshot()
    if (
      this.previewRestore &&
      this.previewRestore.video === video &&
      isSameMediaSnapshot(this.previewRestore.snapshot, curSnapshot)
    ) {
      return
    }
    const transientOrigin = this.deps.getTransientSeekOriginTime?.()
    const originTime =
      typeof transientOrigin === "number" && Number.isFinite(transientOrigin)
        ? transientOrigin
        : Number.isFinite(video.currentTime)
          ? video.currentTime
          : 0
    this.previewRestore = {
      video,
      snapshot: curSnapshot,
      previewGen: ++this.previewGeneration,
      currentTime: originTime,
      paused: Boolean(video.paused),
      muted: Boolean(video.muted),
      playbackRate:
        Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1
    }
  }

  private abandonPreviewControlOnExternalUserAction(): void {
    this.cancelDeferredPreview()
    if (this.previewTimer !== null) {
      window.clearInterval(this.previewTimer)
      this.previewTimer = null
    }
    this.clearFrameSeekThrottle()
    this.clearRestoreSeekIsolation()
    this.previewing = false
    this.framePreviewPoint = null
    this.previewRestore = null
    this.invalidateAllMediaAttempts()
    this.syncVideoControlActive()
    if (this.open && !this.destroyed) {
      this.syncDom()
    }
  }

  private handleVideoSeekingEvent(ev: Event): void {
    if (!this.open || this.destroyed) {
      return
    }
    const video = this.playheadBoundVideo
    if (!video) return
    if (this.deps.isExternalCaptureInternalEvent?.(ev, video)) {
      return
    }
    if (this.consumeMatchingMediaAttempt("seek", video)) {
      return
    }
    this.userActionEpoch++
    this.invalidateAllMediaAttempts()
    if (this.deferredPreviewRequest !== null) {
      this.cancelDeferredPreview()
    }
    if (!this.busy && this.previewRestore && !this.restoreSeekInFlight) {
      // User sought the native Bilibili progress bar externally -> relinquish preview restore!
      this.abandonPreviewControlOnExternalUserAction()
    }
  }

  private handleVideoSeekedEvent(): void {
    if (!this.open || this.destroyed) return
    this.syncPlayheadPosition()
    const video = this.playheadBoundVideo
    if (
      video &&
      video === this.deps.getVideo() &&
      this.pendingFrameSeekSec !== null &&
      this.framePreviewPoint !== null &&
      !this.busy
    ) {
      this.flushPendingFrameSeek(video, true)
    }
  }

  private handleVideoPauseEvent(ev: Event): void {
    if (!this.open || this.destroyed) return
    const video = this.playheadBoundVideo
    if (!video) return
    if (this.deps.isExternalCaptureInternalEvent?.(ev, video)) {
      return
    }
    if (this.consumeMatchingMediaAttempt("pause", video)) {
      return
    }
    this.userActionEpoch++
    this.invalidateAllMediaAttempts()
    if (this.deferredPreviewRequest !== null) {
      this.cancelDeferredPreview()
    }
  }

  private handleVideoPlayEvent(ev: Event): void {
    if (!this.open || this.destroyed) return
    const video = this.playheadBoundVideo
    if (!video) return
    if (this.deps.isExternalCaptureInternalEvent?.(ev, video)) {
      return
    }
    if (this.consumeMatchingMediaAttempt("play", video)) {
      return
    }
    this.userActionEpoch++
    this.invalidateAllMediaAttempts()
    if (this.deferredPreviewRequest !== null) {
      this.cancelDeferredPreview()
    }
    if (
      !this.busy &&
      !this.restoreSeekInFlight &&
      this.framePreviewPoint !== null &&
      !this.previewing
    ) {
      // User resumed normal playback outside ClipBar -> exit freeze-frame preview & relinquish restore
      this.abandonPreviewControlOnExternalUserAction()
    }
  }

  private handleBoundVideoEmptied(): void {
    this.cleanupActiveDragSession()
    this.cancelDeferredPreview()
    this.invalidateAllMediaAttempts()
    if (
      this.previewRestore &&
      !isSameMediaSnapshot(this.previewRestore.snapshot, this.deps.getMediaSnapshot())
    ) {
      this.stopPreview(false)
    }
  }

  private flushPendingFrameSeek(video: HTMLVideoElement, immediate: boolean): void {
    if (!this.open || this.destroyed || this.pendingFrameSeekSec === null || this.busy) {
      this.pendingFrameSeekSec = null
      return
    }
    if (this.deps.isExternalCaptureBusy?.()) {
      return
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now()
    const isStillSeeking =
      Boolean((video as HTMLVideoElement & { seeking?: boolean }).seeking) &&
      (this.hasActiveOwnSeekAttempt(video) || now - this.lastFrameSeekIssuedAtMs < 240)
    const withinThrottle = !immediate && now - this.lastFrameSeekIssuedAtMs < 48

    if (isStillSeeking || withinThrottle) {
      if (this.frameSeekThrottleTimer === null) {
        const waitMs = isStillSeeking
          ? 48
          : Math.max(12, Math.ceil(48 - (now - this.lastFrameSeekIssuedAtMs)))
        const scheduledGen = this.previewGeneration
        const scheduledVideo = video
        const scheduledSnapshot = this.deps.getMediaSnapshot()
        const setT =
          typeof window !== "undefined" && typeof window.setTimeout === "function"
            ? window.setTimeout.bind(window)
            : globalThis.setTimeout.bind(globalThis)
        this.frameSeekThrottleTimer = setT(() => {
          this.frameSeekThrottleTimer = null
          if (
            !this.open ||
            this.destroyed ||
            this.busy ||
            this.framePreviewPoint === null ||
            this.previewGeneration !== scheduledGen
          ) {
            this.pendingFrameSeekSec = null
            return
          }
          const curSnap = this.deps.getMediaSnapshot()
          const curVideo = curSnap.videoEl
          if (
            !curVideo ||
            curVideo !== scheduledVideo ||
            curVideo.isConnected === false ||
            this.deps.isDrmDetected() ||
            !isSameMediaSnapshot(scheduledSnapshot, curSnap)
          ) {
            this.pendingFrameSeekSec = null
            return
          }
          this.flushPendingFrameSeek(curVideo, false)
        }, waitMs) as unknown as number
      }
      return
    }

    if (this.frameSeekThrottleTimer !== null) {
      globalThis.clearTimeout(this.frameSeekThrottleTimer)
      this.frameSeekThrottleTimer = null
    }
    const target = this.pendingFrameSeekSec
    this.pendingFrameSeekSec = null
    this.lastFrameSeekIssuedAtMs = now
    if (Math.abs(video.currentTime - target) >= 0.01) {
      this.performOwnVideoSeek(video, target)
    }
    this.syncPlayheadPosition()
  }

  private scheduleDeferredPreviewWhenExternalCaptureIdle(): void {
    const req = this.deferredPreviewRequest
    if (!req) return
    const reqToken = req.token
    const waitFn = this.deps.waitForExternalCaptureIdle
    const waiter: Promise<VideoTxIdleOutcome | void> = waitFn
      ? waitFn()
      : Promise.resolve("completed-restored")
    void waiter.then(
      (rawOutcome) => {
        const txOutcome: VideoTxIdleOutcome = rawOutcome ?? "completed-restored"
        if (
          !this.open ||
          this.destroyed ||
          this.busy ||
          !this.deferredPreviewRequest ||
          this.deferredPreviewRequest.token !== reqToken
        ) {
          return
        }
        // P1-R2-1 & P1-R3-1: Only apply deferred preview if Stitch completed & restored origin cleanly
        // AND zero newer native user seek/Play/Pause actions intervened while queued.
        if (txOutcome !== "completed-restored") {
          this.cancelDeferredPreview()
          return
        }
        if (this.deps.isExternalCaptureBusy?.()) {
          this.scheduleDeferredPreviewWhenExternalCaptureIdle()
          return
        }
        const activeReq = this.deferredPreviewRequest
        if (this.userActionEpoch !== activeReq.userActionEpoch) {
          this.cancelDeferredPreview()
          return
        }
        this.deferredPreviewRequest = null
        const curSnap = this.deps.getMediaSnapshot()
        if (
          !curSnap.videoEl ||
          curSnap.videoEl !== activeReq.video ||
          curSnap.videoEl.isConnected === false ||
          this.deps.isDrmDetected() ||
          !isSameMediaSnapshot(activeReq.snapshot, curSnap)
        ) {
          return
        }
        if (activeReq.kind === "frame") {
          this.previewFrameAt(activeReq.which, activeReq.targetSec, { immediate: true })
          this.syncDom()
        } else if (!this.previewing) {
          this.togglePreview()
        }
      },
      () => {
        if (this.deferredPreviewRequest && this.deferredPreviewRequest.token === reqToken) {
          this.cancelDeferredPreview()
        }
      }
    )
  }

  /**
   * Freezes playback and seeks `<video>` to the active A/B handle frame with coalescing throttle
   * (preventing decoder seek storms while keeping Stitch auto-capture 100% isolated).
   */
  public previewFrameAt(
    which: "start" | "end",
    targetSec: number,
    options: {
      immediate?: boolean
      dragToken?: number
      expectedVideo?: HTMLVideoElement
      expectedSnapshot?: MediaIdentitySnapshot
    } = {}
  ): void {
    if (!this.open || this.destroyed || this.busy) return
    if (
      options.dragToken !== undefined &&
      (!this.activeDragSession ||
        this.activeDragSession.token !== options.dragToken ||
        this.dragSessionToken !== options.dragToken)
    ) {
      return
    }
    const snapshot = this.deps.getMediaSnapshot()
    const video = snapshot.videoEl
    if (!video || video.isConnected === false || this.deps.isDrmDetected()) return
    if (options.expectedVideo && video !== options.expectedVideo) return
    if (options.expectedSnapshot && !isSameMediaSnapshot(options.expectedSnapshot, snapshot)) {
      return
    }

    // P2-2: Mutual exclusion — never clobber or abort an in-flight Stitch recaptureFrame / retroCapture transaction!
    // Coalesce the requested preview frame and apply seamlessly the instant Stitch's active video transaction finishes.
    if (this.deps.isExternalCaptureBusy?.()) {
      const wasWaiting = this.deferredPreviewRequest !== null
      const token = wasWaiting ? this.deferredPreviewRequest!.token : ++this.deferredPreviewToken
      this.deferredPreviewRequest = {
        kind: "frame",
        token,
        userActionEpoch: this.userActionEpoch,
        which,
        targetSec,
        immediate: Boolean(options.immediate),
        video,
        snapshot
      }
      if (!wasWaiting) {
        this.scheduleDeferredPreviewWhenExternalCaptureIdle()
      }
      return
    }

    this.cancelDeferredPreview()

    // If range playback preview was running, pause the loop interval while keeping the original `previewRestore`!
    if (this.previewTimer !== null) {
      window.clearInterval(this.previewTimer)
      this.previewTimer = null
    }
    this.previewing = false
    // P2-4 & P2-R2-1: Entering freeze-frame preview pauses playback; invalidate any pending play attempts so real user Play is NEVER swallowed!
    this.invalidateMediaAttemptsByKind("play")

    this.clearRestoreSeekIsolation()
    this.ensurePreviewRestoreCaptured(video)
    this.framePreviewPoint = which
    // Activate isolation guard BEFORE pausing/seeking so zero synchronous or microtask listeners misfire!
    this.syncVideoControlActive()

    this.performOwnVideoPause(video)

    const dur = this.getEffectiveDuration()
    const clampedTarget =
      dur > 0 ? clampNumber(targetSec, 0, Math.max(0, dur)) : Math.max(0, targetSec)
    this.pendingFrameSeekSec = Math.round(clampedTarget * 100) / 100
    this.flushPendingFrameSeek(video, Boolean(options.immediate))
  }

  private attachPlayheadVideoListener(video: HTMLVideoElement | null): void {
    this.detachPlayheadVideoListener()
    if (!video || typeof video.addEventListener !== "function") return
    this.playheadBoundVideo = video
    video.addEventListener("timeupdate", this.onPlayheadTimeUpdateBound)
    video.addEventListener("seeking", this.onVideoSeekingBound)
    video.addEventListener("seeked", this.onVideoSeekedBound)
    video.addEventListener("play", this.onVideoPlayBound)
    video.addEventListener("pause", this.onVideoPauseBound)
    video.addEventListener("emptied", this.onVideoEmptiedBound)
  }

  private detachPlayheadVideoListener(): void {
    if (!this.playheadBoundVideo) return
    if (typeof this.playheadBoundVideo.removeEventListener === "function") {
      this.playheadBoundVideo.removeEventListener("timeupdate", this.onPlayheadTimeUpdateBound)
      this.playheadBoundVideo.removeEventListener("seeking", this.onVideoSeekingBound)
      this.playheadBoundVideo.removeEventListener("seeked", this.onVideoSeekedBound)
      this.playheadBoundVideo.removeEventListener("play", this.onVideoPlayBound)
      this.playheadBoundVideo.removeEventListener("pause", this.onVideoPauseBound)
      this.playheadBoundVideo.removeEventListener("emptied", this.onVideoEmptiedBound)
    }
    this.playheadBoundVideo = null
  }

  private async refreshQuickSavePermissionHint(): Promise<void> {
    const checkPerms = this.deps.checkPermissions ?? checkClipPermissions
    try {
      const res = await checkPerms()
      this.hasQuickSavePerm = res.granted
      this.syncDom()
    } catch {
      // ignore
    }
  }

  private canRecordLocally(): boolean {
    return Boolean(pickSupportedRecorderMime(true) || pickSupportedRecorderMime(false))
  }

  public async verifyCurrentMediaNow(): Promise<VerifiedPublicMediaGrantResponse | null> {
    const locale = getUiLocale()
    const snapshot = this.deps.getMediaSnapshot()
    const video = snapshot.videoEl
    if (!video) {
      this.setVerificationErrorSource({ kind: "video-not-ready" }, getUiLocale())
      this.syncDom()
      return null
    }

    const existing = this.getVerifiedGrant()
    if (existing) {
      return existing
    }

    const myVerifyGen = ++this.verifyGeneration
    this.verifyingMedia = true
    this.setVerificationErrorSource(null)
    this.syncDom()

    const verifier = this.deps.verifyPublicMedia ?? requestVerifiedPublicMedia
    try {
      const res = await verifier(video.videoWidth, video.videoHeight)
      if (myVerifyGen !== this.verifyGeneration) return null
      if (!isSameMediaSnapshot(snapshot, this.deps.getMediaSnapshot())) return null

      if (!res.ok) {
        if (res.reason) {
          console.debug("[BiliShot] Public media verification failed:", res.reasonCode, res.reason)
        }
        const curLocale = getUiLocale()
        this.verifiedMedia = null
        this.setVerificationErrorSource(
          { kind: "friendly", err: res.reason, reasonCode: res.reasonCode },
          curLocale
        )
        if (res.isComplianceBlock && this.verificationError) {
          this.deps.showToast(this.verificationError, "info")
          this.close({ restorePreview: false })
        }
        return null
      }

      this.verifiedMedia = { snapshot, grant: res }
      this.setVerificationErrorSource(null)
      this.preferredEngine = res.hasDash && res.playInfo ? "dash" : "recorder"
      if (res.hasDash && res.playInfo) {
        // Prefer matching current player resolution when playing HD (>= 720p);
        // otherwise default to the highest available public non-restricted quality
        // instead of locking to a low initial startup stream (e.g. 360P).
        const matchPlayer = video.videoHeight >= 720
        const best = selectBestDashStreams(
          res.playInfo,
          matchPlayer ? video.videoWidth : 0,
          matchPlayer ? video.videoHeight : 0,
          this.selectedVideoStreamId ?? undefined
        )
        this.selectedVideoStreamId = best?.video.id ?? null
      } else {
        this.selectedVideoStreamId = null
      }
      this.lastQualitySignature = ""
      return res
    } catch (err) {
      if (myVerifyGen !== this.verifyGeneration) return null
      this.verifiedMedia = null
      this.setVerificationErrorSource({ kind: "friendly", err }, getUiLocale())
      return null
    } finally {
      if (myVerifyGen === this.verifyGeneration) {
        this.verifyingMedia = false
        this.syncDom()
      }
    }
  }

  public stopPreview(restoreState = true): void {
    this.cancelDeferredPreview()
    this.previewGeneration++
    if (this.previewTimer !== null) {
      window.clearInterval(this.previewTimer)
      this.previewTimer = null
    }
    this.clearFrameSeekThrottle()
    this.previewing = false
    this.framePreviewPoint = null
    const snap = this.previewRestore
    this.previewRestore = null
    if (
      restoreState &&
      snap &&
      snap.video.isConnected !== false &&
      !this.deps.isDrmDetected() &&
      isSameMediaSnapshot(snap.snapshot, this.deps.getMediaSnapshot())
    ) {
      // Keep isolation active while restoring original time & playback state
      this.videoControlActive = true
      this.deps.onVideoPreviewActiveChange?.(true)
      snap.video.playbackRate = snap.playbackRate
      snap.video.muted = snap.muted
      if (snap.paused) {
        this.performOwnVideoPause(snap.video)
      }
      if (Number.isFinite(snap.currentTime)) {
        const needsSeek = Math.abs(snap.video.currentTime - snap.currentTime) >= 0.02
        if (needsSeek) {
          this.beginRestoreSeekIsolation(snap.video)
        }
        this.performOwnVideoSeek(snap.video, snap.currentTime)
      }
      if (!snap.paused) {
        this.performOwnVideoPlay(snap.video)
      }
    } else if (!restoreState) {
      this.clearRestoreSeekIsolation()
    }
    this.syncVideoControlActive()
    if (this.open && !this.destroyed) {
      this.syncDom()
    }
  }

  public togglePreview(): void {
    if (!this.open || this.destroyed || this.busy) return
    if (this.previewing) {
      this.stopPreview(true)
      return
    }
    const snapshot = this.deps.getMediaSnapshot()
    const video = snapshot.videoEl
    if (!video || video.isConnected === false || this.deps.isDrmDetected()) return
    const val = validateClipRange(this.startSec, this.endSec, this.getEffectiveDuration())
    if (!val.valid) return

    if (this.deps.isExternalCaptureBusy?.()) {
      const wasWaiting = this.deferredPreviewRequest !== null
      const token = wasWaiting ? this.deferredPreviewRequest!.token : ++this.deferredPreviewToken
      this.deferredPreviewRequest = {
        kind: "range",
        token,
        userActionEpoch: this.userActionEpoch,
        video,
        snapshot
      }
      if (!wasWaiting) {
        this.scheduleDeferredPreviewWhenExternalCaptureIdle()
      }
      return
    }

    this.cancelDeferredPreview()
    this.clearFrameSeekThrottle()
    this.clearRestoreSeekIsolation()
    this.ensurePreviewRestoreCaptured(video)
    const previewGen = ++this.previewGeneration
    if (this.previewRestore) {
      this.previewRestore.previewGen = previewGen
    }
    this.framePreviewPoint = null
    this.previewing = true
    this.invalidateMediaAttemptsByKind("pause")
    this.syncVideoControlActive()
    this.performOwnVideoSeek(video, this.startSec)
    // P2-4: Only calls play() & expects a 'play' event if video was actually paused!
    this.performOwnVideoPlay(video)

    this.previewTimer = window.setInterval(() => {
      if (
        !this.open ||
        this.destroyed ||
        !this.previewing ||
        !this.previewRestore ||
        this.previewRestore.previewGen !== previewGen
      ) {
        return
      }
      const curSnapshot = this.deps.getMediaSnapshot()
      const v = curSnapshot.videoEl
      if (
        !v ||
        v !== this.previewRestore.video ||
        this.deps.isDrmDetected() ||
        !isSameMediaSnapshot(this.previewRestore.snapshot, curSnapshot)
      ) {
        this.stopPreview(false)
        return
      }
      this.syncPlayheadPosition()
      if (v.currentTime >= this.endSec - 0.04) {
        if (this.loopPreview) {
          this.performOwnVideoSeek(v, this.startSec)
          this.performOwnVideoPlay(v)
        } else {
          this.stopPreview(true)
        }
      }
    }, 60)

    this.syncDom()
  }

  public close(options: { restorePreview?: boolean } = {}): void {
    const wasOpen = this.open
    const hadComplianceBanner = Boolean(this.complianceBlockedBanner)
    // P1-1 & P1-2: Commit closed state FIRST and immediately tear down active drag, layout observers, and external spacer
    // BEFORE stopPreview() so syncDom/updateBarDockingLayout can NEVER recreate the spacer!
    this.open = false
    this.pendingInitialExternalScroll = false
    this.cleanupActiveDragSession()
    this.cancelDeferredPreview()
    this.detachLayoutObservers()
    this.removeComplianceBlockedBanner(false)
    this.removeExternalSpacer()

    this.stopPreview(options.restorePreview ?? true)
    this.detachPlayheadVideoListener()
    this.invalidateAllMediaAttempts()
    this.verifyGeneration++
    this.verifyingMedia = false
    this.cancelActiveJob()
    this.syncVideoControlActive()
    this.setNoticeSource(null)
    this.setVerificationErrorSource(null)
    this.progress = null
    if (this.barEl) {
      this.barEl.remove()
      this.barEl = null
      this.refs = null
    }
    // Ensure this instance's external spacer remains torn down after preview cleanup
    this.removeExternalSpacer()
    if (wasOpen || hadComplianceBanner) {
      if (wasOpen) {
        this.deps.onDockLayoutChange?.({
          open: false,
          dockEdge: "bottom",
          topPx: 0,
          bottomPx: 0
        })
      }
      this.deps.onOpenStateChange?.(false)
    }
  }

  public onVideoRouteChanged(): void {
    this.cleanupActiveDragSession()
    this.cancelDeferredPreview()
    this.verifiedMedia = null
    this.selectedVideoStreamId = null
    this.lastQualitySignature = ""
    this.verifyGeneration++
    this.stopPreview(false)
    if (this.busy || this.isOpen() || this.externalSpacerEl) {
      this.close({ restorePreview: false })
    } else {
      this.removeExternalSpacer()
    }
  }

  public onDrmOrMediaInvalidated(reason?: string): void {
    this.cleanupActiveDragSession()
    this.cancelDeferredPreview()
    this.verifiedMedia = null
    this.selectedVideoStreamId = null
    this.lastQualitySignature = ""
    this.verifyGeneration++
    this.stopPreview(false)
    if (this.busy || this.open || this.externalSpacerEl) {
      this.close({ restorePreview: false })
      if (reason) {
        this.deps.showToast(reason, "info")
      }
    } else {
      this.removeExternalSpacer()
    }
  }

  public onPageHide(): void {
    this.cleanupActiveDragSession()
    this.cancelDeferredPreview()
    this.clearRestoreSeekIsolation()
    if (
      this.isOpen() ||
      this.busy ||
      this.previewing ||
      this.framePreviewPoint !== null ||
      this.externalSpacerEl
    ) {
      this.close({ restorePreview: false })
    } else {
      this.removeExternalSpacer()
    }
    this.syncVideoControlActive()
  }

  public applyPreset(kind: "last15" | "last30" | "fromNow"): void {
    if (!this.open || this.destroyed || this.busy) return
    const snapshot = this.deps.getMediaSnapshot()
    const video = snapshot.videoEl
    if (!video || video.isConnected === false) return
    const dur = this.getEffectiveDuration()
    this.activePreset = kind
    if (kind === "last15") {
      const w = computeDefaultClipWindow(this.anchorNowSec, dur, 15)
      this.startSec = w.startSec
      this.endSec = w.endSec
    } else if (kind === "last30") {
      const w = computeDefaultClipWindow(this.anchorNowSec, dur, 30)
      this.startSec = w.startSec
      this.endSec = w.endSec
    } else {
      const now =
        !this.previewing &&
        this.framePreviewPoint === null &&
        !this.previewRestore &&
        video &&
        Number.isFinite(video.currentTime)
          ? video.currentTime
          : this.previewRestore
            ? this.previewRestore.currentTime
            : this.anchorNowSec
      const safeStart = Math.max(0, Math.round(now * 10) / 10)
      const safeEnd =
        dur > 0 ? Math.min(dur, safeStart + 15) : safeStart + 15
      this.startSec = safeStart
      this.endSec = Math.round(safeEnd * 10) / 10
    }
    this.startDraftError = null
    this.endDraftError = null
    this.previewFrameAt("start", this.startSec, {
      immediate: true,
      expectedVideo: video,
      expectedSnapshot: snapshot
    })
    this.syncDom(true)
  }

  public setStartToCurrent(): void {
    if (!this.open || this.destroyed || this.busy) return
    const video = this.deps.getVideo()
    if (!video || video.isConnected === false) return
    const dur = this.getEffectiveDuration()
    this.startSec = Math.max(0, Math.round(video.currentTime * 10) / 10)
    if (this.endSec <= this.startSec) {
      this.endSec = dur > 0 ? Math.min(dur, this.startSec + 15) : this.startSec + 15
    }
    this.startDraftError = null
    this.syncDom(true)
  }

  public setEndToCurrent(): void {
    if (!this.open || this.destroyed || this.busy) return
    const video = this.deps.getVideo()
    if (!video || video.isConnected === false) return
    const dur = this.getEffectiveDuration()
    const cur =
      dur > 0
        ? Math.min(dur, Math.max(0, Math.round(video.currentTime * 10) / 10))
        : Math.max(0, Math.round(video.currentTime * 10) / 10)
    this.endSec = cur
    if (this.endSec <= this.startSec) {
      this.startSec = Math.max(0, Math.round((this.endSec - 15) * 10) / 10)
    }
    this.endDraftError = null
    this.syncDom(true)
  }

  public destroy(): void {
    this.destroyed = true
    this.cleanupActiveDragSession()
    this.cancelDeferredPreview()
    this.close({ restorePreview: true })
    this.clearRestoreSeekIsolation()
    this.removeExternalSpacer()
    this.syncVideoControlActive()
  }

  private getEffectiveDuration(): number {
    const video = this.deps.getVideo()
    const grant = this.getVerifiedGrant()
    const vDur = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
    const gDur = grant?.authoritativeDurationSec ?? 0
    if (gDur > 0 && vDur > 0) return Math.min(gDur, vDur)
    return gDur || vDur
  }

  private hasVerifiedDash(): boolean {
    const grant = this.getVerifiedGrant()
    return Boolean(grant && grant.hasDash && grant.playInfo)
  }

  private getStatusBadgeText(): string {
    const locale = getUiLocale()
    if (this.verifyingMedia) {
      return t("正在检查能否保存此视频…", "Checking video…", locale)
    }
    const grant = this.getVerifiedGrant()
    if (!grant) {
      return t("暂时无法确认能否保存", "Unable to check right now", locale)
    }
    if (this.preferredEngine === "recorder" || !grant.hasDash || !grant.playInfo) {
      const dur = Math.max(1, Math.round(this.endSec - this.startSec))
      return t(`边播边录（约 ${dur} 秒）`, `Record while playing (~${dur}s)`, locale)
    }
    const qualities = this.getAvailableQualities()
    if (qualities.length > 0) {
      return t("快速保存", "Quick Save", locale)
    }
    const track = grant.playInfo.dash?.video[0]
    const h = track?.height ?? this.deps.getVideo()?.videoHeight
    const safeH =
      typeof h === "number" && Number.isSafeInteger(h) && h > 0 && h <= 16384 ? ` · ${h}P` : ""
    return t(`快速保存${safeH}`, `Quick Save${safeH}`, locale)
  }

  private switchToRecorderEngine(): void {
    if (this.preferredEngine === "recorder") return
    this.preferredEngine = "recorder"
    this.setNoticeSource(null)
    this.syncDom()
  }

  private getPublicQualityCapState(locale: "zh" | "en") {
    const grant = this.getVerifiedGrant()
    if (!grant || !grant.hasDash || !grant.playInfo?.dash || this.preferredEngine === "recorder") {
      return null
    }
    const qualities = this.getAvailableQualities()
    if (qualities.length === 0) return null
    return resolvePublicQualityCap(
      {
        maxPublicTrack: qualities[0],
        acceptQualities: grant.playInfo.dash.acceptQualities,
        playerHeight: this.deps.getVideo()?.videoHeight ?? 0
      },
      locale
    )
  }

  private isJobOwner(
    gen: number,
    controller: AbortController,
    initialSnapshot: MediaIdentitySnapshot
  ): boolean {
    if (
      gen !== this.jobGeneration ||
      this.activeJobController !== controller ||
      controller.signal.aborted
    ) {
      return false
    }
    return isSameMediaSnapshot(initialSnapshot, this.deps.getMediaSnapshot())
  }

  private cancelActiveJob(): void {
    this.jobGeneration++
    if (this.activePermissionWaiterId) {
      const wid = this.activePermissionWaiterId
      this.activePermissionWaiterId = null
      cancelPendingClipPermissions(wid)
    }
    if (this.activeJobController) {
      this.activeJobController.abort()
      this.activeJobController = null
    }
    this.busy = false
    this.progress = null
    this.syncVideoControlActive()
  }

  private adjustPoint(which: "start" | "end", delta: number): void {
    if (!this.open || this.destroyed || this.busy) return
    const snapshot = this.deps.getMediaSnapshot()
    const video = snapshot.videoEl
    if (!video || video.isConnected === false || this.deps.isDrmDetected()) return
    this.activePreset = null
    const dur = this.getEffectiveDuration()
    const maxDur = dur > 0 ? dur : Number.POSITIVE_INFINITY
    if (which === "start") {
      this.startSec = Math.round(clampNumber(this.startSec + delta, 0, maxDur) * 10) / 10
      this.startDraftError = null
      this.previewFrameAt("start", this.startSec, {
        immediate: true,
        expectedVideo: video,
        expectedSnapshot: snapshot
      })
    } else {
      this.endSec = Math.round(clampNumber(this.endSec + delta, 0, maxDur) * 10) / 10
      this.endDraftError = null
      this.previewFrameAt("end", this.endSec, {
        immediate: true,
        expectedVideo: video,
        expectedSnapshot: snapshot
      })
    }
    this.syncDom(true)
  }

  private verifyVideoMatchesPublicGrant(
    video: HTMLVideoElement,
    grant: VerifiedPublicMediaGrantResponse,
    initialSnapshot: MediaIdentitySnapshot
  ): { ok: true } | { ok: false; reason: string } {
    const locale = getUiLocale()
    if (grant.isPublicUgc !== true) {
      return {
        ok: false,
        reason: t("只能保存公开投稿的片段，这条视频不支持保存", "Only public videos can be clipped.", locale)
      }
    }
    const curSnapshot = this.deps.getMediaSnapshot()
    if (!isSameMediaSnapshot(initialSnapshot, curSnapshot)) {
      return {
        ok: false,
        reason: t("视频已切换，请重新选择片段", "Video changed. Please reselect the clip.", locale)
      }
    }
    if (curSnapshot.bvid.toLowerCase() !== grant.bvid.toLowerCase()) {
      return {
        ok: false,
        reason: t("视频已切换，请重新选择片段", "Video changed. Please reselect the clip.", locale)
      }
    }
    const compliance = this.getComplianceStatus()
    if (!compliance.allowed) {
      return {
        ok: false,
        reason: formatComplianceReason(compliance.reasonCode, locale)
      }
    }
    if (video.isConnected === false || video.readyState < 2) {
      return {
        ok: false,
        reason: t("还没找到可保存的画面，请等正片开始后再试", "Wait for playback to start and try again.", locale)
      }
    }
    if (
      grant.authoritativeDurationSec > 0 &&
      Number.isFinite(video.duration) &&
      video.duration > 0
    ) {
      const allowedDrift = Math.max(5, grant.authoritativeDurationSec * 0.05)
      if (Math.abs(video.duration - grant.authoritativeDurationSec) > allowedDrift) {
        return {
          ok: false,
          reason: t(
            "视频时长与正片不一致，请等正片开始后再试",
            "Video length does not match main playback. Wait for the main video to start.",
            locale
          )
        }
      }
    }
    return { ok: true }
  }

  public async exportClip(forceRecorder = false): Promise<void> {
    await this.startExport(forceRecorder)
  }

  private async startExport(forceRecorder = false): Promise<void> {
    const locale = getUiLocale()
    if (!this.open || this.destroyed || this.busy) return
    this.cleanupActiveDragSession()
    this.cancelDeferredPreview()
    if (this.previewing) {
      this.stopPreview(true)
    } else {
      this.clearFrameSeekThrottle()
    }

    const compliance = this.getComplianceStatus()
    if (!compliance.allowed) {
      this.deps.showToast(
        formatComplianceReason(compliance.reasonCode, locale),
        "error"
      )
      this.close({ restorePreview: false })
      return
    }

    const initialSnapshot = this.deps.getMediaSnapshot()
    const video = initialSnapshot.videoEl
    if (!video) {
      this.deps.showToast(
        t("还没找到视频画面，请等视频开始播放", "Video player not ready.", locale),
        "error"
      )
      return
    }

    // Independently verify public UGC identity via Background SW before ANY engine!
    let grant = this.getVerifiedGrant()
    if (!grant) {
      grant = await this.verifyCurrentMediaNow()
      if (!grant || !isSameMediaSnapshot(initialSnapshot, this.deps.getMediaSnapshot())) {
        if (this.verificationError) {
          this.deps.showToast(this.verificationError, "error", {
            detail: this.verificationDetail ?? undefined
          })
        }
        return
      }
    }

    const sourceCheck = this.verifyVideoMatchesPublicGrant(video, grant, initialSnapshot)
    if (!sourceCheck.ok) {
      this.deps.showToast(sourceCheck.reason, "error")
      return
    }

    const effectiveDuration = this.getEffectiveDuration()
    const validation = validateClipRange(this.startSec, this.endSec, effectiveDuration)
    if (!validation.valid) {
      this.deps.showToast(
        formatRangeReason(validation.reasonCode, locale),
        "error"
      )
      return
    }

    const myGen = ++this.jobGeneration
    const controller = new AbortController()
    const waiterId = `w_${myGen}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    this.activeJobController = controller
    this.busy = true
    this.setNoticeSource(null)

    const useRecorder =
      forceRecorder || this.preferredEngine === "recorder" || !grant.hasDash || !grant.playInfo
    if (useRecorder && this.deps.isExternalCaptureBusy?.()) {
      await this.deps.waitForExternalCaptureIdle?.()
      if (!this.open || this.destroyed || !this.isJobOwner(myGen, controller, initialSnapshot)) {
        return
      }
    }
    if (useRecorder) {
      this.stopPreview(false)
    }
    this.syncVideoControlActive()

    const checkPerms = this.deps.checkPermissions ?? checkClipPermissions
    const reqPerms = this.deps.requestPermissions ?? requestClipPermissions
    const runDash = this.deps.clipDash ?? clipDashStreamToMp4
    const runRecorder = this.deps.recordWebm ?? recordVideoClip
    const doDownload = this.deps.downloadClip ?? downloadBlob

    try {
      if (!useRecorder && grant.playInfo) {
        this.progress = {
          phase: "permission",
          percent: 0,
          indeterminate: true,
          message: t("准备片段…", "Preparing clip…", locale)
        }
        this.syncDom()

        this.activePermissionWaiterId = waiterId
        let perm = await checkPerms()
        if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
        this.activePermissionWaiterId = null
        this.hasQuickSavePerm = perm.granted

        if (!perm.granted) {
          this.progress = {
            phase: "permission",
            percent: 0,
            indeterminate: true,
            message: t("等待浏览器确认快速保存权限…", "Waiting for browser permission…", locale)
          }
          this.syncDom()
          this.activePermissionWaiterId = waiterId
          perm = await reqPerms(waiterId, this.canRecordLocally())
          if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
          this.activePermissionWaiterId = null
          this.hasQuickSavePerm = perm.granted
        }

        const postPermCompliance = this.getComplianceStatus()
        if (!postPermCompliance.allowed) {
          this.deps.showToast(
            formatComplianceReason(postPermCompliance.reasonCode, locale),
            "info"
          )
          this.close({ restorePreview: false })
          return
        }

        if (!perm.granted) {
          if (perm.preferRecorder && this.canRecordLocally()) {
            this.preferredEngine = "recorder"
            this.busy = false
            this.activeJobController = null
            this.progress = null
            this.syncDom()
            await this.startExport(true)
            return
          }
          if (this.canRecordLocally()) {
            this.preferredEngine = "recorder"
            this.setNoticeSource({ kind: "perm-denied-can-record" }, getUiLocale())
          } else {
            this.setNoticeSource({ kind: "perm-denied-no-record" }, getUiLocale())
          }
          return
        }

        let activeGrant: VerifiedPublicMediaGrantResponse = grant
        let result: Awaited<ReturnType<typeof clipDashStreamToMp4>> | null = null

        for (let attempt = 0; attempt < 2; attempt++) {
          if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
          if (!activeGrant.playInfo) {
            throw new Error(t("暂时无法快速保存", "Quick Save unavailable", locale))
          }
          try {
            result = await runDash({
              grantId: activeGrant.grantId,
              playInfo: activeGrant.playInfo,
              videoWidth: video.videoWidth,
              videoHeight: video.videoHeight,
              preferredVideoId: this.getSelectedQualityId() ?? undefined,
              startSec: this.startSec,
              endSec: this.endSec,
              signal: controller.signal,
              onProgress: (p) => {
                if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
                this.progress = {
                  ...p,
                  message: this.humanizeDashProgress(p, getUiLocale())
                }
                this.syncDom()
              }
            })
            break
          } catch (dashErr) {
            if (attempt === 0 && isGrantExpiredError(dashErr)) {
              this.verifiedMedia = null
              if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
              const retryCompliance = this.getComplianceStatus()
              if (!retryCompliance.allowed) {
                this.deps.showToast(
                  formatComplianceReason(retryCompliance.reasonCode, locale),
                  "info"
                )
                this.close({ restorePreview: false })
                return
              }
              this.progress = {
                phase: "permission",
                percent: 0,
                indeterminate: true,
                message: t("正在重新连接 B 站…", "Reconnecting to Bilibili…", locale)
              }
              this.syncDom()
              const refreshed = await this.verifyCurrentMediaNow()
              if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
              if (!refreshed || !refreshed.hasDash || !refreshed.playInfo) {
                throw new Error(this.verificationError || t("请重试", "Please try again.", locale))
              }
              const postRefreshCheck = this.verifyVideoMatchesPublicGrant(
                video,
                refreshed,
                initialSnapshot
              )
              if (!postRefreshCheck.ok) {
                throw new Error(postRefreshCheck.reason)
              }
              const retryPerm = await checkPerms()
              if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
              if (!retryPerm.granted) {
                this.hasQuickSavePerm = false
                if (this.canRecordLocally()) this.preferredEngine = "recorder"
                this.setNoticeSource({ kind: "perm-revoked" }, getUiLocale())
                return
              }
              activeGrant = refreshed
              continue
            }
            throw dashErr
          }
        }

        if (!result || !this.isJobOwner(myGen, controller, initialSnapshot)) return

        const meta = getVideoMetadata()
        const filename = buildClipFilename(
          meta.title,
          result.actualStartSec,
          result.actualEndSec,
          result.ext
        )
        doDownload(result.blob, filename)
        const doneLocale = getUiLocale()
        const snappedNote =
          Math.abs(result.actualStartSec - this.startSec) >= 0.8 ||
          Math.abs(result.actualEndSec - this.endSec) >= 0.8
            ? t(
                `（实际保存 ${formatDisplayTime(result.actualStartSec)} - ${formatDisplayTime(
                  result.actualEndSec
                )}）`,
                ` (saved ${formatDisplayTime(result.actualStartSec)} - ${formatDisplayTime(
                  result.actualEndSec
                )})`,
                doneLocale
              )
            : ""
        this.deps.showToast(
          t(
            `视频已交给浏览器保存：${filename}${snappedNote}`,
            `Sent clip to browser downloads: ${filename}${snappedNote}`,
            doneLocale
          ),
          "success"
        )
      } else {
        const preRecordCheck = this.verifyVideoMatchesPublicGrant(video, grant, initialSnapshot)
        if (!preRecordCheck.ok) {
          this.deps.showToast(preRecordCheck.reason, "error")
          return
        }

        const result = await runRecorder({
          video,
          startSec: this.startSec,
          endSec: this.endSec,
          signal: controller.signal,
          onProgress: (p) => {
            if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
            this.progress = {
              ...p,
              message: formatRecordProgress(p.elapsedSec, p.totalSec, p.percent, getUiLocale())
            }
            this.syncDom()
          }
        })

        if (!this.isJobOwner(myGen, controller, initialSnapshot)) return

        const meta = getVideoMetadata()
        const filename = buildClipFilename(
          meta.title,
          result.actualStartSec,
          result.actualEndSec,
          result.ext
        )
        doDownload(result.blob, filename)
        this.deps.showToast(
          t(
            `视频已交给浏览器保存：${filename}`,
            `Sent clip to browser downloads: ${filename}`,
            getUiLocale()
          ),
          "success"
        )
      }
    } catch (err) {
      if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
      const errLocale = getUiLocale()
      if (err instanceof DOMException && err.name === "AbortError") {
        this.deps.showToast(t("已取消保存片段", "Clip cancelled", errLocale), "info")
      } else {
        const errCode =
          err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : undefined
        const keepQuickSaveForUserAdjust =
          errCode === "SNAPPED_OVER_MAX" || errCode === "SIZE_LIMIT_EXCEEDED"
        this.setNoticeSource({ kind: "friendly", err }, errLocale)
        if (!useRecorder && !keepQuickSaveForUserAdjust && this.canRecordLocally()) {
          this.preferredEngine = "recorder"
        } else if (this.noticeMessage) {
          this.deps.showToast(this.noticeMessage, "error", { detail: this.noticeDetail ?? undefined })
        }
      }
    } finally {
      if (myGen === this.jobGeneration && this.activeJobController === controller) {
        if (this.activePermissionWaiterId === waiterId) {
          this.activePermissionWaiterId = null
        }
        this.busy = false
        this.activeJobController = null
        this.progress = null
        this.syncVideoControlActive()
        this.syncDom()
      }
    }
  }

  private humanizeDashProgress(p: ClipProgress, locale: "zh" | "en"): string {
    if (p.phase === "index") {
      return t("准备片段（仅读取选中片段）", "Preparing clip (selected range only)", locale)
    }
    if (p.phase === "fetch") {
      return t("正在读取选中片段", "Reading selected segment", locale)
    }
    if (p.phase === "mux") {
      return p.percent >= 100
        ? t("准备保存到本地…", "Ready to save…", locale)
        : t("正在本地生成 MP4（仅读取选中片段）", "Creating local MP4 (selected range only)", locale)
    }
    return t("正在本地生成 MP4（仅读取选中片段）", "Creating local MP4 (selected range only)", locale)
  }

  // ---- Incremental DOM Construction & Sync (NEVER destroys inputs or Cancel button!) ----

  private ensureBarMounted(): void {
    if (this.barEl && this.barEl.isConnected && this.refs) return
    const root = this.deps.getOverlayRoot()
    const locale = getUiLocale()

    const bar = document.createElement("div")
    bar.className = "bs-clip-bar"
    bar.setAttribute("role", "region")
    bar.setAttribute("aria-label", t("保存一段视频", "Save video clip", locale))
    bar.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        this.close()
        return
      }
      e.stopPropagation()
    })

    // Header
    const head = document.createElement("div")
    head.className = "bs-clip-head"
    const titleSpan = document.createElement("span")
    titleSpan.className = "bs-clip-title"
    const titleTextEl = document.createElement("span")
    titleTextEl.className = "bs-clip-title-text"
    titleTextEl.textContent = t("保存公开视频片段", "Save public clip", locale)
    titleSpan.append(createIconElement("scissors", 15), titleTextEl)
    const limitPill = document.createElement("span")
    limitPill.className = "bs-amber-pill"
    limitPill.textContent = t("最长 5 分钟 · MP4", "Max 5 min · MP4", locale)
    const microSummaryEl = document.createElement("span")
    microSummaryEl.className = "bs-micro-range-pill"
    microSummaryEl.dataset.role = "clip-micro-summary"
    microSummaryEl.textContent = "A 00:00–00:15 · 00:15"
    titleSpan.append(limitPill, microSummaryEl)

    const headRight = document.createElement("div")
    headRight.className = "bs-clip-head-right"
    const streamGroup = document.createElement("div")
    streamGroup.className = "bs-clip-stream-group"
    const streamBadge = document.createElement("span")
    streamBadge.className = "bs-clip-stream"
    const streamDot = document.createElement("span")
    streamDot.className = "bs-dot teal"
    const streamText = document.createElement("span")
    streamBadge.append(streamDot, streamText)

    const qualitySelectEl = document.createElement("select")
    qualitySelectEl.className = "bs-clip-quality-select"
    qualitySelectEl.dataset.role = "clip-quality-select"
    qualitySelectEl.hidden = true
    qualitySelectEl.setAttribute("aria-label", t("选择保存清晰度", "Select clip quality", locale))
    qualitySelectEl.title = t("切换公开快速保存清晰度", "Switch public Quick Save quality", locale)
    qualitySelectEl.addEventListener("change", (e) => {
      e.stopPropagation()
      const nextId = Number(qualitySelectEl.value)
      if (Number.isSafeInteger(nextId) && nextId > 0) {
        this.setSelectedQualityId(nextId)
      }
    })
    const qualityCapLabelEl = document.createElement("button")
    qualityCapLabelEl.type = "button"
    qualityCapLabelEl.className = "bs-clip-quality-cap-label"
    qualityCapLabelEl.dataset.role = "clip-quality-cap-label"
    qualityCapLabelEl.hidden = true
    const qualityCapLabelTextEl = document.createElement("span")
    qualityCapLabelTextEl.dataset.role = "clip-quality-cap-label-text"
    qualityCapLabelEl.append(qualityCapLabelTextEl, createIconElement("info", 12))
    qualityCapLabelEl.addEventListener("click", (e) => {
      e.stopPropagation()
      if (!this.refs || this.refs.qualityCapNoteEl.hidden) return
      this.refs.qualityCapNoteEl.classList.add("is-highlighted")
      this.refs.qualityCapSwitchBtn.focus()
      if (typeof this.refs.qualityCapNoteEl.scrollIntoView === "function") {
        this.refs.qualityCapNoteEl.scrollIntoView({ block: "nearest", inline: "nearest" })
      }
    })
    const qualityCapStaticEl = document.createElement("span")
    qualityCapStaticEl.className = "bs-clip-quality-cap-static"
    qualityCapStaticEl.dataset.role = "clip-quality-cap-static"
    qualityCapStaticEl.hidden = true
    streamGroup.append(streamBadge, qualitySelectEl, qualityCapLabelEl, qualityCapStaticEl)

    const toggleEngineBtn = document.createElement("button")
    toggleEngineBtn.type = "button"
    toggleEngineBtn.className = "bs-link-btn"
    toggleEngineBtn.dataset.role = "clip-toggle-engine-btn"
    toggleEngineBtn.hidden = true
    toggleEngineBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.preferredEngine = this.preferredEngine === "recorder" ? "dash" : "recorder"
      this.setNoticeSource(null)
      this.syncDom()
    })

    const dockToggleBtn = document.createElement("button")
    dockToggleBtn.type = "button"
    dockToggleBtn.className = "bs-link-btn"
    dockToggleBtn.dataset.role = "clip-dock-toggle-btn"
    dockToggleBtn.textContent = t("移至顶部", "Move top", locale)
    dockToggleBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      const canExternal = this.canCurrentlyUseExternalDock()
      if (!canExternal) {
        // In fullscreen / web-fullscreen / ultra-short viewport: toggle inner bottom <-> top
        // WITHOUT overwriting a saved `"external"` preference so exiting fullscreen auto-returns external!
        const nextInner: "top" | "bottom" = this.currentDockEdge === "bottom" ? "top" : "bottom"
        if (this.dockPreference === "external") {
          this.fullscreenInnerDock = nextInner
        } else {
          this.dockPreference = nextInner
          this.deps.onDockPreferenceChange?.(nextInner)
        }
        this.updateBarDockingLayout()
        if (nextInner === "bottom" && this.currentDockEdge !== "bottom") {
          this.deps.showToast(
            t(
              "底部正显示字幕，已先留在上方避让；字幕消失后自动回底",
              "Subtitles are visible at the bottom; keeping top dock until clear.",
              getUiLocale()
            ),
            "info"
          )
        }
        return
      }

      // Non-fullscreen 3-state cycle: external (default) -> bottom (in-player) -> top (in-player) -> external
      // If currently dodging bottom subtitles from `dockPreference === "bottom"` without having tried manual bottom yet,
      // test manual `"bottom"` once (preserving auto-return when subtitles clear) before advancing to `"external"`.
      const isDodgingFromBottom =
        this.currentDockEdge === "top" &&
        this.dockPreference === "bottom" &&
        !this.triedManualBottomDuringDodge
      const wantPref: ClipDockPreference = isDodgingFromBottom
        ? "bottom"
        : this.currentDockEdge === "external"
          ? "bottom"
          : this.currentDockEdge === "bottom"
            ? "top"
            : "external"
      this.dockPreference = wantPref
      if (wantPref === "external") {
        this.triedManualBottomDuringDodge = false
        this.pendingInitialExternalScroll = true
      }
      this.deps.onDockPreferenceChange?.(wantPref)
      this.updateBarDockingLayout()
      if (wantPref === "bottom" && this.currentDockEdge !== "bottom") {
        this.triedManualBottomDuringDodge = true
        this.syncDockToggleLabel()
        this.deps.showToast(
          t(
            "底部正显示字幕，已先留在上方避让；字幕消失后自动回底",
            "Subtitles are visible at the bottom; keeping top dock until clear.",
            getUiLocale()
          ),
          "info"
        )
      }
    })

    const microExpandBtn = document.createElement("button")
    microExpandBtn.type = "button"
    microExpandBtn.className = "bs-link-btn"
    microExpandBtn.dataset.role = "clip-micro-expand-btn"
    microExpandBtn.hidden = true
    microExpandBtn.setAttribute("aria-expanded", "false")
    microExpandBtn.textContent = t("展开微调", "Expand", locale)
    microExpandBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.microExpanded = !this.microExpanded
      this.updateBarDockingLayout()
    })

    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-btn-icon"
    closeBtn.dataset.role = "clip-close-btn"
    closeBtn.title = t("关闭", "Close", locale)
    closeBtn.setAttribute("aria-label", t("关闭", "Close", locale))
    closeBtn.appendChild(createIconElement("close", 14))
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.close()
    })
    headRight.append(streamGroup, toggleEngineBtn, dockToggleBtn, microExpandBtn, closeBtn)
    head.append(titleSpan, headRight)

    // Filmstrip Ruler Well with Solid A/B Flag Handles + Centered Amber Duration Readout
    const filmWell = document.createElement("div")
    filmWell.className = "bs-film-well"

    const sliderWrap = document.createElement("div")
    sliderWrap.className = "bs-range-slider"
    const trackEl = document.createElement("div")
    trackEl.className = "bs-range-track"
    const selectionEl = document.createElement("div")
    selectionEl.className = "bs-range-selection"
    selectionEl.title = t("拖动可整体平移选区", "Drag to shift selected range", locale)
    const playheadEl = document.createElement("div")
    playheadEl.className = "bs-range-playhead"
    const moveGrip = document.createElement("button")
    moveGrip.type = "button"
    moveGrip.className = "bs-range-move-grip"
    moveGrip.dataset.role = "clip-move-grip"
    moveGrip.textContent = "00:15"
    moveGrip.title = t("拖动整体平移选区（方向键可微调）", "Drag to move range (or use arrow keys)", locale)
    moveGrip.setAttribute("aria-label", t("整体平移选区把手", "Move clip range handle", locale))

    const buildFlagThumb = (which: "start" | "end", letter: "A" | "B", aria: string) => {
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = `bs-range-thumb ${which}`
      btn.dataset.role = `clip-${which}-thumb`
      btn.setAttribute("role", "slider")
      btn.setAttribute("aria-label", aria)
      const headFlag = document.createElement("span")
      headFlag.className = "bs-flag-head"
      headFlag.textContent = letter
      const stem = document.createElement("span")
      stem.className = "bs-flag-stem"
      btn.append(headFlag, stem)
      return btn
    }

    const startThumb = buildFlagThumb("start", "A", t("起点 A 把手", "Start A handle", locale))
    const endThumb = buildFlagThumb("end", "B", t("终点 B 把手", "End B handle", locale))
    trackEl.append(selectionEl, playheadEl, moveGrip, startThumb, endThumb)
    sliderWrap.appendChild(trackEl)

    const filmTicksEl = document.createElement("div")
    filmTicksEl.className = "bs-film-ticks"
    filmWell.append(sliderWrap, filmTicksEl)

    this.bindSliderPointer(startThumb, trackEl, "start")
    this.bindSliderPointer(endThumb, trackEl, "end")
    this.bindSliderPointer(selectionEl, trackEl, "move")
    this.bindSliderPointer(moveGrip, trackEl, "move")
    this.bindThumbKeyboard(startThumb, "start")
    this.bindThumbKeyboard(endThumb, "end")
    moveGrip.addEventListener("keydown", (e) => {
      if (!this.open || this.destroyed || this.busy) return
      const snapshot = this.deps.getMediaSnapshot()
      const video = snapshot.videoEl
      if (!video || video.isConnected === false || this.deps.isDrmDetected()) return
      const dur = this.getEffectiveDuration()
      if (dur <= 0) return
      const step = e.shiftKey ? 5 : 1
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault()
        e.stopPropagation()
        this.activePreset = null
        const delta = e.key === "ArrowLeft" ? -step : step
        const next = clampMovedClipWindow(this.startSec, this.endSec, delta, dur)
        this.startSec = next.startSec
        this.endSec = next.endSec
        this.startDraftError = null
        this.endDraftError = null
        this.previewFrameAt("start", this.startSec, {
          immediate: true,
          expectedVideo: video,
          expectedSnapshot: snapshot
        })
        this.syncDom(true)
      }
    })

    // Bottom Action Row: Inset Quick-Capture Well + A/B Controls + Preview/Loop + Unique Sakura Primary CTA
    const controlsRow = document.createElement("div")
    controlsRow.className = "bs-clip-controls-row"

    const presetWell = document.createElement("div")
    presetWell.className = "bs-seg-well"
    const makePresetBtn = (label: string, kind: "last15" | "last30" | "fromNow") => {
      const b = document.createElement("button")
      b.type = "button"
      b.className = "bs-seg-btn"
      b.dataset.clipPreset = kind
      b.textContent = label
      b.addEventListener("click", (e) => {
        e.stopPropagation()
        this.applyPreset(kind)
      })
      return b
    }
    const preset15Btn = makePresetBtn(t("刚看完 15 秒", "Last 15s", locale), "last15")
    preset15Btn.dataset.role = "clip-preset-15"
    const preset30Btn = makePresetBtn(t("刚看完 30 秒", "Last 30s", locale), "last30")
    preset30Btn.dataset.role = "clip-preset-30"
    const presetFromNowBtn = makePresetBtn(t("从此开始", "From here", locale), "fromNow")
    presetFromNowBtn.dataset.role = "clip-preset-from-now"
    presetWell.append(preset15Btn, preset30Btn, presetFromNowBtn)

    // Start & End Numeric Inputs with bound <label> + inline field error
    const points = document.createElement("div")
    points.className = "bs-clip-points"

    const buildPointGroup = (which: "start" | "end", labelTxt: string, inputId: string) => {
      const grp = document.createElement("div")
      grp.className = "bs-point-group"
      const lbl = document.createElement("label")
      lbl.className = "bs-point-label"
      lbl.htmlFor = inputId
      lbl.textContent = labelTxt

      const input = document.createElement("input")
      input.type = "text"
      input.id = inputId
      input.className = "bs-time-input"

      input.addEventListener("input", () => {
        if (which === "start") this.startInputDirty = true
        else this.endInputDirty = true
      })

      const commitDraft = (force = false) => {
        if (!this.open || this.destroyed || this.busy) return
        const isDirty = which === "start" ? this.startInputDirty : this.endInputDirty
        if (!force && !isDirty) {
          return
        }
        const snapshot = this.deps.getMediaSnapshot()
        const video = snapshot.videoEl
        if (!video || video.isConnected === false || this.deps.isDrmDetected()) return
        const parsed = parseDisplayTime(input.value)
        const dur = this.getEffectiveDuration()
        if (parsed === null || (dur > 0 && parsed > dur + 0.05)) {
          if (which === "start") this.startDraftError = "invalid-time"
          else this.endDraftError = "invalid-time"
          this.syncDom(false)
          return
        }
        this.activePreset = null
        if (which === "start") {
          this.startSec = Math.round(parsed * 10) / 10
          this.startDraftError = null
          this.startInputDirty = false
          this.previewFrameAt("start", this.startSec, {
            immediate: true,
            expectedVideo: video,
            expectedSnapshot: snapshot
          })
        } else {
          this.endSec = Math.round(parsed * 10) / 10
          this.endDraftError = null
          this.endInputDirty = false
          this.previewFrameAt("end", this.endSec, {
            immediate: true,
            expectedVideo: video,
            expectedSnapshot: snapshot
          })
        }
        this.syncDom(true)
      }

      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          e.stopPropagation()
          commitDraft(true)
        }
      })
      input.addEventListener("blur", () => commitDraft(false))

      const minusBtn = document.createElement("button")
      minusBtn.type = "button"
      minusBtn.className = "bs-step-btn"
      minusBtn.dataset.role = `clip-${which}-minus`
      minusBtn.textContent = "-1s"
      minusBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.adjustPoint(which, -1)
      })

      const plusBtn = document.createElement("button")
      plusBtn.type = "button"
      plusBtn.className = "bs-step-btn"
      plusBtn.dataset.role = `clip-${which}-plus`
      plusBtn.textContent = "+1s"
      plusBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.adjustPoint(which, 1)
      })

      const nowBtn = document.createElement("button")
      nowBtn.type = "button"
      nowBtn.className = "bs-step-btn"
      nowBtn.dataset.role = `clip-${which}-now`
      nowBtn.textContent = t("当前", "Now", locale)
      nowBtn.title = t("设为当前播放位置", "Set to current playhead", locale)
      nowBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.activePreset = null
        if (which === "start") this.setStartToCurrent()
        else this.setEndToCurrent()
      })

      const errEl = document.createElement("span")
      errEl.className = "bs-inline-field-err"
      errEl.hidden = true

      grp.append(lbl, input, minusBtn, plusBtn, nowBtn, errEl)
      return { grp, input, minusBtn, plusBtn, nowBtn, errEl }
    }

    const startGrp = buildPointGroup("start", "A", "bs-clip-start")
    const endGrp = buildPointGroup("end", "B", "bs-clip-end")
    points.append(startGrp.grp, endGrp.grp)

    // Preview + Loop + Primary Save CTA
    const actionsDiv = document.createElement("div")
    actionsDiv.className = "bs-clip-actions"

    const previewBtn = document.createElement("button")
    previewBtn.type = "button"
    previewBtn.className = "bs-step-btn"
    previewBtn.dataset.role = "clip-preview-btn"
    previewBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.togglePreview()
    })

    const loopBtn = document.createElement("button")
    loopBtn.type = "button"
    loopBtn.className = "bs-step-btn"
    loopBtn.dataset.role = "clip-loop-btn"
    loopBtn.setAttribute("aria-pressed", String(this.loopPreview))
    const loopTextEl = document.createElement("span")
    loopTextEl.textContent = t("循环", "Loop", locale)
    loopBtn.append(createIconElement("loop", 13), loopTextEl)
    loopBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.loopPreview = !this.loopPreview
      this.syncDom()
    })

    const cancelBtn = document.createElement("button")
    cancelBtn.type = "button"
    cancelBtn.className = "bs-btn danger-ghost"
    cancelBtn.textContent = t("取消", "Cancel", locale)
    cancelBtn.hidden = true
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.cancelActiveJob()
      this.deps.showToast(t("已取消保存片段", "Clip cancelled", getUiLocale()), "info")
      this.syncDom()
    })

    const exportBtn = document.createElement("button")
    exportBtn.type = "button"
    exportBtn.className = "bs-btn primary"
    exportBtn.dataset.role = "clip-export-btn"
    exportBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return
      e.stopPropagation()
      void this.startExport(false)
    })

    const permHintEl = document.createElement("span")
    permHintEl.className = "bs-clip-perm-hint"
    permHintEl.dataset.role = "clip-perm-pre-notice"
    permHintEl.hidden = true
    const permHintTextEl = document.createElement("span")
    permHintTextEl.dataset.role = "clip-perm-pre-notice-text"
    permHintEl.append(createIconElement("lock", 11), permHintTextEl)
    actionsDiv.append(previewBtn, loopBtn, cancelBtn, permHintEl, exportBtn)
    controlsRow.append(presetWell, points)

    // Secondary status line (errors, retry, pre-notice)
    const foot = document.createElement("div")
    foot.className = "bs-clip-foot"
    const statusDiv = document.createElement("div")
    statusDiv.className = "bs-clip-status"
    const statusTextEl = document.createElement("span")
    const retryVerifyBtn = document.createElement("button")
    retryVerifyBtn.type = "button"
    retryVerifyBtn.className = "bs-link-btn"
    retryVerifyBtn.textContent = t("重试", "Retry", locale)
    retryVerifyBtn.hidden = true
    retryVerifyBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      void this.verifyCurrentMediaNow()
    })
    const framePreviewPillEl = document.createElement("span")
    framePreviewPillEl.className = "bs-clip-preview-pill"
    framePreviewPillEl.dataset.role = "clip-frame-preview-pill"
    framePreviewPillEl.hidden = true
    const framePreviewDot = document.createElement("span")
    framePreviewDot.className = "bs-dot amber"
    const framePreviewTextEl = document.createElement("span")
    framePreviewTextEl.dataset.role = "clip-frame-preview-text"
    framePreviewPillEl.append(framePreviewDot, framePreviewTextEl)

    const framePreviewRestoreBtn = document.createElement("button")
    framePreviewRestoreBtn.type = "button"
    framePreviewRestoreBtn.className = "bs-link-btn"
    framePreviewRestoreBtn.dataset.role = "clip-frame-preview-restore-btn"
    framePreviewRestoreBtn.hidden = true
    framePreviewRestoreBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.stopPreview(true)
    })

    const preNoticeEl = document.createElement("span")
    preNoticeEl.className = "bs-sub-note"
    preNoticeEl.hidden = true
    const qualityCapNoteEl = document.createElement("span")
    qualityCapNoteEl.className = "bs-clip-quality-cap-banner"
    qualityCapNoteEl.dataset.role = "clip-quality-cap-note"
    qualityCapNoteEl.hidden = true
    const qualityCapTextEl = document.createElement("span")
    qualityCapTextEl.className = "bs-clip-quality-cap-text"
    qualityCapTextEl.dataset.role = "clip-quality-cap-text"
    const qualityCapSwitchBtn = document.createElement("button")
    qualityCapSwitchBtn.type = "button"
    qualityCapSwitchBtn.className = "bs-clip-quality-cap-switch"
    qualityCapSwitchBtn.dataset.role = "clip-quality-cap-switch"
    qualityCapSwitchBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.switchToRecorderEngine()
    })
    qualityCapNoteEl.append(createIconElement("info", 11), qualityCapTextEl, qualityCapSwitchBtn)
    statusDiv.append(
      framePreviewPillEl,
      framePreviewRestoreBtn,
      statusTextEl,
      retryVerifyBtn,
      preNoticeEl,
      qualityCapNoteEl
    )
    foot.append(statusDiv)

    // Progress bar (persistent node -> never destroys Cancel!)
    const progressWrap = document.createElement("div")
    progressWrap.className = "bs-clip-progress"
    progressWrap.hidden = true
    const progressHead = document.createElement("div")
    progressHead.className = "bs-progress-head"
    const progressPct = document.createElement("span")
    progressPct.className = "bs-progress-pct"
    const progressText = document.createElement("span")
    progressText.className = "bs-progress-text"
    progressHead.append(progressPct, progressText)
    const progressTrack = document.createElement("div")
    progressTrack.className = "bs-progress-track"
    const progressFill = document.createElement("div")
    progressFill.className = "bs-progress-fill"
    progressTrack.appendChild(progressFill)
    progressWrap.append(progressHead, progressTrack)

    // Recorder fallback / notice banner
    const noticeWrap = document.createElement("div")
    noticeWrap.className = "bs-clip-fallback"
    noticeWrap.hidden = true
    const noticeText = document.createElement("span")
    const noticeActionBtn = document.createElement("button")
    noticeActionBtn.type = "button"
    noticeActionBtn.className = "bs-btn"
    noticeActionBtn.hidden = true
    noticeActionBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return
      e.stopPropagation()
      this.preferredEngine = "dash"
      this.setNoticeSource(null)
      void this.startExport(false)
    })
    noticeWrap.append(noticeText, noticeActionBtn)

    // Optional collapsible technical details
    const detailsWrap = document.createElement("details")
    detailsWrap.className = "bs-clip-details"
    detailsWrap.hidden = true
    const detailsSummary = document.createElement("summary")
    detailsSummary.textContent = t("查看详情", "View details", locale)
    const detailsPre = document.createElement("pre")
    detailsWrap.append(detailsSummary, detailsPre)

    // R3-P2-3: 3-zone structure so Close/Dock (top) and Save/Cancel/Preview (bottom) stay 100%
    // visible & clickable without scrolling even on 295px viewports!
    const scrollBody = document.createElement("div")
    scrollBody.className = "bs-clip-scroll-body"
    scrollBody.dataset.role = "clip-scroll-body"
    scrollBody.append(filmWell, controlsRow, foot, noticeWrap, detailsWrap)

    const primaryBar = document.createElement("div")
    primaryBar.className = "bs-clip-primary-bar"
    primaryBar.dataset.role = "clip-primary-bar"
    primaryBar.append(actionsDiv, progressWrap)

    bar.append(head, scrollBody, primaryBar)
    root.appendChild(bar)
    this.barEl = bar
    this.refs = {
      titleTextEl,
      limitPillEl: limitPill,
      streamBadge,
      streamDot,
      streamText,
      qualitySelectEl,
      qualityCapLabelEl,
      qualityCapLabelTextEl,
      qualityCapStaticEl,
      qualityCapNoteEl,
      qualityCapTextEl,
      qualityCapSwitchBtn,
      preset15Btn,
      preset30Btn,
      presetFromNowBtn,
      trackEl,
      selectionEl,
      playheadEl,
      moveGrip,
      startThumb,
      endThumb,
      filmTicksEl,
      startGroupEl: startGrp.grp,
      endGroupEl: endGrp.grp,
      startInput: startGrp.input,
      endInput: endGrp.input,
      startErrEl: startGrp.errEl,
      endErrEl: endGrp.errEl,
      startMinusBtn: startGrp.minusBtn,
      startPlusBtn: startGrp.plusBtn,
      startNowBtn: startGrp.nowBtn,
      endMinusBtn: endGrp.minusBtn,
      endPlusBtn: endGrp.plusBtn,
      endNowBtn: endGrp.nowBtn,
      previewBtn,
      loopBtn,
      loopTextEl,
      statusTextEl,
      retryVerifyBtn,
      toggleEngineBtn,
      dockToggleBtn,
      closeBtn,
      microSummaryEl,
      microExpandBtn,
      framePreviewPillEl,
      framePreviewTextEl,
      framePreviewRestoreBtn,
      preNoticeEl,
      permHintEl,
      permHintTextEl,
      exportBtn,
      cancelBtn,
      progressWrap,
      progressPct,
      progressFill,
      progressText,
      noticeWrap,
      noticeText,
      noticeActionBtn,
      detailsWrap,
      detailsSummaryEl: detailsSummary,
      detailsPre
    }
  }

  private bindThumbKeyboard(thumb: HTMLButtonElement, which: "start" | "end"): void {
    thumb.addEventListener("keydown", (e) => {
      if (!this.open || this.destroyed || this.busy) return
      const step = e.shiftKey ? 5 : 1
      if (e.key === "ArrowLeft") {
        e.preventDefault()
        e.stopPropagation()
        this.adjustPoint(which, -step)
      } else if (e.key === "ArrowRight") {
        e.preventDefault()
        e.stopPropagation()
        this.adjustPoint(which, step)
      }
    })
  }

  private bindSliderPointer(
    handle: HTMLElement,
    trackEl: HTMLElement,
    mode: "start" | "end" | "move"
  ): void {
    handle.addEventListener("pointerdown", (startEv: PointerEvent) => {
      if (!this.open || this.destroyed || this.busy) return
      const initSnapshot = this.deps.getMediaSnapshot()
      const initVideo = initSnapshot.videoEl
      if (!initVideo || initVideo.isConnected === false || this.deps.isDrmDetected()) return
      const dur = this.getEffectiveDuration()
      if (dur <= 0) return
      startEv.preventDefault()
      startEv.stopPropagation()

      // P1-2: Unconditionally terminate any previous drag session before opening a fresh drag token!
      this.cleanupActiveDragSession()
      const sessionToken = ++this.dragSessionToken
      const pointerId = startEv.pointerId
      this.activeDragSession = {
        token: sessionToken,
        pointerId,
        video: initVideo,
        snapshot: initSnapshot
      }

      const rect = trackEl.getBoundingClientRect()
      const trackW = Math.max(20, rect.width)
      const initX = startEv.clientX
      const initStart = this.startSec
      const initEnd = this.endSec

      try {
        handle.setPointerCapture(pointerId)
      } catch {
        // ignore
      }

      const isDragSessionValid = (evPointerId: number): boolean => {
        if (evPointerId !== pointerId) return false
        if (!this.open || this.destroyed || this.busy) return false
        if (
          !this.activeDragSession ||
          this.activeDragSession.token !== sessionToken ||
          this.dragSessionToken !== sessionToken
        ) {
          return false
        }
        const curSnap = this.deps.getMediaSnapshot()
        if (
          !curSnap.videoEl ||
          curSnap.videoEl !== initVideo ||
          curSnap.videoEl.isConnected === false ||
          this.deps.isDrmDetected() ||
          !isSameMediaSnapshot(initSnapshot, curSnap)
        ) {
          return false
        }
        return true
      }

      const previewWhich: "start" | "end" = mode === "end" ? "end" : "start"
      const onMove = (moveEv: PointerEvent) => {
        if (moveEv.pointerId !== pointerId) return
        if (!isDragSessionValid(moveEv.pointerId)) {
          this.cleanupActiveDragSession()
          return
        }
        const deltaSec = ((moveEv.clientX - initX) / trackW) * dur
        this.activePreset = null
        if (mode === "move") {
          const next = clampMovedClipWindow(initStart, initEnd, deltaSec, dur)
          this.startSec = next.startSec
          this.endSec = next.endSec
        } else if (mode === "start") {
          const minS = Math.max(0, initEnd - MAX_CLIP_DURATION_SEC)
          const maxS = Math.max(minS, initEnd - 0.5)
          this.startSec = Math.round(clampNumber(initStart + deltaSec, minS, maxS) * 10) / 10
        } else {
          const minE = Math.min(dur, initStart + 0.5)
          const maxE = Math.min(dur, initStart + MAX_CLIP_DURATION_SEC)
          this.endSec = Math.round(clampNumber(initEnd + deltaSec, minE, maxE) * 10) / 10
        }
        this.startDraftError = null
        this.endDraftError = null
        this.previewFrameAt(
          previewWhich,
          previewWhich === "end" ? this.endSec : this.startSec,
          {
            immediate: false,
            dragToken: sessionToken,
            expectedVideo: initVideo,
            expectedSnapshot: initSnapshot
          }
        )
        this.syncDom(true)
      }

      const onEnd = (endEv: PointerEvent) => {
        if (endEv.pointerId !== pointerId) return
        const wasValid = isDragSessionValid(endEv.pointerId)
        this.cleanupActiveDragSession()
        if (wasValid && this.framePreviewPoint !== null) {
          this.previewFrameAt(
            previewWhich,
            previewWhich === "end" ? this.endSec : this.startSec,
            {
              immediate: true,
              expectedVideo: initVideo,
              expectedSnapshot: initSnapshot
            }
          )
        }
      }

      let listenersCleaned = false
      this.activeDragCleanup = () => {
        if (listenersCleaned) return
        listenersCleaned = true
        window.removeEventListener("pointermove", onMove)
        window.removeEventListener("pointerup", onEnd)
        window.removeEventListener("pointercancel", onEnd)
        try {
          if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
        } catch {
          // ignore
        }
      }

      window.addEventListener("pointermove", onMove)
      window.addEventListener("pointerup", onEnd)
      window.addEventListener("pointercancel", onEnd)

      this.previewFrameAt(
        previewWhich,
        previewWhich === "end" ? this.endSec : this.startSec,
        {
          immediate: true,
          dragToken: sessionToken,
          expectedVideo: initVideo,
          expectedSnapshot: initSnapshot
        }
      )
      this.syncDom(false)
    })
  }

  private syncPlayheadPosition(): void {
    if (!this.refs) return
    const dur = this.getEffectiveDuration()
    const video = this.deps.getVideo()
    if (dur > 0 && video && Number.isFinite(video.currentTime)) {
      const pct = clampNumber((video.currentTime / dur) * 100, 0, 100)
      this.refs.playheadEl.style.left = `${pct}%`
      this.refs.playheadEl.hidden = false
    } else {
      this.refs.playheadEl.hidden = true
    }
  }

  private syncDom(syncInputValues = false): void {
    if (!this.open || this.destroyed || !this.refs) return
    const r = this.refs
    const locale = getUiLocale()
    this.retranslateCachedMessages(locale)
    const grant = this.getVerifiedGrant()
    const dur = this.getEffectiveDuration()
    const validation = validateClipRange(this.startSec, this.endSec, dur > 0 ? dur : undefined)
    const hasDash = this.hasVerifiedDash()
    const canRecord = this.canRecordLocally()
    const isRecorder = this.preferredEngine === "recorder" || !hasDash

    r.streamText.textContent = this.getStatusBadgeText()
    const qualities = !isRecorder && hasDash ? this.getAvailableQualities() : []
    const activeQualityId = this.getSelectedQualityId()
    if (qualities.length > 0 && activeQualityId !== null) {
      const sig = qualities.map((q) => `${q.id}:${formatDashQualityLabel(q)}`).join("|")
      if (sig !== this.lastQualitySignature) {
        this.lastQualitySignature = sig
        r.qualitySelectEl.replaceChildren(
          ...qualities.map((q) => {
            const opt = document.createElement("option")
            opt.value = String(q.id)
            opt.textContent = formatDashQualityLabel(q)
            return opt
          })
        )
      }
      r.qualitySelectEl.value = String(activeQualityId)
    } else {
      r.qualitySelectEl.disabled = true
    }
    const capState = grant ? this.getPublicQualityCapState(locale) : null
    const showCapRow4 = Boolean(capState?.capped && !this.busy && validation.valid)
    const showQualitySelect = qualities.length >= 2 && activeQualityId !== null
    const showCappedLabel =
      qualities.length === 1 && activeQualityId !== null && Boolean(capState?.capped)
    const showStaticBadge = qualities.length === 1 && activeQualityId !== null && !capState?.capped
    r.qualitySelectEl.hidden = !showQualitySelect
    r.qualitySelectEl.disabled = this.busy || !showQualitySelect
    if (showCappedLabel) {
      const maxPublicLabel = formatDashQualityLabel(qualities[0])
      const hint = formatPublicQualityCapControlHint(locale, maxPublicLabel, {
        capped: true,
        canRecord: canRecord && showCapRow4
      })
      r.qualityCapLabelEl.hidden = false
      r.qualityCapLabelTextEl.textContent = maxPublicLabel
      r.qualityCapLabelEl.title = hint
      r.qualityCapLabelEl.setAttribute("aria-label", hint)
      r.qualityCapLabelEl.tabIndex = showCapRow4 ? 0 : -1
      r.qualityCapLabelEl.setAttribute("aria-disabled", showCapRow4 ? "false" : "true")
    } else {
      r.qualityCapLabelEl.hidden = true
      r.qualityCapLabelTextEl.textContent = ""
      r.qualityCapLabelEl.title = ""
      r.qualityCapLabelEl.setAttribute("aria-label", "")
      r.qualityCapLabelEl.tabIndex = -1
      r.qualityCapLabelEl.setAttribute("aria-disabled", "true")
    }
    if (showStaticBadge) {
      const maxPublicLabel = formatDashQualityLabel(qualities[0])
      const hint = formatPublicQualityStaticHint(locale, maxPublicLabel)
      r.qualityCapStaticEl.hidden = false
      r.qualityCapStaticEl.textContent = maxPublicLabel
      r.qualityCapStaticEl.title = hint
      r.qualityCapStaticEl.setAttribute("aria-label", hint)
    } else {
      r.qualityCapStaticEl.hidden = true
      r.qualityCapStaticEl.textContent = ""
      r.qualityCapStaticEl.title = ""
      r.qualityCapStaticEl.setAttribute("aria-label", "")
    }
    r.preset15Btn.classList.toggle("active", this.activePreset === "last15")
    r.preset30Btn.classList.toggle("active", this.activePreset === "last30")
    r.presetFromNowBtn.classList.toggle("active", this.activePreset === "fromNow")

    // Range slider geometry & filmstrip ticks
    const spanSec = Math.max(0, this.endSec - this.startSec)
    r.moveGrip.textContent = formatDisplayTime(spanSec)
    const ultraNarrowBar = Boolean(this.barEl?.classList?.contains?.("bs-clip-ultra-narrow"))
    r.microSummaryEl.textContent = ultraNarrowBar
      ? `${formatDisplayTime(this.startSec)}–${formatDisplayTime(this.endSec)}`
      : `A ${formatDisplayTime(this.startSec)}–${formatDisplayTime(this.endSec)} · ${formatDisplayTime(spanSec)}`
    if (dur > 0) {
      const startPct = clampNumber((this.startSec / dur) * 100, 0, 100)
      const endPct = clampNumber((this.endSec / dur) * 100, startPct, 100)
      const midPct = clampNumber((startPct + endPct) / 2, 5, 95)
      r.selectionEl.style.left = `${startPct}%`
      r.selectionEl.style.width = `${Math.max(0.4, endPct - startPct)}%`
      r.moveGrip.style.left = `${midPct}%`
      r.startThumb.style.left = `${startPct}%`
      r.endThumb.style.left = `${endPct}%`
      this.syncThumbSplay()
      r.startThumb.setAttribute("aria-valuemin", "0")
      r.startThumb.setAttribute("aria-valuemax", String(Math.round(dur)))
      r.startThumb.setAttribute("aria-valuenow", String(Math.round(this.startSec * 10) / 10))
      r.startThumb.setAttribute("aria-valuetext", formatClipInputTime(this.startSec))
      r.endThumb.setAttribute("aria-valuemin", "0")
      r.endThumb.setAttribute("aria-valuemax", String(Math.round(dur)))
      r.endThumb.setAttribute("aria-valuenow", String(Math.round(this.endSec * 10) / 10))
      r.endThumb.setAttribute("aria-valuetext", formatClipInputTime(this.endSec))

      // Render 5 evenly spaced filmstrip ticks
      const tickFractions = [0, 0.25, 0.5, 0.75, 1]
      r.filmTicksEl.replaceChildren(
        ...tickFractions.map((frac) => {
          const sp = document.createElement("span")
          sp.textContent = formatDisplayTime(dur * frac)
          return sp
        })
      )
    }
    this.syncPlayheadPosition()

    // Inputs: update only when syncInputValues=true and input is not being actively typed with an error
    if (syncInputValues && !this.startDraftError) {
      r.startInput.value = formatClipInputTime(this.startSec)
      this.startInputDirty = false
    }
    if (syncInputValues && !this.endDraftError) {
      r.endInput.value = formatClipInputTime(this.endSec)
      this.endInputDirty = false
    }
    r.startErrEl.hidden = !this.startDraftError
    r.startErrEl.textContent = this.formatDraftError(this.startDraftError, locale)
    r.endErrEl.hidden = !this.endDraftError
    r.endErrEl.textContent = this.formatDraftError(this.endDraftError, locale)

    const controlsDisabled = this.busy
    for (const el of [
      r.preset15Btn,
      r.preset30Btn,
      r.presetFromNowBtn,
      r.moveGrip,
      r.startThumb,
      r.endThumb,
      r.startInput,
      r.endInput,
      r.startMinusBtn,
      r.startPlusBtn,
      r.startNowBtn,
      r.endMinusBtn,
      r.endPlusBtn,
      r.endNowBtn,
      r.loopBtn
    ]) {
      el.disabled = controlsDisabled
    }

    r.loopBtn.classList.toggle("is-active-amber", this.loopPreview)
    r.loopBtn.setAttribute("aria-pressed", String(this.loopPreview))

    const isStartFramePreview = !this.busy && !this.previewing && this.framePreviewPoint === "start"
    const isEndFramePreview = !this.busy && !this.previewing && this.framePreviewPoint === "end"
    r.startThumb.classList.toggle("is-preview-focus", isStartFramePreview)
    r.endThumb.classList.toggle("is-preview-focus", isEndFramePreview)
    r.startGroupEl.classList.toggle("is-preview-focus", isStartFramePreview)
    r.endGroupEl.classList.toggle("is-preview-focus", isEndFramePreview)

    if ((isStartFramePreview || isEndFramePreview) && this.previewRestore) {
      const activePointSec = isStartFramePreview ? this.startSec : this.endSec
      const activePointTime = formatClipInputTime(activePointSec)
      const originTimeStr = formatDisplayTime(this.previewRestore.currentTime)
      r.framePreviewPillEl.hidden = false
      r.framePreviewTextEl.textContent = isStartFramePreview
        ? t(`定格预览：起点 A (${activePointTime})`, `Frame preview: Start A (${activePointTime})`, locale)
        : t(`定格预览：终点 B (${activePointTime})`, `Frame preview: End B (${activePointTime})`, locale)
      r.framePreviewRestoreBtn.hidden = false
      r.framePreviewRestoreBtn.textContent = t(
        `回到原位置 (${originTimeStr})`,
        `Restore (${originTimeStr})`,
        locale
      )
      r.framePreviewRestoreBtn.title = t(
        `退出定格预览并回到 ${originTimeStr}（关闭切片条也会自动回位）`,
        `Exit frame preview and return to ${originTimeStr} (closing clip bar also restores)`,
        locale
      )
    } else {
      r.framePreviewPillEl.hidden = true
      r.framePreviewTextEl.textContent = ""
      r.framePreviewRestoreBtn.hidden = true
    }

    this.syncQualityCapRow()


    r.previewBtn.disabled = this.busy || !validation.valid
    r.previewBtn.replaceChildren(
      createIconElement(this.previewing ? "stop" : "play", 12),
      document.createTextNode(
        this.previewing ? t("停止", "Stop", locale) : t("试看", "Preview", locale)
      )
    )

    // Status line
    if (this.verificationError) {
      r.statusTextEl.className = "bs-clip-err"
      r.statusTextEl.textContent = this.verificationError
      r.retryVerifyBtn.hidden = false
    } else if (validation.valid) {
      r.statusTextEl.className = ""
      r.statusTextEl.textContent = ""
      r.retryVerifyBtn.hidden = true
    } else {
      r.statusTextEl.className = "bs-clip-err"
      r.statusTextEl.textContent = formatRangeReason(validation.reasonCode, locale)
      r.retryVerifyBtn.hidden = true
    }

    if (hasDash && canRecord && !this.busy) {
      r.toggleEngineBtn.hidden = false
      r.toggleEngineBtn.textContent = isRecorder
        ? t("切换快速保存", "Use Quick Save", locale)
        : t("改用边播边录", "Record while playing", locale)
    } else {
      r.toggleEngineBtn.hidden = true
    }

    // Pre-notice: first-auth lives next to Save; recorder hint stays on the status row.
    if (!this.busy && grant && validation.valid) {
      if (!isRecorder && this.hasQuickSavePerm === false) {
        r.permHintEl.hidden = false
        r.permHintTextEl.textContent = formatFirstQuickSavePermissionHint(locale, {
          compact: Boolean(this.barEl?.classList?.contains?.("bs-clip-ultra-narrow"))
        })
        r.preNoticeEl.hidden = true
        r.preNoticeEl.textContent = ""
      } else if (isRecorder && canRecord) {
        const secs = Math.max(1, Math.round(validation.durationSec))
        r.permHintEl.hidden = true
        r.permHintTextEl.textContent = ""
        r.preNoticeEl.hidden = false
        r.preNoticeEl.textContent = t(
          `当前使用边播边录：将播放一遍所选区间（约 ${secs} 秒）并在本机导出，无需额外权限`,
          `Recording while playing: plays ~${secs}s locally with no extra permission`,
          locale
        )
      } else {
        r.permHintEl.hidden = true
        r.permHintTextEl.textContent = ""
        r.preNoticeEl.hidden = true
      }
    } else {
      r.permHintEl.hidden = true
      r.permHintTextEl.textContent = ""
      r.preNoticeEl.hidden = true
    }

    // Single primary CTA vs Cancel (zero emoji!)
    r.cancelBtn.hidden = !this.busy
    r.exportBtn.hidden = this.busy
    if (!this.busy) {
      const secs = Math.max(1, Math.round(validation.durationSec || 15))
      r.exportBtn.textContent = this.verifyingMedia
        ? t("正在检查…", "Checking…", locale)
        : isRecorder
          ? t(`开始边播边录（约 ${secs} 秒）`, `Record clip (~${secs}s)`, locale)
          : t("保存片段 (MP4)", "Save clip (MP4)", locale)
      r.exportBtn.disabled =
        this.verifyingMedia ||
        !validation.valid ||
        Boolean(this.verificationError) ||
        Boolean(this.startDraftError) ||
        Boolean(this.endDraftError) ||
        !grant ||
        (isRecorder && !canRecord)
    }

    // Progress bar (indeterminate while waiting for permission/reconnecting!)
    if (this.progress) {
      r.progressWrap.hidden = false
      const isIndet = Boolean(this.progress.indeterminate)
      r.progressFill.classList.toggle("indeterminate", isIndet)
      const safePct = Math.max(0, Math.min(100, Math.round(this.progress.percent)))
      if (!isIndet) {
        r.progressFill.style.width = `${safePct}%`
      }
      r.progressPct.textContent = isIndet ? "" : `${safePct}%`
      r.progressText.textContent = this.progress.message
    } else {
      r.progressWrap.hidden = true
    }

    // Notice banner (never duplicates recorder CTA since primary CTA already switched to recorder!)
    if (this.noticeMessage) {
      r.noticeWrap.hidden = false
      r.noticeText.textContent = this.noticeMessage
      if (hasDash && isRecorder) {
        r.noticeActionBtn.hidden = false
        r.noticeActionBtn.textContent = t("重试快速保存", "Retry Quick Save", locale)
      } else {
        r.noticeActionBtn.hidden = true
      }
    } else {
      r.noticeWrap.hidden = true
    }

    // Optional technical details disclosure
    const detail = this.noticeDetail || this.verificationDetail
    if (detail) {
      r.detailsWrap.hidden = false
      r.detailsPre.textContent = detail
    } else {
      r.detailsWrap.hidden = true
    }

    this.updateBarDockingLayout()
  }
}
