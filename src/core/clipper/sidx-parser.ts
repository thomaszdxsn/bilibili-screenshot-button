import type { CapturedPlayInfo, DashStreamInfo } from "./types"

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

export interface Mp4BoxHeader {
  type: string
  offset: number
  headerSize: number
  size: number
  end: number
}

export interface ByteRange {
  start: number
  end: number
}

export interface SidxSegment {
  index: number
  referenceType: number
  size: number
  byteStart: number
  byteEnd: number
  durationTicks: number
  startTimeTicks: number
  endTimeTicks: number
  startTimeSec: number
  endTimeSec: number
  startsWithSap: boolean
  sapType: number
  sapDeltaTime: number
  sapDeltaSec: number
}

export interface ParsedSidx {
  version: number
  referenceId: number
  timescale: number
  earliestPresentationTime: number
  firstOffset: number
  sidxBoxStart: number
  sidxBoxEnd: number
  segments: SidxSegment[]
}

export interface SelectedSegmentRange {
  startIdx: number
  endIdx: number
  segments: SidxSegment[]
  byteStart: number
  byteEnd: number
  actualStartSec: number
  actualEndSec: number
  snappedToKeyframe: boolean
}

export function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) >>> 0) +
    ((buf[offset + 1] << 16) >>> 0) +
    ((buf[offset + 2] << 8) >>> 0) +
    buf[offset + 3]
  )
}

export function readInt32BE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] << 24) |
    (buf[offset + 1] << 16) |
    (buf[offset + 2] << 8) |
    buf[offset + 3]
  )
}

export function readUint64BigIntBE(buf: Uint8Array, offset: number): bigint {
  const high = BigInt(readUint32BE(buf, offset))
  const low = BigInt(readUint32BE(buf, offset + 4))
  return (high << 32n) | low
}

export function readUint64BE(buf: Uint8Array, offset: number): number {
  const v = readUint64BigIntBE(buf, offset)
  if (v > MAX_SAFE_BIGINT) {
    throw new Error("64 位媒体偏移超出安全整数范围")
  }
  return Number(v)
}

export function readFourCC(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(
    buf[offset],
    buf[offset + 1],
    buf[offset + 2],
    buf[offset + 3]
  )
}

function toSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > MAX_SAFE_BIGINT) {
    throw new Error(`${label} 超出安全整数范围`)
  }
  return Number(value)
}

export function parseBoxes(
  buf: Uint8Array,
  startOffset = 0,
  endOffset = buf.length
): Mp4BoxHeader[] {
  const boxes: Mp4BoxHeader[] = []
  let pos = startOffset
  while (pos + 8 <= endOffset) {
    let size = readUint32BE(buf, pos)
    const type = readFourCC(buf, pos + 4)
    let headerSize = 8

    if (size === 1) {
      if (pos + 16 > endOffset) break
      const bigSize = readUint64BigIntBE(buf, pos + 8)
      if (bigSize > MAX_SAFE_BIGINT) break
      size = Number(bigSize)
      headerSize = 16
    } else if (size === 0) {
      size = endOffset - pos
    }

    if (size < headerSize || pos + size > endOffset) {
      break
    }

    boxes.push({
      type,
      offset: pos,
      headerSize,
      size,
      end: pos + size
    })
    pos += size
  }
  return boxes
}

export function parseByteRangeString(rangeStr?: string): ByteRange | null {
  if (!rangeStr) return null
  const match = rangeStr.trim().match(/^(\d+)-(\d+)$/)
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start
  ) {
    return null
  }
  return { start, end }
}

/**
 * Strictly parses an ISO-BMFF `sidx` (Segment Index) box:
 * - Only accepts version 0 and version 1
 * - Uses BigInt for all 64-bit offsets and cumulative byte/time arithmetic
 * - Rejects truncated entries, zero-sized/zero-duration references, multi-level (referenceType=1)
 *   or multiple top-level `sidx` boxes so callers fall back cleanly rather than emitting partial clips.
 */
