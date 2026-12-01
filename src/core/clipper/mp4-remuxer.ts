import { parseBoxes, readFourCC, readUint32BE, readUint64BE } from "./sidx-parser"

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
  const v = value >>> 0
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

function buildMehdBox(fragmentDurationMs: number): Uint8Array {
  const body = new Uint8Array(12)
  body[0] = 1 // version 1 (64-bit fragment_duration)
  writeUint64BE(body, 4, Math.max(0, Math.round(fragmentDurationMs)))
  return makeBox("mehd", [body])
}

function buildDefaultTrexBox(trackId: number): Uint8Array {
  const body = new Uint8Array(24)
  // version=0, flags=0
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

  // Find media timescale inside trak -> mdia -> mdhd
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

  // Extract trex from mvex if present
  const mvex = findChildBox(initBuf, moov.offset + moov.headerSize, moov.end, "mvex")
  let trexBox = buildDefaultTrexBox(1)
  let defaultSampleDuration = 0
  if (mvex) {
    const trex = findChildBox(initBuf, mvex.offset + mvex.headerSize, mvex.end, "trex")
    if (trex) {
      trexBox = initBuf.slice(trex.offset, trex.end)
      const trexPayload = trex.offset + trex.headerSize
      if (trexPayload + 16 <= trex.end) {
        defaultSampleDuration = readUint32BE(initBuf, trexPayload + 12)
      }
    }
  }

  return {
    mvhdTimescale: mvhdTimescale > 0 ? mvhdTimescale : 1000,
    mvhdBox: initBuf.slice(mvhd.offset, mvhd.end),
    trakBox: initBuf.slice(trak.offset, trak.end),
    mediaTimescale: mediaTimescale > 0 ? mediaTimescale : 1000,
    trexBox,
    defaultSampleDuration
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
  mdhdDurationTicks: number
): Uint8Array {
  const boxes = parseBoxes(origTrak)
  const trak = boxes[0]
  if (!trak) return origTrak

  const children = parseBoxes(origTrak, trak.offset + trak.headerSize, trak.end)
  const rebuilt: Uint8Array[] = []

  for (const child of children) {
    // Strip stale edit lists so the clipped stream starts cleanly at t = 0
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
    } else if (child.type === "mdia") {
      rebuilt.push(rewriteMdiaDuration(slice, mdhdDurationTicks))
    } else {
      rebuilt.push(slice)
    }
  }

  return makeBox("trak", rebuilt)
}

interface MediaFragment {
  moof: Uint8Array
  mdat: Uint8Array
  baseDecodeTime: number
  durationTicks: number
}

function inspectMoofTiming(
  moofBuf: Uint8Array,
  defaultSampleDurationFromTrex: number
): { baseDecodeTime: number; durationTicks: number } {
  const moofBoxes = parseBoxes(moofBuf)
  const moof = moofBoxes[0]
  if (!moof) return { baseDecodeTime: 0, durationTicks: 0 }

  const traf = findChildBox(moofBuf, moof.offset + moof.headerSize, moof.end, "traf")
  if (!traf) return { baseDecodeTime: 0, durationTicks: 0 }

  const children = parseBoxes(moofBuf, traf.offset + traf.headerSize, traf.end)

  let baseDecodeTime = 0
  let tfhdDefaultDuration = defaultSampleDurationFromTrex
  let totalDuration = 0

  for (const child of children) {
    const p = child.offset + child.headerSize
    if (child.type === "tfhd") {
      const flags =
        (moofBuf[p + 1] << 16) | (moofBuf[p + 2] << 8) | moofBuf[p + 3]
      let cursor = p + 8 // version/flags (4) + track_ID (4)
      if (flags & 0x000001) cursor += 8 // base_data_offset
      if (flags & 0x000002) cursor += 4 // sample_description_index
      if (flags & 0x000008 && cursor + 4 <= child.end) {
        tfhdDefaultDuration = readUint32BE(moofBuf, cursor)
      }
    } else if (child.type === "tfdt") {
      const version = moofBuf[p]
      if (version === 1 && p + 12 <= child.end) {
        baseDecodeTime = readUint64BE(moofBuf, p + 4)
      } else if (version === 0 && p + 8 <= child.end) {
        baseDecodeTime = readUint32BE(moofBuf, p + 4)
      }
    } else if (child.type === "trun") {
      const flags =
        (moofBuf[p + 1] << 16) | (moofBuf[p + 2] << 8) | moofBuf[p + 3]
      const sampleCount = readUint32BE(moofBuf, p + 4)
      let cursor = p + 8
      if (flags & 0x000001) cursor += 4 // data_offset
      if (flags & 0x000004) cursor += 4 // first_sample_flags
      const hasDuration = (flags & 0x000100) !== 0
      const hasSize = (flags & 0x000200) !== 0
      const hasFlags = (flags & 0x000400) !== 0
      const hasCts = (flags & 0x000800) !== 0

      if (!hasDuration) {
        totalDuration += sampleCount * tfhdDefaultDuration
      } else {
        const entryStride =
          (hasDuration ? 4 : 0) +
          (hasSize ? 4 : 0) +
          (hasFlags ? 4 : 0) +
          (hasCts ? 4 : 0)
        for (let i = 0; i < sampleCount && cursor + 4 <= child.end; i++) {
          totalDuration += readUint32BE(moofBuf, cursor)
          cursor += entryStride
        }
      }
    }
  }

  return { baseDecodeTime, durationTicks: totalDuration }
}

