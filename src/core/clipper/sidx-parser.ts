import type { CapturedPlayInfo, DashStreamInfo } from "./types"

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

export function readUint64BE(buf: Uint8Array, offset: number): number {
  const high = readUint32BE(buf, offset)
  const low = readUint32BE(buf, offset + 4)
  return high * 4294967296 + low
}

export function readFourCC(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(
    buf[offset],
    buf[offset + 1],
    buf[offset + 2],
    buf[offset + 3]
  )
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
      size = readUint64BE(buf, pos + 8)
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
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null
  }
  return { start, end }
}

/**
 * Parses an ISO-BMFF `sidx` (Segment Index) box.
 * `bufferFileOffset` is the absolute byte offset in the media resource where `buf[0]` starts.
 */
export function parseSidxBox(buf: Uint8Array, bufferFileOffset = 0): ParsedSidx {
  const boxes = parseBoxes(buf, 0, buf.length)
  const sidx = boxes.find((b) => b.type === "sidx")
  if (!sidx) {
    throw new Error("未在视频流中找到有效的 sidx 索引头")
  }

  let pos = sidx.offset + sidx.headerSize
  if (pos + 12 > sidx.end) {
    throw new Error("sidx 索引头长度异常")
  }

  const version = buf[pos]
  pos += 4 // version (1) + flags (3)

  const referenceId = readUint32BE(buf, pos)
  pos += 4
  const timescale = readUint32BE(buf, pos)
  pos += 4

  if (timescale <= 0) {
    throw new Error("sidx timescale 无效")
  }

  let earliestPresentationTime: number
  let firstOffset: number

  if (version === 0) {
    if (pos + 12 > sidx.end) throw new Error("sidx v0 数据截断")
    earliestPresentationTime = readUint32BE(buf, pos)
    pos += 4
    firstOffset = readUint32BE(buf, pos)
    pos += 4
  } else {
    if (pos + 20 > sidx.end) throw new Error("sidx v1 数据截断")
    earliestPresentationTime = readUint64BE(buf, pos)
    pos += 8
    firstOffset = readUint64BE(buf, pos)
    pos += 8
  }

  pos += 2 // reserved
  const referenceCount = (buf[pos] << 8) | buf[pos + 1]
  pos += 2

  const sidxBoxStart = bufferFileOffset + sidx.offset
  const sidxBoxEnd = bufferFileOffset + sidx.end

  const segments: SidxSegment[] = []
  let byteCursor = sidxBoxEnd + firstOffset
  let timeCursor = earliestPresentationTime

  for (let i = 0; i < referenceCount; i++) {
    if (pos + 12 > sidx.end) break
    const word0 = readUint32BE(buf, pos)
    const subsegmentDuration = readUint32BE(buf, pos + 4)
    const word2 = readUint32BE(buf, pos + 8)
    pos += 12

    const referenceType = (word0 >>> 31) & 1
    const referencedSize = word0 & 0x7fffffff
    const startsWithSap = ((word2 >>> 31) & 1) === 1
    const sapType = (word2 >>> 28) & 0x7
    const sapDeltaTime = word2 & 0x0fffffff

    const byteStart = byteCursor
    const byteEnd = byteCursor + referencedSize - 1
    const startTimeTicks = timeCursor
    const endTimeTicks = timeCursor + subsegmentDuration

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
      sapDeltaTime
    })

    byteCursor += referencedSize
    timeCursor = endTimeTicks
  }

  if (segments.length === 0) {
    throw new Error("sidx 不包含任何媒体分片条目")
  }

  return {
    version,
    referenceId,
    timescale,
    earliestPresentationTime,
    firstOffset,
    sidxBoxStart,
    sidxBoxEnd,
    segments
  }
}

/**
 * Selects the contiguous slice of `sidx` subsegments covering `[startSec, endSec]`,
 * snapping the start boundary backward to the nearest RAP/I-Frame (`startsWithSap === true`)
 * so the exported clip never opens on a black/corrupted P-frame.
 */
export function selectSegmentsForRange(
  segments: readonly SidxSegment[],
  startSec: number,
  endSec: number,
  options: { snapToleranceSec?: number } = {}
): SelectedSegmentRange {
  if (segments.length === 0) {
    throw new Error("分段列表为空")
  }
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    throw new Error("时间区间无效")
  }

  const tolerance = options.snapToleranceSec ?? 0

  // Locate the segment covering `startSec` (with optional forward tolerance for audio/video boundary jitter)
  let candidateStart = 0
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].startTimeSec <= startSec + tolerance + 1e-6) {
      candidateStart = i
    } else {
      break
    }
  }

  // Snap backward to the nearest keyframe / SAP boundary
  let startIdx = candidateStart
  while (startIdx > 0 && !segments[startIdx].startsWithSap) {
    startIdx--
  }
  const snappedToKeyframe = segments[startIdx].startsWithSap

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
    snappedToKeyframe
  }
}

function getCodecPriority(codecs: string): number {
  const c = codecs.toLowerCase()
  if (c.startsWith("avc1")) return 3 // Highest universal compatibility across players
  if (c.startsWith("hev1") || c.startsWith("hvc1")) return 2
  if (c.startsWith("av01")) return 1
  return 0
}

export function selectBestDashStreams(
  playInfo: CapturedPlayInfo,
  currentVideoWidth: number,
  currentVideoHeight: number
): { video: DashStreamInfo; audio: DashStreamInfo | null } | null {
  const dash = playInfo.dash
  if (!dash || dash.video.length === 0) return null

  const validVideos = dash.video.filter((v) => Boolean(v.baseUrl))
  if (validVideos.length === 0) return null

  const targetPixels =
    currentVideoWidth > 0 && currentVideoHeight > 0
      ? currentVideoWidth * currentVideoHeight
      : 0

  const sortedVideos = [...validVideos].sort((a, b) => {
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
    }

    const codecDiff = getCodecPriority(b.codecs) - getCodecPriority(a.codecs)
    if (codecDiff !== 0) return codecDiff

    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
  })

  const validAudios = dash.audio.filter((a) => Boolean(a.baseUrl))
  const sortedAudios = [...validAudios].sort((a, b) => {
    const aAac = a.codecs.toLowerCase().startsWith("mp4a") ? 1 : 0
    const bAac = b.codecs.toLowerCase().startsWith("mp4a") ? 1 : 0
    if (aAac !== bAac) return bAac - aAac
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
  })

  return {
    video: sortedVideos[0],
    audio: sortedAudios[0] ?? null
  }
}
