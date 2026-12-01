import {
  buildScreenshotFilename,
  canvasToBlob,
  copyCanvasToClipboard,
  downloadBlob,
  isEditableEvent
} from "../../core/exporter"
import {
  captureVideoFrame,
  getVideoKeyFromUrl,
  getVideoMetadata
} from "../../core/frame-capturer"
import type { CapturedPlayInfo } from "../../core/clipper/types"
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

  private readonly stitchController: StitchWorkbenchController
  private readonly clipController: ClipBarController

  constructor() {
    this.stitchController = new StitchWorkbenchController({
      getVideo: () => this.findVideo(),
      getOverlayRoot: () => this.ensureOverlayRoot(),
      showToast: (msg, variant) => this.showToast(msg, variant)
    })

    this.clipController = new ClipBarController({
      getVideo: () => this.findVideo(),
      getOverlayRoot: () => this.ensureOverlayRoot(),
      getPlayInfo: () => this.playInfo,
      showToast: (msg, variant) => this.showToast(msg, variant)
    })
  }

  public async init(): Promise<void> {
    this.settings = await loadSettings()
    this.unsubscribeSettings = subscribeSettings((next) => {
      this.settings = next
      if (this.microMenuEl) {
        this.renderMicroMenuContent()
      }
    })

    this.currentVideoKey = getVideoKeyFromUrl(window.location.href)

    this.bindBridgeListener()
    this.bindGlobalEvents()
    this.startDomObserver()
    this.ensureInjected()

    // Request already-captured __playinfo__ from MAIN world bridge
    window.postMessage(
      { source: "bilishot-content", type: "REQUEST_PLAYINFO" },
      window.location.origin
    )
  }

  private findVideo(): HTMLVideoElement | null {
    return (
      document.querySelector<HTMLVideoElement>(".bpx-player-video-wrap video") ||
      document.querySelector<HTMLVideoElement>(".bpx-player-video-area video") ||
      document.querySelector<HTMLVideoElement>("#bilibili-player video") ||
      document.querySelector<HTMLVideoElement>("video")
    )
  }

  private findPlayerContainer(): HTMLElement {
    const fsEl = document.fullscreenElement as HTMLElement | null
    if (fsEl) return fsEl
    return (
      document.querySelector<HTMLElement>(".bpx-player-container") ||
      document.querySelector<HTMLElement>(".bpx-player-primary-area") ||
      document.querySelector<HTMLElement>("#bilibili-player") ||
      document.body
    )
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

    const durationMs = variant === "error" ? 2600 : 1600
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
    if (document.body) {
      this.observer.observe(document.body, { childList: true, subtree: true })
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
    this.closeMicroMenu()
    this.clipController.onVideoRouteChanged()
    this.stitchController.onVideoRouteChanged(nextKey)
    window.postMessage(
      { source: "bilishot-content", type: "REQUEST_PLAYINFO" },
      window.location.origin
    )
  }

  private ensureInjected(): void {
    const controlRight = document.querySelector<HTMLElement>(
      ".bpx-player-control-bottom-right"
    )
    if (!controlRight) return

    // Keep overlay mounted inside active player/fullscreen container
    if (this.overlayHost && !this.overlayHost.isConnected) {
      this.ensureOverlayRoot()
    }

    const existing = controlRight.querySelector<HTMLElement>(`[${CONTROL_BTN_ATTR}="1"]`)
    if (existing) return

    const btn = document.createElement("div")
    btn.className = "bpx-player-ctrl-btn bpx-player-ctrl-bilishot"
    btn.setAttribute(CONTROL_BTN_ATTR, "1")
    btn.setAttribute("role", "button")
    btn.setAttribute("tabindex", "0")
    btn.setAttribute("aria-label", "BiliShot 截屏与更多功能（左键截屏 / 悬停或右键展开菜单）")
    btn.title = "BiliShot：左键截屏 · 悬停/右键展开菜单"
    btn.style.display = "inline-flex"
    btn.style.alignItems = "center"
    btn.style.justifyContent = "center"
    btn.style.cursor = "pointer"
    btn.style.width = "38px"
    btn.style.height = "100%"
    btn.style.color = "rgba(255,255,255,0.9)"
    btn.style.transition = "color 0.15s ease, transform 0.12s ease"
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
      void this.triggerDefaultAction()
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
      menu.addEventListener("click", (e) => this.handleMicroMenuClick(e))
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
    const menuW = menuRect.width || 232
    const menuH = menuRect.height || 240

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
    const compliance = this.clipController.getComplianceStatus()
    const queueCount = this.stitchController.getFrameCount()
    const clipDisabledClass = compliance.allowed ? "" : " is-disabled"
    const clipTitle = compliance.allowed
      ? "标记起止时间并导出公开投稿短片段（上限 5 分钟）"
      : compliance.reason || "当前页面不支持片段截取"

    this.microMenuEl.innerHTML = `
      <button type="button" class="bs-menu-item" data-menu-action="save-png">
        <span class="bs-menu-left"><span>📷</span><span>保存为 PNG (无损)</span></span>
        <span class="bs-menu-kbd">${this.settings.defaultFormat === "png" ? "Alt+S" : ""}</span>
      </button>
      <button type="button" class="bs-menu-item" data-menu-action="save-jpg">
        <span class="bs-menu-left"><span>🖼</span><span>保存为 JPG (${this.settings.jpegQuality}%)</span></span>
        <span class="bs-menu-kbd">${this.settings.defaultFormat === "jpeg" ? "Alt+S" : ""}</span>
      </button>
      <button type="button" class="bs-menu-item" data-menu-action="copy-png">
        <span class="bs-menu-left"><span>📋</span><span>复制到剪贴板</span></span>
        <span class="bs-menu-kbd">Alt+C</span>
      </button>
      <div class="bs-menu-divider"></div>
      <button type="button" class="bs-menu-item" data-menu-action="stitch">
        <span class="bs-menu-left"><span>🎞</span><span>字幕叠图${queueCount > 0 ? ` (${queueCount})` : " (台词长图)"}</span></span>
        <span class="bs-menu-kbd">Shift+S</span>
      </button>
      <button type="button" class="bs-menu-item${clipDisabledClass}" data-menu-action="clip" title="${clipTitle}">
        <span class="bs-menu-left"><span>✂️</span><span>截取视频片段 (MP4)</span></span>
        <span class="bs-menu-kbd">Alt+X</span>
      </button>
      <div class="bs-menu-divider"></div>
      <button type="button" class="bs-menu-item" data-menu-action="settings">
        <span class="bs-menu-left"><span>⚙</span><span>偏好设置...</span></span>
      </button>
    `
  }

  private handleMicroMenuClick(e: MouseEvent): void {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-menu-action]")
    if (!btn) return
    e.stopPropagation()
    const action = btn.dataset.menuAction
    this.closeMicroMenu()

    if (action === "save-png") {
      void this.captureAndSave("png")
    } else if (action === "save-jpg") {
      void this.captureAndSave("jpeg")
    } else if (action === "copy-png") {
      void this.captureAndCopy()
    } else if (action === "stitch") {
      this.stitchController.openOrStart()
    } else if (action === "clip") {
      this.clipController.toggle()
    } else if (action === "settings") {
      this.openInlineSettingsModal()
    }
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
    backdrop.innerHTML = `
      <div class="bs-settings-modal" role="dialog" aria-label="BiliShot 偏好设置">
        <header class="bs-modal-header">
          <div class="bs-modal-title"><span>⚙ BiliShot 偏好设置</span></div>
          <button type="button" class="bs-btn-icon" data-set-action="close">✕</button>
        </header>
        <div class="bs-settings-body">
          <label class="bs-field">
            <span class="bs-field-label">主按钮左键默认动作</span>
            <select data-set="defaultAction">
              <option value="save" ${this.settings.defaultAction === "save" ? "selected" : ""}>保存到本地</option>
              <option value="copy" ${this.settings.defaultAction === "copy" ? "selected" : ""}>复制到剪贴板 (PNG)</option>
            </select>
          </label>
          <label class="bs-field">
            <span class="bs-field-label">默认保存格式</span>
            <select data-set="defaultFormat">
              <option value="png" ${this.settings.defaultFormat === "png" ? "selected" : ""}>PNG (无损)</option>
              <option value="jpeg" ${this.settings.defaultFormat === "jpeg" ? "selected" : ""}>JPG (轻量高画质)</option>
            </select>
          </label>
          <label class="bs-field">
            <span class="bs-field-label">
              <span>JPG 压缩质量</span>
              <strong data-set-role="q-val">${this.settings.jpegQuality}%</strong>
            </span>
            <input type="range" min="70" max="98" step="1" value="${this.settings.jpegQuality}" data-set="jpegQuality" />
          </label>
          <label class="bs-field">
            <span class="bs-field-label">文件名模板</span>
            <select data-set="filenameTemplate">
              <option value="{title}_{time}" ${this.settings.filenameTemplate === "{title}_{time}" ? "selected" : ""}>{title}_{time}（推荐）</option>
              <option value="{bvid}_{time}" ${this.settings.filenameTemplate === "{bvid}_{time}" ? "selected" : ""}>{bvid}_{time}</option>
              <option value="bilibili_{timestamp}" ${this.settings.filenameTemplate === "bilibili_{timestamp}" ? "selected" : ""}>bilibili_{timestamp}</option>
            </select>
          </label>
          <label class="bs-check">
            <input type="checkbox" data-set="shortcutsEnabled" ${this.settings.shortcutsEnabled ? "checked" : ""} />
            <span>启用快捷键（输入框聚焦时自动屏蔽）</span>
          </label>
          <div class="bs-shortcut-box">
            <span>Alt+S：截屏保存</span>
            <span>Alt+C：复制剪贴板</span>
            <span>Shift+S：加入字幕叠图</span>
            <span>Alt+X：开关切片条</span>
          </div>
          <label class="bs-check">
            <input type="checkbox" data-set="includeExternalSubtitle" ${this.settings.includeExternalSubtitle ? "checked" : ""} />
            <span>单帧截屏时叠加 B 站外挂 CC 字幕</span>
          </label>
        </div>
      </div>
    `

    const closeModal = () => {
      backdrop.remove()
      this.settingsModalEl = null
    }

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) {
        closeModal()
        return
      }
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-set-action="close"]')
      if (btn) closeModal()
    })

    backdrop.addEventListener("input", (e) => {
      const el = e.target as HTMLInputElement
      if (el.dataset.set === "jpegQuality") {
        const val = Number(el.value)
        const label = backdrop.querySelector('[data-set-role="q-val"]')
        if (label) label.textContent = `${val}%`
        void saveSettings({ jpegQuality: val }).then((next) => {
          this.settings = next
        })
      }
    })

    backdrop.addEventListener("change", (e) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement
      const key = el.dataset.set
      if (!key) return
      let patch: Partial<BiliShotSettings> = {}
      if (key === "defaultAction") patch = { defaultAction: el.value as DefaultAction }
      else if (key === "defaultFormat") patch = { defaultFormat: el.value as ImageFormat }
      else if (key === "filenameTemplate")
        patch = { filenameTemplate: el.value as FilenameTemplate }
      else if (key === "shortcutsEnabled")
        patch = { shortcutsEnabled: (el as HTMLInputElement).checked }
      else if (key === "includeExternalSubtitle")
        patch = { includeExternalSubtitle: (el as HTMLInputElement).checked }

      void saveSettings(patch).then((next) => {
        this.settings = next
      })
    })

    backdrop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        closeModal()
        return
      }
      e.stopPropagation()
    })

    root.appendChild(backdrop)
    this.settingsModalEl = backdrop
  }

  private async triggerDefaultAction(): Promise<void> {
    if (this.settings.defaultAction === "copy") {
      await this.captureAndCopy()
    } else {
      await this.captureAndSave(this.settings.defaultFormat)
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

  private async captureAndCopy(): Promise<void> {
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
      await copyCanvasToClipboard(captured.canvas)
      this.showToast(
        `✓ 已复制原画到剪贴板 (${captured.width}×${captured.height})`,
        "success"
      )
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "复制到剪贴板失败", "error")
    }
  }

  private bindBridgeListener(): void {
    window.addEventListener("message", (event) => {
      if (event.source !== window) return
      const data = event.data as {
        source?: string
        type?: string
        payload?: CapturedPlayInfo
      } | null
      if (data?.source !== "bilishot-page-bridge") return
      if (data.type === "PLAYINFO" && data.payload) {
        this.playInfo = data.payload
      } else if (data.type === "ROUTE_CHANGE") {
        this.checkRouteChange()
      }
    })
  }

  private bindGlobalEvents(): void {
    // Re-parent overlay host seamlessly when entering/exiting native OS fullscreen
    const onFullscreenChange = () => {
      this.closeMicroMenu()
      if (this.overlayHost) {
        this.ensureOverlayRoot()
      }
    }
    document.addEventListener("fullscreenchange", onFullscreenChange)
    document.addEventListener("webkitfullscreenchange", onFullscreenChange)

    // Close micro-menu on outside click
    document.addEventListener("click", (e) => {
      if (!this.microMenuEl) return
      const path = e.composedPath()
      if (
        path.includes(this.microMenuEl) ||
        (this.activeAnchorBtn && path.includes(this.activeAnchorBtn))
      ) {
        return
      }
      this.closeMicroMenu()
    })

    // Global keyboard shortcuts with strict editable-target guard
    window.addEventListener(
      "keydown",
      (e: KeyboardEvent) => {
        if (isEditableEvent(e)) return
        if (this.stitchController.isModalOpen() || this.settingsModalEl) return
        if (!this.findVideo()) return

        // When clip bar is open, `[` and `]` quickly mark A / B
        if (
          this.clipController.isOpen() &&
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

        if (!this.settings.shortcutsEnabled) return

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
          void this.captureAndCopy()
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
      },
      true
    )
  }

  public destroy(): void {
    this.observer?.disconnect()
    this.unsubscribeSettings?.()
    if (this.routePollTimer !== null) {
      window.clearInterval(this.routePollTimer)
    }
    this.closeMicroMenu()
    this.stitchController.destroy()
    this.clipController.destroy()
    this.overlayHost?.remove()
  }
}
