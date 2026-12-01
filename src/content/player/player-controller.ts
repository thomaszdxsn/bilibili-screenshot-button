import {
  CONTENT_SOURCE,
  validateBridgeMessage
} from "../../core/clipper/bridge-protocol"
import type { CapturedPlayInfo } from "../../core/clipper/types"
import {
  buildScreenshotFilename,
  canvasToBlob,
  copyPngPromiseToClipboard,
  downloadBlob,
  isEditableEvent
} from "../../core/exporter"
import {
  captureVideoFrame,
  extractBvidFromUrl,
  getVideoKeyFromUrl,
  getVideoMetadata
} from "../../core/frame-capturer"
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  subscribeSettings,
  type BiliShotSettings,
  type DefaultAction,
  type FilenameTemplate,
  type ImageFormat
} from "../../shared/settings"
import { ClipBarController } from "../../ui/clip-bar/clip-controller"
import { StitchWorkbenchController } from "../../ui/stitch-drawer/stitch-controller"
import { OVERLAY_SHADOW_CSS } from "./overlay-styles"

const CONTROL_BTN_ATTR = "data-bilishot-btn"
const OVERLAY_HOST_ID = "bilishot-overlay-host"

const CAMERA_SVG = `
<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path>
  <circle cx="12" cy="13" r="4"></circle>
</svg>
`

export class BiliShotPlayerController {
  private settings: BiliShotSettings = { ...DEFAULT_SETTINGS }
  private playInfo: CapturedPlayInfo | null = null
  private currentVideoKey = ""
  private drmDetectedOnCurrentMedia = false
  private boundVideoEl: HTMLVideoElement | null = null

  private overlayHost: HTMLDivElement | null = null
  private shadowRoot: ShadowRoot | null = null
  private toastStack: HTMLDivElement | null = null
  private microMenuEl: HTMLDivElement | null = null
  private settingsModalEl: HTMLDivElement | null = null

  private hoverOpenTimer: number | null = null
  private hoverCloseTimer: number | null = null
  private activeAnchorBtn: HTMLElement | null = null

  private observer: MutationObserver | null = null
  private unsubscribeSettings: (() => void) | null = null
  private routePollTimer: number | null = null

  // Bound event listeners for clean teardown in `destroy()`
  private readonly onWindowMessageBound = (e: MessageEvent) => this.handleWindowMessage(e)
  private readonly onFullscreenChangeBound = () => this.handleFullscreenChange()
  private readonly onDocumentClickBound = (e: MouseEvent) => this.handleDocumentClick(e)
  private readonly onWindowKeydownBound = (e: KeyboardEvent) => this.handleWindowKeydown(e)
  private readonly onVideoEncryptedBound = () => this.handleVideoEncrypted()
  private readonly onVideoSourceResetBound = () => this.handleVideoSourceReset()

  private readonly stitchController: StitchWorkbenchController
  private readonly clipController: ClipBarController

  constructor() {
    this.stitchController = new StitchWorkbenchController({
      getVideo: () => this.findVideo(),
      getOverlayRoot: () => this.ensureOverlayRoot(),
      getSettings: () => this.settings,
      showToast: (msg, variant) => this.showToast(msg, variant)
    })

    this.clipController = new ClipBarController({
      getVideo: () => this.findVideo(),
      getOverlayRoot: () => this.ensureOverlayRoot(),
      getPlayInfo: () => this.playInfo,
      isDrmDetected: () => this.drmDetectedOnCurrentMedia,
      showToast: (msg, variant) => this.showToast(msg, variant)
    })
  }

