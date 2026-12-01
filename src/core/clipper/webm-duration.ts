// Structured EBML / Matroska / WebM duration parser (RFC 8794 / Matroska Spec).
// Hierarchically traverses EBML -> Segment -> Info / Tracks / Cluster -> SimpleBlock & BlockGroup
// to compute the exact end-of-last-sample presentation time, with strict fail-closed semantics.

const ID_EBML = 0x1a45dfa3
const ID_SEGMENT = 0x18538067
const ID_INFO = 0x1549a966
const ID_TRACKS = 0x1654ae6b
const ID_CLUSTER = 0x1f43b675

const TOP_LEVEL_SEGMENT_CHILDREN = new Set<number>([
  0x114d9b74, // SeekHead
  ID_INFO,
  ID_TRACKS,
  0x1043a770, // Chapters
  ID_CLUSTER,
  0x1c53bb6b, // Cues
  0x1941a469, // Attachments
  0x1254c367 // Tags
])

const ID_TIMESTAMP_SCALE = 0x2ad7b1
const ID_DURATION = 0x4489
const ID_TRACK_ENTRY = 0xae
const ID_TRACK_NUMBER = 0xd7
const ID_DEFAULT_DURATION = 0x23e383
const ID_CLUSTER_TIMESTAMP = 0xe7
const ID_SIMPLE_BLOCK = 0xa3
const ID_BLOCK_GROUP = 0xa0
const ID_BLOCK = 0xa1
const ID_BLOCK_DURATION = 0x9b

interface VintRead {
  value: number
  length: number
  isUnknown: boolean
}

function readElementId(buf: Uint8Array, offset: number, end: number): { id: number; length: number } | null {
  if (offset >= end) return null
  const first = buf[offset]
  if (first === 0) return null

  let length = 1
  let mask = 0x80
  while (length <= 4 && (first & mask) === 0) {
    mask >>= 1
    length++
  }
  if (length > 4 || offset + length > end) return null

  let id = 0
  for (let i = 0; i < length; i++) {
    id = id * 256 + buf[offset + i]
  }
  return { id, length }
}

function readDataSize(buf: Uint8Array, offset: number, end: number): VintRead | null {
  if (offset >= end) return null
  const first = buf[offset]
  if (first === 0) return null

  let length = 1
  let mask = 0x80
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1
    length++
  }
  if (length > 8 || offset + length > end) return null

  const firstData = first & (mask - 1)
  let allOnes = firstData === mask - 1
  let value = firstData

  for (let i = 1; i < length; i++) {
    const b = buf[offset + i]
    if (b !== 0xff) allOnes = false
    value = value * 256 + b
  }

  if (!allOnes && !Number.isSafeInteger(value)) return null
  return { value, length, isUnknown: allOnes }
}

function readUintBE(buf: Uint8Array, offset: number, size: number): number | null {
  if (size < 0 || size > 8 || offset + size > buf.length) return null
  if (size === 0) return 0
  let v = 0
  for (let i = 0; i < size; i++) {
    v = v * 256 + buf[offset + i]
  }
  return Number.isSafeInteger(v) ? v : null
}

function readFloatBE(buf: Uint8Array, offset: number, size: number): number | null {
  if (offset + size > buf.length) return null
  const view = new DataView(buf.buffer, buf.byteOffset + offset, size)
  if (size === 4) {
    const f = view.getFloat32(0, false)
    return Number.isFinite(f) ? f : null
  }
  if (size === 8) {
    const d = view.getFloat64(0, false)
    return Number.isFinite(d) ? d : null
  }
  return null
}

function readInt16BE(buf: Uint8Array, offset: number): number {
  const raw = (buf[offset] << 8) | buf[offset + 1]
  return raw >= 0x8000 ? raw - 0x10000 : raw
}

interface ElementHeader {
  id: number
  headerEnd: number
  dataEnd: number
  isUnknownSize: boolean
}

