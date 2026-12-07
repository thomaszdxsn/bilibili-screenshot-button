import { t } from "../../shared/i18n"
import { formatDashQualityLabel } from "./sidx-parser"
import type { DashStreamInfo } from "./types"

/** Player height must exceed public max by this many pixels before we treat it as a higher live rendition. */
export const PUBLIC_QUALITY_CAP_PLAYER_SLACK_PX = 60

const VIDEO_QN_MAX = 1000

export function maxAcceptVideoQn(acceptQualities?: readonly number[] | null): number | null {
  if (!acceptQualities || acceptQualities.length === 0) return null
  let max = 0
  for (const qn of acceptQualities) {
    if (!Number.isSafeInteger(qn) || qn <= 0 || qn >= VIDEO_QN_MAX) continue
    if (qn > max) max = qn
  }
  return max > 0 ? max : null
}

export function labelForQualityQn(qn: number): string {
  return formatDashQualityLabel({
    id: qn,
    baseUrl: "",
    codecs: "",
    mimeType: "video/mp4"
  })
}

export interface PublicQualityCapInput {
  maxPublicTrack: DashStreamInfo | null
  acceptQualities?: readonly number[] | null
  playerHeight: number
}

export interface PublicQualityCapState {
  capped: boolean
  maxPublicLabel: string
  higherLabel: string
}

function higherLabelForCap(
  maxPublicHeight: number,
  playerHeight: number,
  acceptQualities: readonly number[] | null | undefined,
  locale: "zh" | "en"
): string {
  if (maxPublicHeight > 0 && playerHeight > maxPublicHeight + PUBLIC_QUALITY_CAP_PLAYER_SLACK_PX) {
    return `${Math.round(playerHeight)}P`
  }
  const maxQn = maxAcceptVideoQn(acceptQualities)
  if (maxQn !== null) return labelForQualityQn(maxQn)
  return t("高清", "HD", locale)
}

export function resolvePublicQualityCap(
  input: PublicQualityCapInput,
  locale: "zh" | "en" = "zh"
): PublicQualityCapState | null {
  const track = input.maxPublicTrack
  if (!track) return null
  const maxPublicHeight = typeof track.height === "number" && track.height > 0 ? track.height : 0
  const maxPublicId = Number.isSafeInteger(track.id) && track.id > 0 ? track.id : 0
  const playerHeight =
    typeof input.playerHeight === "number" && Number.isFinite(input.playerHeight)
      ? input.playerHeight
      : 0
  const maxPublicLabel = formatDashQualityLabel(track)
  const playerAbovePublic =
    maxPublicHeight > 0 && playerHeight > maxPublicHeight + PUBLIC_QUALITY_CAP_PLAYER_SLACK_PX
  const maxAcceptQn = maxAcceptVideoQn(input.acceptQualities)
  const acceptAbovePublic = maxAcceptQn !== null && maxPublicId > 0 && maxAcceptQn > maxPublicId
  const capped = playerAbovePublic || acceptAbovePublic
  return {
    capped,
    maxPublicLabel,
    higherLabel: higherLabelForCap(maxPublicHeight, playerHeight, input.acceptQualities, locale)
  }
}

export function formatPublicQualityCapBannerText(
  locale: "zh" | "en",
  opts: {
    maxPublicLabel: string
    higherLabel: string
    compact: boolean
    canRecord?: boolean
  }
): string {
  const canRecord = opts.canRecord !== false
  if (opts.compact) {
    if (!canRecord) {
      return t(`公开最高 ${opts.maxPublicLabel}`, `Max ${opts.maxPublicLabel}`, locale)
    }
    return t(`公开最高 ${opts.maxPublicLabel} ·`, `Max ${opts.maxPublicLabel} ·`, locale)
  }
  if (!canRecord) {
    return t(
      `游客公开流最高 ${opts.maxPublicLabel}（不读 B 站登录态）`,
      `Guest Quick Save caps at ${opts.maxPublicLabel} (no account access)`,
      locale
    )
  }
  return t(
    `游客公开流最高 ${opts.maxPublicLabel}（不读 B 站登录态）· 需 ${opts.higherLabel} 原画请先切播放器画质`,
    `Guest Quick Save caps at ${opts.maxPublicLabel} · For ${opts.higherLabel}, switch player quality first`,
    locale
  )
}

export function formatPublicQualityCapSwitchLabel(locale: "zh" | "en"): string {
  return t("改用边播边录 →", "Record while playing →", locale)
}

export function formatPublicQualityCapControlHint(
  locale: "zh" | "en",
  maxPublicLabel: string,
  opts?: { capped?: boolean; canRecord?: boolean }
): string {
  const capped = opts?.capped !== false
  const canRecord = opts?.canRecord !== false
  if (!capped) {
    return t(`当前视频最高清晰度：${maxPublicLabel}`, `Video max quality: ${maxPublicLabel}`, locale)
  }
  if (!canRecord) {
    return t(
      `不读取 B 站登录态，公开快存最高仅支持 ${maxPublicLabel}`,
      `Does not read Bilibili login; public Quick Save caps at ${maxPublicLabel}.`,
      locale
    )
  }
  return t(
    `不读取 B 站登录态，公开快存最高仅支持 ${maxPublicLabel}；如需更高画质，请将播放器切至目标清晰度后改用边播边录`,
    `Does not read Bilibili login; public Quick Save caps at ${maxPublicLabel}. For higher quality, switch the player then record while playing.`,
    locale
  )
}

export function formatPublicQualityStaticHint(locale: "zh" | "en", maxPublicLabel: string): string {
  return formatPublicQualityCapControlHint(locale, maxPublicLabel, { capped: false, canRecord: false })
}

export function formatFirstQuickSavePermissionHint(
  locale: "zh" | "en",
  opts?: { compact?: boolean }
): string {
  if (opts?.compact) {
    return t("首次快速保存需授权", "First save asks permission", locale)
  }
  return t("首次快速保存需浏览器授权", "First Quick Save asks browser permission", locale)
}
