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
  isGrantExpiredError,
  requestClipPermissions,
  requestVerifiedPublicMedia,
  type PublicMediaGrantResponse,
  type VerifiedPublicMediaGrantResponse
} from "../../core/clipper/dash-clipper"
import { recordVideoClipToWebm } from "../../core/clipper/recorder-clipper"
import type { ClipProgress } from "../../core/clipper/types"

export interface MediaIdentitySnapshot {
  videoEl: HTMLVideoElement | null
  videoSrc?: string
  href: string
  videoKey: string
  bvid: string
  routeGeneration: number
}

export interface ClipControllerDeps {
  getVideo: () => HTMLVideoElement | null
  getMediaSnapshot: () => MediaIdentitySnapshot
  getOverlayRoot: () => ShadowRoot
  isDrmDetected: () => boolean
  showToast: (message: string, variant?: "success" | "info" | "error") => void
  /** Injectable hooks for deterministic unit tests */
  verifyPublicMedia?: (
    targetWidth: number,
    targetHeight: number
  ) => Promise<PublicMediaGrantResponse>
  checkPermissions?: typeof checkClipPermissions
  requestPermissions?: typeof requestClipPermissions
  clipDash?: typeof clipDashStreamToMp4
  recordWebm?: typeof recordVideoClipToWebm
  downloadClip?: (blob: Blob, filename: string) => void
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

export class ClipBarController {
  private open = false
  private startSec = 0
  private endSec = 15
  private busy = false
  private verifyingMedia = false
  private verifyGeneration = 0
  private verifiedMedia: {
    snapshot: MediaIdentitySnapshot
    grant: VerifiedPublicMediaGrantResponse
  } | null = null
  private verificationError: string | null = null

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
    this.verificationError = null
    this.open = true
    this.render()
    void this.verifyCurrentMediaNow()
  }

  public async verifyCurrentMediaNow(): Promise<VerifiedPublicMediaGrantResponse | null> {
    const snapshot = this.deps.getMediaSnapshot()
    const video = snapshot.videoEl
    if (!video) {
      this.verificationError = "未找到视频播放器"
      this.render()
      return null
    }

    const existing = this.getVerifiedGrant()
    if (existing) {
      return existing
    }

    const myVerifyGen = ++this.verifyGeneration
    this.verifyingMedia = true
    this.verificationError = null
    this.render()

    const verifier = this.deps.verifyPublicMedia ?? requestVerifiedPublicMedia
    try {
      const res = await verifier(video.videoWidth, video.videoHeight)
      if (myVerifyGen !== this.verifyGeneration) return null
      if (!isSameMediaSnapshot(snapshot, this.deps.getMediaSnapshot())) return null

      if (!res.ok) {
        this.verifiedMedia = null
        this.verificationError = res.reason
        if (res.isComplianceBlock) {
          this.deps.showToast(res.reason, "info")
          this.close()
        }
        return null
      }

      this.verifiedMedia = { snapshot, grant: res }
      this.verificationError = null
      this.preferredEngine = res.hasDash && res.playInfo ? "dash" : "recorder"
      return res
    } catch (err) {
      if (myVerifyGen !== this.verifyGeneration) return null
      this.verifiedMedia = null
      this.verificationError =
        err instanceof Error ? err.message : "无法独立核验当前视频为公开投稿"
      return null
    } finally {
      if (myVerifyGen === this.verifyGeneration) {
        this.verifyingMedia = false
        this.render()
      }
    }
  }

  public close(): void {
    this.verifyGeneration++
    this.verifyingMedia = false
    this.cancelActiveJob()
    this.open = false
    this.fallbackHint = null
    this.verificationError = null
    this.progress = null
    if (this.barEl) {
      this.barEl.remove()
      this.barEl = null
    }
  }

  public onVideoRouteChanged(): void {
    this.verifiedMedia = null
    this.verifyGeneration++
    if (this.busy || this.open) {
      this.close()
    }
  }

