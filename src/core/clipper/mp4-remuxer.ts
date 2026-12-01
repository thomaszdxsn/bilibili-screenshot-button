import {
  parseBoxes,
  readFourCC,
  readInt32BE,
  readUint32BE,
  readUint64BE
} from "./sidx-parser"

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
  for (let i = 0; i < 4; i++) {
    buf[offset + i] = fourcc.charCodeAt(i) & 0xff
  }
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

function makeBox(type: string, payloads: readonly Uint8Array[]): Uint8Array {
  let payloadLen = 0
  for (const p of payloads) payloadLen += p.byteLength
  const out = new Uint8Array(8 + payloadLen)
  writeUint32BE(out, 0, out.byteLength)
  writeFourCC(out, 4, type)
  let offset = 8
  for (const p of payloads) {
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
  body[0] = 1 // version 1 (64-bit fragment_duration)
  writeUint64BE(body, 4, Math.max(0, Math.round(fragmentDurationTicks)))
  return makeBox("mehd", [body])
}

/**
 * Builds an ISO-BMFF `edts` -> `elst` box (version 1) that shifts presentation start
 * by `mediaTimeTicks` (e.g. B-frame initial composition offset) so playback starts cleanly at t = 0.
 */
function buildEditListBox(mediaTimeTicks: number): Uint8Array {
  // version=1, flags=0, entry_count=1, segment_duration=0 (entire fragmented movie), media_time, rate=1.0
  const body = new Uint8Array(28)
  body[0] = 1
  writeUint32BE(body, 4, 1) // entry_count = 1
  writeUint64BE(body, 8, 0) // segment_duration = 0 -> covers entire fragmented track
  writeInt64BE(body, 16, mediaTimeTicks)
  // media_rate_integer = 1 (0x0001), media_rate_fraction = 0 (0x0000)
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
  writeUint32BE(body, 8, 1) // default_sample_description_index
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
      trexBox = initBuf.slice(trex.offset, trex.end)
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
    mvhdBox: initBuf.slice(mvhd.offset, mvhd.end),
    trakBox: initBuf.slice(trak.offset, trak.end),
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
    const slice = origMdia.slice(child.offset, child.end)
    if (child.type === "mdhd") {
      const p = child.headerSize
      const version = slice[p]
      if (version === 1 && p + 32 <= slice.length) {
        writeUint64BE(slice, p + 24, durationTicks)
      } else if (version === 0 && p + 20 <= slice.length) {
        writeUint32BE(slice, p + 16, Math.min(0xffffffff, durationTicks))
      }
    }
    rebuilt.push(slice)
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
    // Strip stale edit lists; re-emit a clean presentation edit list if needed
    if (child.type === "edts") continue

    const slice = origTrak.slice(child.offset, child.end)
    if (child.type === "tkhd") {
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
      rebuilt.push(rewriteMdiaDuration(slice, mdhdDurationTicks))
    } else {
      rebuilt.push(slice)
    }
  }

  return makeBox("trak", rebuilt)
}

interface ParsedSample {
  duration: number
  size: number
  flags: number
  cts: number
  offsetInMdatPayload: number
}

interface ParsedTrun {
  rawBox: Uint8Array
  offsetInMdatPayload: number
  totalByteLen: number
  samples: ParsedSample[]
}

interface ParsedFragment {
  moof: Uint8Array
  mdat: Uint8Array
  mdatHeaderSize: number
  baseDecodeTime: number
  durationTicks: number
  firstSampleCts: number
  truns: ParsedTrun[]
}

/**
 * Extracts and validates `(moof, mdat)` fragment pairs from a source fMP4 media buffer.
 * Handles intervening benign boxes (e.g. `free`, `skip`, `emsg`, `styp`, `sidx`),
 * `tfhd.base_data_offset`, signed `trun.data_offset`, and omitted `trun.data_offset`.
 * Throws explicitly on unsupported or out-of-bounds layouts rather than emitting corrupt MP4s.
 */