export function parseSidxBox(buf: Uint8Array, bufferFileOffset = 0): ParsedSidx {
  if (!Number.isSafeInteger(bufferFileOffset) || bufferFileOffset < 0) {
    throw new Error("sidx 文件偏移无效")
  }

  const boxes = parseBoxes(buf, 0, buf.length)
  const sidxBoxes = boxes.filter((b) => b.type === "sidx")
  if (sidxBoxes.length === 0) {
    throw new Error("未在视频流中找到有效的 sidx 索引头")
  }
  if (sidxBoxes.length > 1) {
    throw new Error("当前流为多段分散 sidx 结构，建议使用本地录制模式")
  }

  const sidx = sidxBoxes[0]
  let pos = sidx.offset + sidx.headerSize
  if (pos + 12 > sidx.end) {
    throw new Error("sidx 索引头长度异常")
  }

  const version = buf[pos]
  if (version !== 0 && version !== 1) {
    throw new Error(`不支持的 sidx 版本 (${version})`)
  }
  pos += 4 // version (1) + flags (3)

  const referenceId = readUint32BE(buf, pos)
  pos += 4
  const timescale = readUint32BE(buf, pos)
  pos += 4

  if (timescale <= 0) {
    throw new Error("sidx timescale 无效")
  }

  let earliestPresentationTimeBig: bigint
  let firstOffsetBig: bigint

  if (version === 0) {
    if (pos + 12 > sidx.end) throw new Error("sidx v0 数据截断")
    earliestPresentationTimeBig = BigInt(readUint32BE(buf, pos))
    pos += 4
    firstOffsetBig = BigInt(readUint32BE(buf, pos))
    pos += 4
  } else {
    if (pos + 20 > sidx.end) throw new Error("sidx v1 数据截断")
    earliestPresentationTimeBig = readUint64BigIntBE(buf, pos)
    pos += 8
    firstOffsetBig = readUint64BigIntBE(buf, pos)
    pos += 8
  }

  pos += 2 // reserved
  const referenceCount = (buf[pos] << 8) | buf[pos + 1]
  pos += 2

  if (referenceCount === 0) {
    throw new Error("sidx 不包含任何媒体分片条目")
  }
  if (pos + referenceCount * 12 > sidx.end) {
    throw new Error("sidx 分片引用表截断不完整")
  }

  const sidxBoxStartBig = BigInt(bufferFileOffset) + BigInt(sidx.offset)
  const sidxBoxEndBig = BigInt(bufferFileOffset) + BigInt(sidx.end)

  const segments: SidxSegment[] = []
  let byteCursor = sidxBoxEndBig + firstOffsetBig
  let timeCursor = earliestPresentationTimeBig

  for (let i = 0; i < referenceCount; i++) {
    const word0 = readUint32BE(buf, pos)
    const subsegmentDuration = readUint32BE(buf, pos + 4)
    const word2 = readUint32BE(buf, pos + 8)
    pos += 12

    const referenceType = (word0 >>> 31) & 1
    if (referenceType !== 0) {
      throw new Error("不支持多级嵌套 sidx 索引，请切换至本地录制模式")
    }

    const referencedSize = word0 & 0x7fffffff
    if (referencedSize === 0 || subsegmentDuration === 0) {
      throw new Error("sidx 包含零长度或零时长的无效分片条目")
    }

    const startsWithSap = ((word2 >>> 31) & 1) === 1
    const sapType = (word2 >>> 28) & 0x7
    const sapDeltaTime = word2 & 0x0fffffff

    const segByteStartBig = byteCursor
    const segByteEndBig = byteCursor + BigInt(referencedSize) - 1n
    const startTicksBig = timeCursor
    const endTicksBig = timeCursor + BigInt(subsegmentDuration)

    const byteStart = toSafeNumber(segByteStartBig, "分片起始字节")
    const byteEnd = toSafeNumber(segByteEndBig, "分片结束字节")
    const startTimeTicks = toSafeNumber(startTicksBig, "分片起始时间戳")
    const endTimeTicks = toSafeNumber(endTicksBig, "分片结束时间戳")

    segments.push({
      index: i,
      referenceType,
      size: referencedSize,
      byteStart,
      byteEnd,
      durationTicks: subsegmentDuration,
      startTimeTicks,
      endTimeTicks,
      startTimeSec: startTimeTicks / timescale,
      endTimeSec: endTimeTicks / timescale,
      startsWithSap,
      sapType,
      sapDeltaTime,
      sapDeltaSec: sapDeltaTime / timescale
    })

    byteCursor = segByteEndBig + 1n
    timeCursor = endTicksBig
  }

  return {
    version,
    referenceId,
    timescale,
    earliestPresentationTime: toSafeNumber(
      earliestPresentationTimeBig,
      "earliest_presentation_time"
    ),
    firstOffset: toSafeNumber(firstOffsetBig, "first_offset"),
    sidxBoxStart: toSafeNumber(sidxBoxStartBig, "sidxBoxStart"),
    sidxBoxEnd: toSafeNumber(sidxBoxEndBig, "sidxBoxEnd"),
    segments
  }
}

