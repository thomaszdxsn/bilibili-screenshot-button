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
  cancelPendingClipPermissions,
  checkClipPermissions,
  clipDashStreamToMp4,
  requestClipPermissions
} from "../../core/clipper/dash-clipper"
import { recordVideoClipToWebm } from "../../core/clipper/recorder-clipper"
import { selectBestDashStreams } from "../../core/clipper/sidx-parser"
import type { CapturedPlayInfo, ClipProgress } from "../../core/clipper/types"

export interface MediaIdentitySnapshot {
  videoEl: HTMLVideoElement | null
  href: string
  videoKey: string
  bvid: string
  cid?: number
  routeGeneration: number
}

export interface ClipControllerDeps {
  getVideo: () => HTMLVideoElement | null
  getMediaSnapshot: () => MediaIdentitySnapshot
  getOverlayRoot: () => ShadowRoot
  getPlayInfo: () => CapturedPlayInfo | null
  isDrmDetected: () => boolean
  showToast: (message: string, variant?: "success" | "info" | "error") => void
}

function isSameMediaSnapshot(
  a: MediaIdentitySnapshot,
  b: MediaIdentitySnapshot
): boolean {
  if (!a.videoEl || a.videoEl !== b.videoEl) return false
  if (a.videoKey !== b.videoKey) return false
  if (a.routeGeneration !== b.routeGeneration) return false
  if (a.bvid.toLowerCase() !== b.bvid.toLowerCase()) return false
  if (a.cid !== undefined && b.cid !== undefined && a.cid !== b.cid) return false
  return true
}

export class ClipBarController {
  private open = false
  private startSec = 0
  private endSec = 15
  private busy = false
  private jobGeneration = 0
  private activeJobController: AbortController | null = null
  private activePermissionWaiterId: string | null = null
  private barEl: HTMLDivElement | null = null
  private progress: ClipProgress | null = null
  private fallbackHint: string | null = null
  private preferredEngine: "dash" | "recorder" = "dash"

  constructor(private readonly deps: ClipControllerDeps) {}

  public isOpen(): boolean {
    return this.open
  }

  public isBusy(): boolean {
    return this.busy
  }