function extractParsedFragments(
  mediaBuf: Uint8Array,
  track: ParsedInitTrack,
  bufferFileOffset = 0
): ParsedFragment[] {
  const boxes = parseBoxes(mediaBuf)
  const fragments: ParsedFragment[] = []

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

      const moofBytes = mediaBuf.slice(pendingMoofBox.offset, pendingMoofBox.end)
      const mdatBytes = mediaBuf.slice(box.offset, box.end)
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
          if (flags & 0x000002) cursor += 4 // sample_description_index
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

      // Resolve exact source base offset in local mediaBuf coordinates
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
        // Both `default-base-is-moof` and ISO-BMFF implicit first-traf base resolve to moof start
        sourceBase = pendingMoofBox.offset
      }

      const trunBoxes = trafChildren.filter((c) => c.type === "trun")
      if (trunBoxes.length === 0) {
        throw new Error("moof/traf 缺少 trun")
      }

      const parsedTruns: ParsedTrun[] = []
      let prevRunEndInBuf: number | null = null
      let fragmentDurationTicks = 0
      let firstSampleCts: number | null = null

      for (const tc of trunBoxes) {
        const p = tc.offset + tc.headerSize
        if (p + 8 > tc.end) throw new Error("trun 头截断")
        const trunVersion = mediaBuf[p]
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

        let sourceRunStart: number
        if (hasDataOffset) {
          if (cursor + 4 > tc.end) throw new Error("trun data_offset 截断")
          const signedDataOffset = readInt32BE(mediaBuf, cursor)
          cursor += 4
          sourceRunStart = sourceBase + signedDataOffset
        } else if (prevRunEndInBuf !== null) {
          sourceRunStart = prevRunEndInBuf
        } else {
          sourceRunStart = sourceBase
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

        const samples: ParsedSample[] = []
        let sampleByteCursor = sourceRunStart - mdatPayloadStart

        for (let i = 0; i < sampleCount; i++) {
          let duration = defaultSampleDuration
          let size = defaultSampleSize
          let sFlags = i === 0 && hasFirstSampleFlags ? firstFlagsOverride : defaultSampleFlags
          let cts = 0

          if (hasDuration) {
            if (cursor + 4 > tc.end) throw new Error("trun sample_duration 截断")
            duration = readUint32BE(mediaBuf, cursor)
            cursor += 4
          }
          if (hasSize) {
            if (cursor + 4 > tc.end) throw new Error("trun sample_size 截断")
            size = readUint32BE(mediaBuf, cursor)
            cursor += 4
          }
          if (hasFlags) {
            if (cursor + 4 > tc.end) throw new Error("trun sample_flags 截断")
            sFlags = readUint32BE(mediaBuf, cursor)
            cursor += 4
          }
          if (hasCts) {
            if (cursor + 4 > tc.end) throw new Error("trun sample_cts 截断")
            cts = trunVersion === 0 ? readUint32BE(mediaBuf, cursor) : readInt32BE(mediaBuf, cursor)
            cursor += 4
          }

          if (firstSampleCts === null) {
            firstSampleCts = cts
          }
          fragmentDurationTicks += duration

          samples.push({
            duration,
            size,
            flags: sFlags,
            cts,
            offsetInMdatPayload: sampleByteCursor
          })
          sampleByteCursor += size
        }

        const totalByteLen = sampleByteCursor - (sourceRunStart - mdatPayloadStart)
        if (sourceRunStart + totalByteLen > mdatEnd) {
          throw new Error("trun 样本字节长度超出 mdat 边界，无法安全封装")
        }

        parsedTruns.push({
          rawBox: mediaBuf.slice(tc.offset, tc.end),
          offsetInMdatPayload: sourceRunStart - mdatPayloadStart,
          totalByteLen,
          samples
        })
        prevRunEndInBuf = sourceRunStart + totalByteLen
      }

      fragments.push({
        moof: moofBytes,
        mdat: mdatBytes,
        mdatHeaderSize,
        baseDecodeTime,
        durationTicks: fragmentDurationTicks,
        firstSampleCts: firstSampleCts ?? 0,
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

function buildCompactAudioTrun(samples: readonly ParsedSample[]): Uint8Array {
  // flags: data-offset-present (0x000001) | sample-duration-present (0x000100) | sample-size-present (0x000200)
  const flags = 0x000301
  const payload = new Uint8Array(12 + samples.length * 8)
  payload[0] = 0 // version 0
  payload[1] = (flags >>> 16) & 0xff
  payload[2] = (flags >>> 8) & 0xff
  payload[3] = flags & 0xff
  writeUint32BE(payload, 4, samples.length)
  writeInt32BE(payload, 8, 0) // data_offset patched once final moof size is known

  let cursor = 12
  for (const s of samples) {
    writeUint32BE(payload, cursor, s.duration)
    writeUint32BE(payload, cursor + 4, s.size)
    cursor += 8
  }
  return makeBox("trun", [payload])
}

/**
 * Trims leading (and optionally trailing) individual audio samples from audio fragments
 * so audio starts cleanly at or immediately after `targetStartTicks` with ZERO overlap
 * and strictly monotonic DTS across fragments.
 */
function trimAudioFragmentsAtSampleLevel(
  fragments: readonly ParsedFragment[],
  targetStartTicks: number,
  targetMaxEndTicks: number | null
): ParsedFragment[] {
  const result: ParsedFragment[] = []

  for (const frag of fragments) {
    const allSamples: ParsedSample[] = []
    for (const t of frag.truns) {
      for (const s of t.samples) allSamples.push(s)
    }
    if (allSamples.length === 0) continue

    const fragStart = frag.baseDecodeTime
    const fragEnd = frag.baseDecodeTime + frag.durationTicks

    // Entire fragment lies before target start -> drop cleanly
    if (fragEnd <= targetStartTicks) {
      continue
    }
    // Entire fragment lies beyond target max end -> drop cleanly
    if (targetMaxEndTicks !== null && fragStart >= targetMaxEndTicks) {
      continue
    }

    // Fragment lies completely inside [targetStartTicks, targetMaxEndTicks] -> keep untouched!
    const needsLeadingTrim = fragStart < targetStartTicks
    const needsTrailingTrim =
      targetMaxEndTicks !== null && fragEnd > targetMaxEndTicks
    if (!needsLeadingTrim && !needsTrailingTrim) {
      result.push(frag)
      continue
    }

    // Sample-level trim inside this fragment
    const keptSamples: ParsedSample[] = []
    let dtsCursor = fragStart
    let firstKeptDts: number | null = null
    let totalKeptDuration = 0
    let totalKeptBytes = 0

    for (const s of allSamples) {
      const sampleDts = dtsCursor
      dtsCursor += s.duration

      if (sampleDts < targetStartTicks) {
        continue
      }
      if (targetMaxEndTicks !== null && sampleDts >= targetMaxEndTicks) {
        break
      }

      if (firstKeptDts === null) {
        firstKeptDts = sampleDts
      }
      keptSamples.push(s)
      totalKeptDuration += s.duration
      totalKeptBytes += s.size
    }

    if (keptSamples.length === 0 || firstKeptDts === null) {
      continue
    }

    const origPayload = frag.mdat.subarray(frag.mdatHeaderSize)
    const trimmedPayload = new Uint8Array(totalKeptBytes)
    let writePos = 0
    const remappedSamples: ParsedSample[] = []

    for (const s of keptSamples) {
      if (s.offsetInMdatPayload + s.size > origPayload.byteLength) {
        throw new Error("音轨样本裁切越界")
      }
      trimmedPayload.set(
        origPayload.subarray(s.offsetInMdatPayload, s.offsetInMdatPayload + s.size),
        writePos
      )
      remappedSamples.push({
        ...s,
        offsetInMdatPayload: writePos
      })
      writePos += s.size
    }

    const trimmedMdat = makeBox("mdat", [trimmedPayload])
    const rebuiltTrunBox = buildCompactAudioTrun(remappedSamples)

    result.push({
      moof: frag.moof,
      mdat: trimmedMdat,
      mdatHeaderSize: 8,
      baseDecodeTime: firstKeptDts,
      durationTicks: totalKeptDuration,
      firstSampleCts: 0,
      truns: [
        {
          rawBox: rebuiltTrunBox,
          offsetInMdatPayload: 0,
          totalByteLen: totalKeptBytes,
          samples: remappedSamples
        }
      ]
    })
  }

  return result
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
  // Clear base-data-offset-present (0x000001) and set default-base-is-moof (0x020000)
  const newFlags = (origFlags & ~0x000001) | 0x020000

  const restStart = p + 8 + (hadBaseDataOffset ? 8 : 0)
  const rest = origTfhd.slice(Math.min(restStart, tfhd.end), tfhd.end)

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
  body[0] = 1 // version 1 (64-bit baseMediaDecodeTime)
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
    return new Uint8Array(rawTrun)
  }

  // Insert 4-byte data_offset right after sample_count and set data-offset-present (0x000001)
  const newFlags = flags | 0x000001
  const head = new Uint8Array(12)
  head[0] = rawTrun[p]
  head[1] = (newFlags >>> 16) & 0xff
  head[2] = (newFlags >>> 8) & 0xff
  head[3] = newFlags & 0xff
  head.set(rawTrun.subarray(p + 4, p + 8), 4) // sample_count
  writeInt32BE(head, 8, 0) // placeholder data_offset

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
        const slice = origMoof.slice(tc.offset, tc.end)
        if (tc.type === "tfhd") {
          rebuiltTrafChildren.push(rewriteTfhdBox(slice, options.newTrackId))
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
          rebuiltTrafChildren.push(slice)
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
      rebuiltMoofChildren.push(origMoof.slice(child.offset, child.end))
    }
  }

  if (!hasMfhd) {
    const body = new Uint8Array(8)
    writeUint32BE(body, 4, options.sequenceNumber)
    rebuiltMoofChildren.unshift(makeBox("mfhd", [body]))
  }

  const newMoof = makeBox("moof", rebuiltMoofChildren)

  // Patch every `trun.data_offset` with exact signed offset relative to start of `newMoof`
  // pointing directly to `newMoof.byteLength + frag.mdatHeaderSize + trun.offsetInMdatPayload`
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
  videoFragmentCount: number
  audioFragmentCount: number
}

/**
 * Remuxes separate DASH fMP4 video and audio segments into a single standard,
 * PTS/DTS zero-aligned fragmented MP4 file:
 * - Maps every `trun.data_offset` accurately even with intervening boxes (e.g. `free`) or `tfhd.base_data_offset`
 * - Preserves B-frame initial presentation alignment via `edts/elst`
 * - Trims straddling audio fragments at sample granularity so audio DTS is strictly monotonic and A/V synced
 */
export function remuxDashToMp4(input: RemuxDashInput): RemuxDashOutput {
  const videoTrack = extractInitTrack(input.videoInit)
  const videoFragments = extractParsedFragments(
    input.videoMedia,
    videoTrack,
    input.videoMediaOffset ?? 0
  )
  if (videoFragments.length === 0) {
    throw new Error("未解析到有效的视频媒体分片 (moof/mdat)")
  }

  const videoFirstDtsTicks = videoFragments[0].baseDecodeTime
  const videoFirstCts = Math.max(0, videoFragments[0].firstSampleCts)
  const videoFirstPtsTicks = videoFirstDtsTicks + videoFirstCts
  const videoFirstPtsSec = videoFirstPtsTicks / videoTrack.mediaTimescale

  const shiftedVideo = videoFragments.map((vf) => ({
    frag: vf,
    newBaseDecodeTime: vf.baseDecodeTime - videoFirstDtsTicks,
    durationTicks: vf.durationTicks
  }))
  assertMonotonicDts(shiftedVideo, "视频轨")

  const lastVideo = shiftedVideo[shiftedVideo.length - 1]
  const videoDurationSec =
    Math.max(0, lastVideo.newBaseDecodeTime + lastVideo.durationTicks - videoFirstCts) /
    videoTrack.mediaTimescale
  const videoEndPtsSec = videoFirstPtsSec + videoDurationSec

  let audioTrack: ParsedInitTrack | null = null
  let shiftedAudio: Array<{
    frag: ParsedFragment
    newBaseDecodeTime: number
    durationTicks: number
  }> = []

  const hasAudioInput = Boolean(
    input.audioInit && input.audioMedia && input.audioMedia.byteLength > 0
  )

  if (hasAudioInput && input.audioInit && input.audioMedia) {
    audioTrack = extractInitTrack(input.audioInit)
    const rawAudioFragments = extractParsedFragments(
      input.audioMedia,
      audioTrack,
      input.audioMediaOffset ?? 0
    )
    if (rawAudioFragments.length === 0) {
      throw new Error("未解析到有效的音频媒体分片 (moof/mdat)")
    }

    const audioOriginTicks = Math.round(videoFirstPtsSec * audioTrack.mediaTimescale)
    // Trim leading audio samples prior to video's first presentation timestamp and
    // trailing audio samples beyond video end (keeping small 50ms cushion for last frame).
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

    // Subtract the EXACT SAME constant `audioOriginTicks` across ALL fragments (no per-fragment clamp!)
    shiftedAudio = trimmedAudio.map((af) => ({
      frag: af,
      newBaseDecodeTime: af.baseDecodeTime - audioOriginTicks,
      durationTicks: af.durationTicks
    }))
    assertMonotonicDts(shiftedAudio, "音频轨")
  }

  interface ScheduledFragment {
    trackId: number
    sortTimeSec: number
    newBaseDecodeTime: number
    frag: ParsedFragment
  }

  const scheduled: ScheduledFragment[] = []
  let maxEndSec = videoDurationSec

  for (const v of shiftedVideo) {
    scheduled.push({
      trackId: 1,
      sortTimeSec: v.newBaseDecodeTime / videoTrack.mediaTimescale,
      newBaseDecodeTime: v.newBaseDecodeTime,
      frag: v.frag
    })
  }

  if (audioTrack) {
    for (const a of shiftedAudio) {
      const endSec = (a.newBaseDecodeTime + a.durationTicks) / audioTrack.mediaTimescale
      if (endSec > maxEndSec) maxEndSec = endSec
      scheduled.push({
        trackId: 2,
        sortTimeSec: a.newBaseDecodeTime / audioTrack.mediaTimescale,
        newBaseDecodeTime: a.newBaseDecodeTime,
        frag: a.frag
      })
    }
  }

  scheduled.sort((a, b) => {
    if (Math.abs(a.sortTimeSec - b.sortTimeSec) > 1e-6) {
      return a.sortTimeSec - b.sortTimeSec
    }
    return a.trackId - b.trackId
  })

  const durationSec = Math.max(0.01, maxEndSec)
  const hasAudio = Boolean(audioTrack && shiftedAudio.length > 0)

  // ISO/IEC 14496-12 fragmented MP4 (empty_moov): mvhd/tkhd/mdhd duration = 0, mehd carries fragment_duration
  const { box: mvhdBox, timescale: mvhdTimescale } = rewriteMvhdBox(
    videoTrack.mvhdBox,
    0,
    hasAudio ? 3 : 2
  )

  const videoTrakBox = rewriteTrakBox(videoTrack.trakBox, 1, 0, 0, videoFirstCts)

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

  const outputParts: Uint8Array[] = [buildFtypBox(), makeBox("moov", moovChildren)]

  let seq = 1
  for (const item of scheduled) {
    const rewrittenMoof = rewriteMoofBox(item.frag, {
      newTrackId: item.trackId,
      sequenceNumber: seq++,
      newBaseDecodeTime: item.newBaseDecodeTime
    })
    outputParts.push(rewrittenMoof, item.frag.mdat)
  }

  const finalBytes = concatBytes(outputParts)
  if (readFourCC(finalBytes, 4) !== "ftyp") {
    throw new Error("MP4 封装校验失败")
  }

  return {
    data: finalBytes,
    durationSec,
    videoFragmentCount: shiftedVideo.length,
    audioFragmentCount: shiftedAudio.length
  }
}
