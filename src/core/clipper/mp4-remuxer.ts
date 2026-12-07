import {
  parseBoxes,
  readFourCC,
  readInt32BE,
  readUint32BE,
  readUint64BE
} from "./sidx-parser"

// P0-4: Strict pre-allocation sample ceilings (generously covers 300s @ 60fps + 48kHz AAC
// while preventing tiny malformed trun boxes from exhausting CPU/RAM).
export const MAX_SAMPLES_PER_TRUN = 200_000
export const MAX_TOTAL_SAMPLES_PER_TRACK = 500_000

const BENIGN_INTER_FRAGMENT_BOXES = new Set([
  "free",
  "skip",
  "uuid",
  "emsg",
  "styp",
  "sidx",
  "prft"
])

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
  const v = value >>> 0
  buf[offset] = (v >>> 24) & 0xff
  buf[offset + 1] = (v >>> 16) & 0xff
  buf[offset + 2] = (v >>> 8) & 0xff
  buf[offset + 3] = v & 0xff
}

function writeInt32BE(buf: Uint8Array, offset: number, value: number): void {
  const v = value | 0
  buf[offset] = (v >>> 24) & 0xff
  buf[offset + 1] = (v >>> 16) & 0xff
  buf[offset + 2] = (v >>> 8) & 0xff
  buf[offset + 3] = v & 0xff
}

function writeUint64BE(buf: Uint8Array, offset: number, value: number): void {
  const safe = Math.max(0, Math.floor(value))
  const high = Math.floor(safe / 4294967296)
  const low = safe >>> 0
  writeUint32BE(buf, offset, high)
  writeUint32BE(buf, offset + 4, low)
}

function writeInt64BE(buf: Uint8Array, offset: number, value: number): void {
  const big = BigInt(Math.round(value))
  const unsigned = BigInt.asUintN(64, big)
  const high = Number((unsigned >> 32n) & 0xffffffffn)
  const low = Number(unsigned & 0xffffffffn)
  writeUint32BE(buf, offset, high)
  writeUint32BE(buf, offset + 4, low)
}

function writeFourCC(buf: Uint8Array, offset: number, fourcc: string): void {
  buf[offset] = fourcc.charCodeAt(0) & 0xff
  buf[offset + 1] = fourcc.charCodeAt(1) & 0xff
  buf[offset + 2] = fourcc.charCodeAt(2) & 0xff
  buf[offset + 3] = fourcc.charCodeAt(3) & 0xff
}

