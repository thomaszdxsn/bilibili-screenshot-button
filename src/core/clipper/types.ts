export interface DashStreamInfo {
  id: number
  baseUrl: string
  backupUrls?: string[]
  codecs: string
  mimeType: string
  width?: number
  height?: number
  bandwidth?: number
  frameRate?: string
  qualityLabel?: string
  initializationRange?: string
  indexRange?: string
}

export interface CapturedPlayInfo {
  pageUrl: string
  bvid: string
  cid?: number
  routeGeneration: number
  durationSec: number
  isDrm: boolean
  dash?: {
    durationSec: number
    /** True if the raw Bilibili playurl payload declared any audio track BEFORE bridge filtering. */
    rawHadAudio: boolean
    /** Optional quality IDs reported by Bilibili public playurl `accept_quality`. */
    acceptQualities?: number[]
    video: DashStreamInfo[]
    audio: DashStreamInfo[]
  }
  hasDurlOnly?: boolean
  capturedAt: number
}

export interface ClipProgress {
  phase: "permission" | "index" | "fetch" | "mux" | "record"
  percent: number
  message: string
  elapsedSec?: number
  totalSec?: number
}

export interface ClipResult {
  blob: Blob
  ext: "mp4" | "webm"
  actualStartSec: number
  actualEndSec: number
  engine: "dash-remux" | "media-recorder"
}