  public getComplianceStatus(): ComplianceCheckResult {
    const video = this.deps.getVideo()
    const playInfo = this.deps.getPlayInfo()
    return evaluateClipCompliance({
      url: window.location.href,
      hasMediaKeys: Boolean(
        video && (video as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys
      ),
      isDrmFlag: Boolean(this.deps.isDrmDetected() || playInfo?.isDrm),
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
      this.deps.showToast(compliance.reason ?? "当前页面不支持片段截取", "info")
      return
    }

    const video = this.deps.getVideo()
    const duration =
      video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
    const now =
      video && Number.isFinite(video.currentTime) ? Math.floor(video.currentTime) : 0

    if (duration > 0) {
      this.startSec = Math.max(0, Math.min(now, Math.max(0, duration - 1)))
      this.endSec = Math.min(duration, this.startSec + Math.min(20, MAX_CLIP_DURATION_SEC))
      if (this.endSec <= this.startSec) {
        this.startSec = Math.max(0, duration - Math.min(10, duration))
        this.endSec = duration
      }
    } else {
      this.startSec = Math.max(0, now)
      this.endSec = this.startSec + 20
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
    if (this.busy || this.open) {
      this.close()
    }
  }

  public onDrmOrMediaInvalidated(reason?: string): void {
    if (this.busy || this.open) {
      this.close()
      if (reason) {
        this.deps.showToast(reason, "info")
      }
    }
  }

  public setStartToCurrent(): void {
    if (this.busy) return
    const video = this.deps.getVideo()
    if (!video) return
    this.startSec = Math.max(0, Math.floor(video.currentTime))
    if (this.endSec <= this.startSec) {
      const dur =
        Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : this.startSec + 15
      this.endSec = Math.min(dur, this.startSec + 15)
    }
    this.render()
  }

  public setEndToCurrent(): void {
    if (this.busy) return
    const video = this.deps.getVideo()
    if (!video) return
    const dur =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : Number.POSITIVE_INFINITY
    const cur = Math.min(dur, Math.max(0, Math.ceil(video.currentTime)))
    this.endSec = cur
    if (this.endSec <= this.startSec) {
      this.startSec = Math.max(0, this.endSec - 15)
    }
    this.render()
  }

  public destroy(): void {
    this.close()
  }

  private isPlayInfoBoundToSnapshot(
    playInfo: CapturedPlayInfo | null,
    snapshot: MediaIdentitySnapshot
  ): playInfo is CapturedPlayInfo {
    if (!playInfo) return false
    if (playInfo.routeGeneration !== snapshot.routeGeneration) return false
    // P0-2: Whenever page has a BV ID, playInfo MUST carry the exact matching BV ID!
    if (snapshot.bvid) {
      if (!playInfo.bvid || playInfo.bvid.toLowerCase() !== snapshot.bvid.toLowerCase()) {
        return false
      }
    }
    if (snapshot.cid !== undefined && playInfo.cid !== undefined && playInfo.cid !== snapshot.cid) {
      return false
    }
    return true
  }

  private hasUsableDash(): boolean {
    const snapshot = this.deps.getMediaSnapshot()
    const playInfo = this.deps.getPlayInfo()
    const video = snapshot.videoEl
    if (!video || !this.isPlayInfoBoundToSnapshot(playInfo, snapshot)) return false
    const selected = selectBestDashStreams(playInfo, video.videoWidth, video.videoHeight)
    if (!selected) return false
    if (selected.hasDeclaredAudio && !selected.audio) return false
    return true
  }

  private getStreamQualityLabel(): string {
    const video = this.deps.getVideo()
    const playInfo = this.deps.getPlayInfo()
    if (this.preferredEngine === "recorder" || !this.hasUsableDash()) {
      return "本地播放录制 (WebM)"
    }
    if (playInfo && video) {
      const selected = selectBestDashStreams(playInfo, video.videoWidth, video.videoHeight)
      if (selected?.video) {
        const h = selected.video.height ?? video.videoHeight
        const safeH =
          typeof h === "number" && Number.isSafeInteger(h) && h > 0 && h <= 16384
            ? `${h}P `
            : ""
        return `当前播放流 (${safeH}DASH MP4)`
      }
    }
    return "本地播放录制 (WebM)"
  }

  private isJobOwner(
    gen: number,
    controller: AbortController,
    initialSnapshot: MediaIdentitySnapshot
  ): boolean {
    if (gen !== this.jobGeneration || this.activeJobController !== controller || controller.signal.aborted) {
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
  }

  private adjustPoint(which: "start" | "end", delta: number): void {
    if (this.busy) return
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

    const initialSnapshot = this.deps.getMediaSnapshot()
    const video = initialSnapshot.videoEl
    if (!video) {
      this.deps.showToast("未找到视频播放器", "error")
      return
    }

    const validation = validateClipRange(this.startSec, this.endSec, video.duration)
    if (!validation.valid) {
      this.deps.showToast(validation.reason ?? "区间无效", "error")
      return
    }

    const myGen = ++this.jobGeneration
    const controller = new AbortController()
    const waiterId = `w_${myGen}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    this.activeJobController = controller
    this.busy = true
    this.fallbackHint = null

    const useRecorder =
      forceRecorder || this.preferredEngine === "recorder" || !this.hasUsableDash()

    try {
      if (!useRecorder) {
        const playInfo = this.deps.getPlayInfo()
        if (!this.isPlayInfoBoundToSnapshot(playInfo, initialSnapshot)) {
          throw new Error("当前播放流尚未与页面视频完成绑定，请切换本地录制模式或刷新后重试")
        }

        this.progress = {
          phase: "permission",
          percent: 3,
          message: "正在检查 B 站视频 CDN 按需授权状态..."
        }
        this.render()

        this.activePermissionWaiterId = waiterId
        let perm = await checkClipPermissions()
        if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
        this.activePermissionWaiterId = null

        if (!perm.granted) {
          this.progress = {
            phase: "permission",
            percent: 4,
            message: "请在弹出窗口中确认按需授权（仅用于拉取选中片段）..."
          }
          this.render()
          this.activePermissionWaiterId = waiterId
          perm = await requestClipPermissions(waiterId)
          if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
          this.activePermissionWaiterId = null
        }

        // Re-verify compliance & identical media snapshot after async permission dialog (P1-2)
        const postPermCompliance = this.getComplianceStatus()
        if (!postPermCompliance.allowed) {
          this.deps.showToast(postPermCompliance.reason ?? "当前页面已不再允许切片", "info")
          this.close()
          return
        }

        if (!perm.granted) {
          this.preferredEngine = "recorder"
          this.fallbackHint =
            "未授予 CDN 切片权限。您仍可正常使用截屏与字幕叠图，或点击下方切换至「本地播放录制模式 (WebM)」。"
          return
        }

        const result = await clipDashStreamToMp4({
          playInfo,
          videoWidth: video.videoWidth,
          videoHeight: video.videoHeight,
          startSec: this.startSec,
          endSec: this.endSec,
          signal: controller.signal,
          onProgress: (p) => {
            if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
            this.progress = p
            this.render()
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
          signal: controller.signal,
          onProgress: (p) => {
            if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
            this.progress = p
            this.render()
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
        downloadBlob(result.blob, filename)
        this.deps.showToast(
          `✓ 已保存本地录制片段 (${formatDisplayTime(
            result.actualStartSec
          )} - ${formatDisplayTime(result.actualEndSec)})`,
          "success"
        )
      }
    } catch (err) {
      if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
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
      // Only the owning job generation may clear shared busy/controller/waiter state (P1-3)
      if (myGen === this.jobGeneration && this.activeJobController === controller) {
        if (this.activePermissionWaiterId === waiterId) {
          this.activePermissionWaiterId = null
        }
        this.busy = false
        this.activeJobController = null
        this.progress = null
        this.render()
      }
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
      this.barEl.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.stopPropagation()
          this.close()
          return
        }
        e.stopPropagation()
      })
      root.appendChild(this.barEl)
    }

    const video = this.deps.getVideo()
    const validation = validateClipRange(this.startSec, this.endSec, video?.duration)
    const hasDash = this.hasUsableDash()
    const isRecorder = this.preferredEngine === "recorder" || !hasDash

    this.barEl.replaceChildren()

    const head = document.createElement("div")
    head.className = "bs-clip-head"

    const titleSpan = document.createElement("span")
    titleSpan.className = "bs-clip-title"
    titleSpan.append(document.createTextNode("✂️ 片段截取 "))
    const titleSmall = document.createElement("small")
    titleSmall.textContent = "公开投稿 · 上限 05:00"
    titleSpan.appendChild(titleSmall)

    const headRight = document.createElement("div")
    headRight.className = "bs-clip-head-right"

    const streamBadge = document.createElement("span")
    streamBadge.className = "bs-clip-stream"
    streamBadge.textContent = this.getStreamQualityLabel()

    const closeBtn = document.createElement("button")
    closeBtn.type = "button"
    closeBtn.className = "bs-clip-close"
    closeBtn.title = "关闭切片条"
    closeBtn.textContent = "✕"
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation()
      this.close()
    })

    headRight.append(streamBadge, closeBtn)
    head.append(titleSpan, headRight)

    const points = document.createElement("div")
    points.className = "bs-clip-points"

    const buildPointGroup = (
      label: string,
      valueSec: number,
      which: "start" | "end",
      setNowLabel: string,
      setNowTitle: string
    ) => {
      const grp = document.createElement("div")
      grp.className = "bs-point-group"

      const lbl = document.createElement("span")
      lbl.className = "bs-point-label"
      lbl.textContent = label

      const input = document.createElement("input")
      input.type = "text"
      input.className = "bs-time-input"
      input.value = formatDisplayTime(valueSec)
      input.disabled = this.busy
      input.addEventListener("change", () => {
        const parsed = parseDisplayTime(input.value)
        if (parsed === null) {
          this.deps.showToast("时间格式无效，请输入如 01:25 或 85", "error")
          this.render()
          return
        }
        if (which === "start") this.startSec = parsed
        else this.endSec = parsed
        this.render()
      })

      const minusBtn = document.createElement("button")
      minusBtn.type = "button"
      minusBtn.className = "bs-step-btn"
      minusBtn.textContent = "-1s"
      minusBtn.disabled = this.busy
      minusBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.adjustPoint(which, -1)
      })

      const plusBtn = document.createElement("button")
      plusBtn.type = "button"
      plusBtn.className = "bs-step-btn"
      plusBtn.textContent = "+1s"
      plusBtn.disabled = this.busy
      plusBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.adjustPoint(which, 1)
      })

      const nowBtn = document.createElement("button")
      nowBtn.type = "button"
      nowBtn.className = "bs-step-btn accent"
      nowBtn.textContent = setNowLabel
      nowBtn.title = setNowTitle
      nowBtn.disabled = this.busy
      nowBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        if (which === "start") this.setStartToCurrent()
        else this.setEndToCurrent()
      })

      grp.append(lbl, input, minusBtn, plusBtn, nowBtn)
      return grp
    }

    const arrow = document.createElement("span")
    arrow.className = "bs-point-arrow"
    arrow.textContent = "──▶"

    points.append(
      buildPointGroup(
        "起点 A",
        this.startSec,
        "start",
        "设为当前 [",
        "设为当前播放时间 (快捷键 [)"
      ),
      arrow,
      buildPointGroup(
        "终点 B",
        this.endSec,
        "end",
        "设为当前 ]",
        "设为当前播放时间 (快捷键 ])"
      )
    )

    const foot = document.createElement("div")
    foot.className = "bs-clip-foot"

    const statusDiv = document.createElement("div")
    statusDiv.className = "bs-clip-status"
    if (validation.valid) {
      const durWrap = document.createElement("span")
      durWrap.append(document.createTextNode("已选时长："))
      const strong = document.createElement("strong")
      strong.textContent = formatDisplayTime(validation.durationSec)
      durWrap.appendChild(strong)
      statusDiv.appendChild(durWrap)
    } else {
      const errSpan = document.createElement("span")
      errSpan.className = "bs-clip-err"
      errSpan.textContent = validation.reason ?? "区间无效"
      statusDiv.appendChild(errSpan)
    }

    if (hasDash && !this.busy) {
      const toggleEngineBtn = document.createElement("button")
      toggleEngineBtn.type = "button"
      toggleEngineBtn.className = "bs-link-btn"
      toggleEngineBtn.textContent = isRecorder ? "切回 DASH MP4" : "切换本地录制 (WebM)"
      toggleEngineBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.preferredEngine = isRecorder ? "dash" : "recorder"
        this.fallbackHint = null
        this.render()
      })
      statusDiv.appendChild(toggleEngineBtn)
    }

    const actionsDiv = document.createElement("div")
    actionsDiv.className = "bs-clip-actions"
    if (this.busy) {
      const cancelBtn = document.createElement("button")
      cancelBtn.type = "button"
      cancelBtn.className = "bs-btn danger-ghost"
      cancelBtn.textContent = "取消"
      cancelBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.cancelActiveJob()
        this.deps.showToast("已取消片段截取", "info")
        this.render()
      })
      actionsDiv.appendChild(cancelBtn)
    } else {
      const exportBtn = document.createElement("button")
      exportBtn.type = "button"
      exportBtn.className = "bs-btn primary"
      exportBtn.textContent = isRecorder
        ? "💾 本地录制保存 (WebM)"
        : "💾 保存片段 (MP4)"
      exportBtn.disabled = !validation.valid
      exportBtn.addEventListener("click", (e) => {
        // P0-2: Privileged export entrypoint strictly requires a trusted user gesture
        if (!e.isTrusted) return
        e.stopPropagation()
        void this.startExport(false)
      })
      actionsDiv.appendChild(exportBtn)
    }

    foot.append(statusDiv, actionsDiv)
    this.barEl.append(head, points, foot)

    if (this.progress) {
      const progDiv = document.createElement("div")
      progDiv.className = "bs-clip-progress"
      const track = document.createElement("div")
      track.className = "bs-progress-track"
      const fill = document.createElement("div")
      fill.className = "bs-progress-fill"
      const safePct = Math.max(0, Math.min(100, Math.round(this.progress.percent)))
      fill.style.width = `${safePct}%`
      track.appendChild(fill)

      const progText = document.createElement("span")
      progText.className = "bs-progress-text"
      progText.textContent = `${safePct}% · ${this.progress.message}`
      progDiv.append(track, progText)
      this.barEl.appendChild(progDiv)
    }

    if (this.fallbackHint) {
      const fbDiv = document.createElement("div")
      fbDiv.className = "bs-clip-fallback"
      const fbText = document.createElement("span")
      fbText.textContent = this.fallbackHint
      const fbBtn = document.createElement("button")
      fbBtn.type = "button"
      fbBtn.className = "bs-step-btn accent"
      fbBtn.textContent = "使用本地录制 (WebM)"
      fbBtn.addEventListener("click", (e) => {
        if (!e.isTrusted) return
        e.stopPropagation()
        void this.startExport(true)
      })
      fbDiv.append(fbText, fbBtn)
      this.barEl.appendChild(fbDiv)
    }
  }
}