function makeBox(type: string, payloads: readonly Uint8Array[]): Uint8Array {
  let payloadLen = 0
  for (let i = 0; i < payloads.length; i++) payloadLen += payloads[i].byteLength
  const out = new Uint8Array(8 + payloadLen)
  writeUint32BE(out, 0, out.byteLength)
  writeFourCC(out, 4, type)
  let offset = 8
  for (let i = 0; i < payloads.length; i++) {
    const p = payloads[i]
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

function buildFtypBox(): Uint8Array {
  const body = new Uint8Array(24)
  writeFourCC(body, 0, "isom")
  writeUint32BE(body, 4, 512)
  writeFourCC(body, 8, "isom")
  writeFourCC(body, 12, "iso2")
  writeFourCC(body, 16, "iso6")
  writeFourCC(body, 20, "mp41")
  return makeBox("ftyp", [body])
}

function buildMehdBox(fragmentDurationTicks: number): Uint8Array {
  const body = new Uint8Array(12)
  body[0] = 1
  writeUint64BE(body, 4, Math.max(0, Math.round(fragmentDurationTicks)))
  return makeBox("mehd", [body])
}

function buildEditListBox(mediaTimeTicks: number): Uint8Array {
  const body = new Uint8Array(28)
  body[0] = 1
  writeUint32BE(body, 4, 1) // entry_count = 1
  writeUint64BE(body, 8, 0) // segment_duration = 0 -> entire fragmented track
  writeInt64BE(body, 16, mediaTimeTicks)
  body[24] = 0
  body[25] = 1
  body[26] = 0
  body[27] = 0
  const elst = makeBox("elst", [body])
  return makeBox("edts", [elst])
}

function buildDefaultTrexBox(trackId: number): Uint8Array {
  const body = new Uint8Array(24)
  writeUint32BE(body, 4, trackId)
  writeUint32BE(body, 8, 1)
  return makeBox("trex", [body])
}

interface ParsedInitTrack {
  mvhdTimescale: number
  mvhdBox: Uint8Array
  trakBox: Uint8Array
  mediaTimescale: number
  trexBox: Uint8Array
  defaultSampleDuration: number
  defaultSampleSize: number
  defaultSampleFlags: number
}

function findChildBox(
  buf: Uint8Array,
  parentStart: number,
  parentEnd: number,
  type: string
) {
  const children = parseBoxes(buf, parentStart, parentEnd)
  return children.find((c) => c.type === type) ?? null
}

function extractInitTrack(initBuf: Uint8Array): ParsedInitTrack {
  const top = parseBoxes(initBuf)
  const moov = top.find((b) => b.type === "moov")
  if (!moov) {
    throw new Error("初始化段缺少 moov 头")
  }

  const mvhd = findChildBox(initBuf, moov.offset + moov.headerSize, moov.end, "mvhd")
  const trak = findChildBox(initBuf, moov.offset + moov.headerSize, moov.end, "trak")
  if (!mvhd || !trak) {
    throw new Error("初始化段缺少 mvhd 或 trak")
  }

  const mvhdPayload = mvhd.offset + mvhd.headerSize
  const mvhdVersion = initBuf[mvhdPayload]
  const mvhdTimescale =
    mvhdVersion === 1
      ? readUint32BE(initBuf, mvhdPayload + 20)
      : readUint32BE(initBuf, mvhdPayload + 12)

  const mdia = findChildBox(initBuf, trak.offset + trak.headerSize, trak.end, "mdia")
  if (!mdia) {
    throw new Error("trak 缺少 mdia")
  }
  const mdhd = findChildBox(initBuf, mdia.offset + mdia.headerSize, mdia.end, "mdhd")
  if (!mdhd) {
    throw new Error("mdia 缺少 mdhd")
  }
  const mdhdPayload = mdhd.offset + mdhd.headerSize
  const mdhdVersion = initBuf[mdhdPayload]
  const mediaTimescale =
    mdhdVersion === 1
      ? readUint32BE(initBuf, mdhdPayload + 20)
      : readUint32BE(initBuf, mdhdPayload + 12)

  const mvex = findChildBox(initBuf, moov.offset + moov.headerSize, moov.end, "mvex")
  let trexBox = buildDefaultTrexBox(1)
  let defaultSampleDuration = 0
  let defaultSampleSize = 0
  let defaultSampleFlags = 0
  if (mvex) {
    const trex = findChildBox(initBuf, mvex.offset + mvex.headerSize, mvex.end, "trex")
    if (trex) {
      trexBox = initBuf.subarray(trex.offset, trex.end)
      const trexPayload = trex.offset + trex.headerSize
      if (trexPayload + 24 <= trex.end) {
        defaultSampleDuration = readUint32BE(initBuf, trexPayload + 12)
        defaultSampleSize = readUint32BE(initBuf, trexPayload + 16)
        defaultSampleFlags = readUint32BE(initBuf, trexPayload + 20)
      }
    }
  }

  return {
    mvhdTimescale: mvhdTimescale > 0 ? mvhdTimescale : 1000,
    mvhdBox: initBuf.subarray(mvhd.offset, mvhd.end),
    trakBox: initBuf.subarray(trak.offset, trak.end),
    mediaTimescale: mediaTimescale > 0 ? mediaTimescale : 1000,
    trexBox,
    defaultSampleDuration,
    defaultSampleSize,
    defaultSampleFlags
  }
}

function rewriteMvhdBox(
  origMvhd: Uint8Array,
  durationSec: number,
  nextTrackId: number
): { box: Uint8Array; timescale: number } {
  const copy = new Uint8Array(origMvhd)
  const boxes = parseBoxes(copy)
  const mvhd = boxes[0]
  if (!mvhd) return { box: copy, timescale: 1000 }

  const p = mvhd.offset + mvhd.headerSize
  const version = copy[p]
  const timescale =
    version === 1 ? readUint32BE(copy, p + 20) : readUint32BE(copy, p + 12)
  const safeTimescale = timescale > 0 ? timescale : 1000
  const durationTicks = Math.max(0, Math.round(durationSec * safeTimescale))

  if (version === 1) {
    writeUint64BE(copy, p + 24, durationTicks)
    if (p + 112 <= copy.length) {
      writeUint32BE(copy, p + 108, nextTrackId)
    }
  } else {
    writeUint32BE(copy, p + 16, Math.min(0xffffffff, durationTicks))
    if (p + 100 <= copy.length) {
      writeUint32BE(copy, p + 96, nextTrackId)
    }
  }
  return { box: copy, timescale: safeTimescale }
}

function rewriteTrexTrackId(origTrex: Uint8Array, trackId: number): Uint8Array {
  const copy = new Uint8Array(origTrex)
  const boxes = parseBoxes(copy)
  const trex = boxes[0]
  if (!trex) return buildDefaultTrexBox(trackId)
  const p = trex.offset + trex.headerSize
  if (p + 8 <= copy.length) {
    writeUint32BE(copy, p + 4, trackId)
  }
  return copy
}

function rewriteMdiaDuration(
  origMdia: Uint8Array,
  durationTicks: number
): Uint8Array {
  const boxes = parseBoxes(origMdia)
  const mdia = boxes[0]
  if (!mdia) return origMdia

  const children = parseBoxes(origMdia, mdia.offset + mdia.headerSize, mdia.end)
  const rebuilt: Uint8Array[] = []
  for (const child of children) {
    if (child.type === "mdhd") {
      const slice = origMdia.slice(child.offset, child.end)
      const p = child.headerSize
      const version = slice[p]
      if (version === 1 && p + 32 <= slice.length) {
        writeUint64BE(slice, p + 24, durationTicks)
      } else if (version === 0 && p + 20 <= slice.length) {
        writeUint32BE(slice, p + 16, Math.min(0xffffffff, durationTicks))
      }
      rebuilt.push(slice)
    } else {
      rebuilt.push(origMdia.subarray(child.offset, child.end))
    }
  }
  return makeBox("mdia", rebuilt)
}

function rewriteTrakBox(
  origTrak: Uint8Array,
  newTrackId: number,
  mvhdDurationTicks: number,
  mdhdDurationTicks: number,
  editListMediaTimeTicks = 0
): Uint8Array {
  const boxes = parseBoxes(origTrak)
  const trak = boxes[0]
  if (!trak) return origTrak

  const children = parseBoxes(origTrak, trak.offset + trak.headerSize, trak.end)
  const rebuilt: Uint8Array[] = []

  for (const child of children) {
    if (child.type === "edts") continue

    if (child.type === "tkhd") {
      const slice = origTrak.slice(child.offset, child.end)
      const p = child.headerSize
      const version = slice[p]
      if (version === 1 && p + 36 <= slice.length) {
        writeUint32BE(slice, p + 20, newTrackId)
        writeUint64BE(slice, p + 28, mvhdDurationTicks)
      } else if (version === 0 && p + 24 <= slice.length) {
        writeUint32BE(slice, p + 12, newTrackId)
        writeUint32BE(slice, p + 20, Math.min(0xffffffff, mvhdDurationTicks))
      }
      rebuilt.push(slice)
      if (editListMediaTimeTicks > 0) {
        rebuilt.push(buildEditListBox(editListMediaTimeTicks))
      }
    } else if (child.type === "mdia") {
      rebuilt.push(
        rewriteMdiaDuration(origTrak.subarray(child.offset, child.end), mdhdDurationTicks)
      )
    } else {
      rebuilt.push(origTrak.subarray(child.offset, child.end))
    }
  }

  return makeBox("trak", rebuilt)
}

interface PackedSampleTable {
  count: number
  durations: Uint32Array
  sizes: Uint32Array
  flags: Uint32Array | null
  cts: Int32Array | null
  offsets: Uint32Array
}

interface ParsedTrun {
  rawBox: Uint8Array
  trunVersion: number
  hasPerSampleFlags: boolean
  hasPerSampleCts: boolean
  defaultSampleFlags: number
  offsetInMdatPayload: number
  totalByteLen: number
  sampleTable: PackedSampleTable | null
}

interface ParsedFragment {
  moof: Uint8Array
  mdat: Uint8Array
  mdatHeaderSize: number
  baseDecodeTime: number
  durationTicks: number
  minLocalPts: number
  maxLocalPtsEnd: number
  truns: ParsedTrun[]
}

/**
 * Extracts and validates `(moof, mdat)` fragment pairs from a source fMP4 media buffer.
 * - Zero-copy `subarray` views over `mediaBuf` (never clones multi-megabyte `mdat` buffers!).
 * - Computes exact per-fragment `[minLocalPts, maxLocalPtsEnd]` in CPU registers during the single
 *   `trun` validation pass so video tracks allocate ZERO per-sample JS objects or arrays.
 * - Uses flat typed arrays (`Uint32Array`/`Int32Array`) only when `retainSampleTable === true` (audio).
 */
function extractParsedFragments(
  mediaBuf: Uint8Array,
  track: ParsedInitTrack,
  bufferFileOffset = 0,
  retainSampleTable = false
): ParsedFragment[] {
  const boxes = parseBoxes(mediaBuf)
  const fragments: ParsedFragment[] = []
  let totalTrackSamples = 0

  let pendingMoofBox: { offset: number; end: number; size: number; headerSize: number } | null =
    null

  for (const box of boxes) {
    if (box.type === "moof") {
      if (pendingMoofBox) {
        throw new Error("不支持连续无 mdat 配对的 fMP4 moof 布局")
      }
      pendingMoofBox = box
      continue
    }

    if (box.type === "mdat") {
      if (!pendingMoofBox) continue

      const moofBytes = mediaBuf.subarray(pendingMoofBox.offset, pendingMoofBox.end)
      const mdatBytes = mediaBuf.subarray(box.offset, box.end)
      const mdatHeaderSize = box.headerSize
      const mdatPayloadStart = box.offset + mdatHeaderSize
      const mdatEnd = box.end

      const moofChildren = parseBoxes(
        mediaBuf,
        pendingMoofBox.offset + pendingMoofBox.headerSize,
        pendingMoofBox.end
      )
      const trafs = moofChildren.filter((c) => c.type === "traf")
      if (trafs.length !== 1) {
        throw new Error(`不支持单 moof 包含 ${trafs.length} 个 traf 的 fMP4 布局`)
      }

      const traf = trafs[0]
      const trafChildren = parseBoxes(mediaBuf, traf.offset + traf.headerSize, traf.end)

      let baseDecodeTime = 0
      let hasBaseDataOffset = false
      let rawBaseDataOffset = 0
      let defaultSampleDuration = track.defaultSampleDuration
      let defaultSampleSize = track.defaultSampleSize
      let defaultSampleFlags = track.defaultSampleFlags
      let sawTfhd = false

      for (const child of trafChildren) {
        const p = child.offset + child.headerSize
        if (child.type === "tfhd") {
          sawTfhd = true
          if (p + 8 > child.end) throw new Error("tfhd 长度异常")
          const flags =
            (mediaBuf[p + 1] << 16) | (mediaBuf[p + 2] << 8) | mediaBuf[p + 3]
          let cursor = p + 8
          if (flags & 0x000001) {
            if (cursor + 8 > child.end) throw new Error("tfhd base_data_offset 截断")
            hasBaseDataOffset = true
            rawBaseDataOffset = readUint64BE(mediaBuf, cursor)
            cursor += 8
          }
          if (flags & 0x000002) cursor += 4
          if (flags & 0x000008) {
            if (cursor + 4 > child.end) throw new Error("tfhd default_sample_duration 截断")
            defaultSampleDuration = readUint32BE(mediaBuf, cursor)
            cursor += 4
          }
          if (flags & 0x000010) {
            if (cursor + 4 > child.end) throw new Error("tfhd default_sample_size 截断")
            defaultSampleSize = readUint32BE(mediaBuf, cursor)
            cursor += 4
          }
          if (flags & 0x000020) {
            if (cursor + 4 > child.end) throw new Error("tfhd default_sample_flags 截断")
            defaultSampleFlags = readUint32BE(mediaBuf, cursor)
          }
        } else if (child.type === "tfdt") {
          const version = mediaBuf[p]
          if (version === 1) {
            if (p + 12 > child.end) throw new Error("tfdt v1 截断")
            baseDecodeTime = readUint64BE(mediaBuf, p + 4)
          } else if (version === 0) {
            if (p + 8 > child.end) throw new Error("tfdt v0 截断")
            baseDecodeTime = readUint32BE(mediaBuf, p + 4)
          } else {
            throw new Error(`不支持的 tfdt 版本 (${version})`)
          }
        }
      }

      if (!sawTfhd) {
        throw new Error("moof/traf 缺少 tfhd")
      }

      let sourceBase: number
      if (hasBaseDataOffset) {
        if (
          rawBaseDataOffset >= bufferFileOffset &&
          rawBaseDataOffset <= bufferFileOffset + mediaBuf.byteLength
        ) {
          sourceBase = rawBaseDataOffset - bufferFileOffset
        } else if (
          bufferFileOffset === 0 &&
          rawBaseDataOffset >= 0 &&
          rawBaseDataOffset <= mediaBuf.byteLength
        ) {
          sourceBase = rawBaseDataOffset
        } else {
          throw new Error("无法将 tfhd.base_data_offset 映射到当前分片缓冲区")
        }
      } else {
        sourceBase = pendingMoofBox.offset
      }

      const trunBoxes = trafChildren.filter((c) => c.type === "trun")
      if (trunBoxes.length === 0) {
        throw new Error("moof/traf 缺少 trun")
      }

      const parsedTruns: ParsedTrun[] = []
      let prevRunEndInBuf: number | null = null
      let fragmentDurationTicks = 0
      let minLocalPts = Number.POSITIVE_INFINITY
      let maxLocalPtsEnd = Number.NEGATIVE_INFINITY

      for (const tc of trunBoxes) {
        const p = tc.offset + tc.headerSize
        if (p + 8 > tc.end) throw new Error("trun 头截断")
        const trunVersion = mediaBuf[p]
        if (trunVersion !== 0 && trunVersion !== 1) {
          throw new Error(`不支持的 trun 版本 (${trunVersion})`)
        }

        const flags =
          (mediaBuf[p + 1] << 16) | (mediaBuf[p + 2] << 8) | mediaBuf[p + 3]
        const sampleCount = readUint32BE(mediaBuf, p + 4)
        let cursor = p + 8

        const hasDataOffset = (flags & 0x000001) !== 0
        const hasFirstSampleFlags = (flags & 0x000004) !== 0
        const hasDuration = (flags & 0x000100) !== 0
        const hasSize = (flags & 0x000200) !== 0
        const hasFlags = (flags & 0x000400) !== 0
        const hasCts = (flags & 0x000800) !== 0

        // P0-4: Validate sample count ceilings & entry bounds BEFORE allocating any array or looping!
        if (sampleCount > MAX_SAMPLES_PER_TRUN) {
          throw new Error(`trun 样本数 (${sampleCount}) 超出安全上限 (${MAX_SAMPLES_PER_TRUN})`)
        }
        if (totalTrackSamples + sampleCount > MAX_TOTAL_SAMPLES_PER_TRACK) {
          throw new Error(`单轨累计样本数超出安全上限 (${MAX_TOTAL_SAMPLES_PER_TRACK})`)
        }

        let sourceRunStart: number
        if (hasDataOffset) {
          if (cursor + 4 > tc.end) throw new Error("trun data_offset 截断")
          const signedDataOffset = readInt32BE(mediaBuf, cursor)
          cursor += 4
          sourceRunStart = sourceBase + signedDataOffset
        } else if (prevRunEndInBuf !== null) {
          sourceRunStart = prevRunEndInBuf
        } else {
          sourceRunStart = hasBaseDataOffset ? sourceBase : mdatPayloadStart
        }

        let firstFlagsOverride = defaultSampleFlags
        if (hasFirstSampleFlags) {
          if (cursor + 4 > tc.end) throw new Error("trun first_sample_flags 截断")
          firstFlagsOverride = readUint32BE(mediaBuf, cursor)
          cursor += 4
        }

        if (sourceRunStart < mdatPayloadStart || sourceRunStart > mdatEnd) {
          throw new Error("trun 样本偏移指向配对 mdat 负载之外，无法安全封装")
        }

        const entryBytes =
          (hasDuration ? 4 : 0) +
          (hasSize ? 4 : 0) +
          (hasFlags ? 4 : 0) +
          (hasCts ? 4 : 0)

        if (cursor + sampleCount * entryBytes > tc.end) {
          throw new Error("trun 样本表字节数超出 box 边界（疑似截断或畸形分片）")
        }

        if (sampleCount > 0) {
          if (!hasDuration && defaultSampleDuration <= 0) {
            throw new Error("trun 缺少样本时长且默认样本时长为 0")
          }
          if (!hasSize) {
            if (defaultSampleSize <= 0) {
              throw new Error("trun 缺少样本尺寸且默认样本尺寸为 0")
            }
            if (sourceRunStart + sampleCount * defaultSampleSize > mdatEnd) {
              throw new Error("trun 缺省样本总字节超出 mdat 负载边界")
            }
          }
        }

        totalTrackSamples += sampleCount
        const preserveFlags = hasFlags || hasFirstSampleFlags
        let sampleTable: PackedSampleTable | null = null
        if (retainSampleTable) {
          sampleTable = {
            count: sampleCount,
            durations: new Uint32Array(sampleCount),
            sizes: new Uint32Array(sampleCount),
            flags: preserveFlags ? new Uint32Array(sampleCount) : null,
            cts: hasCts ? new Int32Array(sampleCount) : null,
            offsets: new Uint32Array(sampleCount)
          }
        }

        let sampleByteCursor = sourceRunStart - mdatPayloadStart
        const maxMdatPayloadBytes = mdatEnd - mdatPayloadStart

        for (let i = 0; i < sampleCount; i++) {
          let duration = defaultSampleDuration
          let size = defaultSampleSize
          let sFlags = i === 0 && hasFirstSampleFlags ? firstFlagsOverride : defaultSampleFlags
          let cts = 0

          if (hasDuration) {
            duration = readUint32BE(mediaBuf, cursor)
            cursor += 4
          }
          if (hasSize) {
            size = readUint32BE(mediaBuf, cursor)
            cursor += 4
          }
          if (hasFlags) {
            sFlags = readUint32BE(mediaBuf, cursor)
            cursor += 4
          }
          if (hasCts) {
            cts =
              trunVersion === 0
                ? readUint32BE(mediaBuf, cursor)
                : readInt32BE(mediaBuf, cursor)
            cursor += 4
          }

          if (sampleByteCursor + size > maxMdatPayloadBytes) {
            throw new Error("trun 样本字节长度超出 mdat 边界，无法安全封装")
          }

          const localPts = fragmentDurationTicks + cts
          const localPtsEnd = localPts + duration
          if (localPts < minLocalPts) minLocalPts = localPts
          if (localPtsEnd > maxLocalPtsEnd) maxLocalPtsEnd = localPtsEnd
          fragmentDurationTicks += duration

          if (sampleTable) {
            sampleTable.durations[i] = duration
            sampleTable.sizes[i] = size
            sampleTable.offsets[i] = sampleByteCursor
            if (sampleTable.flags) sampleTable.flags[i] = sFlags
            if (sampleTable.cts) sampleTable.cts[i] = cts
          }
          sampleByteCursor += size
        }

        const totalByteLen = sampleByteCursor - (sourceRunStart - mdatPayloadStart)
        parsedTruns.push({
          rawBox: mediaBuf.subarray(tc.offset, tc.end),
          trunVersion,
          hasPerSampleFlags: preserveFlags,
          hasPerSampleCts: hasCts,
          defaultSampleFlags,
          offsetInMdatPayload: sourceRunStart - mdatPayloadStart,
          totalByteLen,
          sampleTable
        })
        prevRunEndInBuf = sourceRunStart + totalByteLen
      }

      fragments.push({
        moof: moofBytes,
        mdat: mdatBytes,
        mdatHeaderSize,
        baseDecodeTime,
        durationTicks: fragmentDurationTicks,
        minLocalPts,
        maxLocalPtsEnd,
        truns: parsedTruns
      })

      pendingMoofBox = null
      continue
    }

    if (pendingMoofBox && !BENIGN_INTER_FRAGMENT_BOXES.has(box.type)) {
      throw new Error(`moof 与 mdat 之间存在不支持的 box (${box.type})`)
    }
  }

  return fragments
}

/**
 * Rebuilds a compact `trun` box for trimmed audio samples directly from typed arrays.
 */
function buildTrimmedAudioTrun(
  count: number,
  durations: Uint32Array,
  sizes: Uint32Array,
  flagsArr: Uint32Array | null,
  ctsArr: Int32Array | null,
  preserveFlags: boolean,
  preserveCts: boolean
): Uint8Array {
  let flags = 0x000301 // data-offset-present | sample-duration | sample-size
  if (preserveFlags) flags |= 0x000400
  if (preserveCts) flags |= 0x000800

  const stride = 8 + (preserveFlags ? 4 : 0) + (preserveCts ? 4 : 0)
  const payload = new Uint8Array(12 + count * stride)
  payload[0] = preserveCts ? 1 : 0 // version 1 for signed CTS when CTS present
  payload[1] = (flags >>> 16) & 0xff
  payload[2] = (flags >>> 8) & 0xff
  payload[3] = flags & 0xff
  writeUint32BE(payload, 4, count)
  writeInt32BE(payload, 8, 0) // patched once final moof size is known

  let cursor = 12
  for (let i = 0; i < count; i++) {
    writeUint32BE(payload, cursor, durations[i])
    writeUint32BE(payload, cursor + 4, sizes[i])
    cursor += 8
    if (preserveFlags) {
      writeUint32BE(payload, cursor, flagsArr ? flagsArr[i] : 0)
      cursor += 4
    }
    if (preserveCts) {
      writeInt32BE(payload, cursor, ctsArr ? ctsArr[i] : 0)
      cursor += 4
    }
  }
  return makeBox("trun", [payload])
}

function trimAudioFragmentsAtSampleLevel(
  fragments: readonly ParsedFragment[],
  targetStartTicks: number,
  targetMaxEndTicks: number | null
): ParsedFragment[] {
  const result: ParsedFragment[] = []

  for (const frag of fragments) {
    let totalSamples = 0
    let anyFlags = false
    let anyCts = false
    for (const t of frag.truns) {
      if (t.hasPerSampleFlags) anyFlags = true
      if (t.hasPerSampleCts) anyCts = true
      totalSamples += t.sampleTable?.count ?? 0
    }
    if (!anyFlags && frag.truns.length > 1) {
      const firstDefFlags = frag.truns[0].defaultSampleFlags
      if (frag.truns.some((t) => t.defaultSampleFlags !== firstDefFlags)) {
        anyFlags = true
      }
    }
    if (totalSamples === 0) continue

    const fragStart = frag.baseDecodeTime
    const fragEnd = frag.baseDecodeTime + frag.durationTicks

    if (fragEnd <= targetStartTicks) {
      continue
    }
    if (targetMaxEndTicks !== null && fragStart >= targetMaxEndTicks) {
      continue
    }

    const needsLeadingTrim = fragStart < targetStartTicks
    const needsTrailingTrim =
      targetMaxEndTicks !== null && fragEnd > targetMaxEndTicks
    if (!needsLeadingTrim && !needsTrailingTrim) {
      result.push(frag)
      continue
    }

    const keptDurations = new Uint32Array(totalSamples)
    const keptSizes = new Uint32Array(totalSamples)
    const keptOffsets = new Uint32Array(totalSamples)
    const keptFlags = anyFlags ? new Uint32Array(totalSamples) : null
    const keptCts = anyCts ? new Int32Array(totalSamples) : null

    let keptCount = 0
    let dtsCursor = fragStart
    let firstKeptDts: number | null = null
    let totalKeptDuration = 0
    let totalKeptBytes = 0
    let trimmedMinLocalPts = Number.POSITIVE_INFINITY
    let trimmedMaxLocalPtsEnd = Number.NEGATIVE_INFINITY
    let stopScanning = false

    for (const t of frag.truns) {
      const st = t.sampleTable
      if (!st) continue
      for (let i = 0; i < st.count; i++) {
        const dur = st.durations[i]
        const sampleDts = dtsCursor
        dtsCursor += dur

        if (sampleDts < targetStartTicks) {
          continue
        }
        if (targetMaxEndTicks !== null && sampleDts >= targetMaxEndTicks) {
          stopScanning = true
          break
        }

        if (firstKeptDts === null) {
          firstKeptDts = sampleDts
        }
        const sz = st.sizes[i]
        const ctsVal = st.cts ? st.cts[i] : 0
        const localPts = totalKeptDuration + ctsVal
        const localPtsEnd = localPts + dur
        if (localPts < trimmedMinLocalPts) trimmedMinLocalPts = localPts
        if (localPtsEnd > trimmedMaxLocalPtsEnd) trimmedMaxLocalPtsEnd = localPtsEnd

        keptDurations[keptCount] = dur
        keptSizes[keptCount] = sz
        keptOffsets[keptCount] = st.offsets[i]
        if (keptFlags) keptFlags[keptCount] = st.flags ? st.flags[i] : t.defaultSampleFlags
        if (keptCts) keptCts[keptCount] = ctsVal
        keptCount++
        totalKeptDuration += dur
        totalKeptBytes += sz
      }
      if (stopScanning) break
    }

    if (keptCount === 0 || firstKeptDts === null) {
      continue
    }

    const origPayload = frag.mdat.subarray(frag.mdatHeaderSize)
    const trimmedPayload = new Uint8Array(totalKeptBytes)

    // Fast contiguous copy when kept samples are contiguous inside mdat (common case)
    let isContiguous = true
    let expectedOffset = keptOffsets[0]
    for (let i = 0; i < keptCount; i++) {
      const off = keptOffsets[i]
      const sz = keptSizes[i]
      if (off + sz > origPayload.byteLength) {
        throw new Error("音轨样本裁切越界")
      }
      if (off !== expectedOffset) {
        isContiguous = false
      }
      expectedOffset = off + sz
    }

    if (isContiguous) {
      trimmedPayload.set(
        origPayload.subarray(keptOffsets[0], keptOffsets[0] + totalKeptBytes),
        0
      )
    } else {
      let writePos = 0
      for (let i = 0; i < keptCount; i++) {
        const off = keptOffsets[i]
        const sz = keptSizes[i]
        trimmedPayload.set(origPayload.subarray(off, off + sz), writePos)
        writePos += sz
      }
    }

    const trimmedMdat = makeBox("mdat", [trimmedPayload])
    const rebuiltTrunBox = buildTrimmedAudioTrun(
      keptCount,
      keptDurations,
      keptSizes,
      keptFlags,
      keptCts,
      anyFlags,
      anyCts
    )

    result.push({
      moof: frag.moof,
      mdat: trimmedMdat,
      mdatHeaderSize: 8,
      baseDecodeTime: firstKeptDts,
      durationTicks: totalKeptDuration,
      minLocalPts: trimmedMinLocalPts,
      maxLocalPtsEnd: trimmedMaxLocalPtsEnd,
      truns: [
        {
          rawBox: rebuiltTrunBox,
          trunVersion: anyCts ? 1 : 0,
          hasPerSampleFlags: anyFlags,
          hasPerSampleCts: anyCts,
          defaultSampleFlags: frag.truns[0]?.defaultSampleFlags ?? 0,
          offsetInMdatPayload: 0,
          totalByteLen: totalKeptBytes,
          sampleTable: null
        }
      ]
    })
  }

  return result
}

/**
 * Computes the EXACT presentation timeline span across ALL samples of a track using
 * pre-aggregated per-fragment `[minLocalPts, maxLocalPtsEnd]` bounds (`O(fragments)`).
 */
function computeTrackPresentationSpan(
  fragments: readonly { frag: ParsedFragment; newBaseDecodeTime: number }[]
): { minPts: number; maxPtsEnd: number; spanTicks: number } {
  let minPts = Number.POSITIVE_INFINITY
  let maxPtsEnd = Number.NEGATIVE_INFINITY

  for (const item of fragments) {
    if (
      !Number.isFinite(item.frag.minLocalPts) ||
      !Number.isFinite(item.frag.maxLocalPtsEnd)
    ) {
      continue
    }
    const pts = item.newBaseDecodeTime + item.frag.minLocalPts
    const ptsEnd = item.newBaseDecodeTime + item.frag.maxLocalPtsEnd
    if (pts < minPts) minPts = pts
    if (ptsEnd > maxPtsEnd) maxPtsEnd = ptsEnd
  }

  if (!Number.isFinite(minPts) || !Number.isFinite(maxPtsEnd) || maxPtsEnd <= minPts) {
    return { minPts: 0, maxPtsEnd: 0, spanTicks: 0 }
  }
  return { minPts, maxPtsEnd, spanTicks: maxPtsEnd - minPts }
}

function rewriteTfhdBox(origTfhd: Uint8Array, newTrackId: number): Uint8Array {
  const boxes = parseBoxes(origTfhd)
  const tfhd = boxes[0]
  if (!tfhd) return origTfhd

  const p = tfhd.offset + tfhd.headerSize
  const version = origTfhd[p]
  const origFlags =
    (origTfhd[p + 1] << 16) | (origTfhd[p + 2] << 8) | origTfhd[p + 3]

  const hadBaseDataOffset = (origFlags & 0x000001) !== 0
  const newFlags = (origFlags & ~0x000001) | 0x020000

  const restStart = p + 8 + (hadBaseDataOffset ? 8 : 0)
  const rest = origTfhd.subarray(Math.min(restStart, tfhd.end), tfhd.end)

  const headerFields = new Uint8Array(8)
  headerFields[0] = version
  headerFields[1] = (newFlags >>> 16) & 0xff
  headerFields[2] = (newFlags >>> 8) & 0xff
  headerFields[3] = newFlags & 0xff
  writeUint32BE(headerFields, 4, newTrackId)

  return makeBox("tfhd", [headerFields, rest])
}

function buildTfdtV1Box(baseDecodeTime: number): Uint8Array {
  const body = new Uint8Array(12)
  body[0] = 1
  writeUint64BE(body, 4, Math.max(0, Math.round(baseDecodeTime)))
  return makeBox("tfdt", [body])
}

function ensureTrunHasDataOffsetField(rawTrun: Uint8Array): Uint8Array {
  const boxes = parseBoxes(rawTrun)
  const trun = boxes[0]
  if (!trun) return rawTrun

  const p = trun.offset + trun.headerSize
  const flags =
    (rawTrun[p + 1] << 16) | (rawTrun[p + 2] << 8) | rawTrun[p + 3]
  if ((flags & 0x000001) !== 0) {
    // Safe zero-copy view: makeBox("traf", ...) copies into newMoof before data_offset patching
    return rawTrun
  }

  const newFlags = flags | 0x000001
  const head = new Uint8Array(12)
  head[0] = rawTrun[p]
  head[1] = (newFlags >>> 16) & 0xff
  head[2] = (newFlags >>> 8) & 0xff
  head[3] = newFlags & 0xff
  head.set(rawTrun.subarray(p + 4, p + 8), 4)
  writeInt32BE(head, 8, 0)

  const tail = rawTrun.subarray(p + 8, trun.end)
  return makeBox("trun", [head, tail])
}

function rewriteMoofBox(
  frag: ParsedFragment,
  options: {
    newTrackId: number
    sequenceNumber: number
    newBaseDecodeTime: number
  }
): Uint8Array {
  const origMoof = frag.moof
  const boxes = parseBoxes(origMoof)
  const moof = boxes[0]
  if (!moof) throw new Error("无效的 moof 盒")

  const moofChildren = parseBoxes(origMoof, moof.offset + moof.headerSize, moof.end)
  const rebuiltMoofChildren: Uint8Array[] = []
  let hasMfhd = false

  for (const child of moofChildren) {
    if (child.type === "mfhd") {
      hasMfhd = true
      const body = new Uint8Array(8)
      writeUint32BE(body, 4, options.sequenceNumber)
      rebuiltMoofChildren.push(makeBox("mfhd", [body]))
    } else if (child.type === "traf") {
      const trafChildren = parseBoxes(
        origMoof,
        child.offset + child.headerSize,
        child.end
      )
      const rebuiltTrafChildren: Uint8Array[] = []
      let hasTfdt = false
      let insertedTruns = false

      for (const tc of trafChildren) {
        const view = origMoof.subarray(tc.offset, tc.end)
        if (tc.type === "tfhd") {
          rebuiltTrafChildren.push(rewriteTfhdBox(view, options.newTrackId))
        } else if (tc.type === "tfdt") {
          hasTfdt = true
          rebuiltTrafChildren.push(buildTfdtV1Box(options.newBaseDecodeTime))
        } else if (tc.type === "trun") {
          if (!insertedTruns) {
            for (const parsedTrun of frag.truns) {
              rebuiltTrafChildren.push(ensureTrunHasDataOffsetField(parsedTrun.rawBox))
            }
            insertedTruns = true
          }
        } else {
          rebuiltTrafChildren.push(view)
        }
      }

      if (!hasTfdt) {
        rebuiltTrafChildren.splice(1, 0, buildTfdtV1Box(options.newBaseDecodeTime))
      }
      if (!insertedTruns) {
        for (const parsedTrun of frag.truns) {
          rebuiltTrafChildren.push(ensureTrunHasDataOffsetField(parsedTrun.rawBox))
        }
      }

      rebuiltMoofChildren.push(makeBox("traf", rebuiltTrafChildren))
    } else {
      rebuiltMoofChildren.push(origMoof.subarray(child.offset, child.end))
    }
  }

  if (!hasMfhd) {
    const body = new Uint8Array(8)
    writeUint32BE(body, 4, options.sequenceNumber)
    rebuiltMoofChildren.unshift(makeBox("mfhd", [body]))
  }

  const newMoof = makeBox("moof", rebuiltMoofChildren)

  const nm = parseBoxes(newMoof)[0]
  if (nm) {
    const nmChildren = parseBoxes(newMoof, nm.offset + nm.headerSize, nm.end)
    for (const child of nmChildren) {
      if (child.type !== "traf") continue
      const trafChildren = parseBoxes(
        newMoof,
        child.offset + child.headerSize,
        child.end
      )
      let trunIdx = 0
      for (const tc of trafChildren) {
        if (tc.type !== "trun") continue
        const p = tc.offset + tc.headerSize
        const parsedTrun = frag.truns[trunIdx++]
        if (!parsedTrun) break
        const exactDataOffset =
          newMoof.byteLength + frag.mdatHeaderSize + parsedTrun.offsetInMdatPayload
        writeInt32BE(newMoof, p + 8, exactDataOffset)
      }
    }
  }

  return newMoof
}

function assertMonotonicDts(
  fragments: readonly { newBaseDecodeTime: number; durationTicks: number }[],
  label: string
): void {
  let prevEnd = -1
  for (let i = 0; i < fragments.length; i++) {
    const cur = fragments[i]
    if (cur.newBaseDecodeTime < 0) {
      throw new Error(`${label} 出现负 DTS 时间戳`)
    }
    if (i > 0 && cur.newBaseDecodeTime < prevEnd - 1) {
      throw new Error(`${label} 分片 DTS 倒退或重叠，已中止封装以避免损坏文件`)
    }
    prevEnd = cur.newBaseDecodeTime + cur.durationTicks
  }
}

export interface RemuxDashInput {
  videoInit: Uint8Array
  videoMedia: Uint8Array
  videoMediaOffset?: number
  audioInit?: Uint8Array | null
  audioMedia?: Uint8Array | null
  audioMediaOffset?: number
}

export interface RemuxDashOutput {
  data: Uint8Array
  durationSec: number
  videoDurationSec: number
  audioDurationSec: number
  videoFragmentCount: number
  audioFragmentCount: number
}

export function remuxDashToMp4(input: RemuxDashInput): RemuxDashOutput {
  const videoTrack = extractInitTrack(input.videoInit)
  // Video fragments snap to GOP boundaries and never need per-sample trimming -> 0 sample allocations!
  const videoFragments = extractParsedFragments(
    input.videoMedia,
    videoTrack,
    input.videoMediaOffset ?? 0,
    false
  )
  if (videoFragments.length === 0) {
    throw new Error("未解析到有效的视频媒体分片 (moof/mdat)")
  }

  const videoFirstDtsTicks = videoFragments[0].baseDecodeTime
  const shiftedVideo = videoFragments.map((vf) => ({
    frag: vf,
    newBaseDecodeTime: vf.baseDecodeTime - videoFirstDtsTicks,
    durationTicks: vf.durationTicks
  }))
  assertMonotonicDts(shiftedVideo, "视频轨")

  // P1-4: Compute full sample presentation interval `max(pts + duration) - min(pts)` across ALL samples
  const videoSpan = computeTrackPresentationSpan(shiftedVideo)
  const videoEditMediaTimeTicks = Math.max(0, videoSpan.minPts)
  const videoDurationSec = videoSpan.spanTicks / videoTrack.mediaTimescale
  const videoFirstPtsSec =
    Math.max(0, videoFirstDtsTicks + videoSpan.minPts) / videoTrack.mediaTimescale
  const videoEndPtsSec = videoFirstPtsSec + videoDurationSec

  let audioTrack: ParsedInitTrack | null = null
  let shiftedAudio: Array<{
    frag: ParsedFragment
    newBaseDecodeTime: number
    durationTicks: number
  }> = []
  let audioDurationSec = 0

  const hasAudioInput = Boolean(
    input.audioInit && input.audioMedia && input.audioMedia.byteLength > 0
  )

  if (hasAudioInput && input.audioInit && input.audioMedia) {
    audioTrack = extractInitTrack(input.audioInit)
    const rawAudioFragments = extractParsedFragments(
      input.audioMedia,
      audioTrack,
      input.audioMediaOffset ?? 0,
      true
    )
    if (rawAudioFragments.length === 0) {
      throw new Error("未解析到有效的音频媒体分片 (moof/mdat)")
    }

    const audioOriginTicks = Math.round(videoFirstPtsSec * audioTrack.mediaTimescale)
    const audioMaxEndTicks = Math.round(
      (videoEndPtsSec + 0.05) * audioTrack.mediaTimescale
    )
    const trimmedAudio = trimAudioFragmentsAtSampleLevel(
      rawAudioFragments,
      audioOriginTicks,
      audioMaxEndTicks
    )

    if (trimmedAudio.length === 0) {
      throw new Error("音轨在选定视频时间范围内无有效对齐采样，请切换本地录制模式")
    }

    shiftedAudio = trimmedAudio.map((af) => ({
      frag: af,
      newBaseDecodeTime: af.baseDecodeTime - audioOriginTicks,
      durationTicks: af.durationTicks
    }))
    assertMonotonicDts(shiftedAudio, "音频轨")

    const audioSpan = computeTrackPresentationSpan(shiftedAudio)
    audioDurationSec = audioSpan.maxPtsEnd / audioTrack.mediaTimescale
  }

  interface ScheduledFragment {
    trackId: number
    sortTimeSec: number
    newBaseDecodeTime: number
    frag: ParsedFragment
  }

  const scheduled: ScheduledFragment[] = new Array(
    shiftedVideo.length + shiftedAudio.length
  )
  let schedIdx = 0
  for (let i = 0; i < shiftedVideo.length; i++) {
    const v = shiftedVideo[i]
    scheduled[schedIdx++] = {
      trackId: 1,
      sortTimeSec: v.newBaseDecodeTime / videoTrack.mediaTimescale,
      newBaseDecodeTime: v.newBaseDecodeTime,
      frag: v.frag
    }
  }
  if (audioTrack) {
    for (let i = 0; i < shiftedAudio.length; i++) {
      const a = shiftedAudio[i]
      scheduled[schedIdx++] = {
        trackId: 2,
        sortTimeSec: a.newBaseDecodeTime / audioTrack.mediaTimescale,
        newBaseDecodeTime: a.newBaseDecodeTime,
        frag: a.frag
      }
    }
  }

  scheduled.sort((a, b) => {
    if (Math.abs(a.sortTimeSec - b.sortTimeSec) > 1e-6) {
      return a.sortTimeSec - b.sortTimeSec
    }
    return a.trackId - b.trackId
  })

  const durationSec = Math.max(0.01, videoDurationSec, audioDurationSec)
  const hasAudio = Boolean(audioTrack && shiftedAudio.length > 0)

  const { box: mvhdBox, timescale: mvhdTimescale } = rewriteMvhdBox(
    videoTrack.mvhdBox,
    0,
    hasAudio ? 3 : 2
  )

  const videoTrakBox = rewriteTrakBox(
    videoTrack.trakBox,
    1,
    0,
    0,
    videoEditMediaTimeTicks
  )

  const mvexChildren: Uint8Array[] = [
    buildMehdBox(durationSec * mvhdTimescale),
    rewriteTrexTrackId(videoTrack.trexBox, 1)
  ]
  const moovChildren: Uint8Array[] = [mvhdBox, videoTrakBox]

  if (hasAudio && audioTrack) {
    const audioTrakBox = rewriteTrakBox(audioTrack.trakBox, 2, 0, 0, 0)
    moovChildren.push(audioTrakBox)
    mvexChildren.push(rewriteTrexTrackId(audioTrack.trexBox, 2))
  }

  moovChildren.push(makeBox("mvex", mvexChildren))

  const ftypBox = buildFtypBox()
  const moovBox = makeBox("moov", moovChildren)
  const rewrittenMoofs: Uint8Array[] = new Array(scheduled.length)

  let totalBytes = ftypBox.byteLength + moovBox.byteLength
  for (let i = 0; i < scheduled.length; i++) {
    const item = scheduled[i]
    const rewrittenMoof = rewriteMoofBox(item.frag, {
      newTrackId: item.trackId,
      sequenceNumber: i + 1,
      newBaseDecodeTime: item.newBaseDecodeTime
    })
    rewrittenMoofs[i] = rewrittenMoof
    totalBytes += rewrittenMoof.byteLength + item.frag.mdat.byteLength
  }

  // Write directly into a single pre-sized output Uint8Array!
  const finalBytes = new Uint8Array(totalBytes)
  let writeCursor = 0
  finalBytes.set(ftypBox, writeCursor)
  writeCursor += ftypBox.byteLength
  finalBytes.set(moovBox, writeCursor)
  writeCursor += moovBox.byteLength

  for (let i = 0; i < scheduled.length; i++) {
    const moofPart = rewrittenMoofs[i]
    const mdatPart = scheduled[i].frag.mdat
    finalBytes.set(moofPart, writeCursor)
    writeCursor += moofPart.byteLength
    finalBytes.set(mdatPart, writeCursor)
    writeCursor += mdatPart.byteLength
  }

  if (readFourCC(finalBytes, 4) !== "ftyp") {
    throw new Error("MP4 封装校验失败")
  }

  return {
    data: finalBytes,
    durationSec,
    videoDurationSec,
    audioDurationSec,
    videoFragmentCount: shiftedVideo.length,
    audioFragmentCount: shiftedAudio.length
  }
}