function isUsableRandomAccessSegment(seg: SidxSegment): boolean {
  // ISO/IEC 14496-12: starts_with_SAP === 1 with SAP_type 0 (unspecified/FFmpeg default) or 1..3
  // denotes a valid random-access start; reject starts_with_SAP === 0 or open/non-RAP types (> 3).
  return seg.startsWithSap && seg.sapType <= 3
}

/**
 * Selects the contiguous slice of `sidx` subsegments covering `[startSec, endSec]`,
 * snapping the start boundary backward to the nearest usable RAP/I-Frame (`startsWithSap` + valid `sapType`).
 * Rejects explicitly if no usable RAP exists at or before `startSec`.
 */
export function selectSegmentsForRange(
  segments: readonly SidxSegment[],
  startSec: number,
  endSec: number,
  options: { snapToleranceSec?: number; requireSap?: boolean; endToleranceSec?: number } = {}
): SelectedSegmentRange {
  if (segments.length === 0) {
    throw new Error("分段列表为空")
  }
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    throw new Error("时间区间无效")
  }

  const tolerance = options.snapToleranceSec ?? 0
  const endTolerance = options.endToleranceSec ?? 0.5
  const requireSap = options.requireSap ?? true

  // P1-5: Reject incomplete sidx coverage instead of silently jumping forward or truncating the end
  if (segments[0].startTimeSec > startSec + tolerance + 1e-6) {
    throw new Error("sidx 索引未覆盖所选起点区间，请切换本地录制模式")
  }
  if (segments[segments.length - 1].endTimeSec < endSec - endTolerance) {
    throw new Error("sidx 索引未覆盖所选终点区间，请切换本地录制模式")
  }

  // Locate the segment covering `startSec`
  let candidateStart = 0
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].startTimeSec <= startSec + tolerance + 1e-6) {
      candidateStart = i
    } else {
      break
    }
  }

  let startIdx = candidateStart
  if (requireSap) {
    while (startIdx >= 0 && !isUsableRandomAccessSegment(segments[startIdx])) {
      startIdx--
    }
    if (startIdx < 0) {
      throw new Error("所选起点之前未找到可用关键帧 (SAP/RAP)，请切换本地录制模式")
    }
  }

  // Locate the first segment whose end covers `endSec`
  let endIdx = segments.length - 1
  for (let i = startIdx; i < segments.length; i++) {
    if (segments[i].endTimeSec >= endSec - 1e-6) {
      endIdx = i
      break
    }
  }
  if (endIdx < startIdx) {
    endIdx = startIdx
  }

  const selected = segments.slice(startIdx, endIdx + 1)
  return {
    startIdx,
    endIdx,
    segments: selected,
    byteStart: selected[0].byteStart,
    byteEnd: selected[selected.length - 1].byteEnd,
    actualStartSec: selected[0].startTimeSec,
    actualEndSec: selected[selected.length - 1].endTimeSec,
    snappedToKeyframe: isUsableRandomAccessSegment(selected[0])
  }
}

function getCodecPriority(codecs: string): number {
  const c = codecs.toLowerCase()
  if (c.startsWith("avc1")) return 3
  if (c.startsWith("hev1") || c.startsWith("hvc1")) return 2
  if (c.startsWith("av01")) return 1
  return 0
}

export function formatDashQualityLabel(stream: DashStreamInfo): string {
  if (stream.qualityLabel && stream.qualityLabel.trim()) {
    return stream.qualityLabel.trim()
  }
  switch (stream.id) {
    case 120:
      return "4K"
    case 116:
      return "1080P60"
    case 112:
      return "1080P+"
    case 80:
      return "1080P"
    case 74:
      return "720P60"
    case 64:
      return "720P"
    case 32:
      return "480P"
    case 16:
      return "360P"
    default:
      break
  }
  if (typeof stream.height === "number" && stream.height > 0) {
    return `${stream.height}P`
  }
  return stream.id > 0 ? `Q${stream.id}` : "SD"
}

function getStreamQualityRank(stream: DashStreamInfo): number {
  const height = typeof stream.height === "number" && stream.height > 0 ? stream.height : 0
  const width = typeof stream.width === "number" && stream.width > 0 ? stream.width : 0
  // Prefer higher pixel resolution, then higher Bilibili qn ID (e.g. 1080P60 > 1080P)
  return height * 1_000_000 + width * 100 + (stream.id || 0)
}