  public onDrmOrMediaInvalidated(reason?: string): void {
    this.verifiedMedia = null
    this.verifyGeneration++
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

  private hasVerifiedDash(): boolean {
    const grant = this.getVerifiedGrant()
    return Boolean(grant && grant.hasDash && grant.playInfo)
  }

  private getStreamQualityLabel(): string {
    if (this.verifyingMedia) {
      return "正在独立核验公开流..."
    }
    const grant = this.getVerifiedGrant()
    if (!grant) {
      return "未完成公开视频核验"
    }
    if (this.preferredEngine === "recorder" || !grant.hasDash || !grant.playInfo) {
      return "已核验公开投稿 · 本地录制 (WebM)"
    }
    const track = grant.playInfo.dash?.video[0]
    const h = track?.height ?? this.deps.getVideo()?.videoHeight
    const safeH =
      typeof h === "number" && Number.isSafeInteger(h) && h > 0 && h <= 16384
        ? `${h}P `
        : ""
    return `已核验公开流 (${safeH}DASH MP4)`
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

  private verifyVideoMatchesPublicGrant(
    video: HTMLVideoElement,
    grant: VerifiedPublicMediaGrantResponse,
    initialSnapshot: MediaIdentitySnapshot
  ): { ok: true } | { ok: false; reason: string } {
    if (grant.isPublicUgc !== true) {
      return { ok: false, reason: "当前视频未通过后台公开投稿核验，已拒绝切片" }
    }
    const curSnapshot = this.deps.getMediaSnapshot()
    if (!isSameMediaSnapshot(initialSnapshot, curSnapshot)) {
      return { ok: false, reason: "当前视频源或页面分 P 已切换，已中止片段截取" }
    }
    if (curSnapshot.bvid.toLowerCase() !== grant.bvid.toLowerCase()) {
      return { ok: false, reason: "当前页面 BV 号与后台核验结果不一致，已拒绝切片" }
    }
    const compliance = this.getComplianceStatus()
    if (!compliance.allowed) {
      return { ok: false, reason: compliance.reason ?? "当前页面已不再允许切片" }
    }
    if (video.isConnected === false || video.readyState < 2) {
      return { ok: false, reason: "播放器视频源未就绪或已脱离页面，无法确认公开媒体来源" }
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
          reason: "播放器当前视频时长与公开投稿元数据不一致（可能为贴片广告、试看或切源），已拒绝录制"
        }
      }
    }
    return { ok: true }
  }