  public async init(): Promise<void> {
    this.settings = await loadSettings()
    this.stitchController.applyPersistedDefaults(this.settings)

    this.unsubscribeSettings = subscribeSettings((next) => {
      this.settings = next
      this.stitchController.applyPersistedDefaults(next)
      if (this.microMenuEl) {
        this.renderMicroMenuContent()
      }
    })

    this.currentVideoKey = getVideoKeyFromUrl(window.location.href)

    window.addEventListener("message", this.onWindowMessageBound)
    document.addEventListener("fullscreenchange", this.onFullscreenChangeBound)
    document.addEventListener("webkitfullscreenchange", this.onFullscreenChangeBound)
    document.addEventListener("click", this.onDocumentClickBound)
    window.addEventListener("keydown", this.onWindowKeydownBound, true)

    this.startDomObserver()
    this.ensureInjected()

    window.postMessage(
      { source: CONTENT_SOURCE, type: "REQUEST_PLAYINFO" },
      window.location.origin
    )
  }

  private findVideo(): HTMLVideoElement | null {
    return (
      document.querySelector<HTMLVideoElement>(".bpx-player-video-wrap video") ||
      document.querySelector<HTMLVideoElement>(".bpx-player-video-area video") ||
      document.querySelector<HTMLVideoElement>("#bilibili-player video")
    )
  }

  private findPlayerContainer(): HTMLElement {
    const fsEl = document.fullscreenElement as HTMLElement | null
    // Note: raw <video> fullscreen cannot render HTML child overlays; fall back safely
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

  private attachVideoLifecycleListeners(): void {
    const video = this.findVideo()
    if (video === this.boundVideoEl) return

    if (this.boundVideoEl) {
      this.boundVideoEl.removeEventListener("encrypted", this.onVideoEncryptedBound)
      this.boundVideoEl.removeEventListener("emptied", this.onVideoSourceResetBound)
    }

    this.boundVideoEl = video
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
      "检测到受版权保护的加密流，已自动中止并禁用片段截取"
    )
    if (this.microMenuEl) {
      this.renderMicroMenuContent()
    }
  }

  private handleVideoSourceReset(): void {
    this.drmDetectedOnCurrentMedia = false
    if (this.clipController.isBusy()) {
      this.clipController.onDrmOrMediaInvalidated("视频源已变更，片段截取已中止")
    }
  }