function readElementHeader(
  buf: Uint8Array,
  offset: number,
  limit: number
): ElementHeader | null {
  const idInfo = readElementId(buf, offset, limit)
  if (!idInfo) return null
  const sizeInfo = readDataSize(buf, offset + idInfo.length, limit)
  if (!sizeInfo) return null
  const headerEnd = offset + idInfo.length + sizeInfo.length
  if (sizeInfo.isUnknown) {
    return {
      id: idInfo.id,
      headerEnd,
      dataEnd: limit,
      isUnknownSize: true
    }
  }
  const dataEnd = headerEnd + sizeInfo.value
  if (dataEnd > limit) return null
  return {
    id: idInfo.id,
    headerEnd,
    dataEnd,
    isUnknownSize: false
  }
}

interface TrackTimingStats {
  minTs: number
  maxTs: number
  secondMaxTs: number
  maxExplicitEndTs: number
  sampleCount: number
  defaultDurationNs: number | null
}

function getOrCreateTrackStats(
  map: Map<number, TrackTimingStats>,
  trackNum: number
): TrackTimingStats {
  let stats = map.get(trackNum)
  if (!stats) {
    stats = {
      minTs: Number.POSITIVE_INFINITY,
      maxTs: Number.NEGATIVE_INFINITY,
      secondMaxTs: Number.NEGATIVE_INFINITY,
      maxExplicitEndTs: Number.NEGATIVE_INFINITY,
      sampleCount: 0,
      defaultDurationNs: null
    }
    map.set(trackNum, stats)
  }
  return stats
}

function recordBlockSample(
  tracks: Map<number, TrackTimingStats>,
  trackNum: number,
  sampleTs: number,
  explicitDurationTicks: number | null
): void {
  const stats = getOrCreateTrackStats(tracks, trackNum)
  stats.sampleCount++
  if (sampleTs < stats.minTs) stats.minTs = sampleTs
  if (sampleTs > stats.maxTs) {
    if (stats.maxTs > stats.secondMaxTs) {
      stats.secondMaxTs = stats.maxTs
    }
    stats.maxTs = sampleTs
  } else if (sampleTs < stats.maxTs && sampleTs > stats.secondMaxTs) {
    stats.secondMaxTs = sampleTs
  }
  if (explicitDurationTicks !== null && explicitDurationTicks > 0) {
    const endTs = sampleTs + explicitDurationTicks
    if (endTs > stats.maxExplicitEndTs) {
      stats.maxExplicitEndTs = endTs
    }
  }
}

function parseBlockHeader(
  buf: Uint8Array,
  start: number,
  end: number
): { trackNum: number; relTs: number } | null {
  const trackVint = readDataSize(buf, start, end)
  if (!trackVint || trackVint.isUnknown) return null
  const relTsOffset = start + trackVint.length
  if (relTsOffset + 3 > end) return null // 2 bytes signed relTs + 1 byte flags
  const relTs = readInt16BE(buf, relTsOffset)
  return { trackNum: trackVint.value, relTs }
}

export interface WebmDurationAnalysis {
  durationSec: number
  infoDurationSec: number | null
  sampleEndSec: number
  clusterCount: number
  totalSampleCount: number
}

/**
 * Structurally parses a WebM/Matroska EBML byte stream and returns the exact real
 * presentation duration (including all SimpleBlock / BlockGroup samples inside the final Cluster).
 * Returns `null` (fail closed) if the buffer is not a valid WebM with at least one Cluster & sample.
 */
