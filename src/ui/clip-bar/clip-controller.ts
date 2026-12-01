import {
  buildClipFilename,
  downloadBlob,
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
  checkClipPermissions,
  clipDashStreamToMp4,
  requestClipPermissions
} from "../../core/clipper/dash-clipper"
import { recordVideoClipToWebm } from "../../core/clipper/recorder-clipper"
import { selectBestDashStreams } from "../../core/clipper/sidx-parser"
import type { CapturedPlayInfo, ClipProgress } from "../../core/clipper/types"

export interface ClipControllerDeps {
  getVideo: () => HTMLVideoElement | null
  getOverlayRoot: () => ShadowRoot
  getPlayInfo: () => CapturedPlayInfo | null
  showToast: (message: string, variant?: "success" | "info" | "error") => void
}

export class ClipBarController {
  private open = false
  private startSec = 0
  private endSec = 15
  private busy = false
  private abortController: AbortController | null = null
  private barEl: HTMLDivElement | null = null
  private progress: ClipProgress | null = null
  private fallbackHint: string | null = null
  private preferredEngine: "dash" | "recorder" = "dash"

  constructor(private readonly deps: ClipControllerDeps) {}

  public isOpen(): boolean {
    return this.open
  }

  public getComplianceStatus(): ComplianceCheckResult {
    const video = this.deps.getVideo()
    const playInfo = this.deps.getPlayInfo()
    return evaluateClipCompliance({
      url: window.location.href,
      hasMediaKeys: Boolean(video && (video as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys),
      isDrmFlag: Boolean(playInfo?.isDrm),
      hasPlayableVideo: Boolean(video && video.readyState >= 1)
    })
  }

  public toggle(): void {
    if (this.open) {
      this.close()
      return
    }
    this.show()
  }

  public show(): void {
    const compliance = this.getComplianceStatus()
    if (!compliance.allowed) {
      this.deps.showToast(
        compliance.reason ?? "当前页面不支持片段截取",
        "info"
      )
      return
    }

    const video = this.deps.getVideo()
    const duration =
      video && Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : 600
    const now =
      video && Number.isFinite(video.currentTime) ? Math.floor(video.currentTime) : 0

    this.startSec = Math.max(0, Math.min(now, Math.max(0, duration - 1)))
    this.endSec = Math.min(duration, this.startSec + Math.min(20, MAX_CLIP_DURATION_SEC))
    if (this.endSec <= this.startSec) {
      this.startSec = Math.max(0, duration - 10)
      this.endSec = duration
    }

    this.fallbackHint = null
    this.progress = null
    this.preferredEngine = this.hasUsableDash() ? "dash" : "recorder"
    this.open = true
    this.render()
  }

  public close(): void {
    this.cancelActiveJob()
    this.open = false
    this.fallbackHint = null
    this.progress = null
    if (this.barEl) {
      this.barEl.remove()
      this.barEl = null
    }
  }

  public onVideoRouteChanged(): void {
    if (this.open) {
      this.close()
    }
  }

  public setStartToCurrent(): void {
    const video = this.deps.getVideo()
    if (!video) return
    this.startSec = Math.max(0, Math.floor(video.currentTime))
    if (this.endSec <= this.startSec) {
      const dur = Number.isFinite(video.duration) ? video.duration : this.startSec + 15
      this.endSec = Math.min(dur, this.startSec + 15)
    }
    this.render()
  }

  public setEndToCurrent(): void {
    const video = this.deps.getVideo()
    if (!video) return
    const cur = Math.max(0, Math.ceil(video.currentTime))
    this.endSec = cur
    if (this.endSec <= this.startSec) {
      this.startSec = Math.max(0, this.endSec - 15)
    }
    this.render()
  }

  public destroy(): void {
    this.close()
  }

  private hasUsableDash(): boolean {
    const playInfo = this.deps.getPlayInfo()
    const video = this.deps.getVideo()
    if (!playInfo || !video) return false
    return Boolean(selectBestDashStreams(playInfo, video.videoWidth, video.videoHeight))
  }

  private getStreamQualityLabel(): string {
    const video = this.deps.getVideo()
    const playInfo = this.deps.getPlayInfo()
    if (this.preferredEngine === "recorder") {
      return "本地播放录制 (WebM)"
    }
    if (playInfo && video) {
      const selected = selectBestDashStreams(playInfo, video.videoWidth, video.videoHeight)
      if (selected?.video) {
        const h = selected.video.height ?? video.videoHeight
        return `当前播放流 (${h ? `${h}P ` : ""}DASH MP4)`
      }
    }
    return "本地播放录制 (WebM)"
  }

  private cancelActiveJob(): void {
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }
    this.busy = false
  }