  private ensureOverlayRoot(): ShadowRoot {
    const container = this.findPlayerContainer()

    if (!this.overlayHost) {
      const host = document.createElement("div")
      host.id = OVERLAY_HOST_ID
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
      shadow.appendChild(toastStack)

      this.overlayHost = host
      this.shadowRoot = shadow
      this.toastStack = toastStack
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

    return this.shadowRoot!
  }

  public showToast(
    message: string,
    variant: "success" | "info" | "error" = "success"
  ): void {
    this.ensureOverlayRoot()
    if (!this.toastStack) return

    const toast = document.createElement("div")
    toast.className = `bs-toast ${variant}`
    toast.textContent = message
    this.toastStack.appendChild(toast)

    window.requestAnimationFrame(() => {
      toast.classList.add("visible")
    })

    const durationMs = variant === "error" ? 2800 : 1700
    window.setTimeout(() => {
      toast.classList.remove("visible")
      window.setTimeout(() => toast.remove(), 220)
    }, durationMs)
  }

  private startDomObserver(): void {
    let scheduled = false
    const scheduleCheck = () => {
      if (scheduled) return
      scheduled = true
      window.requestAnimationFrame(() => {
        scheduled = false
        this.ensureInjected()
        this.checkRouteChange()
      })
    }

    this.observer = new MutationObserver(scheduleCheck)
    const observeRoot =
      document.querySelector<HTMLElement>("#bilibili-player") || document.body
    if (observeRoot) {
      this.observer.observe(observeRoot, { childList: true, subtree: true })
    }

    this.routePollTimer = window.setInterval(() => {
      this.checkRouteChange()
      this.ensureInjected()
    }, 1500)
  }

  private checkRouteChange(): void {
    const nextKey = getVideoKeyFromUrl(window.location.href)
    if (nextKey === this.currentVideoKey) return
    this.currentVideoKey = nextKey
    this.playInfo = null
    this.drmDetectedOnCurrentMedia = false
    this.closeMicroMenu()
    this.clipController.onVideoRouteChanged()
    this.stitchController.onVideoRouteChanged(nextKey)
    window.postMessage(
      { source: CONTENT_SOURCE, type: "REQUEST_PLAYINFO" },
      window.location.origin
    )
  }

  private ensureInjected(): void {
    this.attachVideoLifecycleListeners()

    const controlRight = document.querySelector<HTMLElement>(
      ".bpx-player-control-bottom-right"
    )
    if (!controlRight) return

    if (this.overlayHost && !this.overlayHost.isConnected) {
      this.ensureOverlayRoot()
    }

    const existing = controlRight.querySelector<HTMLElement>(`[${CONTROL_BTN_ATTR}="1"]`)
    if (existing) return

    // Native <button type="button"> for proper Enter/Space keyboard accessibility
    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "bpx-player-ctrl-btn bpx-player-ctrl-bilishot"
    btn.setAttribute(CONTROL_BTN_ATTR, "1")
    btn.setAttribute(
      "aria-label",
      "BiliShot 截屏与更多功能（左键截屏 / 悬停或右键展开菜单）"
    )
    btn.title = "BiliShot：左键截屏 · 悬停/右键展开菜单"
    btn.style.display = "inline-flex"
    btn.style.alignItems = "center"
    btn.style.justifyContent = "center"
    btn.style.cursor = "pointer"
    btn.style.width = "38px"
    btn.style.height = "100%"
    btn.style.padding = "0"
    btn.style.border = "none"
    btn.style.background = "transparent"
    btn.style.color = "rgba(255,255,255,0.9)"
    btn.style.transition = "color 0.15s ease"
    btn.innerHTML = CAMERA_SVG

    btn.addEventListener("mouseenter", () => {
      btn.style.color = "#fb7299"
      this.cancelMenuClose()
      this.hoverOpenTimer = window.setTimeout(() => {
        this.openMicroMenu(btn)
      }, 200)
    })

    btn.addEventListener("mouseleave", () => {
      btn.style.color = "rgba(255,255,255,0.9)"
      this.cancelMenuOpen()
      this.scheduleMenuClose()
    })

    btn.addEventListener("click", (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.cancelMenuOpen()
      this.closeMicroMenu()
      this.triggerDefaultAction()
    })

    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.cancelMenuOpen()
      this.openMicroMenu(btn)
    })

    const anchor =
      controlRight.querySelector<HTMLElement>('.bpx-player-ctrl-btn[aria-label="清晰度"]') ||
      controlRight.querySelector<HTMLElement>(".bpx-player-ctrl-quality") ||
      controlRight.querySelector<HTMLElement>(".bpx-player-ctrl-volume")

