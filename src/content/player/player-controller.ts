import {
  buildScreenshotFilename,
  copyPngPromiseToClipboard,
  downloadBlob,
  isEditableEvent
} from "../../core/exporter"
import {
  captureVideoFrameSnapshot,
  extractBvidFromUrl,
  getVideoKeyFromUrl,
  getVideoMetadata,
  resolvePlayerSubtitleRoot
} from "../../core/frame-capturer"
import { resolveShotSubtitleCaptureOptions } from "../../core/subtitle-adapter"
import {
  formatComplianceReason,
  getPlatformKeys,
  getUiLocale,
  setLanguageMode,
  t,
  toFriendlyImageError
} from "../../shared/i18n"
import { createIconElement, type BiliShotIconName } from "../../shared/icons"
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  saveSettingsStrict,
  subscribeSettings,
  type BiliShotSettings,
  type DefaultAction,
  type FilenameTemplate,
  type ImageFormat,
  type LanguageMode,
  type SubtitleCaptureMode,
  type SubtitleRenderStyle,
  type ThemeMode
} from "../../shared/settings"
import {
  resolveEffectiveTheme,
  watchSystemThemeChange,
  type EffectiveTheme
} from "../../shared/theme"
import {
  ClipBarController,
  type MediaIdentitySnapshot
} from "../../ui/clip-bar/clip-controller"
import { StitchWorkbenchController } from "../../ui/stitch-drawer/stitch-controller"
import { OVERLAY_SHADOW_CSS } from "./overlay-styles"
import {
  applySplitButtonHorizontalMargins,
  resolveSplitButtonInsertAnchor,
  SPLIT_CAM_BTN_WIDTH_PX,
  SPLIT_CHEV_BTN_WIDTH_PX,
  SPLIT_MIN_WIDTH_PX
} from "./split-button-layout"

const CONTROL_BTN_ATTR = "data-bilishot-btn"
const OVERLAY_HOST_ID = "bilishot-overlay-host"

const CAMERA_SVG = `
<svg viewBox="0 0 24 24" width="20" height="20" style="display:block" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path>
  <circle cx="12" cy="13" r="4"></circle>
</svg>
`

const CHEVRON_SVG = `
<svg viewBox="0 0 16 16" width="12" height="12" style="display:block" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M4 6l4 4 4-4"></path>
</svg>
`

export interface OnboardingTipPositionInput {
  anchorRect: { left: number; top: number; width: number; height: number }
  tipSize: { width: number; height: number }
  containerRect?: { left: number; top: number; right: number; width: number; height: number } | null
  viewport: { width: number; height: number }
}

export interface OnboardingTipBounds {
  canFit: boolean
  maxWidth: number
  visLeft: number
  visRight: number
  minTop: number
}

const ONBOARD_TIP_EDGE_PX = 8
const ONBOARD_TIP_DEFAULT_MAX_WIDTH = 290
const ONBOARD_TIP_MIN_USABLE_WIDTH = 140

/**
 * Computes the visible horizontal intersection between the player container (when present)
 * and the browser viewport, plus the constrained `maxWidth` for `.bs-onboard-tip`.
 * When the visible intersection is narrower than `ONBOARD_TIP_MIN_USABLE_WIDTH + 2 * edge`,
 * returns `canFit: false` so the tip defers instead of overflowing.
 */
export function computeOnboardingTipBounds(
  containerRect:
    | { left: number; top: number; right: number; width: number; height: number }
    | null
    | undefined,
  viewport: { width: number; height: number }
): OnboardingTipBounds {
  const edge = ONBOARD_TIP_EDGE_PX
  const hasValidContainer = Boolean(
    containerRect && containerRect.width > 0 && containerRect.height > 0
  )
  const visLeft = hasValidContainer && containerRect ? Math.max(0, Math.ceil(containerRect.left)) : 0
  const visRight =
    hasValidContainer && containerRect
      ? Math.min(viewport.width, Math.floor(containerRect.right))
      : viewport.width
  const availableWidth = visRight - visLeft - edge * 2
  const minTop = Math.max(
    edge,
    hasValidContainer && containerRect ? Math.ceil(containerRect.top) + edge : edge
  )

  if (availableWidth < ONBOARD_TIP_MIN_USABLE_WIDTH) {
    return {
      canFit: false,
      maxWidth: 0,
      visLeft,
      visRight,
      minTop
    }
  }

  return {
    canFit: true,
    maxWidth: Math.min(ONBOARD_TIP_DEFAULT_MAX_WIDTH, Math.floor(availableWidth)),
    visLeft,
    visRight,
    minTop
  }
}

/**
 * Computes fixed coordinates for `.bs-onboard-tip` centered directly above `anchorRect`
 * while staying clamped inside the visible intersection of BOTH the player container
 * and the browser viewport.
 */
export function computeOnboardingTipPosition(
  input: OnboardingTipPositionInput
): { left: number; top: number; maxWidth: number; canFit: boolean } {
  const edge = ONBOARD_TIP_EDGE_PX
  const gap = 10
  const bounds = computeOnboardingTipBounds(input.containerRect, input.viewport)
  const rawTipW = input.tipSize.width > 0 ? input.tipSize.width : 260
  const tipH = input.tipSize.height > 0 ? input.tipSize.height : 38

  if (!bounds.canFit) {
    return {
      left: bounds.visLeft + edge,
      top: Math.round(Math.max(bounds.minTop, input.anchorRect.top - tipH - gap)),
      maxWidth: 0,
      canFit: false
    }
  }

  const effectiveTipW = Math.min(rawTipW, bounds.maxWidth)
  const minLeft = bounds.visLeft + edge
  const maxLeft = Math.max(minLeft, bounds.visRight - effectiveTipW - edge)
  const desiredLeft = input.anchorRect.left + input.anchorRect.width / 2 - effectiveTipW / 2
  const left = Math.round(Math.max(minLeft, Math.min(maxLeft, desiredLeft)))
  const top = Math.round(Math.max(bounds.minTop, input.anchorRect.top - tipH - gap))
  return { left, top, maxWidth: bounds.maxWidth, canFit: true }
}

/**
 * Resolves the target vertical height of `.bpx-player-ctrl-bilishot-split` from adjacent
 * native Bilibili `.bpx-player-ctrl-btn` siblings (typically 22px inside a 35px bar),
 * falling back to 22px when siblings are unstyled.
 */
export function resolveControlButtonHeight(
  siblingHeights: readonly number[],
  fallbackPx = 22
): number {
  for (const h of siblingHeights) {
    if (Number.isFinite(h) && h >= 16 && h <= 48) {
      return Math.round(h)
    }
  }
  return fallbackPx
}

export interface ToastAction {
  label: string
  primary?: boolean
  onClick: () => void
}

export interface ToastOptions {
  actions?: ToastAction[]
  detail?: string
  persistent?: boolean
  protectedId?: string
}

export class BiliShotPlayerController {
  private settings: BiliShotSettings = { ...DEFAULT_SETTINGS }
  private currentVideoKey = ""
  private routeGeneration = 0
  private drmDetectedOnCurrentMedia = false
  private boundVideoEl: HTMLVideoElement | null = null

  private overlayHost: HTMLDivElement | null = null
  private shadowRoot: ShadowRoot | null = null
  private toastStack: HTMLDivElement | null = null
  private microMenuEl: HTMLDivElement | null = null
  private onboardTipEl: HTMLDivElement | null = null
  private onboardAnchorEl: HTMLElement | null = null
  private onboardShowTimer: number | null = null
  private onboardInitialDelayDone = false
  private onboardRafId: number | null = null
  private onboardPollTimer: number | null = null
  private onboardResizeObserver: ResizeObserver | null = null
  private settingsModalEl: HTMLDivElement | null = null
  private settingsModalReturnEl: HTMLElement | null = null
  private settingsModalSyncFn: ((s: BiliShotSettings) => void) | null = null
  private hostHeaderSyncBound = false
  private hostHeaderRafId: number | null = null

  private splitWrapEl: HTMLDivElement | null = null
  private cameraBtnEl: HTMLButtonElement | null = null
  private chevronBtnEl: HTMLButtonElement | null = null
  private menuPinnedOpen = false
  private menuOpenedByKeyboard = false
  private lastFocusedMicroMenuRole: string | null = null
  private readonly microMenuItemActions = new Map<
    string,
    { onClick: () => void; requireTrusted?: boolean; keepOpen?: boolean }
  >()

  private hoverOpenTimer: number | null = null
  private hoverCloseTimer: number | null = null
  private activeAnchorBtn: HTMLElement | null = null
  private pendingNativeFsToasts: Array<{
    message: string
    variant: "success" | "info" | "error"
    options?: ToastOptions
  }> = []

  private destroyed = false
  private observer: MutationObserver | null = null
  private observedRootEl: HTMLElement | null = null
  private domObserverRafId: number | null = null
  private unsubscribeSettings: (() => void) | null = null
  private unwatchSystemTheme: (() => void) | null = null
  private themeAttrObserver: MutationObserver | null = null
  private routePollTimer: number | null = null

  private readonly onRouteEventBound = () => this.checkRouteChange()
  private readonly onPageHideBound = () => this.handlePageHide()
  private readonly onFullscreenChangeBound = () => this.handleFullscreenChange()
  private readonly onDocumentClickBound = (e: MouseEvent) => this.handleDocumentClick(e)
  private readonly onWindowKeydownBound = (e: KeyboardEvent) => this.handleWindowKeydown(e)
  private readonly onVideoEncryptedBound = () => this.handleVideoEncrypted()
  private readonly onVideoSourceResetBound = () => this.handleVideoSourceReset()
  private readonly onOnboardLayoutBound = () => this.scheduleOnboardingTipPosition()
  private readonly onHostHeaderLayoutBound = () => this.scheduleHostHeaderSafeOffset()

  private readonly stitchController: StitchWorkbenchController
  private readonly clipController: ClipBarController

  constructor() {
    this.stitchController = new StitchWorkbenchController({
      getVideo: () => this.findVideo(),
      getOverlayRoot: () => this.ensureOverlayRoot(),
      getSettings: () => this.settings,
      showToast: (msg, variant, options) => this.showToast(msg, variant, options),
      dismissProtectedToast: (id) => this.dismissToastByProtectedId(id),
      onExpandPrimaryPanel: () => {
        if (this.clipController.isBusy()) {
          this.showToast(
            t(
              "正在保存视频片段，请稍候或先取消保存",
              "Saving video clip. Please wait or cancel first."
            ),
            "info"
          )
          return false
        }
        if (this.clipController.isOpen()) {
          this.clipController.close()
        }
        return true
      },
      onOverlayPanelStateChange: () => {
        this.syncHostHeaderSafeOffset()
        this.positionOnboardingTip()
      },
      isExternalVideoPreviewActive: () => this.clipController.isControllingVideo(),
      waitForExternalPreviewIdle: () => this.clipController.waitForRestoreSeekSettled()
    })

    this.clipController = new ClipBarController({
      getVideo: () => this.findVideo(),
      getMediaSnapshot: () => this.getMediaSnapshot(),
      getOverlayRoot: () => this.ensureOverlayRoot(),
      isDrmDetected: () => this.drmDetectedOnCurrentMedia,
      showToast: (msg, variant, options) => this.showToast(msg, variant, options),
      onOpenStateChange: (isOpen) => {
        if (isOpen) {
          this.stitchController.closeWorkbenchForOtherPanel()
        }
        this.stitchController.setCompactMode(isOpen)
        this.positionOnboardingTip()
      },
      onDockLayoutChange: (info) => {
        this.stitchController.onClipBarDockLayoutChanged(info)
        this.positionOnboardingTip()
      },
      onDockPreferenceChange: (pref) => {
        this.settings = { ...this.settings, clipDockPreference: pref }
        void saveSettings({ clipDockPreference: pref })
      },
      onVideoPreviewActiveChange: (active) => {
        this.stitchController.setExternalVideoPreviewActive(active)
      },
      getTransientSeekOriginTime: () => this.stitchController.getTransientSeekOriginTime(),
      isExternalCaptureBusy: () => this.stitchController.isVideoTxInFlight(),
      isExternalCaptureInternalEvent: (event, video) =>
        this.stitchController.isInternalVideoEvent(event, video),
      waitForExternalCaptureIdle: () => this.stitchController.waitForVideoTxIdle()
    })
  }