  public async exportClip(forceRecorder = false): Promise<void> {
    await this.startExport(forceRecorder)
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

    // Independently verify public UGC identity via Background SW before ANY engine (DASH or WebM)!
    let grant = this.getVerifiedGrant()
    if (!grant) {
      grant = await this.verifyCurrentMediaNow()
      if (!grant || !isSameMediaSnapshot(initialSnapshot, this.deps.getMediaSnapshot())) {
        if (this.verificationError) {
          this.deps.showToast(this.verificationError, "error")
        }
        return
      }
    }

    const sourceCheck = this.verifyVideoMatchesPublicGrant(video, grant, initialSnapshot)
    if (!sourceCheck.ok) {
      this.deps.showToast(sourceCheck.reason, "error")
      return
    }

    const effectiveDuration =
      grant.authoritativeDurationSec > 0
        ? Math.min(
            grant.authoritativeDurationSec,
            Number.isFinite(video.duration) && video.duration > 0
              ? video.duration
              : grant.authoritativeDurationSec
          )
        : video.duration

    const validation = validateClipRange(this.startSec, this.endSec, effectiveDuration)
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
      forceRecorder || this.preferredEngine === "recorder" || !grant.hasDash || !grant.playInfo

    const checkPerms = this.deps.checkPermissions ?? checkClipPermissions
    const reqPerms = this.deps.requestPermissions ?? requestClipPermissions
    const runDash = this.deps.clipDash ?? clipDashStreamToMp4
    const runRecorder = this.deps.recordWebm ?? recordVideoClipToWebm
    const doDownload = this.deps.downloadClip ?? downloadBlob

    try {
      if (!useRecorder && grant.playInfo) {
        this.progress = {
          phase: "permission",
          percent: 3,
          message: "正在检查 B 站视频 CDN 按需授权状态..."
        }
        this.render()

        this.activePermissionWaiterId = waiterId
        let perm = await checkPerms()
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
          perm = await reqPerms(waiterId)
          if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
          this.activePermissionWaiterId = null
        }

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

        let activeGrant: VerifiedPublicMediaGrantResponse = grant
        let result: Awaited<ReturnType<typeof clipDashStreamToMp4>> | null = null

        for (let attempt = 0; attempt < 2; attempt++) {
          if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
          if (!activeGrant.playInfo) {
            throw new Error("未检测到可切片的公开 DASH 流")
          }
          try {
            result = await runDash({
              grantId: activeGrant.grantId,
              playInfo: activeGrant.playInfo,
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
            break
          } catch (dashErr) {
            if (attempt === 0 && isGrantExpiredError(dashErr)) {
              // Controlled 1x auto re-verification on MV3 SW restart / TTL expiry / LRU eviction
              this.verifiedMedia = null
              if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
              const retryCompliance = this.getComplianceStatus()
              if (!retryCompliance.allowed) {
                this.deps.showToast(retryCompliance.reason ?? "当前页面已不再允许切片", "info")
                this.close()
                return
              }
              this.progress = {
                phase: "permission",
                percent: 5,
                message: "后台核验凭证已过期，正在自动重新核验公开流..."
              }
              this.render()
              const refreshed = await this.verifyCurrentMediaNow()
              if (!this.isJobOwner(myGen, controller, initialSnapshot)) return
              if (!refreshed || !refreshed.hasDash || !refreshed.playInfo) {
                throw new Error(
                  this.verificationError || "自动重新核验公开 DASH 流失败，请稍后重试"
                )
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
                this.preferredEngine = "recorder"
                this.fallbackHint =
                  "CDN 切片权限已撤销，可切换至「本地播放录制模式 (WebM)」。"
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
        this.deps.showToast(
          `✓ 已保存 MP4 片段 (${formatDisplayTime(result.actualStartSec)} - ${formatDisplayTime(
            result.actualEndSec
          )})`,
          "success"
        )
      } else {
        // Re-verify video element still matches verified public UGC grant right before WebM capture
        const preWebmCheck = this.verifyVideoMatchesPublicGrant(video, grant, initialSnapshot)
        if (!preWebmCheck.ok) {
          this.deps.showToast(preWebmCheck.reason, "error")
          return
        }

        const result = await runRecorder({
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
        doDownload(result.blob, filename)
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
    const grant = this.getVerifiedGrant()
    const effectiveDur = grant?.authoritativeDurationSec || video?.duration
    const validation = validateClipRange(this.startSec, this.endSec, effectiveDur)
    const hasDash = this.hasVerifiedDash()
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
    if (this.verificationError) {
      const errSpan = document.createElement("span")
      errSpan.className = "bs-clip-err"
      errSpan.textContent = this.verificationError
      const retryBtn = document.createElement("button")
      retryBtn.type = "button"
      retryBtn.className = "bs-link-btn"
      retryBtn.textContent = "重新核验"
      retryBtn.addEventListener("click", (e) => {
        e.stopPropagation()
        void this.verifyCurrentMediaNow()
      })
      statusDiv.append(errSpan, retryBtn)
    } else if (validation.valid) {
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
      exportBtn.textContent = this.verifyingMedia
        ? "核验中..."
        : isRecorder
          ? "💾 本地录制保存 (WebM)"
          : "💾 保存片段 (MP4)"
      exportBtn.disabled =
        this.verifyingMedia || !validation.valid || Boolean(this.verificationError) || !grant
      exportBtn.addEventListener("click", (e) => {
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

    if (this.fallbackHint && grant) {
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
