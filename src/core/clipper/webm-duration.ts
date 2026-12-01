// Strict structured EBML / Matroska / WebM duration parser (RFC 8794 / Matroska / RFC 6716 Opus).
// Hierarchically validates EBML -> Segment -> Info / Tracks / Cluster -> SimpleBlock & BlockGroup
// including full Matroska lacing (Xiph / Fixed-size / EBML) and exact proven end-of-last-sample
// calculation. Strictly distinguishes valid unknown-size EOF from truncated/corrupt byte streams
// and NEVER estimates unproven final sample durations from inter-frame gaps (fail closed -> null).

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
const ID_CODEC_ID = 0x86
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

function readElementId(
  buf: Uint8Array,
  offset: number,
  end: number
): { id: number; length: number } | null {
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

function readAscii(buf: Uint8Array, offset: number, size: number): string {
  let out = ""
  for (let i = 0; i < size; i++) {
    const c = buf[offset + i]
    if (c === 0) break
    out += String.fromCharCode(c)
  }
  return out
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

/**
 * Exact RFC 6716 (§3.1 Table 2 & §3.2) Opus packet duration in nanoseconds.
 * Returns `null` if the packet is empty or violates RFC 6716 frame-count constraints.
 */
export function computeOpusPacketDurationNs(
  buf: Uint8Array,
  start: number,
  end: number
): number | null {
  if (start >= end || end > buf.length) return null
  const toc = buf[start]
  const config = (toc >> 3) & 0x1f
  const code = toc & 0x03

  let frameDurNs: number
  if (config <= 11) {
    const silkDurs = [10_000_000, 20_000_000, 40_000_000, 60_000_000]
    frameDurNs = silkDurs[config & 0x03]
  } else if (config <= 15) {
    frameDurNs = (config & 0x01) === 0 ? 10_000_000 : 20_000_000
  } else {
    const celtDurs = [2_500_000, 5_000_000, 10_000_000, 20_000_000]
    frameDurNs = celtDurs[config & 0x03]
  }

  let frameCount: number
  if (code === 0) {
    frameCount = 1
  } else if (code === 1 || code === 2) {
    frameCount = 2
  } else {
    // Code 3: arbitrary number of frames encoded in byte 1 low 6 bits (RFC 6716 §3.2.5)
    if (start + 1 >= end) return null
    frameCount = buf[start + 1] & 0x3f
    if (frameCount < 1) return null
  }

  const totalNs = frameCount * frameDurNs
  // RFC 6716 §3.2.5: total packet duration MUST NOT exceed 120ms
  if (totalNs > 120_000_000) return null
  return totalNs
}

interface BlockFrameSlice {
  start: number
  end: number
}

interface ParsedBlock {
  trackNum: number
  relTs: number
  lacingMode: number
  frames: BlockFrameSlice[]
}

/**
 * Parses a Matroska/WebM `SimpleBlock` (0xA3) or `Block` (0xA1) payload including
 * full lacing validation (0=none, 1=Xiph, 2=Fixed-size, 3=EBML).
 * Returns `null` on any truncated header, out-of-bounds lace size, or malformed frame layout.
 */
function parseBlockWithLacing(
  buf: Uint8Array,
  start: number,
  end: number
): ParsedBlock | null {
  const trackVint = readDataSize(buf, start, end)
  if (!trackVint || trackVint.isUnknown || trackVint.value <= 0) return null
  let pos = start + trackVint.length
  if (pos + 3 > end) return null // 2 bytes signed relTs + 1 byte flags

  const relTs = readInt16BE(buf, pos)
  pos += 2
  const flags = buf[pos++]
  const lacingMode = (flags >> 1) & 0x03

  if (lacingMode === 0) {
    // No lacing: single frame occupies [pos, end)
    if (pos >= end) return null
    return {
      trackNum: trackVint.value,
      relTs,
      lacingMode,
      frames: [{ start: pos, end }]
    }
  }

  if (pos >= end) return null
  const numFrames = buf[pos++] + 1
  const frameSizes: number[] = []

  if (lacingMode === 1) {
    // Xiph lacing: (numFrames - 1) sizes encoded as sum of 255s + terminal byte < 255
    let sumKnown = 0
    for (let i = 0; i < numFrames - 1; i++) {
      let sz = 0
      while (true) {
        if (pos >= end) return null
        const b = buf[pos++]
        sz += b
        if (b !== 255) break
      }
      frameSizes.push(sz)
      sumKnown += sz
    }
    const rem = end - pos
    if (sumKnown > rem) return null
    frameSizes.push(rem - sumKnown)
  } else if (lacingMode === 2) {
    // Fixed-size lacing: remaining bytes divide evenly across `numFrames`
    const rem = end - pos
    if (rem <= 0 || rem % numFrames !== 0) return null
    const each = rem / numFrames
    for (let i = 0; i < numFrames; i++) {
      frameSizes.push(each)
    }
  } else {
    // EBML lacing (mode 3): first frame size is unsigned VINT, next (numFrames - 2) are signed VINT deltas
    const firstSize = readDataSize(buf, pos, end)
    if (!firstSize || firstSize.isUnknown) return null
    pos += firstSize.length
    let prev = firstSize.value
    frameSizes.push(prev)
    let sumKnown = prev

    for (let i = 1; i < numFrames - 1; i++) {
      const deltaVint = readDataSize(buf, pos, end)
      if (!deltaVint || deltaVint.isUnknown) return null
      pos += deltaVint.length
      const bias = Math.pow(2, 7 * deltaVint.length - 1) - 1
      const delta = deltaVint.value - bias
      const cur = prev + delta
      if (!Number.isSafeInteger(cur) || cur < 0) return null
      prev = cur
      frameSizes.push(cur)
      sumKnown += cur
    }

    const rem = end - pos
    if (sumKnown > rem) return null
    frameSizes.push(rem - sumKnown)
  }

  const frames: BlockFrameSlice[] = []
  let fPos = pos
  for (const sz of frameSizes) {
    if (sz < 0 || fPos + sz > end) return null
    frames.push({ start: fPos, end: fPos + sz })
    fPos += sz
  }
  if (fPos !== end) return null

  return {
    trackNum: trackVint.value,
    relTs,
    lacingMode,
    frames
  }
}

interface TrackTimingStats {
  minTs: number
  maxStartTs: number
  maxProvenEndTs: number
  hasUnprovenSample: boolean
  sampleCount: number
  defaultDurationNs: number | null
  codecId: string | null
}

function getOrCreateTrackStats(
  map: Map<number, TrackTimingStats>,
  trackNum: number
): TrackTimingStats {
  let stats = map.get(trackNum)
  if (!stats) {
    stats = {
      minTs: Number.POSITIVE_INFINITY,
      maxStartTs: Number.NEGATIVE_INFINITY,
      maxProvenEndTs: Number.NEGATIVE_INFINITY,
      hasUnprovenSample: false,
      sampleCount: 0,
      defaultDurationNs: null,
      codecId: null
    }
    map.set(trackNum, stats)
  }
  return stats
}

/**
 * Records a decoded block into track timing statistics using ONLY provable duration sources:
 * 1. Explicit `BlockGroup.BlockDuration`
 * 2. Track `DefaultDuration * frameCount`
 * 3. RFC 6716 Opus TOC byte sum across all laced/unlaced frames (`CodecID === "A_OPUS"`)
 * Returns `false` if a Codec-specific packet (e.g. Opus TOC) is structurally corrupt.
 */
function recordParsedBlock(
  buf: Uint8Array,
  tracks: Map<number, TrackTimingStats>,
  block: ParsedBlock,
  clusterTs: number,
  explicitDurationTicks: number | null,
  timestampScaleNs: number
): boolean {
  const stats = getOrCreateTrackStats(tracks, block.trackNum)
  const sampleTs = clusterTs + block.relTs
  stats.sampleCount++
  if (sampleTs < stats.minTs) stats.minTs = sampleTs
  if (sampleTs > stats.maxStartTs) stats.maxStartTs = sampleTs

  let provenDurationTicks: number | null = null

  if (explicitDurationTicks !== null && explicitDurationTicks > 0) {
    provenDurationTicks = explicitDurationTicks
  } else if (stats.defaultDurationNs !== null && stats.defaultDurationNs > 0) {
    provenDurationTicks = (stats.defaultDurationNs * block.frames.length) / timestampScaleNs
  } else if (stats.codecId === "A_OPUS") {
    let totalOpusNs = 0
    for (const f of block.frames) {
      const durNs = computeOpusPacketDurationNs(buf, f.start, f.end)
      if (durNs === null) return false
      totalOpusNs += durNs
    }
    if (totalOpusNs > 0) {
      provenDurationTicks = totalOpusNs / timestampScaleNs
    }
  }

  if (provenDurationTicks !== null && provenDurationTicks > 0) {
    const endTs = sampleTs + provenDurationTicks
    if (endTs > stats.maxProvenEndTs) {
      stats.maxProvenEndTs = endTs
    }
  } else {
    stats.hasUnprovenSample = true
  }

  return true
}

export interface WebmDurationAnalysis {
  durationSec: number
  infoDurationSec: number | null
  sampleEndSec: number
  clusterCount: number
  totalSampleCount: number
}

/**
 * Structurally parses a WebM/Matroska EBML byte stream and returns the exact proven
 * presentation duration.
 *
 * Fail-closed guarantees:
 * - Returns `null` on ANY truncated VINT, truncated known-size element/container (including
 *   losing the final 1 byte of a streamed WebM), or malformed lacing header.
 * - Only accepts EOF inside an unknown-size `Segment`/`Cluster` when the cursor lands cleanly
 *   at an exact completed element boundary (`cursor === bytes.length`).
 * - Never estimates final sample duration from inter-frame gaps: if any track's tail sample
 *   lacks `BlockDuration`, `DefaultDuration`, and Opus TOC duration, falls back to container
 *   `Info.Duration` ONLY if it covers all sample starts; otherwise returns `null`.
 */
export function parseWebmDuration(bytes: Uint8Array): WebmDurationAnalysis | null {
  if (bytes.length < 16) return null

  // Must begin with a valid known-size EBML header element (0x1A45DFA3)
  const ebmlHeader = readElementHeader(bytes, 0, bytes.length)
  if (!ebmlHeader || ebmlHeader.id !== ID_EBML || ebmlHeader.isUnknownSize) {
    return null
  }
  // Verify all children inside EBML header parse cleanly without truncation
  let ebmlPos = ebmlHeader.headerEnd
  while (ebmlPos < ebmlHeader.dataEnd) {
    const sub = readElementHeader(bytes, ebmlPos, ebmlHeader.dataEnd)
    if (!sub || sub.isUnknownSize) return null
    ebmlPos = sub.dataEnd
  }
  if (ebmlPos !== ebmlHeader.dataEnd) return null

  // Locate top-level Segment element (0x18538067) with strict element boundary validation
  let pos = ebmlHeader.dataEnd
  let segment: ElementHeader | null = null
  while (pos < bytes.length) {
    const el = readElementHeader(bytes, pos, bytes.length)
    if (!el) return null
    if (el.id === ID_SEGMENT) {
      segment = el
      break
    }
    if (el.isUnknownSize) return null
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
    // STRICT: any unreadable/truncated element inside Segment MUST fail closed!
    if (!child) return null

    if (child.id === ID_INFO) {
      if (child.isUnknownSize) return null
      let infoPos = child.headerEnd
      while (infoPos < child.dataEnd) {
        const sub = readElementHeader(bytes, infoPos, child.dataEnd)
        if (!sub || sub.isUnknownSize) return null
        if (sub.id === ID_TIMESTAMP_SCALE) {
          const val = readUintBE(bytes, sub.headerEnd, sub.dataEnd - sub.headerEnd)
          if (val === null || val <= 0) return null
          timestampScaleNs = val
        } else if (sub.id === ID_DURATION) {
          const val = readFloatBE(bytes, sub.headerEnd, sub.dataEnd - sub.headerEnd)
          if (val === null || val < 0) return null
          rawInfoDurationTicks = val
        }
        infoPos = sub.dataEnd
      }
      if (infoPos !== child.dataEnd) return null
      segPos = child.dataEnd
      continue
    }

    if (child.id === ID_TRACKS) {
      if (child.isUnknownSize) return null
      let trPos = child.headerEnd
      while (trPos < child.dataEnd) {
        const entry = readElementHeader(bytes, trPos, child.dataEnd)
        if (!entry || entry.isUnknownSize) return null
        if (entry.id === ID_TRACK_ENTRY) {
          let trackNum: number | null = null
          let defaultDurNs: number | null = null
          let codecId: string | null = null
          let ePos = entry.headerEnd
          while (ePos < entry.dataEnd) {
            const field = readElementHeader(bytes, ePos, entry.dataEnd)
            if (!field || field.isUnknownSize) return null
            if (field.id === ID_TRACK_NUMBER) {
              trackNum = readUintBE(bytes, field.headerEnd, field.dataEnd - field.headerEnd)
              if (trackNum === null || trackNum <= 0) return null
            } else if (field.id === ID_DEFAULT_DURATION) {
              defaultDurNs = readUintBE(
                bytes,
                field.headerEnd,
                field.dataEnd - field.headerEnd
              )
              if (defaultDurNs === null) return null
            } else if (field.id === ID_CODEC_ID) {
              codecId = readAscii(bytes, field.headerEnd, field.dataEnd - field.headerEnd)
            }
            ePos = field.dataEnd
          }
          if (ePos !== entry.dataEnd) return null
          if (trackNum !== null) {
            const st = getOrCreateTrackStats(trackStats, trackNum)
            if (defaultDurNs !== null && defaultDurNs > 0) {
              st.defaultDurationNs = defaultDurNs
            }
            if (codecId) {
              st.codecId = codecId
            }
          }
        }
        trPos = entry.dataEnd
      }
      if (trPos !== child.dataEnd) return null
      segPos = child.dataEnd
      continue
    }

    if (child.id === ID_CLUSTER) {
      clusterCount++
      let clusterTs = 0
      let cPos = child.headerEnd
      const cLimit = child.dataEnd

      while (cPos < cLimit) {
        if (child.isUnknownSize) {
          const peekId = readElementId(bytes, cPos, cLimit)
          if (!peekId) return null
          if (TOP_LEVEL_SEGMENT_CHILDREN.has(peekId.id)) {
            break
          }
        }

        const sub = readElementHeader(bytes, cPos, cLimit)
        // STRICT: any truncated child element inside Cluster MUST fail closed!
        if (!sub || sub.isUnknownSize) return null

        if (sub.id === ID_CLUSTER_TIMESTAMP) {
          const ts = readUintBE(bytes, sub.headerEnd, sub.dataEnd - sub.headerEnd)
          if (ts === null) return null
          clusterTs = ts
        } else if (sub.id === ID_SIMPLE_BLOCK) {
          const blk = parseBlockWithLacing(bytes, sub.headerEnd, sub.dataEnd)
          if (!blk) return null
          if (
            !recordParsedBlock(bytes, trackStats, blk, clusterTs, null, timestampScaleNs)
          ) {
            return null
          }
          totalSampleCount++
        } else if (sub.id === ID_BLOCK_GROUP) {
          let bgBlock: ParsedBlock | null = null
          let bgDuration: number | null = null
          let bgPos = sub.headerEnd
          while (bgPos < sub.dataEnd) {
            const bgField = readElementHeader(bytes, bgPos, sub.dataEnd)
            if (!bgField || bgField.isUnknownSize) return null
            if (bgField.id === ID_BLOCK) {
              bgBlock = parseBlockWithLacing(bytes, bgField.headerEnd, bgField.dataEnd)
              if (!bgBlock) return null
            } else if (bgField.id === ID_BLOCK_DURATION) {
              bgDuration = readUintBE(
                bytes,
                bgField.headerEnd,
                bgField.dataEnd - bgField.headerEnd
              )
              if (bgDuration === null) return null
            }
            bgPos = bgField.dataEnd
          }
          if (bgPos !== sub.dataEnd || !bgBlock) return null
          if (
            !recordParsedBlock(
              bytes,
              trackStats,
              bgBlock,
              clusterTs,
              bgDuration,
              timestampScaleNs
            )
          ) {
            return null
          }
          totalSampleCount++
        }

        cPos = sub.dataEnd
      }

      if (!child.isUnknownSize && cPos !== child.dataEnd) return null
      segPos = child.isUnknownSize ? cPos : child.dataEnd
      continue
    }

    // Any other Segment-level element (SeekHead, Cues, Tags, Void, etc.) must have a valid known size
    if (child.isUnknownSize) return null
    segPos = child.dataEnd
  }

  if (segPos !== segEnd) return null

  // If Segment had a known size, verify any trailing top-level elements also terminate cleanly at EOF
  if (!segment.isUnknownSize) {
    let tailPos = segment.dataEnd
    while (tailPos < bytes.length) {
      const tailEl = readElementHeader(bytes, tailPos, bytes.length)
      if (!tailEl || tailEl.isUnknownSize) return null
      tailPos = tailEl.dataEnd
    }
    if (tailPos !== bytes.length) return null
  }

  // Fail closed: require at least 1 valid Cluster and at least 1 decoded block sample
  if (clusterCount === 0 || totalSampleCount === 0) {
    return null
  }

  const ticksToSec = timestampScaleNs / 1e9
  const infoDurationSec =
    rawInfoDurationTicks !== null ? rawInfoDurationTicks * ticksToSec : null

  let globalMinTs = Number.POSITIVE_INFINITY
  let globalMaxStartTs = Number.NEGATIVE_INFINITY
  let globalMaxProvenEndTs = Number.NEGATIVE_INFINITY
  let anyTrackUnprovenTail = false

  for (const st of trackStats.values()) {
    if (st.sampleCount === 0) continue
    if (st.minTs < globalMinTs) globalMinTs = st.minTs
    if (st.maxStartTs > globalMaxStartTs) globalMaxStartTs = st.maxStartTs

    if (
      st.hasUnprovenSample ||
      !Number.isFinite(st.maxProvenEndTs) ||
      st.maxProvenEndTs <= st.maxStartTs
    ) {
      // At least one sample on this track has no provable duration (no BlockDuration, no DefaultDuration, not Opus)
      anyTrackUnprovenTail = true
    } else if (st.maxProvenEndTs > globalMaxProvenEndTs) {
      globalMaxProvenEndTs = st.maxProvenEndTs
    }
  }

  if (!Number.isFinite(globalMinTs) || !Number.isFinite(globalMaxStartTs)) {
    return null
  }

  const minSec = globalMinTs * ticksToSec
  const normalizeEndSec = (endTicks: number): number =>
    minSec >= 0 && minSec < 0.2
      ? endTicks * ticksToSec
      : Math.max(0, (endTicks - globalMinTs) * ticksToSec)

  const maxStartSec = normalizeEndSec(globalMaxStartTs)

  if (anyTrackUnprovenTail) {
    // NEVER guess final sample duration from inter-frame gap!
    // Accept ONLY if container provides a valid Info.Duration covering every parsed sample start.
    if (infoDurationSec === null || infoDurationSec < maxStartSec) {
      return null
    }
    const provenPartSec = Number.isFinite(globalMaxProvenEndTs)
      ? normalizeEndSec(globalMaxProvenEndTs)
      : 0
    const durationSec = Math.max(infoDurationSec, provenPartSec)
    return {
      durationSec,
      infoDurationSec,
      sampleEndSec: durationSec,
      clusterCount,
      totalSampleCount
    }
  }

  if (!Number.isFinite(globalMaxProvenEndTs) || globalMaxProvenEndTs < 0) {
    return null
  }

  const sampleEndSec = normalizeEndSec(globalMaxProvenEndTs)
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