  public async init(): Promise<void> {
    this.settings = await loadSettings()
    if (this.destroyed) return
    setLanguageMode(this.settings.languageMode)
    this.stitchController.applyPersistedDefaults(this.settings)
    this.clipController.applyPersistedDockPreference(this.settings.clipDockPreference)

    this.unsubscribeSettings = subscribeSettings((next, changedKeys) => {
      if (this.destroyed) return
      const langChanged =
        changedKeys.includes("languageMode") || next.languageMode !== this.settings.languageMode
      this.settings = next
      setLanguageMode(next.languageMode)
      this.stitchController.applyPersistedDefaults(next)
      this.clipController.applyPersistedDockPreference(next.clipDockPreference)
      this.syncCameraButtonLabels()
      this.syncOverlayTheme()
      if (next.onboardingTipSeen && (this.onboardTipEl || this.onboardShowTimer !== null)) {
        this.teardownOnboardingTipUi()
      }
      if (langChanged) {
        this.refreshAllUiLocale()
      } else {
        if (this.microMenuEl && this.microMenuEl.isConnected) {
          this.renderMicroMenuContent()
          if (this.activeAnchorBtn) {
            this.positionMicroMenu(this.activeAnchorBtn)
          }
        }
        if (this.settingsModalEl && this.settingsModalEl.isConnected) {
          this.settingsModalSyncFn?.(next)
        }
      }
    })

    this.unwatchSystemTheme = watchSystemThemeChange(() => {
      if (!this.destroyed) this.syncOverlayTheme()
    })

    if (typeof MutationObserver === "function" && document.documentElement) {
      this.themeAttrObserver = new MutationObserver(() => {
        if (!this.destroyed && this.settings.themeMode === "system") {
          this.syncOverlayTheme()
        }
      })
      this.themeAttrObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-dark", "data-theme", "style"]
      })
    }

    this.currentVideoKey = getVideoKeyFromUrl(window.location.href)

    // Listen only to browser-native route & lifecycle events; NEVER accept MAIN-world window.postMessage playInfo!
    window.addEventListener("popstate", this.onRouteEventBound)
    window.addEventListener("hashchange", this.onRouteEventBound)
    window.addEventListener("pagehide", this.onPageHideBound, true)
    ;(window as Window & { navigation?: EventTarget }).navigation?.addEventListener?.(
      "currententrychange",
      this.onRouteEventBound
    )
    document.addEventListener("fullscreenchange", this.onFullscreenChangeBound)
    document.addEventListener("webkitfullscreenchange", this.onFullscreenChangeBound)
    document.addEventListener("click", this.onDocumentClickBound)
    window.addEventListener("keydown", this.onWindowKeydownBound, true)

    this.startDomObserver()
    this.ensureInjected()
  }

  private getMediaSnapshot(): MediaIdentitySnapshot {
    const href = window.location.href
    const videoEl = this.findVideo()
    const bvid =
      extractBvidFromUrl(href) ||
      new URLSearchParams(window.location.search).get("bvid") ||
      ""
    return {
      videoEl,
      videoSrc: videoEl ? videoEl.currentSrc || videoEl.src || "" : "",
      href,
      videoKey: getVideoKeyFromUrl(href),
      bvid,
      routeGeneration: this.routeGeneration
    }
  }

  private findVideo(): HTMLVideoElement | null {
    return (
      document.querySelector<HTMLVideoElement>(".bpx-player-video-wrap video") ||
      document.querySelector<HTMLVideoElement>(".bpx-player-video-area video") ||
      document.querySelector<HTMLVideoElement>("#bilibili-player video")
    )
  }

  private isNativeVideoFullscreen(): boolean {
    const fsEl = document.fullscreenElement as HTMLElement | null
    return Boolean(fsEl && fsEl.tagName.toUpperCase() === "VIDEO")
  }

  private findPlayerContainer(): HTMLElement {
    const fsEl = document.fullscreenElement as HTMLElement | null
    if (fsEl && fsEl.tagName.toUpperCase() !== "VIDEO") {
      return fsEl
    }
    return (
      document.querySelector<HTMLElement>(".bpx-player-container") ||
      document.querySelector<HTMLElement>(".bpx-player-primary-area") ||
      document.querySelector<HTMLElement>("#bilibili-player") ||
      document.body
    )
  }

  private returnFocusAfterMouseAction(): void {
    const active = document.activeElement as HTMLElement | null
    if (active && (active === this.cameraBtnEl || active === this.chevronBtnEl)) {
      active.blur()
    }
    const videoArea =
      document.querySelector<HTMLElement>(".bpx-player-video-area") ||
      document.querySelector<HTMLElement>(".bpx-player-container")
    if (videoArea) {
      if (!videoArea.hasAttribute("tabindex")) {
        videoArea.setAttribute("tabindex", "-1")
      }
      videoArea.focus({ preventScroll: true })
    }
  }

  private attachVideoLifecycleListeners(): void {
    const video = this.findVideo()
    if (video === this.boundVideoEl) return

    const hadPreviousVideo = this.boundVideoEl !== null
    if (this.boundVideoEl) {
      this.boundVideoEl.removeEventListener("encrypted", this.onVideoEncryptedBound)
      this.boundVideoEl.removeEventListener("emptied", this.onVideoSourceResetBound)
    }

    this.boundVideoEl = video

    if (hadPreviousVideo) {
      this.drmDetectedOnCurrentMedia = false
      const liveKey = getVideoKeyFromUrl(window.location.href)
      if (liveKey && liveKey !== this.currentVideoKey) {
        this.checkRouteChange()
      } else {
        this.stitchController.onSameRouteVideoReplaced(video)
      }
      this.clipController.onDrmOrMediaInvalidated(
        t("视频已切换，请重新选择片段", "Video changed. Please reselect the clip.")
      )
    } else if (video) {
      this.stitchController.onSameRouteVideoReplaced(video)
    }

    if (video) {
      video.addEventListener("encrypted", this.onVideoEncryptedBound)
      video.addEventListener("emptied", this.onVideoSourceResetBound)
      if ((video as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys) {
        this.handleVideoEncrypted()
      }
    }
  }

  private handleVideoEncrypted(): void {
    this.drmDetectedOnCurrentMedia = true
    this.clipController.onDrmOrMediaInvalidated(
      t(
        "试看、付费或受保护的视频不能保存片段，你仍可在支持的视频上截图或做长图",
        "Protected videos cannot be clipped. You can still take screenshots or stitch supported videos."
      )
    )
    if (this.microMenuEl) {
      this.renderMicroMenuContent()
    }
  }

  private handleVideoSourceReset(): void {
    this.drmDetectedOnCurrentMedia = Boolean(
      this.boundVideoEl &&
        (this.boundVideoEl as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys
    )
    const liveKey = getVideoKeyFromUrl(window.location.href)
    if (liveKey && liveKey !== this.currentVideoKey) {
      this.checkRouteChange()
      return
    }
    this.stitchController.onSameRouteVideoReplaced(this.findVideo())
    this.clipController.onDrmOrMediaInvalidated(
      t("视频已切换，请重新选择片段", "Video changed. Please reselect the clip.")
    )
  }

  private resolveCurrentEffectiveTheme(): EffectiveTheme {
    return resolveEffectiveTheme(this.settings.themeMode, { considerHostPage: true })
  }

  private syncOverlayTheme(): void {
    if (!this.overlayHost) return
    const effective = this.resolveCurrentEffectiveTheme()
    this.overlayHost.setAttribute("data-theme", effective)
  }

  private ensureOverlayRoot(): ShadowRoot {
    const container = this.findPlayerContainer()

    if (!this.overlayHost) {
      const host = document.createElement("div")
      host.id = OVERLAY_HOST_ID
      host.setAttribute("data-theme", this.resolveCurrentEffectiveTheme())
      host.style.position = "absolute"
      host.style.inset = "0"
      host.style.pointerEvents = "none"
      host.style.zIndex = "2147483000"

      const shadow = host.attachShadow({ mode: "open" })
      const style = document.createElement("style")
      style.textContent = OVERLAY_SHADOW_CSS
      shadow.appendChild(style)

      const toastStack = document.createElement("div")
      toastStack.className = "bs-toast-stack"
      toastStack.setAttribute("role", "status")
      toastStack.setAttribute("aria-live", "polite")
      shadow.appendChild(toastStack)

      this.overlayHost = host
      this.shadowRoot = shadow
      this.toastStack = toastStack
    } else {
      this.syncOverlayTheme()
    }

    if (this.overlayHost.parentElement !== container) {
      if (container !== document.body) {
        const computedPos = window.getComputedStyle(container).position
        if (computedPos === "static") {
          container.style.position = "relative"
        }
      }
      container.appendChild(this.overlayHost)
    }

    if (typeof container.getBoundingClientRect === "function") {
      const w = container.getBoundingClientRect().width
      this.overlayHost.setAttribute("data-narrow", w > 0 && w < 560 ? "1" : "0")
    }

    this.syncHostHeaderSafeOffset()
    return this.shadowRoot!
  }

  private isWebFullscreenPlayer(container: HTMLElement): boolean {
    const ds = typeof container.getAttribute === "function" ? container.getAttribute("data-screen") : null
    if (ds === "web" || ds === "full") return true
    const hasContainerClass =
      typeof container.classList?.contains === "function" &&
      (container.classList.contains("bpx-state-web-fullscreen") ||
        container.classList.contains("bilibili-player-webfullscreen"))
    const hasBodyClass =
      typeof document !== "undefined" &&
      typeof document.body?.classList?.contains === "function" &&
      document.body.classList.contains("player-mode-webfullscreen")
    if (hasContainerClass || hasBodyClass) {
      return true
    }
    return false
  }

  private setOverlayHeaderOffsetVar(px: number): void {
    if (!this.overlayHost) return
    if (typeof this.overlayHost.style?.setProperty === "function") {
      this.overlayHost.style.setProperty("--bs-site-header-offset", `${px}px`)
    }
  }

  private updateHostHeaderLayoutListeners(shouldListen: boolean): void {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return
    if (shouldListen && !this.hostHeaderSyncBound && !this.destroyed) {
      window.addEventListener("resize", this.onHostHeaderLayoutBound, { passive: true })
      window.addEventListener("scroll", this.onHostHeaderLayoutBound, {
        passive: true,
        capture: true
      })
      this.hostHeaderSyncBound = true
    } else if (!shouldListen && this.hostHeaderSyncBound) {
      window.removeEventListener("resize", this.onHostHeaderLayoutBound)
      window.removeEventListener("scroll", this.onHostHeaderLayoutBound, true)
      this.hostHeaderSyncBound = false
      if (this.hostHeaderRafId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(this.hostHeaderRafId)
        this.hostHeaderRafId = null
      }
    }
  }

  private scheduleHostHeaderSafeOffset(): void {
    if (this.destroyed || this.hostHeaderRafId !== null) return
    if (typeof window.requestAnimationFrame !== "function") {
      this.syncHostHeaderSafeOffset()
      return
    }
    this.hostHeaderRafId = window.requestAnimationFrame(() => {
      this.hostHeaderRafId = null
      if (!this.destroyed) this.syncHostHeaderSafeOffset()
    })
  }

  /**
   * Keeps full-viewport modals (Stitch Workbench & Inline Settings) clear of Bilibili's fixed top
   * navigation header (e.g. `.bili-header__bar` at `height: 64px; z-index: 1002` above `.bpx-player-container`'s
   * stacking context on `1200x773` short viewports) so top controls (`Back to video / 返回视频`) are 100% hit-testable.
   */
  public syncHostHeaderSafeOffset(): void {
    if (!this.overlayHost) return
    const hasModalOpen =
      this.stitchController.isModalOpen() ||
      Boolean(this.settingsModalEl && this.settingsModalEl.isConnected)
    this.updateHostHeaderLayoutListeners(hasModalOpen)

    if (typeof document !== "undefined" && document.fullscreenElement) {
      this.setOverlayHeaderOffsetVar(0)
      return
    }

    const vp = this.getVisibleViewportSize()
    const maxAllowedHeaderBottom = Math.min(128, Math.max(0, Math.floor(vp.height - 280)))
    if (maxAllowedHeaderBottom <= 0) {
      this.setOverlayHeaderOffsetVar(0)
      return
    }

    const container = this.findPlayerContainer()
    const inWebFs = container ? this.isWebFullscreenPlayer(container) : false
    let offsetPx = 0

    if (!inWebFs && typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      const candidates = document.querySelectorAll<HTMLElement>(
        ".bili-header__bar, .bili-header .mini-header, #biliMainHeader .bili-header__bar, header, nav, [data-role='host-fixed-header']"
      )
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i]
        if (!el || !el.isConnected) continue
        if (
          el === this.overlayHost ||
          this.overlayHost.contains(el) ||
          el.contains(this.overlayHost)
        ) {
          continue
        }
        if (typeof window.getComputedStyle === "function") {
          const cs = window.getComputedStyle(el)
          if (
            cs.display === "none" ||
            cs.visibility === "hidden" ||
            Number(cs.opacity) === 0 ||
            cs.pointerEvents === "none"
          ) {
            continue
          }
          if (cs.position !== "fixed" && cs.position !== "sticky") {
            continue
          }
        }
        if (typeof el.getBoundingClientRect !== "function") continue
        const r = el.getBoundingClientRect()
        if (
          r.width >= Math.max(180, vp.width * 0.45) &&
          r.height >= 20 &&
          r.height <= 128 &&
          r.top >= -24 &&
          r.top <= 16 &&
          r.bottom > 0 &&
          r.bottom <= maxAllowedHeaderBottom
        ) {
          offsetPx = Math.max(offsetPx, Math.ceil(r.bottom))
        }
      }
    }

    this.setOverlayHeaderOffsetVar(offsetPx)

    // Self-healing hit-test check when a modal is actively rendered: if an unlisted host fixed header
    // still intercepts the top edge of `.bs-modal-header` / `[data-role="modal-close-btn"]`, shift clear immediately!
    if (
      hasModalOpen &&
      this.shadowRoot &&
      typeof document.elementFromPoint === "function" &&
      vp.width > 0 &&
      vp.height > 0
    ) {
      const activeModal = this.shadowRoot.querySelector<HTMLElement>(
        ".bs-stitch-modal, .bs-settings-modal"
      )
      const targetEl =
        activeModal?.querySelector<HTMLElement>('[data-role="modal-close-btn"]') ??
        activeModal?.querySelector<HTMLElement>(".bs-modal-header") ??
        null
      if (targetEl && typeof targetEl.getBoundingClientRect === "function") {
        const tr = targetEl.getBoundingClientRect()
        if (tr.width > 0 && tr.height > 0) {
          const samplePoints: ReadonlyArray<readonly [number, number]> = [
            [tr.left + tr.width / 2, tr.top + 3],
            [tr.left + Math.min(14, tr.width / 2), tr.top + 3]
          ]
          let bumpedOffset = offsetPx
          for (const [sx, sy] of samplePoints) {
            const px = Math.round(sx)
            const py = Math.round(sy)
            if (px < 0 || py < 0 || px >= vp.width || py >= vp.height) continue
            const hit = document.elementFromPoint(px, py)
            if (!hit || hit === this.overlayHost || this.overlayHost.contains(hit)) continue
            let cur: Element | null = hit
            let blockerBottom = 0
            while (cur && cur !== document.body && cur !== document.documentElement) {
              if (typeof cur.getBoundingClientRect === "function") {
                const cr = cur.getBoundingClientRect()
                if (cr.top <= 24 && cr.bottom > 0 && cr.bottom <= maxAllowedHeaderBottom) {
                  blockerBottom = Math.max(blockerBottom, Math.ceil(cr.bottom))
                }
              }
              cur = cur.parentElement
            }
            if (blockerBottom > 0) {
              bumpedOffset = Math.min(maxAllowedHeaderBottom, Math.max(bumpedOffset, blockerBottom + 2))
            }
          }
          if (bumpedOffset !== offsetPx) {
            this.setOverlayHeaderOffsetVar(bumpedOffset)
          }
        }
      }
    }
  }

  public dismissToastByProtectedId(protectedId: string): void {
    if (!this.toastStack || !protectedId) return
    const matches = Array.from(this.toastStack.children).filter(
      (el) => (el as HTMLElement).dataset?.protectedId === protectedId
    )
    for (const el of matches) {
      el.remove()
    }
  }

  public showToast(
    message: string,
    variant: "success" | "info" | "error" = "success",
    options?: ToastOptions
  ): void {
    // Native <video> fullscreen puts the <video> alone in the browser top layer;
    // never pretend our toast was visible inside native fullscreen — queue until exit!
    if (this.isNativeVideoFullscreen()) {
      this.pendingNativeFsToasts.push({ message, variant, options })
      return
    }

    this.ensureOverlayRoot()
    if (!this.toastStack) return

    const protectedId = options?.protectedId?.trim() || ""
    const hasActions = Boolean(options?.actions && options.actions.length > 0)
    const hasInteractive = Boolean(hasActions || options?.detail || options?.persistent)

    // P1-B & P1-R3-1: Keep narrow toast stack compact so it NEVER covers the top-right auto Stop badge,
    // while strictly protecting critical undo slots (e.g. "undo-clear") from eviction by ordinary captures!
    const containerW = this.findPlayerContainer()?.getBoundingClientRect?.().width ?? 0
    const isNarrow = containerW > 0 && containerW < 560
    if (this.overlayHost && typeof this.overlayHost.setAttribute === "function") {
      this.overlayHost.setAttribute("data-narrow", isNarrow ? "1" : "0")
    }

    if (protectedId) {
      this.dismissToastByProtectedId(protectedId)
    } else {
      const existing = Array.from(this.toastStack.children) as HTMLElement[]
      const protectedCount = existing.filter((el) => Boolean(el.dataset.protectedId)).length
      const regularToasts = existing.filter((el) => !el.dataset.protectedId)
      const maxRegularToasts = isNarrow ? 1 : protectedCount > 0 ? 1 : 2
      while (regularToasts.length >= maxRegularToasts) {
        const victim = regularToasts.shift()
        victim?.remove()
      }
    }

    const toast = document.createElement("div")
    toast.className = `bs-toast ${variant}${hasInteractive ? " interactive" : ""}`
    if (hasActions) {
      toast.dataset.hasActions = "1"
    }
    if (protectedId) {
      toast.dataset.protectedId = protectedId
    }

    const dismiss = () => {
      toast.classList.remove("visible")
      window.setTimeout(() => toast.remove(), 220)
    }

    const row = document.createElement("div")
    row.className = "bs-toast-row"
    const msgWrap = document.createElement("span")
    msgWrap.className = "bs-toast-msg"
    const dot = document.createElement("span")
    dot.className = `bs-dot ${variant === "success" ? "teal" : variant === "error" ? "crimson" : "amber"}`
    const msgSpan = document.createElement("span")
    msgSpan.textContent = message
    msgWrap.append(dot, msgSpan)
    row.appendChild(msgWrap)

    if (hasInteractive) {
      const closeBtn = document.createElement("button")
      closeBtn.type = "button"
      closeBtn.className = "bs-toast-close"
      closeBtn.setAttribute("aria-label", t("关闭提示", "Dismiss", getUiLocale()))
      closeBtn.appendChild(createIconElement("close", 14))
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        dismiss()
      })
      row.appendChild(closeBtn)
    }
    toast.appendChild(row)

    if (options?.actions && options.actions.length > 0) {
      const actionsWrap = document.createElement("div")
      actionsWrap.className = "bs-toast-actions"
      for (const act of options.actions) {
        const btn = document.createElement("button")
        btn.type = "button"
        btn.className = `bs-toast-btn${act.primary ? " primary" : ""}`
        btn.textContent = act.label
        btn.addEventListener("click", (e) => {
          if (!e.isTrusted) return
          e.stopPropagation()
          dismiss()
          act.onClick()
        })
        actionsWrap.appendChild(btn)
      }
      toast.appendChild(actionsWrap)
    }

    if (options?.detail) {
      const details = document.createElement("details")
      details.className = "bs-toast-detail"
      const summary = document.createElement("summary")
      summary.textContent = t("查看详情", "View details")
      const pre = document.createElement("pre")
      pre.textContent = options.detail
      details.append(summary, pre)
      toast.appendChild(details)
    }

    this.toastStack.appendChild(toast)

    window.requestAnimationFrame(() => {
      toast.classList.add("visible")
    })

    if (!options?.persistent) {
      const durationMs = hasInteractive ? 6500 : variant === "error" ? 3200 : 2200
      window.setTimeout(() => {
        if (toast.isConnected) dismiss()
      }, durationMs)
    }
  }

  private resolvePreferredObserveRoot(): HTMLElement | null {
    return (
      document.querySelector<HTMLElement>("#bilibili-player") ||
      document.querySelector<HTMLElement>(".bpx-player-container") ||
      document.body
    )
  }

  private maybeNarrowObserverScope(): void {
    if (!this.observer || this.destroyed) return
    const preferred = this.resolvePreferredObserveRoot()
    if (!preferred || preferred === this.observedRootEl) return
    if (this.observedRootEl && this.observedRootEl !== document.body && this.observedRootEl.isConnected) {
      return
    }
    this.observer.disconnect()
    this.observedRootEl = preferred
    this.observer.observe(preferred, { childList: true, subtree: true })
  }

  private hasRelevantDomMutation(records: readonly MutationRecord[]): boolean {
    if (
      !this.splitWrapEl ||
      !this.splitWrapEl.isConnected ||
      !this.boundVideoEl ||
      !this.boundVideoEl.isConnected
    ) {
      return true
    }
    if (this.overlayHost && !this.overlayHost.isConnected) {
      return true
    }
    const controlRight = this.splitWrapEl.parentElement
    const videoParent = this.boundVideoEl.parentElement
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      const target = rec.target
      if (target === controlRight || target === videoParent) {
        return true
      }
      const added = rec.addedNodes
      for (let j = 0; j < added.length; j++) {
        const node = added[j]
        if (node && node.nodeType === 1) {
          const el = node as Element
          if (
            el.tagName === "VIDEO" ||
            el.id === "bilibili-player" ||
            el.classList?.contains("bpx-player-control-bottom-right") ||
            el.classList?.contains("bpx-player-video-wrap") ||
            el.querySelector?.("video, .bpx-player-control-bottom-right")
          ) {
            return true
          }
        }
      }
    }
    return false
  }

  private startDomObserver(): void {
    if (this.destroyed) return
    const runScheduledCheck = () => {
      if (this.destroyed) return
      this.maybeNarrowObserverScope()
      this.ensureInjected()
      this.checkRouteChange()
      if (this.onboardTipEl) {
        this.positionOnboardingTip()
      }
    }

    const scheduleCheck = (records?: MutationRecord[]) => {
      if (this.destroyed || this.domObserverRafId !== null) return
      // Re-scope immediately from document.body down to #bilibili-player once player mounts
      if (this.observedRootEl === document.body) {
        this.maybeNarrowObserverScope()
      }
      if (records && records.length > 0 && !this.hasRelevantDomMutation(records)) {
        return
      }
      if (typeof window.requestAnimationFrame !== "function") {
        runScheduledCheck()
        return
      }
      this.domObserverRafId = window.requestAnimationFrame(() => {
        this.domObserverRafId = null
        runScheduledCheck()
      })
    }

    this.observer = new MutationObserver(scheduleCheck)
    const observeRoot = this.resolvePreferredObserveRoot()
    if (observeRoot) {
      this.observedRootEl = observeRoot
      this.observer.observe(observeRoot, { childList: true, subtree: true })
    }

    this.routePollTimer = window.setInterval(() => {
      if (this.destroyed) return
      this.maybeNarrowObserverScope()
      this.checkRouteChange()
      if (!this.splitWrapEl?.isConnected || !this.boundVideoEl?.isConnected) {
        this.ensureInjected()
      }
    }, 1500)
  }

  private checkRouteChange(): void {
    if (this.destroyed) return
    const nextKey = getVideoKeyFromUrl(window.location.href)
    if (nextKey === this.currentVideoKey) return

    this.currentVideoKey = nextKey
    this.routeGeneration++

    const currentVideo = this.findVideo()
    this.drmDetectedOnCurrentMedia = Boolean(
      currentVideo && (currentVideo as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys
    )

    this.closeMicroMenu(false)
    this.clipController.onVideoRouteChanged()
    this.stitchController.onVideoRouteChanged(nextKey)
  }

  private syncCameraButtonLabels(): void {
    const locale = getUiLocale()
    if (this.cameraBtnEl) {
      const actionLabel =
        this.settings.defaultAction === "copy"
          ? t("截图并复制", "Screenshot & copy", locale)
          : t("截图并保存", "Screenshot & save", locale)
      this.cameraBtnEl.setAttribute("aria-label", actionLabel)
      this.cameraBtnEl.title = actionLabel
    }
    if (this.chevronBtnEl) {
      const moreLabel = t("更多截图与视频工具", "More screenshot & clip tools", locale)
      this.chevronBtnEl.setAttribute("aria-label", moreLabel)
      this.chevronBtnEl.title = moreLabel
    }
  }

  private refreshAllUiLocale(): void {
    const locale = getUiLocale()
    this.syncCameraButtonLabels()
    if (this.onboardTipEl && this.onboardTipEl.isConnected) {
      const txtEl = this.onboardTipEl.querySelector<HTMLElement>('[data-role="onboard-tip-text"]')
      if (txtEl) {
        txtEl.textContent = t(
          "点相机即刻截屏；悬停或点右侧小箭头展开拼长图与存片段",
          "Click camera to capture; hover or click arrow for Stitch & Clips",
          locale
        )
      }
      const okBtn = this.onboardTipEl.querySelector<HTMLButtonElement>('[data-role="onboard-tip-ok"]')
      if (okBtn) {
        okBtn.textContent = t("知道了", "Got it", locale)
      }
      this.positionOnboardingTip()
    }
    if (this.microMenuEl && this.microMenuEl.isConnected) {
      this.renderMicroMenuContent()
      if (this.activeAnchorBtn) {
        this.positionMicroMenu(this.activeAnchorBtn)
      }
    }
    if (this.settingsModalEl && this.settingsModalEl.isConnected) {
      const prevBody = this.settingsModalEl.querySelector<HTMLElement>(".bs-settings-body")
      const prevScrollTop = prevBody?.scrollTop ?? 0
      this.openInlineSettingsModal({
        preserveFocus: true,
        restoreScrollTop: prevScrollTop,
        returnFocusEl: this.settingsModalReturnEl
      })
    }
    this.stitchController.refreshLocale()
    this.clipController.refreshLocale()
  }

  private detachOnboardingTipObservers(): void {
    if (this.onboardShowTimer !== null) {
      window.clearTimeout(this.onboardShowTimer)
      this.onboardShowTimer = null
    }
    if (this.onboardRafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.onboardRafId)
      this.onboardRafId = null
    }
    if (this.onboardPollTimer !== null) {
      window.clearInterval(this.onboardPollTimer)
      this.onboardPollTimer = null
    }
    if (this.onboardResizeObserver) {
      this.onboardResizeObserver.disconnect()
      this.onboardResizeObserver = null
    }
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("resize", this.onOnboardLayoutBound)
      window.removeEventListener("scroll", this.onOnboardLayoutBound, true)
    }
  }

  /**
   * Tears down onboarding tip DOM and observers/timers WITHOUT persisting `onboardingTipSeen = true`.
   * Used when the control bar anchor is replaced during SPA transitions or during `destroy()`.
   */
  private teardownOnboardingTipUi(): void {
    this.detachOnboardingTipObservers()
    if (this.onboardTipEl) {
      this.onboardTipEl.remove()
      this.onboardTipEl = null
    }
    this.onboardAnchorEl = null
  }

  private attachOnboardingTipObservers(anchorEl: HTMLElement): void {
    this.detachOnboardingTipObservers()
    if (this.destroyed) return
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", this.onOnboardLayoutBound, { passive: true })
      window.addEventListener("scroll", this.onOnboardLayoutBound, { passive: true, capture: true })
    }
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => this.scheduleOnboardingTipPosition())
      ro.observe(anchorEl)
      const controlRight = anchorEl.parentElement
      if (controlRight) {
        ro.observe(controlRight)
        if (controlRight.parentElement) {
          ro.observe(controlRight.parentElement)
        }
      }
      const container = this.findPlayerContainer()
      if (container && container !== document.body) {
        ro.observe(container)
      }
      this.onboardResizeObserver = ro
    }
    // Lightweight guard while tip is shown so pure horizontal flex shifts (no size change) converge immediately
    this.onboardPollTimer = window.setInterval(() => {
      if (this.destroyed || !this.onboardTipEl || !this.onboardTipEl.isConnected) {
        this.teardownOnboardingTipUi()
        return
      }
      this.positionOnboardingTip()
    }, 250)
  }

  private scheduleOnboardingTipPosition(): void {
    if (this.destroyed || !this.onboardTipEl) return
    if (this.onboardRafId !== null) return
    if (typeof window.requestAnimationFrame !== "function") {
      this.positionOnboardingTip()
      return
    }
    this.onboardRafId = window.requestAnimationFrame(() => {
      this.onboardRafId = null
      if (this.destroyed) return
      this.positionOnboardingTip()
    })
  }

  private getVisibleViewportSize(): { width: number; height: number } {
    const rawW = typeof window !== "undefined" && typeof window.innerWidth === "number" ? window.innerWidth : 0
    const rawH = typeof window !== "undefined" && typeof window.innerHeight === "number" ? window.innerHeight : 0
    const docEl = typeof document !== "undefined" ? document.documentElement : null
    const clientW =
      docEl && typeof docEl.clientWidth === "number" && docEl.clientWidth > 0 ? docEl.clientWidth : 0
    const clientH =
      docEl && typeof docEl.clientHeight === "number" && docEl.clientHeight > 0 ? docEl.clientHeight : 0
    return {
      width: rawW > 0 && clientW > 0 ? Math.min(rawW, clientW) : clientW || rawW,
      height: rawH > 0 && clientH > 0 ? Math.min(rawH, clientH) : clientH || rawH
    }
  }

  private positionOnboardingTip(anchorEl: HTMLElement | null = this.onboardAnchorEl): void {
    if (this.destroyed) return
    const tip = this.onboardTipEl
    if (!tip || !tip.isConnected) {
      if (tip || this.onboardAnchorEl || this.onboardPollTimer !== null || this.onboardResizeObserver) {
        this.teardownOnboardingTipUi()
      }
      return
    }
    if (!anchorEl || !anchorEl.isConnected) {
      // Anchor was removed (e.g. SPA control-bar replacement): tear down UI & observers
      // without marking onboardingTipSeen so the new control bar can re-show the tip cleanly.
      this.teardownOnboardingTipUi()
      return
    }
    // R3-P2-3: Hide onboarding tip whenever ClipBar, Stitch modal, Settings modal, or micro-menu
    // is open so first-run guidance NEVER overlaps or blocks Close / Dock / Save controls!
    if (
      this.isNativeVideoFullscreen() ||
      (this.microMenuEl && this.microMenuEl.isConnected) ||
      this.clipController.isOpen() ||
      this.stitchController.hasActivePanel() ||
      Boolean(this.settingsModalEl && this.settingsModalEl.isConnected)
    ) {
      tip.hidden = true
      return
    }

    const rect = anchorEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      tip.hidden = true
      return
    }

    const container = this.findPlayerContainer()
    const cRect =
      container && container !== document.body && typeof container.getBoundingClientRect === "function"
        ? container.getBoundingClientRect()
        : null
    const viewport = this.getVisibleViewportSize()
    const bounds = computeOnboardingTipBounds(cRect, viewport)
    if (!bounds.canFit) {
      tip.hidden = true
      return
    }

    // R3-P2-3: Reset `left`/`top`/`right` to top-left BEFORE measuring `getBoundingClientRect()`!
    // Otherwise a previous wide-screen `left` (e.g. 200px) compresses `position: fixed` against a
    // narrowed 280px `clientWidth` into an 80px 1-character-per-line vertical strip!
    tip.style.left = `${ONBOARD_TIP_EDGE_PX}px`
    tip.style.top = `${ONBOARD_TIP_EDGE_PX}px`
    tip.style.right = "auto"
    tip.style.maxWidth = `${bounds.maxWidth}px`
    tip.hidden = false
    const tipRect = tip.getBoundingClientRect()

    const pos = computeOnboardingTipPosition({
      anchorRect: rect,
      tipSize: { width: tipRect.width || Math.min(260, bounds.maxWidth), height: tipRect.height || 38 },
      containerRect: cRect,
      viewport
    })
    if (!pos.canFit) {
      tip.hidden = true
      return
    }
    tip.style.left = `${pos.left}px`
    tip.style.top = `${pos.top}px`
  }

  private dismissOnboardingTip(): void {
    this.teardownOnboardingTipUi()
    if (!this.settings.onboardingTipSeen) {
      this.settings.onboardingTipSeen = true
      void saveSettings({ onboardingTipSeen: true })
    }
  }

  private maybeShowOnboardingTip(anchorEl: HTMLElement): void {
    if (this.destroyed || this.settings.onboardingTipSeen || this.isNativeVideoFullscreen()) {
      return
    }
    if (this.onboardTipEl) {
      if (this.onboardTipEl.isConnected && this.onboardAnchorEl === anchorEl && anchorEl.isConnected) {
        this.positionOnboardingTip(anchorEl)
        return
      }
      this.teardownOnboardingTipUi()
    }
    if (!anchorEl.isConnected) return
    const rect = anchorEl.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return

    const root = this.ensureOverlayRoot()
    const tip = document.createElement("div")
    tip.className = "bs-onboard-tip"
    tip.setAttribute("role", "status")

    const dot = document.createElement("span")
    dot.className = "bs-dot amber"
    const txt = document.createElement("span")
    txt.className = "bs-onboard-text"
    txt.dataset.role = "onboard-tip-text"
    txt.textContent = t(
      "点相机即刻截屏；悬停或点右侧小箭头展开拼长图与存片段",
      "Click camera to capture; hover or click arrow for Stitch & Clips"
    )
    const okBtn = document.createElement("button")
    okBtn.type = "button"
    okBtn.dataset.role = "onboard-tip-ok"
    okBtn.textContent = t("知道了", "Got it")
    okBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.dismissOnboardingTip()
    })

    tip.append(dot, txt, okBtn)
    root.appendChild(tip)
    this.onboardTipEl = tip
    this.onboardAnchorEl = anchorEl

    this.positionOnboardingTip(anchorEl)
    if (this.onboardTipEl === tip && tip.isConnected) {
      this.attachOnboardingTipObservers(anchorEl)
      this.scheduleOnboardingTipPosition()
    }
  }

  private syncSplitButtonAlignment(
    wrap: HTMLElement | null = this.splitWrapEl,
    controlRight?: HTMLElement | null
  ): void {
    if (!wrap || !wrap.isConnected) return
    const parent = controlRight ?? wrap.parentElement
    if (!parent) return

    const preferredSelectors = [
      ".bpx-player-ctrl-quality",
      ".bpx-player-ctrl-playbackrate",
      ".bpx-player-ctrl-volume",
      ".bpx-player-ctrl-setting",
      `.bpx-player-ctrl-btn:not([${CONTROL_BTN_ATTR}="1"])`
    ]
    let refSibling: HTMLElement | null = null
    let measuredHeight = 0
    for (const sel of preferredSelectors) {
      if (refSibling) break
      const found = parent.querySelectorAll<HTMLElement>(sel)
      for (let i = 0; i < found.length; i++) {
        const sib = found[i]
        if (sib === wrap || sib.isConnected === false || sib.hasAttribute(CONTROL_BTN_ATTR)) {
          continue
        }
        const rectH =
          typeof sib.getBoundingClientRect === "function"
            ? sib.getBoundingClientRect().height
            : 0
        let h = rectH
        if (!(h >= 16 && h <= 48) && typeof window.getComputedStyle === "function") {
          const cssH = Number.parseFloat(window.getComputedStyle(sib).height)
          if (Number.isFinite(cssH)) h = cssH
        }
        if (Number.isFinite(h) && h >= 16 && h <= 48) {
          refSibling = sib
          measuredHeight = h
          break
        }
      }
    }

    const targetH = resolveControlButtonHeight(measuredHeight > 0 ? [measuredHeight] : [], 22)
    wrap.style.height = `${targetH}px`
    wrap.style.lineHeight = `${targetH}px`
    wrap.style.width = "auto"
    wrap.style.minWidth = `${SPLIT_MIN_WIDTH_PX}px`
    wrap.style.verticalAlign = "middle"

    // Always overwrite/clear alignment & vertical margins so stale offsets never linger
    // when native siblings revert to auto/0px or disappear.
    let nextAlignSelf = ""
    let nextMarginTop = "0px"
    let nextMarginBottom = "0px"

    if (refSibling && typeof window.getComputedStyle === "function") {
      const sibStyle = window.getComputedStyle(refSibling)
      if (sibStyle.alignSelf && sibStyle.alignSelf !== "auto") {
        nextAlignSelf = sibStyle.alignSelf
      }
      if (sibStyle.marginTop && sibStyle.marginTop !== "0px") {
        nextMarginTop = sibStyle.marginTop
      }
      if (sibStyle.marginBottom && sibStyle.marginBottom !== "0px") {
        nextMarginBottom = sibStyle.marginBottom
      }
    }

    wrap.style.alignSelf = nextAlignSelf
    wrap.style.marginTop = nextMarginTop
    wrap.style.marginBottom = nextMarginBottom
    applySplitButtonHorizontalMargins(wrap)
  }

  private ensureInjected(): void {
    if (this.destroyed) return
    this.attachVideoLifecycleListeners()

    const controlRight = document.querySelector<HTMLElement>(
      ".bpx-player-control-bottom-right"
    )
    if (!controlRight) {
      if (this.onboardAnchorEl && !this.onboardAnchorEl.isConnected) {
        this.teardownOnboardingTipUi()
      }
      return
    }

    if (this.overlayHost && !this.overlayHost.isConnected) {
      this.ensureOverlayRoot()
    }

    const existing = controlRight.querySelector<HTMLElement>(`[${CONTROL_BTN_ATTR}="1"]`)
    if (existing) {
      this.splitWrapEl = existing as HTMLDivElement
      const existingAnchor = resolveSplitButtonInsertAnchor(controlRight)
      if (
        existingAnchor &&
        existing.parentElement === controlRight &&
        existing !== existingAnchor &&
        existing.nextElementSibling !== existingAnchor
      ) {
        controlRight.insertBefore(existing, existingAnchor)
      }
      this.syncSplitButtonAlignment(existing, controlRight)
      if (this.onboardTipEl && this.onboardAnchorEl !== existing) {
        this.teardownOnboardingTipUi()
      }
      if (
        !this.settings.onboardingTipSeen &&
        !this.onboardTipEl &&
        this.onboardShowTimer === null &&
        this.onboardInitialDelayDone &&
        !this.isNativeVideoFullscreen()
      ) {
        this.maybeShowOnboardingTip(existing)
      } else if (this.onboardTipEl) {
        this.positionOnboardingTip(existing)
      }
      return
    }

    if (this.onboardTipEl || this.onboardAnchorEl) {
      this.teardownOnboardingTipUi()
    }

    const wrap = document.createElement("div")
    wrap.className = "bpx-player-ctrl-btn bpx-player-ctrl-bilishot-split"
    wrap.setAttribute(CONTROL_BTN_ATTR, "1")
    wrap.style.display = "inline-flex"
    wrap.style.alignItems = "center"
    wrap.style.width = "auto"
    wrap.style.minWidth = `${SPLIT_MIN_WIDTH_PX}px`
    wrap.style.height = "22px"
    wrap.style.lineHeight = "22px"
    wrap.style.marginTop = "0px"
    wrap.style.marginRight = "0px"
    wrap.style.marginBottom = "0px"
    wrap.style.marginLeft = "0px"

    const camBtn = document.createElement("button")
    camBtn.type = "button"
    camBtn.className = "bpx-player-ctrl-bilishot-cam"
    camBtn.style.display = "inline-flex"
    camBtn.style.alignItems = "center"
    camBtn.style.justifyContent = "center"
    camBtn.style.cursor = "pointer"
    camBtn.style.width = `${SPLIT_CAM_BTN_WIDTH_PX}px`
    camBtn.style.height = "100%"
    camBtn.style.lineHeight = "0"
    camBtn.style.padding = "0"
    camBtn.style.border = "none"
    camBtn.style.background = "transparent"
    camBtn.style.color = "rgba(255,255,255,0.92)"
    camBtn.style.transition = "color 0.15s ease"
    camBtn.innerHTML = CAMERA_SVG

    const chevBtn = document.createElement("button")
    chevBtn.type = "button"
    chevBtn.className = "bpx-player-ctrl-bilishot-more"
    const moreLabel = t("更多截图与视频工具", "More screenshot & clip tools")
    chevBtn.setAttribute("aria-label", moreLabel)
    chevBtn.setAttribute("aria-haspopup", "menu")
    chevBtn.setAttribute("aria-expanded", "false")
    chevBtn.title = moreLabel
    chevBtn.style.display = "inline-flex"
    chevBtn.style.alignItems = "center"
    chevBtn.style.justifyContent = "center"
    chevBtn.style.cursor = "pointer"
    chevBtn.style.width = `${SPLIT_CHEV_BTN_WIDTH_PX}px`
    chevBtn.style.height = "100%"
    chevBtn.style.lineHeight = "0"
    chevBtn.style.padding = "0"
    chevBtn.style.border = "none"
    chevBtn.style.background = "transparent"
    chevBtn.style.color = "rgba(255,255,255,0.82)"
    chevBtn.style.transition = "color 0.15s ease"
    chevBtn.innerHTML = CHEVRON_SVG

    this.splitWrapEl = wrap
    this.cameraBtnEl = camBtn
    this.chevronBtnEl = chevBtn
    this.syncCameraButtonLabels()

    // Hover assists opening with continuous bridge; explicit click pins open until outside click / Esc
    wrap.addEventListener("mouseenter", () => {
      camBtn.style.color = "#F2557A"
      chevBtn.style.color = "#F2557A"
      this.cancelMenuClose()
      if (!this.microMenuEl) {
        this.hoverOpenTimer = window.setTimeout(() => {
          this.openMicroMenu(wrap, { pinned: false, byKeyboard: false })
        }, 220)
      }
    })

    wrap.addEventListener("mouseleave", () => {
      camBtn.style.color = "rgba(255,255,255,0.92)"
      chevBtn.style.color = "rgba(255,255,255,0.82)"
      this.cancelMenuOpen()
      if (!this.menuPinnedOpen) {
        this.scheduleMenuClose()
      }
    })

    camBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return
      e.preventDefault()
      e.stopPropagation()
      const viaMouse = e.detail > 0
      this.dismissOnboardingTip()
      this.cancelMenuOpen()
      this.closeMicroMenu(false)
      this.triggerDefaultAction()
      if (viaMouse) {
        this.returnFocusAfterMouseAction()
      }
    })

    camBtn.addEventListener("contextmenu", (e) => {
      if (!e.isTrusted) return
      e.preventDefault()
      e.stopPropagation()
      this.dismissOnboardingTip()
      this.cancelMenuOpen()
      this.openMicroMenu(wrap, { pinned: true, byKeyboard: false })
    })

    chevBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return
      e.preventDefault()
      e.stopPropagation()
      const viaKeyboard = e.detail === 0
      this.dismissOnboardingTip()
      this.cancelMenuOpen()
      if (this.microMenuEl && this.menuPinnedOpen) {
        this.closeMicroMenu(viaKeyboard)
        if (!viaKeyboard) this.returnFocusAfterMouseAction()
      } else {
        this.openMicroMenu(wrap, { pinned: true, byKeyboard: viaKeyboard })
      }
    })

    chevBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault()
        e.stopPropagation()
        this.dismissOnboardingTip()
        this.openMicroMenu(wrap, { pinned: true, byKeyboard: true })
      } else if (e.key === "Escape" && this.microMenuEl) {
        e.preventDefault()
        e.stopPropagation()
        this.closeMicroMenu(true)
      }
    })

    wrap.append(camBtn, chevBtn)

    const anchor = resolveSplitButtonInsertAnchor(controlRight)
    if (anchor && (anchor.parentElement === controlRight || !anchor.parentElement)) {
      controlRight.insertBefore(wrap, anchor)
    } else {
      controlRight.insertBefore(wrap, controlRight.firstChild)
    }

    this.syncSplitButtonAlignment(wrap, controlRight)

    if (!this.settings.onboardingTipSeen) {
      if (this.onboardShowTimer !== null) {
        window.clearTimeout(this.onboardShowTimer)
      }
      const delayMs = this.onboardInitialDelayDone ? 80 : 600
      this.onboardShowTimer = window.setTimeout(() => {
        this.onboardShowTimer = null
        if (this.destroyed) return
        this.onboardInitialDelayDone = true
        if (wrap.isConnected) {
          this.syncSplitButtonAlignment(wrap, controlRight)
          this.maybeShowOnboardingTip(wrap)
        }
      }, delayMs)
    }
  }

  private cancelMenuOpen(): void {
    if (this.hoverOpenTimer !== null) {
      window.clearTimeout(this.hoverOpenTimer)
      this.hoverOpenTimer = null
    }
  }

  private cancelMenuClose(): void {
    if (this.hoverCloseTimer !== null) {
      window.clearTimeout(this.hoverCloseTimer)
      this.hoverCloseTimer = null
    }
  }

  private scheduleMenuClose(): void {
    this.cancelMenuClose()
    this.hoverCloseTimer = window.setTimeout(() => {
      if (!this.menuPinnedOpen) {
        this.closeMicroMenu(false)
      }
    }, 260)
  }

  private openMicroMenu(
    anchorBtn: HTMLElement,
    options: { pinned: boolean; byKeyboard: boolean }
  ): void {
    const root = this.ensureOverlayRoot()
    this.activeAnchorBtn = anchorBtn
    this.menuPinnedOpen = options.pinned
    this.menuOpenedByKeyboard = options.byKeyboard
    this.chevronBtnEl?.setAttribute("aria-expanded", "true")

    if (!this.microMenuEl || !this.microMenuEl.isConnected) {
      const menu = document.createElement("div")
      menu.className = "bs-micro-menu"
      menu.setAttribute("role", "menu")
      menu.addEventListener("mouseenter", () => this.cancelMenuClose())
      menu.addEventListener("mouseleave", () => {
        if (!this.menuPinnedOpen) {
          this.scheduleMenuClose()
        }
      })
      menu.addEventListener("focusin", (e) => {
        const target = e.target as HTMLElement | null
        const btn = target?.closest?.<HTMLButtonElement>(".bs-menu-item[data-menu-item]")
        if (btn?.dataset.menuItem) {
          this.lastFocusedMicroMenuRole = btn.dataset.menuItem
        }
      })
      menu.addEventListener("focusout", (e) => {
        const rel = e.relatedTarget as Node | null
        if (rel && !menu.contains(rel)) {
          this.lastFocusedMicroMenuRole = null
        }
      })
      menu.addEventListener("keyup", (e) => {
        if (e.key === " " || e.key === "Enter") {
          e.stopPropagation()
        }
      })
      menu.addEventListener("keydown", (e) => {
        const items = Array.from(
          menu.querySelectorAll<HTMLButtonElement>(".bs-menu-item:not(:disabled)")
        )
        const curIdx = items.indexOf(
          (this.shadowRoot?.activeElement as HTMLButtonElement | null) ??
            (document.activeElement as HTMLButtonElement)
        )
        if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          this.closeMicroMenu(true)
          return
        }
        if (e.key === "ArrowDown" && items.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          const nextBtn = items[(curIdx + 1) % items.length]
          this.lastFocusedMicroMenuRole = nextBtn.dataset.menuItem || null
          nextBtn.focus({ preventScroll: true })
          return
        }
        if (e.key === "ArrowUp" && items.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          const prevBtn = items[(curIdx - 1 + items.length) % items.length]
          this.lastFocusedMicroMenuRole = prevBtn.dataset.menuItem || null
          prevBtn.focus({ preventScroll: true })
          return
        }
        if (e.key === "Home" && items.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          this.lastFocusedMicroMenuRole = items[0].dataset.menuItem || null
          items[0].focus({ preventScroll: true })
          return
        }
        if (e.key === "End" && items.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          const last = items[items.length - 1]
          this.lastFocusedMicroMenuRole = last.dataset.menuItem || null
          last.focus({ preventScroll: true })
          return
        }
        if (e.key === "Enter" || e.key === " ") {
          // Keep host player shortcuts (e.g. Bilibili Space play/pause) from intercepting menu activation
          e.stopPropagation()
        }
      })
      root.appendChild(menu)
      this.microMenuEl = menu
    }

    this.syncSplitButtonAlignment(anchorBtn)
    this.renderMicroMenuContent()
    this.positionMicroMenu(anchorBtn)
    this.positionOnboardingTip()

    if (options.byKeyboard) {
      const firstItem = this.microMenuEl.querySelector<HTMLButtonElement>(
        ".bs-menu-item:not(:disabled)"
      )
      if (firstItem) {
        this.lastFocusedMicroMenuRole = firstItem.dataset.menuItem || null
        firstItem.focus({ preventScroll: true })
      }
    }
  }

  private positionMicroMenu(anchorBtn: HTMLElement): void {
    if (!this.microMenuEl) return
    const menu = this.microMenuEl
    // Reset dynamic height/scroll limits so we measure true natural height first
    menu.style.maxHeight = ""
    menu.style.overflowY = ""

    const vp = this.getVisibleViewportSize()
    const edge = 8
    const maxMenuW = vp.width > 0 ? Math.max(180, vp.width - edge * 2) : 304
    menu.style.maxWidth = `${Math.min(304, maxMenuW)}px`
    menu.style.minWidth = `${Math.min(248, maxMenuW)}px`

    const btnRect = anchorBtn.getBoundingClientRect()
    const menuRect = menu.getBoundingClientRect()
    const menuW = menuRect.width || Math.min(248, maxMenuW)
    const naturalH = menuRect.height || 248

    const gapTarget = 4
    const availAbove = Math.floor(btnRect.top - gapTarget - edge)
    const availBelow = Math.floor(vp.height - btnRect.bottom - gapTarget - edge)

    let left = Math.max(
      edge,
      Math.min(vp.width - menuW - edge, btnRect.left + btnRect.width / 2 - menuW / 2)
    )
    let top: number
    let allowBridge = false

    if (naturalH <= availAbove) {
      // Normal case: sits cleanly 4px above the split button with 6px/-5px hover bridge
      top = Math.round(btnRect.top - naturalH - gapTarget)
      allowBridge = true
    } else if (availAbove >= 100) {
      // P1-3: Short viewport (e.g. 930x235 where btnRect.top ~ 168px): cap maxHeight + scroll
      // so menu bottom stops strictly at btnRect.top - 4px and NEVER overlaps the camera button!
      menu.style.maxHeight = `${availAbove}px`
      menu.style.overflowY = "auto"
      top = edge
      allowBridge = true
    } else if (availBelow >= 100) {
      // Button near top of viewport: flip cleanly below button so camera stays 100% clickable
      const maxH = Math.max(80, availBelow)
      if (naturalH > maxH) {
        menu.style.maxHeight = `${maxH}px`
        menu.style.overflowY = "auto"
      }
      top = Math.round(btnRect.bottom + gapTarget)
      allowBridge = false
    } else {
      // Extreme ultra-short viewport: place beside button horizontally so btnRect is NEVER covered
      const maxH = Math.max(80, window.innerHeight - edge * 2)
      menu.style.maxHeight = `${maxH}px`
      menu.style.overflowY = "auto"
      top = edge
      if (btnRect.left - menuW - 8 >= edge) {
        left = Math.round(btnRect.left - menuW - 8)
      } else {
        left = Math.min(window.innerWidth - menuW - edge, Math.round(btnRect.right + 8))
      }
      allowBridge = false
    }

    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${top}px`

    const menuBottom = menu.getBoundingClientRect().bottom
    const gap = allowBridge ? Math.max(0, Math.round(btnRect.top - menuBottom)) : 0
    if (gap <= 0) {
      menu.style.setProperty("--bs-menu-bridge-h", "0px")
      menu.style.setProperty("--bs-menu-bridge-bottom", "0px")
    } else {
      menu.style.setProperty("--bs-menu-bridge-h", `${gap + 2}px`)
      menu.style.setProperty("--bs-menu-bridge-bottom", `-${gap + 1}px`)
    }
  }

  private renderMicroMenuContent(options: { forceRebuild?: boolean } = {}): void {
    if (!this.microMenuEl) return
    const menu = this.microMenuEl

    const activeInShadow = (this.shadowRoot?.activeElement ??
      document.activeElement) as HTMLElement | null
    const activeBtn =
      activeInShadow && menu.contains(activeInShadow)
        ? activeInShadow.closest<HTMLButtonElement>(".bs-menu-item[data-menu-item]")
        : null
    const focusedRoleBefore = activeBtn?.dataset.menuItem || null
    if (focusedRoleBefore) {
      this.lastFocusedMicroMenuRole = focusedRoleBefore
    }
    const roleToRestoreFocus =
      focusedRoleBefore ?? (this.menuOpenedByKeyboard ? this.lastFocusedMicroMenuRole : null)

    const locale = getUiLocale()
    const keys = getPlatformKeys()
    const showKbd = this.settings.shortcutsEnabled
    const compliance = this.clipController.getComplianceStatus()
    const queueCount = this.stitchController.getFrameCount()

    const subMode = this.settings.subtitleCaptureMode
    const subLabel = t("截图含字幕", "Shot subtitles", locale)
    const subBadgeText =
      subMode === "follow"
        ? t("随字幕自动", "Auto", locale)
        : subMode === "on"
          ? t("含字幕：开", "On", locale)
          : t("含字幕：关", "Off", locale)
    const subBadgeTone: "teal" | "amber" | "muted" =
      subMode === "follow" ? "teal" : subMode === "on" ? "amber" : "muted"
    const subTitle =
      subMode === "follow"
        ? t(
            "播放器开字幕就带上，关字幕就截纯净画面（点击切换）",
            "Follows player subtitle switch automatically (click to toggle)",
            locale
          )
        : subMode === "on"
          ? t(
              "当前每次截图都会带上画面里的外挂字幕（点击切换）",
              "Always include visible player subtitles in screenshots (click to toggle)",
              locale
            )
          : t(
              "当前只截纯净原画，不带外挂字幕（点击切换）",
              "Clean video frame only, without player subtitles (click to toggle)",
              locale
            )

    interface MicroMenuItemSpec {
      roleTag: string
      iconName: BiliShotIconName
      label: string
      kbd: string
      onClick: () => void
      disabled?: boolean
      title?: string
      ariaLabel?: string
      ariaDescription?: string
      subtitleState?: SubtitleCaptureMode
      requireTrusted?: boolean
      badgeText?: string
      badgeTone?: "amber" | "teal" | "muted"
      keepOpen?: boolean
      dividerAfter?: boolean
    }

    const specs: MicroMenuItemSpec[] = [
      {
        roleTag: "copy-shot",
        iconName: "clipboard",
        label: t("复制截图", "Copy screenshot", locale),
        kbd: keys.copyShot,
        onClick: () => this.captureAndCopy(),
        requireTrusted: true,
        title: t("复制当前画面截图到剪贴板", "Copy current video screenshot to clipboard", locale)
      },
      {
        roleTag: "save-png",
        iconName: "png",
        label: t("保存清晰图片（PNG）", "Save crisp image (PNG)", locale),
        kbd: this.settings.defaultFormat === "png" ? keys.saveShot : "",
        onClick: () => void this.captureAndSave("png"),
        requireTrusted: true,
        title: t("无损保存当前画面为 PNG", "Save lossless PNG frame", locale)
      },
      {
        roleTag: "save-jpg",
        iconName: "jpg",
        label: t("保存较小图片（JPG）", "Save smaller image (JPG)", locale),
        kbd: this.settings.defaultFormat === "jpeg" ? keys.saveShot : "",
        onClick: () => void this.captureAndSave("jpeg"),
        requireTrusted: true,
        title: t("保存较小体积 JPG 截图", "Save compact JPG frame", locale)
      },
      {
        roleTag: "subtitle-mode",
        iconName: "cc",
        label: subLabel,
        kbd: "",
        onClick: () => this.cycleSubtitleCaptureModeFromMenu(),
        badgeText: subBadgeText,
        badgeTone: subBadgeTone,
        title: subTitle,
        ariaLabel: locale === "zh" ? `${subLabel}：${subBadgeText}` : `${subLabel}: ${subBadgeText}`,
        ariaDescription: subTitle,
        subtitleState: subMode,
        keepOpen: true,
        dividerAfter: true
      },
      {
        roleTag: "stitch",
        iconName: "filmstrip",
        label:
          queueCount > 0
            ? t(`继续拼台词长图（${queueCount} 张）`, `Resume subtitle stitch (${queueCount})`, locale)
            : t("开始拼台词长图", "Start subtitle stitch", locale),
        kbd: queueCount > 0 ? "" : keys.addStitch,
        onClick: () => this.stitchController.openOrStart(),
        requireTrusted: true,
        title:
          queueCount > 0
            ? t("展开已有长图，不增加截图", "Expand existing stitch without adding a frame", locale)
            : t("截下当前画面作为封面", "Capture current frame as cover", locale)
      },
      {
        roleTag: "clip",
        iconName: compliance.allowed ? "scissors" : "lock",
        label: t("保存视频片段", "Save video clip", locale),
        kbd: compliance.allowed ? keys.openClip : "",
        onClick: () => this.clipController.toggle(),
        disabled: !compliance.allowed,
        requireTrusted: true,
        badgeText: compliance.allowed ? undefined : t("仅限公开投稿", "Public only", locale),
        title: compliance.allowed
          ? t("保存一段公开视频片段（最长 5 分钟）", "Save a short public video clip (up to 5 min)", locale)
          : formatComplianceReason(compliance.reasonCode, locale),
        dividerAfter: true
      },
      {
        roleTag: "preferences",
        iconName: "sliders",
        label: t("偏好设置...", "Preferences...", locale),
        kbd: "",
        onClick: () => this.openInlineSettingsModal({ returnFocusEl: this.chevronBtnEl })
      }
    ]

    const syncButtonToSpec = (btn: HTMLButtonElement, spec: MicroMenuItemSpec): void => {
      this.microMenuItemActions.set(spec.roleTag, {
        onClick: spec.onClick,
        requireTrusted: spec.requireTrusted,
        keepOpen: spec.keepOpen
      })

      const isDisabled = Boolean(spec.disabled)
      const wantClass = `bs-menu-item${isDisabled ? " is-disabled" : ""}`
      if (btn.className !== wantClass) btn.className = wantClass
      if (btn.disabled !== isDisabled) btn.disabled = isDisabled
      btn.setAttribute("aria-disabled", isDisabled ? "true" : "false")
      btn.dataset.menuItem = spec.roleTag

      if (spec.subtitleState) {
        btn.dataset.subtitleState = spec.subtitleState
      } else {
        delete btn.dataset.subtitleState
      }

      if (spec.title) {
        if (btn.title !== spec.title) btn.title = spec.title
      } else {
        btn.removeAttribute("title")
      }

      if (spec.ariaLabel) {
        btn.setAttribute("aria-label", spec.ariaLabel)
      } else {
        btn.removeAttribute("aria-label")
      }

      if (spec.ariaDescription) {
        btn.setAttribute("aria-description", spec.ariaDescription)
      } else {
        btn.removeAttribute("aria-description")
      }

      let left = btn.querySelector<HTMLSpanElement>(":scope > span.bs-menu-left")
      if (!left) {
        left = document.createElement("span")
        left.className = "bs-menu-left"
        btn.prepend(left)
      }
      const existingIconSlot = left.querySelector<HTMLSpanElement>(":scope > span.bs-icon-slot")
      if (
        btn.dataset.iconName !== spec.iconName ||
        !existingIconSlot ||
        !existingIconSlot.querySelector("svg")
      ) {
        const nextIcon = createIconElement(spec.iconName, 16)
        if (existingIconSlot) {
          existingIconSlot.replaceWith(nextIcon)
        } else {
          left.prepend(nextIcon)
        }
        btn.dataset.iconName = spec.iconName
      }
      let labelSpan = left.querySelector<HTMLSpanElement>(
        ':scope > span[data-role="menu-item-label"]'
      )
      if (!labelSpan) {
        labelSpan = document.createElement("span")
        labelSpan.dataset.role = "menu-item-label"
        left.appendChild(labelSpan)
      }
      if (labelSpan.textContent !== spec.label) {
        labelSpan.textContent = spec.label
      }

      const wantRightClass = spec.badgeText
        ? spec.badgeTone === "teal"
          ? "bs-menu-pill-teal"
          : spec.badgeTone === "muted"
            ? "bs-menu-pill-muted"
            : "bs-menu-pill-amber"
        : showKbd && spec.kbd
          ? "bs-menu-kbd"
          : ""
      const wantRightText = spec.badgeText ? spec.badgeText : showKbd && spec.kbd ? spec.kbd : ""

      const existingTrailing = Array.from(btn.children).find((el) => el !== left) as
        | HTMLSpanElement
        | undefined
      if (wantRightClass && wantRightText) {
        if (existingTrailing) {
          if (existingTrailing.className !== wantRightClass) {
            existingTrailing.className = wantRightClass
          }
          if (existingTrailing.textContent !== wantRightText) {
            existingTrailing.textContent = wantRightText
          }
        } else {
          const right = document.createElement("span")
          right.className = wantRightClass
          right.textContent = wantRightText
          btn.appendChild(right)
        }
      } else if (existingTrailing) {
        existingTrailing.remove()
      }
    }

    const existingBtns = Array.from(
      menu.querySelectorAll<HTMLButtonElement>(":scope > button.bs-menu-item[data-menu-item]")
    )
    const canPatchInPlace =
      !options.forceRebuild &&
      existingBtns.length === specs.length &&
      existingBtns.every((b, idx) => b.dataset.menuItem === specs[idx].roleTag)

    if (canPatchInPlace) {
      // P2-1: Update labels, badges, and ARIA attributes IN PLACE without detaching button nodes or losing keyboard focus!
      for (let i = 0; i < specs.length; i++) {
        syncButtonToSpec(existingBtns[i], specs[i])
      }
    } else {
      menu.replaceChildren()
      for (const spec of specs) {
        const btn = document.createElement("button")
        btn.type = "button"
        btn.setAttribute("role", "menuitem")
        syncButtonToSpec(btn, spec)
        btn.addEventListener("click", (e) => {
          const action = this.microMenuItemActions.get(spec.roleTag)
          if (!action) return
          if (action.requireTrusted && !e.isTrusted) return
          e.preventDefault()
          e.stopPropagation()
          const viaMouse = e.detail > 0
          if (action.keepOpen) {
            this.cancelMenuClose()
            this.menuPinnedOpen = true
            if (!viaMouse) {
              this.menuOpenedByKeyboard = true
              this.lastFocusedMicroMenuRole = spec.roleTag
            }
            action.onClick()
            if (!viaMouse && this.microMenuEl?.isConnected) {
              const targetBtn = this.microMenuEl.querySelector<HTMLButtonElement>(
                `button.bs-menu-item[data-menu-item="${spec.roleTag}"]:not(:disabled)`
              )
              if (
                targetBtn &&
                (this.shadowRoot?.activeElement ?? document.activeElement) !== targetBtn
              ) {
                targetBtn.focus({ preventScroll: true })
              }
            }
            return
          }
          const restoreToTrigger = !viaMouse && this.menuOpenedByKeyboard
          this.closeMicroMenu(restoreToTrigger)
          action.onClick()
          if (viaMouse) {
            this.returnFocusAfterMouseAction()
          }
        })
        menu.appendChild(btn)
        if (spec.dividerAfter) {
          const div = document.createElement("div")
          div.className = "bs-menu-divider"
          menu.appendChild(div)
        }
      }
    }

    // P2-1 Fallback Guarantee: Even if a forced rebuild or storage.onChanged callback ran, restore focus reliably!
    if (roleToRestoreFocus && menu.isConnected) {
      const targetToFocus =
        menu.querySelector<HTMLButtonElement>(
          `button.bs-menu-item[data-menu-item="${roleToRestoreFocus}"]:not(:disabled)`
        ) ?? menu.querySelector<HTMLButtonElement>("button.bs-menu-item:not(:disabled)")
      if (
        targetToFocus &&
        (this.shadowRoot?.activeElement ?? document.activeElement) !== targetToFocus
      ) {
        targetToFocus.focus({ preventScroll: true })
      }
    }
  }

  private cycleSubtitleCaptureModeFromMenu(): void {
    const cur = this.settings.subtitleCaptureMode
    const nextMode: SubtitleCaptureMode =
      cur === "follow" ? "on" : cur === "on" ? "off" : "follow"
    const nextInclude = nextMode !== "off"
    const prevSettings = this.settings
    this.settings = {
      ...this.settings,
      subtitleCaptureMode: nextMode,
      includeExternalSubtitle: nextInclude
    }
    if (this.microMenuEl?.isConnected) {
      this.renderMicroMenuContent()
      if (this.activeAnchorBtn) {
        this.positionMicroMenu(this.activeAnchorBtn)
      }
    }
    if (this.settingsModalEl?.isConnected) {
      this.settingsModalSyncFn?.(this.settings)
    }

    void saveSettingsStrict({
      subtitleCaptureMode: nextMode,
      includeExternalSubtitle: nextInclude
    })
      .then((saved) => {
        if (this.destroyed) return
        this.settings = saved
        if (this.microMenuEl?.isConnected) {
          this.renderMicroMenuContent()
          if (this.activeAnchorBtn) {
            this.positionMicroMenu(this.activeAnchorBtn)
          }
        }
        if (this.settingsModalEl?.isConnected) {
          this.settingsModalSyncFn?.(saved)
        }
      })
      .catch(() => {
        if (this.destroyed) return
        this.settings = prevSettings
        if (this.microMenuEl?.isConnected) {
          this.renderMicroMenuContent()
          if (this.activeAnchorBtn) {
            this.positionMicroMenu(this.activeAnchorBtn)
          }
        }
        if (this.settingsModalEl?.isConnected) {
          this.settingsModalSyncFn?.(prevSettings)
        }
        this.showToast(
          t("设置未能保存，请重试", "Could not save setting. Please try again.", getUiLocale()),
          "error"
        )
      })
  }

  private closeMicroMenu(restoreFocus = false): void {
    this.cancelMenuOpen()
    this.cancelMenuClose()
    this.menuPinnedOpen = false
    this.menuOpenedByKeyboard = false
    this.lastFocusedMicroMenuRole = null
    this.microMenuItemActions.clear()
    this.chevronBtnEl?.setAttribute("aria-expanded", "false")
    if (this.microMenuEl) {
      this.microMenuEl.remove()
      this.microMenuEl = null
    }
    this.activeAnchorBtn = null
    this.scheduleOnboardingTipPosition()
    if (restoreFocus) {
      this.chevronBtnEl?.focus({ preventScroll: true })
    }
  }

  private openInlineSettingsModal(options?: {
    preserveFocus?: boolean
    restoreScrollTop?: number
    returnFocusEl?: HTMLElement | null
  }): void {
    const root = this.ensureOverlayRoot()
    if (this.settingsModalEl) {
      this.settingsModalEl.remove()
    }
    this.settingsModalSyncFn = null
    const locale = getUiLocale()
    const keys = getPlatformKeys()
    const activeEl = document.activeElement as HTMLElement | null
    const isUsableActive = Boolean(
      activeEl &&
        activeEl !== document.body &&
        activeEl !== document.documentElement &&
        activeEl !== this.overlayHost &&
        activeEl.isConnected
    )
    const resolvedReturnEl =
      options?.returnFocusEl !== undefined
        ? options.returnFocusEl ?? this.chevronBtnEl
        : options?.preserveFocus && this.settingsModalReturnEl
          ? this.settingsModalReturnEl
          : isUsableActive
            ? activeEl
            : this.chevronBtnEl
    this.settingsModalReturnEl = resolvedReturnEl

    const backdrop = document.createElement("div")
    backdrop.className = "bs-modal-backdrop"

    const closeModal = () => {
      backdrop.remove()
      this.settingsModalEl = null
      this.settingsModalSyncFn = null
      this.syncHostHeaderSafeOffset()
      this.positionOnboardingTip()
      const target =
        this.settingsModalReturnEl && this.settingsModalReturnEl.isConnected
          ? this.settingsModalReturnEl
          : this.chevronBtnEl
      this.settingsModalReturnEl = null
      if (target && target.isConnected) {
        target.focus({ preventScroll: true })
      }
    }

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeModal()
    })
    backdrop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        closeModal()
        return
      }
      e.stopPropagation()
    })

    const modal = document.createElement("div")
    modal.className = "bs-settings-modal"
    modal.setAttribute("role", "dialog")
    modal.setAttribute("aria-modal", "true")
    modal.setAttribute("aria-label", t("BiliShot 偏好设置", "BiliShot Preferences", locale))

    const header = document.createElement("header")
    header.className = "bs-modal-header"
    const title = document.createElement("div")
    title.className = "bs-modal-title"
    title.append(
      createIconElement("sliders", 16),
      document.createTextNode(t("偏好设置（仅保存在本机）", "Preferences (saved on this device)", locale))
    )
    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-btn-icon"
    closeBtn.setAttribute("aria-label", t("关闭", "Close", locale))
    closeBtn.appendChild(createIconElement("close", 15))
    closeBtn.addEventListener("click", closeModal)
    header.append(title, closeBtn)

    const body = document.createElement("div")
    body.className = "bs-settings-body"

    const persist = (patch: Partial<BiliShotSettings>, onSettled?: () => void) => {
      void saveSettingsStrict(patch)
        .then((next) => {
          this.settings = next
          this.syncCameraButtonLabels()
          this.syncOverlayTheme()
          onSettled?.()
        })
        .catch(() => {
          this.showToast(
            t("设置未能保存，请重试", "Could not save setting. Please try again.", getUiLocale()),
            "error"
          )
          onSettled?.()
        })
    }

    const addSegmentedField = <T extends string>(
      labelText: string,
      options: ReadonlyArray<readonly [T, string]>,
      currentValue: T,
      onChange: (val: T) => void,
      settingGroup?: string
    ) => {
      const wrap = document.createElement("div")
      wrap.className = "bs-field"
      const lbl = document.createElement("span")
      lbl.className = "bs-field-label"
      lbl.textContent = labelText
      const well = document.createElement("div")
      well.className = "bs-seg-well full"
      well.setAttribute("role", "radiogroup")
      well.setAttribute("aria-label", labelText)
      if (settingGroup) {
        well.dataset.settingGroup = settingGroup
      }
      const btns: HTMLButtonElement[] = []
      const syncActive = (val: T) => {
        for (const b of btns) {
          const isAct = b.dataset.val === val
          b.classList.toggle("active", isAct)
          b.setAttribute("aria-checked", String(isAct))
        }
      }
      for (const [val, txt] of options) {
        const b = document.createElement("button")
        b.type = "button"
        b.className = `bs-seg-btn${val === currentValue ? " active" : ""}`
        b.dataset.val = val
        b.setAttribute("role", "radio")
        b.setAttribute("aria-checked", String(val === currentValue))
        b.textContent = txt
        b.addEventListener("click", () => {
          syncActive(val)
          onChange(val)
        })
        btns.push(b)
        well.appendChild(b)
      }
      wrap.append(lbl, well)
      body.appendChild(wrap)
      return { wrap, syncActive }
    }

    const addSelectField = (
      labelText: string,
      options: ReadonlyArray<readonly [string, string]>,
      currentValue: string,
      onChange: (val: string) => void
    ) => {
      const lbl = document.createElement("label")
      lbl.className = "bs-field"
      const span = document.createElement("span")
      span.className = "bs-field-label"
      span.textContent = labelText
      const sel = document.createElement("select")
      sel.className = "bs-select"
      for (const [val, txt] of options) {
        const opt = document.createElement("option")
        opt.value = val
        opt.textContent = txt
        opt.selected = val === currentValue
        sel.appendChild(opt)
      }
      sel.addEventListener("change", () => onChange(sel.value))
      lbl.append(span, sel)
      body.appendChild(lbl)
      return { lbl, sel }
    }

    const addSwitch = (
      titleText: string,
      subText: string,
      checked: boolean,
      onChange: (val: boolean) => void
    ) => {
      const row = document.createElement("label")
      row.className = "bs-switch-row"
      const txtWrap = document.createElement("span")
      txtWrap.className = "bs-switch-label"
      const strong = document.createElement("strong")
      strong.textContent = titleText
      const small = document.createElement("small")
      small.textContent = subText
      txtWrap.append(strong, small)
      const sw = document.createElement("span")
      sw.className = "bs-switch"
      const input = document.createElement("input")
      input.type = "checkbox"
      input.checked = checked
      input.addEventListener("change", () => onChange(input.checked))
      const track = document.createElement("span")
      track.className = "bs-switch-track"
      sw.append(input, track)
      row.append(txtWrap, sw)
      body.appendChild(row)
      return input
    }

    // 1) Appearance Theme 3-way segmented control
    const themeField = addSegmentedField<ThemeMode>(
      t("外观主题", "Appearance", locale),
      [
        ["system", t("跟随系统", "System", locale)],
        ["light", t("浅色模式", "Light", locale)],
        ["dark", t("深色暗房", "Dark", locale)]
      ],
      this.settings.themeMode,
      (v) => {
        this.settings = { ...this.settings, themeMode: v }
        this.syncOverlayTheme()
        persist({ themeMode: v })
      },
      "themeMode"
    )

    // 1.5) UI Language 3-way segmented control
    const langField = addSegmentedField<LanguageMode>(
      t("界面语言", "Language", locale),
      [
        ["system", t("跟随浏览器", "Auto", locale)],
        ["zh", "简体中文"],
        ["en", "English"]
      ],
      this.settings.languageMode,
      (v) => {
        this.settings = { ...this.settings, languageMode: v }
        setLanguageMode(v)
        this.refreshAllUiLocale()
        persist({ languageMode: v })
      },
      "languageMode"
    )

    // 2) Default Camera Action 2-way segmented control
    const actionField = addSegmentedField<DefaultAction>(
      t("点相机图标时的默认动作", "Camera click action", locale),
      [
        ["save", t("保存截图到本地", "Save to disk", locale)],
        ["copy", t("复制到剪贴板", "Copy to clipboard", locale)]
      ],
      this.settings.defaultAction,
      (v) => persist({ defaultAction: v }),
      "defaultAction"
    )

    const qField = document.createElement("label")
    qField.className = "bs-field"
    qField.hidden = this.settings.defaultFormat !== "jpeg"

    const filenameSample = document.createElement("div")
    filenameSample.className = "bs-filename-sample"
    const updateSample = (tpl: FilenameTemplate, fmt: ImageFormat) => {
      const sample = buildScreenshotFilename({
        template: tpl,
        title: locale === "zh" ? "黄昏海湾暗房手记" : "Cinema_Filmroom",
        bvid: "BV1xx411c7mD",
        currentTimeSec: 92,
        format: fmt
      })
      filenameSample.textContent = t(`示例：${sample}`, `Example: ${sample}`, locale)
    }

    const formatField = addSelectField(
      t("默认保存格式", "Default file format", locale),
      [
        ["png", t("清晰图片 (PNG 无损)", "Crisp image (Lossless PNG)", locale)],
        ["jpeg", t("较小图片 (JPG) · 适合分享", "Smaller image (JPG) · Share-friendly", locale)]
      ],
      this.settings.defaultFormat,
      (v) => {
        const fmt = v as ImageFormat
        qField.hidden = fmt !== "jpeg"
        updateSample(this.settings.filenameTemplate, fmt)
        persist({ defaultFormat: fmt })
      }
    )

    const qLabel = document.createElement("span")
    qLabel.className = "bs-field-label"
    const qTitle = document.createElement("span")
    qTitle.textContent = t("JPG 画质", "JPG quality", locale)
    const qStrong = document.createElement("strong")
    qStrong.textContent = `${this.settings.jpegQuality}%`
    qLabel.append(qTitle, qStrong)
    const qInput = document.createElement("input")
    qInput.type = "range"
    qInput.min = "70"
    qInput.max = "98"
    qInput.step = "1"
    qInput.value = String(this.settings.jpegQuality)
    qInput.addEventListener("input", () => {
      qStrong.textContent = `${qInput.value}%`
    })
    qInput.addEventListener("change", () => {
      persist({ jpegQuality: Number(qInput.value) })
    })
    const qHint = document.createElement("span")
    qHint.className = "bs-sub-note"
    qHint.textContent = t(
      "注：复制到剪贴板统一使用无损 PNG，确保微信/飞书直粘",
      "Copied images always use lossless PNG for direct pasting.",
      locale
    )
    qField.append(qLabel, qInput, qHint)
    body.appendChild(qField)

    const tplField = addSelectField(
      t("文件名包含", "Filename includes", locale),
      [
        ["{title}_{time}", t("标题和播放时间（推荐）", "Video title & time (Recommended)", locale)],
        ["{bvid}_{time}", t("视频编号和播放时间", "Video ID & time", locale)],
        ["bilibili_{timestamp}", t("截图日期时间", "Capture date & time", locale)]
      ],
      this.settings.filenameTemplate,
      (v) => {
        const tpl = v as FilenameTemplate
        updateSample(tpl, this.settings.defaultFormat)
        persist({ filenameTemplate: tpl })
      }
    )
    updateSample(this.settings.filenameTemplate, this.settings.defaultFormat)
    tplField.lbl.appendChild(filenameSample)

    const kbdBox = document.createElement("div")
    kbdBox.className = "bs-shortcut-box"
    kbdBox.style.opacity = this.settings.shortcutsEnabled ? "1" : "0.45"

    const shortcutsInput = addSwitch(
      t("启用快捷键", "Enable shortcuts", locale),
      t("在评论框或弹幕输入框打字时自动暂停", "Paused automatically while typing", locale),
      this.settings.shortcutsEnabled,
      (v) => {
        kbdBox.style.opacity = v ? "1" : "0.45"
        persist({ shortcutsEnabled: v })
      }
    )

    for (const [k, desc] of [
      [keys.saveShot, t("保存截图", "Save shot", locale)],
      [keys.copyShot, t("复制截图", "Copy shot", locale)],
      [keys.addStitch, t("加入长图", "Add stitch", locale)],
      [keys.openClip, t("保存片段", "Save clip", locale)]
    ] as const) {
      const chip = document.createElement("span")
      chip.className = "bs-shortcut-chip"
      const kbd = document.createElement("kbd")
      kbd.textContent = k
      const sp = document.createElement("span")
      sp.textContent = desc
      chip.append(kbd, sp)
      kbdBox.appendChild(chip)
    }
    body.appendChild(kbdBox)

    const subStyleSelRef: { sel?: HTMLSelectElement; note?: HTMLDivElement } = {}
    const subModeField = addSegmentedField<SubtitleCaptureMode>(
      t("截图带播放器字幕", "Player subtitles in shots", locale),
      [
        ["follow", t("随字幕自动", "Auto", locale)],
        ["on", t("始终带上", "Always on", locale)],
        ["off", t("不带字幕", "Off", locale)]
      ],
      this.settings.subtitleCaptureMode,
      (v) => {
        const includeSub = v !== "off"
        this.settings = {
          ...this.settings,
          subtitleCaptureMode: v,
          includeExternalSubtitle: includeSub
        }
        if (subStyleSelRef.sel) subStyleSelRef.sel.disabled = !includeSub
        if (subStyleSelRef.note) subStyleSelRef.note.hidden = includeSub
        if (this.microMenuEl?.isConnected) {
          this.renderMicroMenuContent()
        }
        persist({ subtitleCaptureMode: v, includeExternalSubtitle: includeSub })
      },
      "subtitleCaptureMode"
    )
    const subModeHint = document.createElement("span")
    subModeHint.className = "bs-sub-note"
    subModeHint.textContent = t(
      "随字幕自动：播放器开 CC / AI 字幕就带上，关字幕就截纯净画面（不含弹幕）",
      "Auto: includes visible Bilibili CC / AI subtitles when on; clean frame when off",
      locale
    )
    subModeField.wrap.appendChild(subModeHint)

    const subStyleField = addSelectField(
      t("字幕外观样式", "Subtitle style", locale),
      [
        ["outline", t("电影白字描边（推荐）", "Cinema white outline (Recommended)", locale)],
        ["capsule", t("暗房深色底", "Dark pill background", locale)]
      ],
      this.settings.subtitleRenderStyle,
      (v) => persist({ subtitleRenderStyle: v as SubtitleRenderStyle })
    )
    const subStyleActive = this.settings.subtitleCaptureMode !== "off"
    subStyleField.sel.disabled = !subStyleActive
    const subDisabledNote = document.createElement("div")
    subDisabledNote.className = "bs-sub-note"
    subDisabledNote.textContent = t(
      "当前设为「不带字幕」；切到「随字幕自动」或「始终带上」后可调整字幕外观",
      "Switch to \"Auto\" or \"Always on\" first to change subtitle style",
      locale
    )
    subDisabledNote.hidden = subStyleActive
    subStyleField.lbl.appendChild(subDisabledNote)
    subStyleSelRef.sel = subStyleField.sel
    subStyleSelRef.note = subDisabledNote

    this.settingsModalSyncFn = (live) => {
      themeField.syncActive(live.themeMode)
      langField.syncActive(live.languageMode)
      actionField.syncActive(live.defaultAction)
      formatField.sel.value = live.defaultFormat
      qField.hidden = live.defaultFormat !== "jpeg"
      qInput.value = String(live.jpegQuality)
      qStrong.textContent = `${live.jpegQuality}%`
      tplField.sel.value = live.filenameTemplate
      updateSample(live.filenameTemplate, live.defaultFormat)
      shortcutsInput.checked = live.shortcutsEnabled
      kbdBox.style.opacity = live.shortcutsEnabled ? "1" : "0.45"
      subModeField.syncActive(live.subtitleCaptureMode)
      const enabled = live.subtitleCaptureMode !== "off"
      subStyleField.sel.value = live.subtitleRenderStyle
      subStyleField.sel.disabled = !enabled
      subDisabledNote.hidden = enabled
    }

    const footerPill = document.createElement("div")
    footerPill.className = "bs-settings-footer-pill"
    const fDot = document.createElement("span")
    fDot.className = "bs-dot teal"
    const fTxt = document.createElement("span")
    fTxt.textContent = t("设置实时生效，仅存于本机浏览器", "Changes save instantly on this device only", locale)
    footerPill.append(fDot, fTxt)
    body.appendChild(footerPill)

    modal.append(header, body)
    backdrop.appendChild(modal)
    root.appendChild(backdrop)
    this.settingsModalEl = backdrop
    this.syncHostHeaderSafeOffset()
    this.positionOnboardingTip()
    if (typeof options?.restoreScrollTop === "number" && options.restoreScrollTop > 0) {
      body.scrollTop = options.restoreScrollTop
    }
    if (options?.preserveFocus) {
      const langActiveBtn = modal.querySelector<HTMLButtonElement>(
        `[data-setting-group="languageMode"] button[role="radio"][data-val="${this.settings.languageMode}"].active`
      )
      ;(langActiveBtn ?? closeBtn).focus({ preventScroll: true })
    } else {
      closeBtn.focus()
    }
  }

  private triggerDefaultAction(): void {
    if (this.settings.defaultAction === "copy") {
      this.captureAndCopy()
    } else {
      void this.captureAndSave(this.settings.defaultFormat)
    }
  }

  private async captureAndSave(format: ImageFormat): Promise<void> {
    const locale = getUiLocale()
    const video = this.findVideo()
    if (!video) {
      this.showToast(t("等画面出现后，再截图", "Wait for the video frame to appear, then capture.", locale), "error")
      return
    }
    try {
      const subtitleRoot = resolvePlayerSubtitleRoot(video)
      const subOpts = resolveShotSubtitleCaptureOptions(this.settings, subtitleRoot, video)
      const snap = captureVideoFrameSnapshot(
        video,
        format,
        this.settings.jpegQuality,
        {
          overlaySubtitle: subOpts.overlaySubtitle,
          respectPlayerSubtitleSwitch: subOpts.respectPlayerSwitch,
          subtitleStyle: this.settings.subtitleRenderStyle,
          subtitleRoot
        }
      )
      const blob = await snap.blobPromise
      const meta = getVideoMetadata()
      const filename = buildScreenshotFilename({
        template: this.settings.filenameTemplate,
        title: meta.title,
        bvid: meta.bvid,
        currentTimeSec: snap.currentTimeSec,
        format
      })
      downloadBlob(blob, filename)
      this.showToast(
        t(`截图已交给浏览器保存：${filename}`, `Sent screenshot to browser downloads: ${filename}`, locale),
        "success",
        {
          detail: `${snap.width}×${snap.height} · ${format.toUpperCase()}`
        }
      )
    } catch (err) {
      const friendly = toFriendlyImageError(err, "capture", locale)
      this.showToast(friendly.summary, "error", { detail: friendly.detail })
    }
  }

  private captureAndCopy(): void {
    const locale = getUiLocale()
    const keys = getPlatformKeys()
    const video = this.findVideo()
    if (!video) {
      this.showToast(t("等画面出现后，再截图", "Wait for the video frame to appear, then capture.", locale), "error")
      return
    }
    try {
      const subtitleRoot = resolvePlayerSubtitleRoot(video)
      const subOpts = resolveShotSubtitleCaptureOptions(this.settings, subtitleRoot, video)
      const snap = captureVideoFrameSnapshot(video, "png", 92, {
        overlaySubtitle: subOpts.overlaySubtitle,
        respectPlayerSubtitleSwitch: subOpts.respectPlayerSwitch,
        subtitleStyle: this.settings.subtitleRenderStyle,
        subtitleRoot
      })
      const meta = getVideoMetadata()
      const pngBlobPromise = snap.blobPromise

      const saveCapturedFrame = () => {
        void pngBlobPromise
          .then((blob) => {
            const filename = buildScreenshotFilename({
              template: this.settings.filenameTemplate,
              title: meta.title,
              bvid: meta.bvid,
              currentTimeSec: snap.currentTimeSec,
              format: "png"
            })
            downloadBlob(blob, filename)
            this.showToast(
              t(`截图已交给浏览器保存：${filename}`, `Sent screenshot to browser downloads: ${filename}`, locale),
              "success"
            )
          })
          .catch((e) => {
            const f = toFriendlyImageError(e, "capture", locale)
            this.showToast(f.summary, "error", { detail: f.detail })
          })
      }

      const tryCopyCapturedFrame = () => {
        void copyPngPromiseToClipboard(pngBlobPromise)
          .then(() => {
            this.showToast(
              t(`已复制截图，按 ${keys.paste} 粘贴`, `Screenshot copied. Press ${keys.paste} to paste`, locale),
              "success"
            )
          })
          .catch((err) => {
            const friendly = toFriendlyImageError(err, "copy", locale)
            // Persistent actionable failure toast reusing the EXACT already-captured frame!
            this.showToast(friendly.summary, "error", {
              persistent: true,
              detail: friendly.detail,
              actions: [
                {
                  label: t("重试", "Retry", locale),
                  onClick: () => tryCopyCapturedFrame()
                },
                {
                  label: t("另存图片", "Save image", locale),
                  primary: true,
                  onClick: () => saveCapturedFrame()
                }
              ]
            })
          })
      }

      tryCopyCapturedFrame()
    } catch (err) {
      const friendly = toFriendlyImageError(err, "capture", locale)
      this.showToast(friendly.summary, "error", { detail: friendly.detail })
    }
  }

  private handleFullscreenChange(): void {
    if (this.destroyed) return
    this.closeMicroMenu(false)
    if (this.overlayHost) {
      this.ensureOverlayRoot()
    }
    this.syncHostHeaderSafeOffset()
    this.syncSplitButtonAlignment()
    if (
      !this.isNativeVideoFullscreen() &&
      !this.settings.onboardingTipSeen &&
      !this.onboardTipEl &&
      this.onboardShowTimer === null &&
      this.onboardInitialDelayDone &&
      this.splitWrapEl &&
      this.splitWrapEl.isConnected
    ) {
      this.maybeShowOnboardingTip(this.splitWrapEl)
    } else {
      this.scheduleOnboardingTipPosition()
    }
    // Flush any queued toasts once exiting native <video> fullscreen
    if (!this.isNativeVideoFullscreen() && this.pendingNativeFsToasts.length > 0) {
      const queued = [...this.pendingNativeFsToasts]
      this.pendingNativeFsToasts = []
      for (const item of queued) {
        this.showToast(item.message, item.variant, item.options)
      }
    }
  }

  private handleDocumentClick(e: MouseEvent): void {
    if (!this.microMenuEl) return
    const path = e.composedPath()
    if (
      path.includes(this.microMenuEl) ||
      (this.activeAnchorBtn && path.includes(this.activeAnchorBtn))
    ) {
      return
    }
    this.closeMicroMenu(false)
  }

  private hasPlayerShortcutContext(e: KeyboardEvent): boolean {
    const active = document.activeElement
    if (!active || active === document.body || active === document.documentElement) {
      return true
    }
    const container = this.findPlayerContainer()
    if (container && container.contains(active)) return true
    if (this.overlayHost && (active === this.overlayHost || e.composedPath().includes(this.overlayHost))) {
      return true
    }
    return false
  }

  private handleWindowKeydown(e: KeyboardEvent): void {
    if (!e.isTrusted || e.isComposing || e.repeat) return
    if (isEditableEvent(e)) return
    if (this.stitchController.isModalOpen() || this.settingsModalEl) return
    if (!this.findVideo()) return
    if (!this.settings.shortcutsEnabled) return
    if (!this.hasPlayerShortcutContext(e)) return

    if (
      this.clipController.isOpen() &&
      !this.clipController.isBusy() &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey
    ) {
      if (e.key === "[") {
        e.preventDefault()
        e.stopPropagation()
        this.clipController.setStartToCurrent()
        return
      }
      if (e.key === "]") {
        e.preventDefault()
        e.stopPropagation()
        this.clipController.setEndToCurrent()
        return
      }
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyS") {
      e.preventDefault()
      e.stopPropagation()
      void this.captureAndSave(this.settings.defaultFormat)
      return
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyC") {
      e.preventDefault()
      e.stopPropagation()
      this.captureAndCopy()
      return
    }

    if (e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyS") {
      e.preventDefault()
      e.stopPropagation()
      void this.stitchController.addCurrentFrame()
      return
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyX") {
      e.preventDefault()
      e.stopPropagation()
      this.clipController.toggle()
    }
  }

  private handlePageHide(): void {
    if (this.destroyed) return
    this.closeMicroMenu(false)
    this.stitchController.onPageHide()
    this.clipController.onPageHide()
  }

  public destroy(): void {
    this.destroyed = true
    if (this.domObserverRafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.domObserverRafId)
      this.domObserverRafId = null
    }
    window.removeEventListener("popstate", this.onRouteEventBound)
    window.removeEventListener("hashchange", this.onRouteEventBound)
    window.removeEventListener("pagehide", this.onPageHideBound, true)
    ;(window as Window & { navigation?: EventTarget }).navigation?.removeEventListener?.(
      "currententrychange",
      this.onRouteEventBound
    )
    document.removeEventListener("fullscreenchange", this.onFullscreenChangeBound)
    document.removeEventListener("webkitfullscreenchange", this.onFullscreenChangeBound)
    document.removeEventListener("click", this.onDocumentClickBound)
    window.removeEventListener("keydown", this.onWindowKeydownBound, true)

    if (this.boundVideoEl) {
      this.boundVideoEl.removeEventListener("encrypted", this.onVideoEncryptedBound)
      this.boundVideoEl.removeEventListener("emptied", this.onVideoSourceResetBound)
      this.boundVideoEl = null
    }

    this.observer?.disconnect()
    this.observer = null
    this.observedRootEl = null
    this.themeAttrObserver?.disconnect()
    this.themeAttrObserver = null
    this.unwatchSystemTheme?.()
    this.unwatchSystemTheme = null
    this.unsubscribeSettings?.()
    if (this.routePollTimer !== null) {
      window.clearInterval(this.routePollTimer)
      this.routePollTimer = null
    }
    this.closeMicroMenu(false)
    this.teardownOnboardingTipUi()
    this.updateHostHeaderLayoutListeners(false)
    this.settingsModalEl?.remove()
    this.settingsModalEl = null
    this.settingsModalReturnEl = null
    this.settingsModalSyncFn = null
    this.stitchController.destroy()
    this.clipController.destroy()
    this.overlayHost?.remove()
  }
}