function extractMoofMdatPairs(
  mediaBuf: Uint8Array,
  defaultSampleDuration: number
): MediaFragment[] {
  const boxes = parseBoxes(mediaBuf)
  const pairs: MediaFragment[] = []
  let pendingMoof: Uint8Array | null = null

  for (const box of boxes) {
    if (box.type === "moof") {
      pendingMoof = mediaBuf.slice(box.offset, box.end)
    } else if (box.type === "mdat" && pendingMoof) {
      const mdat = mediaBuf.slice(box.offset, box.end)
      const { baseDecodeTime, durationTicks } = inspectMoofTiming(
        pendingMoof,
        defaultSampleDuration
      )
      pairs.push({
        moof: pendingMoof,
        mdat,
        baseDecodeTime,
        durationTicks
      })
      pendingMoof = null
    }
  }
  return pairs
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

function rewriteMoofBox(
  origMoof: Uint8Array,
  options: {
    newTrackId: number
    sequenceNumber: number
    newBaseDecodeTime: number
    mdatHeaderSize: number
  }
): Uint8Array {
  const boxes = parseBoxes(origMoof)
  const moof = boxes[0]
  if (!moof) return origMoof

  const moofChildren = parseBoxes(origMoof, moof.offset + moof.headerSize, moof.end)
  const origMoofSize = moof.size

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

      for (const tc of trafChildren) {
        const slice = origMoof.slice(tc.offset, tc.end)
        if (tc.type === "tfhd") {
          rebuiltTrafChildren.push(rewriteTfhdBox(slice, options.newTrackId))
        } else if (tc.type === "tfdt") {
          hasTfdt = true
          rebuiltTrafChildren.push(buildTfdtV1Box(options.newBaseDecodeTime))
        } else {
          rebuiltTrafChildren.push(slice)
        }
      }

      if (!hasTfdt) {
        rebuiltTrafChildren.splice(1, 0, buildTfdtV1Box(options.newBaseDecodeTime))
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
  const sizeDelta = newMoof.byteLength - origMoofSize

  // Adjust every `trun.data_offset` inside the new moof so it points accurately into mdat payload
  const newMoofBoxes = parseBoxes(newMoof)
  const nm = newMoofBoxes[0]
  if (nm) {
    const nmChildren = parseBoxes(newMoof, nm.offset + nm.headerSize, nm.end)
    for (const child of nmChildren) {
      if (child.type !== "traf") continue
      const trafChildren = parseBoxes(
        newMoof,
        child.offset + child.headerSize,
        child.end
      )
      for (const tc of trafChildren) {
        if (tc.type !== "trun") continue
        const p = tc.offset + tc.headerSize
        const flags =
          (newMoof[p + 1] << 16) | (newMoof[p + 2] << 8) | newMoof[p + 3]
        if ((flags & 0x000001) !== 0 && p + 12 <= tc.end) {
          const origDataOffset = readUint32BE(newMoof, p + 8)
          // Standard DASH trun data_offset is relative to start of moof (typically origMoofSize + 8)
          const updatedOffset =
            origDataOffset >= origMoofSize
              ? origDataOffset + sizeDelta
              : newMoof.byteLength + options.mdatHeaderSize
          writeUint32BE(newMoof, p + 8, updatedOffset)
        }
      }
    }
  }

  return newMoof
}

export interface RemuxDashInput {
  videoInit: Uint8Array
  videoMedia: Uint8Array
  audioInit?: Uint8Array | null
  audioMedia?: Uint8Array | null
}

export interface RemuxDashOutput {
  data: Uint8Array
  durationSec: number
  videoFragmentCount: number
  audioFragmentCount: number
}

/**
 * Remuxes separate Bilibili DASH fMP4 video and audio segments into a single standard,
 * PTS/DTS zero-aligned fragmented MP4 file playable natively in Chrome, QuickTime, VLC, etc.
 */
export function remuxDashToMp4(input: RemuxDashInput): RemuxDashOutput {
  const videoTrack = extractInitTrack(input.videoInit)
  const videoFragments = extractMoofMdatPairs(
    input.videoMedia,
    videoTrack.defaultSampleDuration
  )
  if (videoFragments.length === 0) {
    throw new Error("未解析到有效的视频媒体分片 (moof/mdat)")
  }

  let audioTrack: ParsedInitTrack | null = null
  let audioFragments: MediaFragment[] = []

  if (input.audioInit && input.audioMedia && input.audioMedia.byteLength > 0) {
    audioTrack = extractInitTrack(input.audioInit)
    audioFragments = extractMoofMdatPairs(
      input.audioMedia,
      audioTrack.defaultSampleDuration
    )
  }

  const videoFirstSec = videoFragments[0].baseDecodeTime / videoTrack.mediaTimescale

  // Anchor timeline origin to the video keyframe start so video always starts cleanly at t = 0
  // (never black-padded by an earlier audio segment). Filter out any leading audio fragment
  // that finishes completely before videoFirstSec.
  if (audioTrack && audioFragments.length > 0) {
    const filteredAudio = audioFragments.filter((af) => {
      const fragEndSec = (af.baseDecodeTime + af.durationTicks) / audioTrack!.mediaTimescale
      return fragEndSec > videoFirstSec + 0.05
    })
    if (filteredAudio.length > 0) {
      audioFragments = filteredAudio
    }
  }

  const audioFirstSec =
    audioTrack && audioFragments.length > 0
      ? audioFragments[0].baseDecodeTime / audioTrack.mediaTimescale
      : videoFirstSec

  // Preserve exact A/V sync within small boundary jitter while keeping video origin at 0
  const commonOriginSec =
    Math.abs(audioFirstSec - videoFirstSec) <= 0.25
      ? Math.min(videoFirstSec, audioFirstSec)
      : videoFirstSec
  const videoOriginTicks = Math.round(commonOriginSec * videoTrack.mediaTimescale)
  const audioOriginTicks = audioTrack
    ? Math.round(commonOriginSec * audioTrack.mediaTimescale)
    : 0

  interface ScheduledFragment {
    trackId: number
    sortTimeSec: number
    newBaseDecodeTime: number
    moof: Uint8Array
    mdat: Uint8Array
  }

  const scheduled: ScheduledFragment[] = []
  let maxEndSec = 0

  for (const vf of videoFragments) {
    const newBase = Math.max(0, vf.baseDecodeTime - videoOriginTicks)
    const endSec = (newBase + vf.durationTicks) / videoTrack.mediaTimescale
    if (endSec > maxEndSec) maxEndSec = endSec
    scheduled.push({
      trackId: 1,
      sortTimeSec: newBase / videoTrack.mediaTimescale,
      newBaseDecodeTime: newBase,
      moof: vf.moof,
      mdat: vf.mdat
    })
  }

  if (audioTrack) {
    for (const af of audioFragments) {
      const newBase = Math.max(0, af.baseDecodeTime - audioOriginTicks)
      const endSec = (newBase + af.durationTicks) / audioTrack.mediaTimescale
      if (endSec > maxEndSec) maxEndSec = endSec
      scheduled.push({
        trackId: 2,
        sortTimeSec: newBase / audioTrack.mediaTimescale,
        newBaseDecodeTime: newBase,
        moof: af.moof,
        mdat: af.mdat
      })
    }
  }

  // Interleave video & audio fragments monotonically in timeline order
  scheduled.sort((a, b) => {
    if (Math.abs(a.sortTimeSec - b.sortTimeSec) > 1e-6) {
      return a.sortTimeSec - b.sortTimeSec
    }
    return a.trackId - b.trackId
  })

  const durationSec = Math.max(0.01, maxEndSec)
  const hasAudio = Boolean(audioTrack && audioFragments.length > 0)
  // Per ISO/IEC 14496-12 for fragmented MP4 (empty_moov):
  // mvhd/tkhd/mdhd duration must be 0, while mvex/mehd carries the total fragment_duration.
  const { box: mvhdBox, timescale: mvhdTimescale } = rewriteMvhdBox(
    videoTrack.mvhdBox,
    0,
    hasAudio ? 3 : 2
  )

  const videoTrakBox = rewriteTrakBox(videoTrack.trakBox, 1, 0, 0)

  const mvexChildren: Uint8Array[] = [
    buildMehdBox(durationSec * mvhdTimescale),
    rewriteTrexTrackId(videoTrack.trexBox, 1)
  ]

  const moovChildren: Uint8Array[] = [mvhdBox, videoTrakBox]

  if (hasAudio && audioTrack) {
    const audioTrakBox = rewriteTrakBox(audioTrack.trakBox, 2, 0, 0)
    moovChildren.push(audioTrakBox)
    mvexChildren.push(rewriteTrexTrackId(audioTrack.trexBox, 2))
  }

  moovChildren.push(makeBox("mvex", mvexChildren))

  const outputParts: Uint8Array[] = [buildFtypBox(), makeBox("moov", moovChildren)]

  let seq = 1
  for (const frag of scheduled) {
    const mdatHeaderSize =
      frag.mdat.byteLength >= 8 && readUint32BE(frag.mdat, 0) === 1 ? 16 : 8
    const rewrittenMoof = rewriteMoofBox(frag.moof, {
      newTrackId: frag.trackId,
      sequenceNumber: seq++,
      newBaseDecodeTime: frag.newBaseDecodeTime,
      mdatHeaderSize
    })
    outputParts.push(rewrittenMoof, frag.mdat)
  }

  // Verify leading ftyp fourcc sanity
  const finalBytes = concatBytes(outputParts)
  if (readFourCC(finalBytes, 4) !== "ftyp") {
    throw new Error("MP4 封装校验失败")
  }

  return {
    data: finalBytes,
    durationSec,
    videoFragmentCount: videoFragments.length,
    audioFragmentCount: audioFragments.length
  }
}