  private adjustPoint(which: "start" | "end", delta: number): void {
    const video = this.deps.getVideo()
    const maxDur =
      video && Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : Number.POSITIVE_INFINITY
    if (which === "start") {
      this.startSec = Math.max(0, Math.min(maxDur, this.startSec + delta))
    } else {
      this.endSec = Math.max(0, Math.min(maxDur, this.endSec + delta))
    }
    this.render()
  }

  private async startExport(forceRecorder = false): Promise<void> {
    if (this.busy) return

    const compliance = this.getComplianceStatus()
    if (!compliance.allowed) {
      this.deps.showToast(compliance.reason ?? "当前页面不允许切片", "error")
      this.close()
      return
    }

    const video = this.deps.getVideo()
    if (!video) {
      this.deps.showToast("未找到视频播放器", "error")
      return
    }

    const validation = validateClipRange(this.startSec, this.endSec, video.duration)
    if (!validation.valid) {
      this.deps.showToast(validation.reason ?? "区间无效", "error")
      return
    }

    this.busy = true
    this.fallbackHint = null
    this.abortController = new AbortController()
    const signal = this.abortController.signal

    const useRecorder = forceRecorder || this.preferredEngine === "recorder" || !this.hasUsableDash()

    try {
      if (!useRecorder) {
        const playInfo = this.deps.getPlayInfo()!
        this.progress = {
          phase: "permission",
          percent: 3,
          message: "正在检查 B 站视频 CDN 按需授权状态..."
        }
        this.render()

        let perm = await checkClipPermissions()
        if (!perm.granted) {
          this.progress = {
            phase: "permission",
            percent: 4,
            message: "请在弹出窗口中确认按需授权（仅用于拉取选中片段）..."
          }
          this.render()
          perm = await requestClipPermissions()
        }

        if (!perm.granted) {
          this.busy = false
          this.progress = null
          this.preferredEngine = "recorder"
          this.fallbackHint =
            "未授予 CDN 切片权限。您仍可正常使用截屏与字幕叠图，或点击下方切换至「本地播放录制模式 (WebM)」。"
          this.render()
          return
        }

        const result = await clipDashStreamToMp4({
          playInfo,
          videoWidth: video.videoWidth,
          videoHeight: video.videoHeight,
          startSec: this.startSec,
          endSec: this.endSec,
          signal,
          onProgress: (p) => {
            this.progress = p
            this.render()
          }
        })

        const meta = getVideoMetadata()
        const filename = buildClipFilename(
          meta.title,
          result.actualStartSec,
          result.actualEndSec,
          result.ext
        )
        downloadBlob(result.blob, filename)
        this.deps.showToast(
          `✓ 已保存 MP4 片段 (${formatDisplayTime(result.actualStartSec)} - ${formatDisplayTime(
            result.actualEndSec
          )})`,
          "success"
        )
      } else {
        const result = await recordVideoClipToWebm({
          video,
          startSec: this.startSec,
          endSec: this.endSec,
          signal,
          onProgress: (p) => {
            this.progress = p
            this.render()
          }
        })

        const meta = getVideoMetadata()
        const filename = buildClipFilename(
          meta.title,
          result.actualStartSec,
          result.actualEndSec,
          result.ext
        )
        downloadBlob(result.blob, filename)
        this.deps.showToast(
          `✓ 已保存本地录制片段 (${formatDisplayTime(
            result.actualStartSec
          )} - ${formatDisplayTime(result.actualEndSec)})`,
          "success"
        )
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        this.deps.showToast("已取消片段截取", "info")
      } else {
        const msg = err instanceof Error ? err.message : "片段截取失败"
        if (!useRecorder) {
          this.preferredEngine = "recorder"
          this.fallbackHint = `DASH 无损切片遇到问题（${msg}）。可切换「本地播放录制模式 (WebM)」继续截取。`
        } else {
          this.deps.showToast(msg, "error")
        }
      }
    } finally {
      this.busy = false
      this.abortController = null
      this.progress = null
      this.render()
    }
  }