    if (anchor && anchor.parentElement === controlRight) {
      controlRight.insertBefore(btn, anchor)
    } else {
      controlRight.insertBefore(btn, controlRight.firstChild)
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
      this.closeMicroMenu()
    }, 220)
  }

  private openMicroMenu(anchorBtn: HTMLElement): void {
    const root = this.ensureOverlayRoot()
    this.activeAnchorBtn = anchorBtn

    if (!this.microMenuEl || !this.microMenuEl.isConnected) {
      const menu = document.createElement("div")
      menu.className = "bs-micro-menu"
      menu.addEventListener("mouseenter", () => this.cancelMenuClose())
      menu.addEventListener("mouseleave", () => this.scheduleMenuClose())
      root.appendChild(menu)
      this.microMenuEl = menu
    }

    this.renderMicroMenuContent()
    this.positionMicroMenu(anchorBtn)
  }

  private positionMicroMenu(anchorBtn: HTMLElement): void {
    if (!this.microMenuEl) return
    const btnRect = anchorBtn.getBoundingClientRect()
    const menuRect = this.microMenuEl.getBoundingClientRect()
    const menuW = menuRect.width || 236
    const menuH = menuRect.height || 248

    const left = Math.max(
      12,
      Math.min(window.innerWidth - menuW - 12, btnRect.left + btnRect.width / 2 - menuW / 2)
    )
    const top = Math.max(12, btnRect.top - menuH - 10)
    this.microMenuEl.style.left = `${left}px`
    this.microMenuEl.style.top = `${top}px`
  }

  private renderMicroMenuContent(): void {
    if (!this.microMenuEl) return
    this.microMenuEl.replaceChildren()

    const compliance = this.clipController.getComplianceStatus()
    const queueCount = this.stitchController.getFrameCount()

    const addItem = (
      icon: string,
      label: string,
      kbd: string,
      onClick: () => void,
      opts: { disabled?: boolean; title?: string } = {}
    ) => {
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = `bs-menu-item${opts.disabled ? " is-disabled" : ""}`
      if (opts.title) btn.title = opts.title

      const left = document.createElement("span")
      left.className = "bs-menu-left"
      const ic = document.createElement("span")
      ic.textContent = icon
      const tx = document.createElement("span")
      tx.textContent = label
      left.append(ic, tx)

      const right = document.createElement("span")
      right.className = "bs-menu-kbd"
      right.textContent = kbd

      btn.append(left, right)
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.closeMicroMenu()
        onClick()
      })
      this.microMenuEl!.appendChild(btn)
    }

    const addDivider = () => {
      const div = document.createElement("div")
      div.className = "bs-menu-divider"
      this.microMenuEl!.appendChild(div)
    }

    addItem(
      "📷",
      "保存为 PNG (无损)",
      this.settings.defaultFormat === "png" ? "Alt+S" : "",
      () => void this.captureAndSave("png")
    )
    addItem(
      "🖼",
      `保存为 JPG (${this.settings.jpegQuality}%)`,
      this.settings.defaultFormat === "jpeg" ? "Alt+S" : "",
      () => void this.captureAndSave("jpeg")
    )
    addItem("📋", "复制到剪贴板", "Alt+C", () => this.captureAndCopy())
    addDivider()
    addItem(
      "🎞",
      queueCount > 0 ? `字幕叠图 (${queueCount})` : "字幕叠图 (台词长图)",
      "Shift+S",
      () => this.stitchController.openOrStart()
    )
    addItem(
      "✂️",
      "截取视频片段 (MP4)",
      "Alt+X",
      () => this.clipController.toggle(),
      {
        disabled: !compliance.allowed,
        title: compliance.allowed
          ? "标记起止时间并导出公开投稿短片段（上限 5 分钟）"
          : compliance.reason || "当前页面不支持片段截取"
      }
    )
    addDivider()
    addItem("⚙", "偏好设置...", "", () => this.openInlineSettingsModal())
  }

  private closeMicroMenu(): void {
    this.cancelMenuOpen()
    this.cancelMenuClose()
    if (this.microMenuEl) {
      this.microMenuEl.remove()
      this.microMenuEl = null
    }
    this.activeAnchorBtn = null
  }

  private openInlineSettingsModal(): void {
    const root = this.ensureOverlayRoot()
    if (this.settingsModalEl) {
      this.settingsModalEl.remove()
    }

    const backdrop = document.createElement("div")
    backdrop.className = "bs-modal-backdrop"

    const closeModal = () => {
      backdrop.remove()
      this.settingsModalEl = null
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
    modal.setAttribute("aria-label", "BiliShot 偏好设置")

    const header = document.createElement("header")
    header.className = "bs-modal-header"
    const title = document.createElement("div")
    title.className = "bs-modal-title"
    title.textContent = "⚙ BiliShot 偏好设置（100% 本地保存）"
    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-btn-icon"
    closeBtn.textContent = "✕"
    closeBtn.addEventListener("click", closeModal)
    header.append(title, closeBtn)

    const body = document.createElement("div")
    body.className = "bs-settings-body"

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
    }

    const persist = (patch: Partial<BiliShotSettings>) => {
      void saveSettings(patch).then((next) => {
        this.settings = next
      })
    }

    addSelectField(
      "主按钮左键默认动作",
      [
        ["save", "保存到本地"],
        ["copy", "复制到剪贴板 (PNG)"]
      ],
      this.settings.defaultAction,
      (v) => persist({ defaultAction: v as DefaultAction })
    )

    addSelectField(
      "默认保存格式",
      [
        ["png", "PNG (无损)"],
        ["jpeg", "JPG (轻量高画质)"]
      ],
      this.settings.defaultFormat,
      (v) => persist({ defaultFormat: v as ImageFormat })
    )

    // JPG quality range
    const qField = document.createElement("label")
    qField.className = "bs-field"
    const qLabel = document.createElement("span")
    qLabel.className = "bs-field-label"
    const qTitle = document.createElement("span")
    qTitle.textContent = "JPG 压缩质量"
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
    qField.append(qLabel, qInput)
    body.appendChild(qField)

    addSelectField(
      "文件名模板",
      [
        ["{title}_{time}", "{title}_{time}（推荐）"],
        ["{bvid}_{time}", "{bvid}_{time}"],
        ["bilibili_{timestamp}", "bilibili_{timestamp}"]
      ],
      this.settings.filenameTemplate,
      (v) => persist({ filenameTemplate: v as FilenameTemplate })
    )

    const addCheckbox = (
      labelText: string,
      checked: boolean,
      onChange: (val: boolean) => void
    ) => {
      const lbl = document.createElement("label")
      lbl.className = "bs-check"
      const input = document.createElement("input")
      input.type = "checkbox"
      input.checked = checked
      input.addEventListener("change", () => onChange(input.checked))
      const span = document.createElement("span")
      span.textContent = labelText
      lbl.append(input, span)
      body.appendChild(lbl)
    }

    addCheckbox(
      "启用快捷键（输入框聚焦时自动屏蔽）",
      this.settings.shortcutsEnabled,
      (v) => persist({ shortcutsEnabled: v })
    )

    const kbdBox = document.createElement("div")
    kbdBox.className = "bs-shortcut-box"
    for (const line of [
      "Alt+S：截屏保存",
      "Alt+C：复制剪贴板",
      "Shift+S：加入字幕叠图",
      "Shift+Enter：复制长图并清空",
      "Alt+X：开关切片条"
    ]) {
      const s = document.createElement("span")
      s.textContent = line
      kbdBox.appendChild(s)
    }
    body.appendChild(kbdBox)

    addCheckbox(
      "单帧截屏时叠加 B 站外挂 CC 字幕",
      this.settings.includeExternalSubtitle,
      (v) => persist({ includeExternalSubtitle: v })
    )

    modal.append(header, body)
    backdrop.appendChild(modal)
    root.appendChild(backdrop)
    this.settingsModalEl = backdrop
  }

  private triggerDefaultAction(): void {
    if (this.settings.defaultAction === "copy") {
      this.captureAndCopy()
    } else {
      void this.captureAndSave(this.settings.defaultFormat)
    }
  }

  private async captureAndSave(format: ImageFormat): Promise<void> {
    const video = this.findVideo()
    if (!video) {
      this.showToast("未找到视频播放器", "error")
      return
    }
    try {
      const captured = captureVideoFrame(video, {
        overlaySubtitle: this.settings.includeExternalSubtitle,
        subtitleStyle: this.settings.subtitleRenderStyle
      })
      const blob = await canvasToBlob(captured.canvas, format, this.settings.jpegQuality)
      const meta = getVideoMetadata()
      const filename = buildScreenshotFilename({
        template: this.settings.filenameTemplate,
        title: meta.title,
        bvid: meta.bvid,
        currentTimeSec: captured.currentTimeSec,
        format
      })
      downloadBlob(blob, filename)
      const fmtLabel = format === "jpeg" ? `JPG ${this.settings.jpegQuality}%` : "PNG"
      this.showToast(
        `✓ 已保存原画 ${fmtLabel} (${captured.width}×${captured.height})`,
        "success"
      )
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "截屏保存失败", "error")
    }
  }

  /**
   * Synchronous user-gesture clipboard copy: draws frame synchronously and passes the PNG
   * Blob Promise directly into `ClipboardItem` before any `await`, preserving user activation.
   */
  private captureAndCopy(): void {
    const video = this.findVideo()
    if (!video) {
      this.showToast("未找到视频播放器", "error")
      return
    }
    try {
      const captured = captureVideoFrame(video, {
        overlaySubtitle: this.settings.includeExternalSubtitle,
        subtitleStyle: this.settings.subtitleRenderStyle
      })
      const pngBlobPromise = canvasToBlob(captured.canvas, "png")
      void copyPngPromiseToClipboard(pngBlobPromise)
        .then(() => {
          this.showToast(
            `✓ 已复制原画到剪贴板 (${captured.width}×${captured.height})`,
            "success"
          )
        })
        .catch((err) => {
          this.showToast(
            err instanceof Error ? err.message : "复制到剪贴板失败，请改用保存 PNG",
            "error"
          )
        })
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "截屏失败", "error")
    }
  }

  private handleWindowMessage(event: MessageEvent): void {
    if (event.source !== window) return
    const validated = validateBridgeMessage(
      event.data,
      event.origin,
      window.location.origin
    )
    if (!validated) return

    if (validated.type === "ROUTE_CHANGE") {
      this.checkRouteChange()
      return
    }

    if (validated.type === "PLAYINFO") {
      // Cross-check candidate playinfo against current isolated page BV identity
      const currentBvid = extractBvidFromUrl(window.location.href)
      if (
        currentBvid &&
        validated.payload.bvid &&
        currentBvid.toLowerCase() !== validated.payload.bvid.toLowerCase()
      ) {
        return
      }
      this.playInfo = validated.payload
      if (validated.payload.isDrm) {
        this.handleVideoEncrypted()
      }
    }
  }

  private handleFullscreenChange(): void {
    this.closeMicroMenu()
    if (this.overlayHost) {
      this.ensureOverlayRoot()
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
    this.closeMicroMenu()
  }

  private handleWindowKeydown(e: KeyboardEvent): void {
    if (isEditableEvent(e)) return
    if (this.stitchController.isModalOpen() || this.settingsModalEl) return
    if (!this.findVideo()) return
    if (!this.settings.shortcutsEnabled) return

    // When clip bar is open & idle, `[` and `]` mark A / B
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

    // Shift+Enter -> One-key copy stitched long image and auto-clear/collapse queue
    if (
      e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      e.key === "Enter" &&
      this.stitchController.hasFrames()
    ) {
      e.preventDefault()
      e.stopPropagation()
      this.stitchController.copyCurrentStitch({ clearAfter: true })
      return
    }

    // Alt+S -> Save screenshot
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyS") {
      e.preventDefault()
      e.stopPropagation()
      void this.captureAndSave(this.settings.defaultFormat)
      return
    }

    // Alt+C -> Copy PNG to clipboard
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyC") {
      e.preventDefault()
      e.stopPropagation()
      this.captureAndCopy()
      return
    }

    // Shift+S -> Add frame to subtitle stitch queue
    if (e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyS") {
      e.preventDefault()
      e.stopPropagation()
      void this.stitchController.addCurrentFrame()
      return
    }

    // Alt+X -> Toggle A-B clip bar
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyX") {
      e.preventDefault()
      e.stopPropagation()
      this.clipController.toggle()
    }
  }

  public destroy(): void {
    window.removeEventListener("message", this.onWindowMessageBound)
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
    this.unsubscribeSettings?.()
    if (this.routePollTimer !== null) {
      window.clearInterval(this.routePollTimer)
      this.routePollTimer = null
    }
    this.closeMicroMenu()
    this.settingsModalEl?.remove()
    this.stitchController.destroy()
    this.clipController.destroy()
    this.overlayHost?.remove()
  }
}