/**
 * Groups valid DASH video representations by quality tier (preferring `id`, falling back to
 * `height`), picking the best codec (`avc1 > hvc1/hev1 > av01`) and highest bandwidth within
 * each tier, and returns tiers ordered from highest to lowest quality.
 */
export function groupBestDashVideoQualities(
  videos: readonly DashStreamInfo[]
): DashStreamInfo[] {
  const valid = videos.filter((v) => Boolean(v.baseUrl))
  if (valid.length === 0) return []

  const groups = new Map<string, DashStreamInfo[]>()
  for (const v of valid) {
    const key = v.id > 0 ? `id:${v.id}` : `h:${v.height ?? 0}x${v.width ?? 0}`
    const bucket = groups.get(key)
    if (bucket) bucket.push(v)
    else groups.set(key, [v])
  }

  const representatives: DashStreamInfo[] = []
  for (const bucket of groups.values()) {
    bucket.sort((a, b) => {
      const codecDiff = getCodecPriority(b.codecs) - getCodecPriority(a.codecs)
      if (codecDiff !== 0) return codecDiff
      return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
    })
    const best = bucket[0]
    representatives.push({
      ...best,
      qualityLabel: formatDashQualityLabel(best)
    })
  }

  representatives.sort((a, b) => {
    const qDiff = getStreamQualityRank(b) - getStreamQualityRank(a)
    if (qDiff !== 0) return qDiff
    const codecDiff = getCodecPriority(b.codecs) - getCodecPriority(a.codecs)
    if (codecDiff !== 0) return codecDiff
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
  })

  return representatives
}

export function selectBestDashStreams(
  playInfo: CapturedPlayInfo,
  currentVideoWidth: number,
  currentVideoHeight: number,
  preferredStreamId?: number
): { video: DashStreamInfo; audio: DashStreamInfo | null; hasDeclaredAudio: boolean } | null {
  const dash = playInfo.dash
  if (!dash || dash.video.length === 0) return null

  const validVideos = dash.video.filter((v) => Boolean(v.baseUrl))
  if (validVideos.length === 0) return null

  let candidateVideos = validVideos
  if (typeof preferredStreamId === "number" && Number.isSafeInteger(preferredStreamId) && preferredStreamId > 0) {
    const matched = validVideos.filter((v) => v.id === preferredStreamId)
    if (matched.length > 0) {
      candidateVideos = matched
    }
  }

  const targetPixels =
    currentVideoWidth > 0 && currentVideoHeight > 0
      ? currentVideoWidth * currentVideoHeight
      : 0

  const sortedVideos = [...candidateVideos].sort((a, b) => {
    const aExact =
      currentVideoWidth > 0 &&
      currentVideoHeight > 0 &&
      a.width === currentVideoWidth &&
      a.height === currentVideoHeight
        ? 1
        : 0
    const bExact =
      currentVideoWidth > 0 &&
      currentVideoHeight > 0 &&
      b.width === currentVideoWidth &&
      b.height === currentVideoHeight
        ? 1
        : 0
    if (aExact !== bExact) return bExact - aExact

    if (targetPixels > 0) {
      const aDiff = Math.abs((a.width ?? 0) * (a.height ?? 0) - targetPixels)
      const bDiff = Math.abs((b.width ?? 0) * (b.height ?? 0) - targetPixels)
      if (aDiff !== bDiff) return aDiff - bDiff
    } else {
      // When no target resolution is provided, prefer the highest available public quality tier first
      const qDiff = getStreamQualityRank(b) - getStreamQualityRank(a)
      if (qDiff !== 0) return qDiff
    }

    const codecDiff = getCodecPriority(b.codecs) - getCodecPriority(a.codecs)
    if (codecDiff !== 0) return codecDiff

    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
  })

  const hasDeclaredAudio = dash.rawHadAudio === true || dash.audio.length > 0
  const validAudios = dash.audio.filter((a) => Boolean(a.baseUrl))
  const sortedAudios = [...validAudios].sort((a, b) => {
    const aAac = a.codecs.toLowerCase().startsWith("mp4a") ? 1 : 0
    const bAac = b.codecs.toLowerCase().startsWith("mp4a") ? 1 : 0
    if (aAac !== bAac) return bAac - aAac
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
  })

  return {
    video: sortedVideos[0],
    audio: sortedAudios[0] ?? null,
    hasDeclaredAudio
  }
}