  private render(): void {
    const root = this.deps.getOverlayRoot()
    if (!this.open) {
      if (this.barEl) {
        this.barEl.remove()
        this.barEl = null
      }
      return
    }

    if (!this.barEl || !this.barEl.isConnected) {
      this.barEl = document.createElement("div")
      this.barEl.className = "bs-clip-bar"
      root.appendChild(this.barEl)
    }

    const video = this.deps.getVideo()
    const validation = validateClipRange(this.startSec, this.endSec, video?.duration)
    const isRecorder = this.preferredEngine === "recorder" || !this.hasUsableDash()

    this.barEl.innerHTML = `
      <div class="bs-clip-head">
        <span class="bs-clip-title">✂️ 片段截取 <small>公开投稿 · 上限 05:00</small></span>
        <div class="bs-clip-head-right">
          <span class="bs-clip-stream">${this.getStreamQualityLabel()}</span>
          <button type="button" class="bs-clip-close" data-clip-action="close" title="关闭切片条">✕</button>
        </div>
      </div>
      <div class="bs-clip-points">
        <div class="bs-point-group">
          <span class="bs-point-label">起点 A</span>
          <input type="text" class="bs-time-input" data-point="start" value="${formatDisplayTime(
            this.startSec
          )}" ${this.busy ? "disabled" : ""} />
          <button type="button" class="bs-step-btn" data-clip-action="start-minus" ${
            this.busy ? "disabled" : ""
          }>-1s</button>
          <button type="button" class="bs-step-btn" data-clip-action="start-plus" ${
            this.busy ? "disabled" : ""
          }>+1s</button>
          <button type="button" class="bs-step-btn accent" data-clip-action="start-now" title="设为当前播放时间 (快捷键 [)" ${
            this.busy ? "disabled" : ""
          }>设为当前 [</button>
        </div>
        <span class="bs-point-arrow">──▶</span>
        <div class="bs-point-group">
          <span class="bs-point-label">终点 B</span>
          <input type="text" class="bs-time-input" data-point="end" value="${formatDisplayTime(
            this.endSec
          )}" ${this.busy ? "disabled" : ""} />
          <button type="button" class="bs-step-btn" data-clip-action="end-minus" ${
            this.busy ? "disabled" : ""
          }>-1s</button>
          <button type="button" class="bs-step-btn" data-clip-action="end-plus" ${
            this.busy ? "disabled" : ""
          }>+1s</button>
          <button type="button" class="bs-step-btn accent" data-clip-action="end-now" title="设为当前播放时间 (快捷键 ])" ${
            this.busy ? "disabled" : ""
          }>设为当前 ]</button>
        </div>
      </div>
      <div class="bs-clip-foot">
        <div class="bs-clip-status">
          ${
            validation.valid
              ? `<span>已选时长：<strong>${formatDisplayTime(validation.durationSec)}</strong></span>`
              : `<span class="bs-clip-err">${validation.reason}</span>`
          }
          ${
            this.hasUsableDash() && !this.busy
              ? `<button type="button" class="bs-link-btn" data-clip-action="toggle-engine">${
                  isRecorder ? "切回 DASH MP4" : "切换本地录制 (WebM)"
                }</button>`
              : ""
          }
        </div>
        <div class="bs-clip-actions">
          ${
            this.busy
              ? `<button type="button" class="bs-btn danger-ghost" data-clip-action="cancel">取消</button>`
              : `<button type="button" class="bs-btn primary" data-clip-action="export" ${
                  validation.valid ? "" : "disabled"
                }>💾 ${isRecorder ? "本地录制保存 (WebM)" : "保存片段 (MP4)"}</button>`
          }
        </div>
      </div>
      ${
        this.progress
          ? `<div class="bs-clip-progress">
              <div class="bs-progress-track"><div class="bs-progress-fill" style="width:${this.progress.percent}%"></div></div>
              <span class="bs-progress-text">${this.progress.percent}% · ${this.progress.message}</span>
            </div>`
          : ""
      }
      ${
        this.fallbackHint
          ? `<div class="bs-clip-fallback">
              <span>${this.fallbackHint}</span>
              <button type="button" class="bs-step-btn accent" data-clip-action="export-recorder">使用本地录制 (WebM)</button>
            </div>`
          : ""
      }
    `

    this.barEl.onclick = (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-clip-action]")
      if (!btn) return
      e.stopPropagation()
      const action = btn.dataset.clipAction
      if (action === "close") this.close()
      else if (action === "start-minus") this.adjustPoint("start", -1)
      else if (action === "start-plus") this.adjustPoint("start", 1)
      else if (action === "start-now") this.setStartToCurrent()
      else if (action === "end-minus") this.adjustPoint("end", -1)
      else if (action === "end-plus") this.adjustPoint("end", 1)
      else if (action === "end-now") this.setEndToCurrent()
      else if (action === "toggle-engine") {
        this.preferredEngine = isRecorder ? "dash" : "recorder"
        this.fallbackHint = null
        this.render()
      } else if (action === "export") {
        void this.startExport(false)
      } else if (action === "export-recorder") {
        void this.startExport(true)
      } else if (action === "cancel") {
        this.cancelActiveJob()
        this.render()
      }
    }

    this.barEl.onchange = (e) => {
      const input = e.target as HTMLInputElement
      const point = input.dataset.point
      if (!point) return
      const parsed = parseDisplayTime(input.value)
      if (parsed === null) {
        this.deps.showToast("时间格式无效，请输入如 01:25 或 85", "error")
        this.render()
        return
      }
      if (point === "start") this.startSec = parsed
      else if (point === "end") this.endSec = parsed
      this.render()
    }

    this.barEl.onkeydown = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        this.close()
        return
      }
      e.stopPropagation()
    }
  }
}