export function parseWebmDuration(bytes: Uint8Array): WebmDurationAnalysis | null {
  if (bytes.length < 16) return null

  // Must begin with a valid EBML header element (0x1A45DFA3)
  const ebmlHeader = readElementHeader(bytes, 0, bytes.length)
  if (!ebmlHeader || ebmlHeader.id !== ID_EBML || ebmlHeader.isUnknownSize) {
    return null
  }

  // Locate top-level Segment element (0x18538067)
  let pos = ebmlHeader.dataEnd
  let segment: ElementHeader | null = null
  while (pos < bytes.length) {
    const el = readElementHeader(bytes, pos, bytes.length)
    if (!el) break
    if (el.id === ID_SEGMENT) {
      segment = el
      break
    }
    if (el.isUnknownSize) break
    pos = el.dataEnd
  }
  if (!segment) return null

  let timestampScaleNs = 1_000_000 // Matroska/WebM default: 1ms per tick
  let rawInfoDurationTicks: number | null = null
  const trackStats = new Map<number, TrackTimingStats>()
  let clusterCount = 0
  let totalSampleCount = 0

  let segPos = segment.headerEnd
  const segEnd = segment.dataEnd

  while (segPos < segEnd) {
    const child = readElementHeader(bytes, segPos, segEnd)
    if (!child) break

    if (child.id === ID_INFO && !child.isUnknownSize) {
      let infoPos = child.headerEnd
      while (infoPos < child.dataEnd) {
        const sub = readElementHeader(bytes, infoPos, child.dataEnd)
        if (!sub || sub.isUnknownSize) break
        if (sub.id === ID_TIMESTAMP_SCALE) {
          const val = readUintBE(bytes, sub.headerEnd, sub.dataEnd - sub.headerEnd)
          if (val !== null && val > 0) timestampScaleNs = val
        } else if (sub.id === ID_DURATION) {
          const val = readFloatBE(bytes, sub.headerEnd, sub.dataEnd - sub.headerEnd)
          if (val !== null && val >= 0) rawInfoDurationTicks = val
        }
        infoPos = sub.dataEnd
      }
      segPos = child.dataEnd
      continue
    }

    if (child.id === ID_TRACKS && !child.isUnknownSize) {
      let trPos = child.headerEnd
      while (trPos < child.dataEnd) {
        const entry = readElementHeader(bytes, trPos, child.dataEnd)
        if (!entry || entry.isUnknownSize) break
        if (entry.id === ID_TRACK_ENTRY) {
          let trackNum: number | null = null
          let defaultDurNs: number | null = null
          let ePos = entry.headerEnd
          while (ePos < entry.dataEnd) {
            const field = readElementHeader(bytes, ePos, entry.dataEnd)
            if (!field || field.isUnknownSize) break
            if (field.id === ID_TRACK_NUMBER) {
              trackNum = readUintBE(bytes, field.headerEnd, field.dataEnd - field.headerEnd)
            } else if (field.id === ID_DEFAULT_DURATION) {
              defaultDurNs = readUintBE(
                bytes,
                field.headerEnd,
                field.dataEnd - field.headerEnd
              )
            }
            ePos = field.dataEnd
          }
          if (trackNum !== null && defaultDurNs !== null && defaultDurNs > 0) {
            const st = getOrCreateTrackStats(trackStats, trackNum)
            st.defaultDurationNs = defaultDurNs
          }
        }
        trPos = entry.dataEnd
      }
      segPos = child.dataEnd
      continue
    }

    if (child.id === ID_CLUSTER) {
      clusterCount++
      let clusterTs = 0
      let cPos = child.headerEnd
      const cLimit = child.dataEnd

      while (cPos < cLimit) {
        // For unknown-size Clusters (common in Chrome MediaRecorder), stop cleanly at the next Segment-level element
        if (child.isUnknownSize) {
          const peekId = readElementId(bytes, cPos, cLimit)
          if (peekId && TOP_LEVEL_SEGMENT_CHILDREN.has(peekId.id)) {
            break
          }
        }

        const sub = readElementHeader(bytes, cPos, cLimit)
        if (!sub || sub.isUnknownSize) break

        if (sub.id === ID_CLUSTER_TIMESTAMP) {
          const ts = readUintBE(bytes, sub.headerEnd, sub.dataEnd - sub.headerEnd)
          if (ts !== null) clusterTs = ts
        } else if (sub.id === ID_SIMPLE_BLOCK) {
          const blk = parseBlockHeader(bytes, sub.headerEnd, sub.dataEnd)
          if (blk) {
            recordBlockSample(trackStats, blk.trackNum, clusterTs + blk.relTs, null)
            totalSampleCount++
          }
        } else if (sub.id === ID_BLOCK_GROUP) {
          let bgBlock: { trackNum: number; relTs: number } | null = null
          let bgDuration: number | null = null
          let bgPos = sub.headerEnd
          while (bgPos < sub.dataEnd) {
            const bgField = readElementHeader(bytes, bgPos, sub.dataEnd)
            if (!bgField || bgField.isUnknownSize) break
            if (bgField.id === ID_BLOCK) {
              bgBlock = parseBlockHeader(bytes, bgField.headerEnd, bgField.dataEnd)
            } else if (bgField.id === ID_BLOCK_DURATION) {
              bgDuration = readUintBE(
                bytes,
                bgField.headerEnd,
                bgField.dataEnd - bgField.headerEnd
              )
            }
            bgPos = bgField.dataEnd
          }
          if (bgBlock) {
            recordBlockSample(
              trackStats,
              bgBlock.trackNum,
              clusterTs + bgBlock.relTs,
              bgDuration
            )
            totalSampleCount++
          }
        }

        cPos = sub.dataEnd
      }

      segPos = child.isUnknownSize ? cPos : child.dataEnd
      continue
    }

    if (child.isUnknownSize) break
    segPos = child.dataEnd
  }

  // Fail closed: require at least 1 valid Cluster and at least 1 decoded block sample
  if (clusterCount === 0 || totalSampleCount === 0) {
    return null
  }

  const ticksToSec = timestampScaleNs / 1e9
  const infoDurationSec =
    rawInfoDurationTicks !== null ? rawInfoDurationTicks * ticksToSec : null

  let globalMinTs = Number.POSITIVE_INFINITY
  let globalMaxEndTs = Number.NEGATIVE_INFINITY

  for (const st of trackStats.values()) {
    if (st.sampleCount === 0) continue
    if (st.minTs < globalMinTs) globalMinTs = st.minTs

    let estimatedLastDurTicks = 0
    if (st.defaultDurationNs !== null && st.defaultDurationNs > 0) {
      estimatedLastDurTicks = st.defaultDurationNs / timestampScaleNs
    } else if (Number.isFinite(st.secondMaxTs) && st.maxTs > st.secondMaxTs) {
      // Estimate final frame duration from last positive inter-sample gap (capped at 1s)
      const delta = st.maxTs - st.secondMaxTs
      const maxCushionTicks = 1e9 / timestampScaleNs
      estimatedLastDurTicks = Math.min(delta, maxCushionTicks)
    }

    const trackEndTs = Math.max(
      st.maxTs + estimatedLastDurTicks,
      Number.isFinite(st.maxExplicitEndTs) ? st.maxExplicitEndTs : Number.NEGATIVE_INFINITY
    )
    if (trackEndTs > globalMaxEndTs) {
      globalMaxEndTs = trackEndTs
    }
  }

  if (!Number.isFinite(globalMinTs) || !Number.isFinite(globalMaxEndTs) || globalMaxEndTs < 0) {
    return null
  }

  const minSec = globalMinTs * ticksToSec
  const sampleEndSec =
    minSec >= 0 && minSec < 0.2
      ? globalMaxEndTs * ticksToSec
      : Math.max(0, (globalMaxEndTs - globalMinTs) * ticksToSec)

  const durationSec = Math.max(sampleEndSec, infoDurationSec ?? 0)
  return {
    durationSec,
    infoDurationSec,
    sampleEndSec,
    clusterCount,
    totalSampleCount
  }
}

export function measureWebmDurationSec(bytes: Uint8Array): number | null {
  const analysis = parseWebmDuration(bytes)
  return analysis ? analysis.durationSec : null
}
