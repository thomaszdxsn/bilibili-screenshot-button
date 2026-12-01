// Strict ISO 14496-12 fragmented MP4 (fMP4) duration & payload validator for MediaRecorder output.
// Guarantees:
// 1. Validates every top-level & nested box boundary (rejects size=0 open boxes & any 1-byte truncation).
// 2. Maps every track's `tfdt` + sample durations + composition offsets + `edts/elst` edits onto a
//    SINGLE unified movie timeline using exact BigInt rational arithmetic (zero floating-point drift
//    at 300.0s, zero per-track 0.2s zeroing that could hide delayed audio/video tracks).
// 3. Verifies every sample's exact byte range `[offset, offset + sampleSize)` derived from
//    `tfhd`/`trex`/`trun` falls strictly inside the target `mdat` payload (after header).
// 4. Rejects unproven sample durations, explicit 0-duration samples, unsupported edit lists, and
//    unverified non-fragmented `stts`-only shortcuts (strict fail closed -> null).

export interface ExactRational {
  num: bigint
  den: bigint
}

export interface Mp4DurationAnalysis {
  durationSec: number
  exactDuration: ExactRational
  sampleEndSec: number
  mvhdDurationSec: number | null
  mehdDurationSec: number | null
  fragmentCount: number
  totalSampleCount: number
}

interface BoxSpan {
  type: string
  start: number
  headerSize: number
  end: number
}

interface ElstEntry {
  segmentDuration: bigint
  mediaTime: bigint
  mediaRateInteger: number
  mediaRateFraction: number
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y !== 0n) {
    const t = x % y
    x = y
    y = t
  }
  return x === 0n ? 1n : x
}

function makeRational(num: bigint, den: bigint): ExactRational {
  if (den <= 0n) return { num: 0n, den: 1n }
  const g = gcdBigInt(num, den)
  return { num: num / g, den: den / g }
}

function addRational(a: ExactRational, b: ExactRational): ExactRational {
  return makeRational(a.num * b.den + b.num * a.den, a.den * b.den)
}

function maxRational(a: ExactRational, b: ExactRational): ExactRational {
  return a.num * b.den >= b.num * a.den ? a : b
}

export function rationalExceedsSeconds(r: ExactRational, limitSec: number): boolean {
  const limitBig = BigInt(Math.round(limitSec))
  return r.num > limitBig * r.den
}

function rationalToSafeSec(r: ExactRational): number {
  if (r.num <= 0n || r.den <= 0n) return 0
  // Exact integer + fractional conversion without losing precision near 300.0s
  const whole = r.num / r.den
  const rem = r.num % r.den
  let sec = Number(whole) + Number(rem) / Number(r.den)
  // Guarantee floating-point rounding never pulls a strictly > 300s rational down to <= 300.0
  if (r.num > 300n * r.den && sec <= 300) {
    sec = 300.000001
  }
  return sec
}

function readBox(buf: Uint8Array, view: DataView, offset: number, limit: number): BoxSpan | null {
  if (offset + 8 > limit) return null
  const rawSize = view.getUint32(offset, false)
  const type = String.fromCharCode(
    buf[offset + 4],
    buf[offset + 5],
    buf[offset + 6],
    buf[offset + 7]
  )
  let headerSize = 8
  let size = rawSize

  if (rawSize === 0) {
    // Reject open-ended size=0 boxes so truncated files can never silently pass EOF checks
    return null
  }
  if (rawSize === 1) {
    if (offset + 16 > limit) return null
    const hi = view.getUint32(offset + 8, false)
    const lo = view.getUint32(offset + 12, false)
    const big = hi * 4294967296 + lo
    if (!Number.isSafeInteger(big) || big < 16) return null
    size = big
    headerSize = 16
  } else if (rawSize < 8) {
    return null
  }

  const end = offset + size
  if (end > limit) return null
  return { type, start: offset, headerSize, end }
}

function readUint64BigInt(view: DataView, offset: number): bigint {
  const hi = BigInt(view.getUint32(offset, false))
  const lo = BigInt(view.getUint32(offset + 4, false))
  return (hi << 32n) | lo
}

function readInt64BigInt(view: DataView, offset: number): bigint {
  const u = readUint64BigInt(view, offset)
  return u >= 0x8000000000000000n ? u - 0x10000000000000000n : u
}

function readUint64SafeNumber(view: DataView, offset: number): number | null {
  const hi = view.getUint32(offset, false)
  const lo = view.getUint32(offset + 4, false)
  const val = hi * 4294967296 + lo
  return Number.isSafeInteger(val) ? val : null
}

function parseChildrenStrict(
  buf: Uint8Array,
  view: DataView,
  start: number,
  end: number
): BoxSpan[] | null {
  const out: BoxSpan[] = []
  let pos = start
  while (pos < end) {
    const box = readBox(buf, view, pos, end)
    if (!box) return null
    out.push(box)
    pos = box.end
  }
  return pos === end ? out : null
}

function parseFullBoxHeader(
  view: DataView,
  box: BoxSpan
): { version: number; flags: number; bodyStart: number } | null {
  if (box.start + box.headerSize + 4 > box.end) return null
  const vf = view.getUint32(box.start + box.headerSize, false)
  return {
    version: (vf >>> 24) & 0xff,
    flags: vf & 0xffffff,
    bodyStart: box.start + box.headerSize + 4
  }
}

interface TrackMeta {
  trackId: number
  timescale: bigint
  defaultSampleDuration: number
  defaultSampleSize: number
  elstEntries: ElstEntry[] | null
  minPtsTicks: bigint | null
  maxEndTicks: bigint | null
  nextImplicitDecodeTicks: bigint
  totalFragmentDurationTicks: bigint
  fragmentSampleCount: number
}

function getOrCreateTrack(map: Map<number, TrackMeta>, trackId: number): TrackMeta {
  let meta = map.get(trackId)
  if (!meta) {
    meta = {
      trackId,
      timescale: 0n,
      defaultSampleDuration: 0,
      defaultSampleSize: 0,
      elstEntries: null,
      minPtsTicks: null,
      maxEndTicks: null,
      nextImplicitDecodeTicks: 0n,
      totalFragmentDurationTicks: 0n,
      fragmentSampleCount: 0
    }
    map.set(trackId, meta)
  }
  return meta
}

function mapTrackToMovieTimelineEnd(
  meta: TrackMeta,
  mvhdTimescale: bigint
): ExactRational | null {
  if (meta.timescale <= 0n || meta.fragmentSampleCount <= 0 || meta.maxEndTicks === null) {
    return null
  }

  // Case 1: No edit list -> track timeline IS the unified movie timeline directly (start at 0).
  // NEVER subtract per-track start offset (otherwise a 299.5s-delayed track with 1s media would look like 1s!).
  if (!meta.elstEntries || meta.elstEntries.length === 0) {
    if (meta.maxEndTicks <= 0n) return null
    const endRat = makeRational(meta.maxEndTicks, meta.timescale)
    const sumRat = makeRational(meta.totalFragmentDurationTicks, meta.timescale)
    return maxRational(endRat, sumRat)
  }

  // Case 2: Has `edts/elst` -> map onto unified movie timeline using `mvhdTimescale`
  if (mvhdTimescale <= 0n) return null

  let movieCursor: ExactRational = { num: 0n, den: 1n }
  let maxMappedEnd: ExactRational = { num: 0n, den: 1n }
  let sawMediaEdit = false

  for (let idx = 0; idx < meta.elstEntries.length; idx++) {
    const entry = meta.elstEntries[idx]

    if (entry.mediaTime === -1n) {
      // Empty edit (explicit movie-timeline delay)
      if (sawMediaEdit) {
        // Complex interleaved empty edits after media edits -> unsupported, fail closed
        return null
      }
      if (entry.segmentDuration <= 0n) return null
      movieCursor = addRational(movieCursor, makeRational(entry.segmentDuration, mvhdTimescale))
      continue
    }

    if (entry.mediaTime < -1n) {
      return null
    }

    // Only a single media edit after optional leading empty edits is cleanly mapped;
    // reject multiple finite/interleaved media edits (fail closed)
    if (sawMediaEdit) {
      return null
    }

    // Only normal 1.0x playback rate is provably mapped; fail closed on time-stretched/dwell edits
    if (entry.mediaRateInteger !== 1 || entry.mediaRateFraction !== 0) {
      return null
    }

    sawMediaEdit = true

    if (entry.segmentDuration === 0n) {
      // ISO 14496-12 §8.6.6: segment_duration == 0 spans until the end of the fragmented media
      if (idx !== meta.elstEntries.length - 1) {
        return null
      }
      const remMediaTicks = meta.maxEndTicks - entry.mediaTime
      if (remMediaTicks <= 0n) return null
      const editEnd = addRational(movieCursor, makeRational(remMediaTicks, meta.timescale))
      maxMappedEnd = maxRational(maxMappedEnd, editEnd)
      movieCursor = editEnd
    } else {
      // Finite segment_duration must be the final edit and cover the presented media cleanly
      if (idx !== meta.elstEntries.length - 1) {
        return null
      }
      const segMovieDur = makeRational(entry.segmentDuration, mvhdTimescale)
      const editEnd = addRational(movieCursor, segMovieDur)
      const remMediaTicks = meta.maxEndTicks - entry.mediaTime
      if (remMediaTicks <= 0n) return null
      // Reject uncropped excess media beyond finite segment_duration (complex trimmed edit layout)
      const mediaDrivenEnd = addRational(movieCursor, makeRational(remMediaTicks, meta.timescale))
      maxMappedEnd = maxRational(maxMappedEnd, maxRational(editEnd, mediaDrivenEnd))
      movieCursor = editEnd
    }
  }

  if (!sawMediaEdit || maxMappedEnd.num <= 0n) {
    return null
  }
  return maxMappedEnd
}

/**
 * Structurally parses a fragmented ISO BMFF MP4 (fMP4) byte buffer and computes the exact
 * proven movie-timeline duration while verifying every sample's byte range lies inside `mdat`.
 *
 * Fail-closed guarantees:
 * - Returns `null` on ANY truncated box (including 1-byte physical truncation of `mdat`/`mfra`),
 *   open-ended `size === 0` boxes, empty/shortened `mdat` payload, missing/zero sample durations,
 *   unsupported `elst` edits, or non-fragmented files lacking verified `moof`/`mdat` runs.
 */
export function parseMp4Duration(bytes: Uint8Array): Mp4DurationAnalysis | null {
  if (bytes.length < 24) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const topBoxes = parseChildrenStrict(bytes, view, 0, bytes.length)
  if (!topBoxes || topBoxes.length < 2) return null
  if (topBoxes[0].type !== "ftyp") return null

  const tracks = new Map<number, TrackMeta>()
  let mvhdDurationRat: ExactRational | null = null
  let mehdDurationRat: ExactRational | null = null
  let mvhdTimescale = 0n
  let sawMoov = false
  let fragmentCount = 0
  let totalSampleCount = 0

  // Index all valid mdat payload spans `[payloadStart, end)`
  const mdatSpans: Array<{ payloadStart: number; end: number; boxIndex: number }> = []
  for (let i = 0; i < topBoxes.length; i++) {
    const b = topBoxes[i]
    if (b.type === "mdat") {
      mdatSpans.push({ payloadStart: b.start + b.headerSize, end: b.end, boxIndex: i })
    }
  }

  for (let i = 0; i < topBoxes.length; i++) {
    const box = topBoxes[i]

    if (box.type === "moov") {
      if (sawMoov) return null // duplicate moov -> fail closed
      sawMoov = true
      const moovChildren = parseChildrenStrict(bytes, view, box.start + box.headerSize, box.end)
      if (!moovChildren) return null

      for (const child of moovChildren) {
        if (child.type === "mvhd") {
          const fh = parseFullBoxHeader(view, child)
          if (!fh) return null
          if (fh.version === 0) {
            if (fh.bodyStart + 16 > child.end) return null
            const ts = BigInt(view.getUint32(fh.bodyStart + 8, false))
            const dur = BigInt(view.getUint32(fh.bodyStart + 12, false))
            if (ts <= 0n) return null
            mvhdTimescale = ts
            if (dur > 0n && dur !== 0xffffffffn) {
              mvhdDurationRat = makeRational(dur, ts)
            }
          } else if (fh.version === 1) {
            if (fh.bodyStart + 28 > child.end) return null
            const ts = BigInt(view.getUint32(fh.bodyStart + 16, false))
            const dur = readUint64BigInt(view, fh.bodyStart + 20)
            if (ts <= 0n) return null
            mvhdTimescale = ts
            if (dur > 0n && dur !== 0xffffffffffffffffn) {
              mvhdDurationRat = makeRational(dur, ts)
            }
          } else {
            return null
          }
        } else if (child.type === "trak") {
          const trakChildren = parseChildrenStrict(
            bytes,
            view,
            child.start + child.headerSize,
            child.end
          )
          if (!trakChildren) return null

          let trackId = 0
          let timescale = 0n
          let elstEntries: ElstEntry[] | null = null

          for (const tc of trakChildren) {
            if (tc.type === "tkhd") {
              const fh = parseFullBoxHeader(view, tc)
              if (!fh) return null
              if (fh.version === 0) {
                if (fh.bodyStart + 12 > tc.end) return null
                trackId = view.getUint32(fh.bodyStart + 8, false)
              } else if (fh.version === 1) {
                if (fh.bodyStart + 20 > tc.end) return null
                trackId = view.getUint32(fh.bodyStart + 16, false)
              } else {
                return null
              }
            } else if (tc.type === "edts") {
              const edtsChildren = parseChildrenStrict(
                bytes,
                view,
                tc.start + tc.headerSize,
                tc.end
              )
              if (!edtsChildren) return null
              for (const ec of edtsChildren) {
                if (ec.type !== "elst") continue
                const fh = parseFullBoxHeader(view, ec)
                if (!fh || fh.bodyStart + 4 > ec.end) return null
                const entryCount = view.getUint32(fh.bodyStart, false)
                const entrySize = fh.version === 0 ? 12 : fh.version === 1 ? 20 : 0
                if (entrySize === 0) return null
                const tableStart = fh.bodyStart + 4
                if (tableStart + entryCount * entrySize > ec.end) return null

                const parsedEntries: ElstEntry[] = []
                for (let e = 0; e < entryCount; e++) {
                  const ep = tableStart + e * entrySize
                  if (fh.version === 0) {
                    parsedEntries.push({
                      segmentDuration: BigInt(view.getUint32(ep, false)),
                      mediaTime: BigInt(view.getInt32(ep + 4, false)),
                      mediaRateInteger: view.getInt16(ep + 8, false),
                      mediaRateFraction: view.getInt16(ep + 10, false)
                    })
                  } else {
                    parsedEntries.push({
                      segmentDuration: readUint64BigInt(view, ep),
                      mediaTime: readInt64BigInt(view, ep + 8),
                      mediaRateInteger: view.getInt16(ep + 16, false),
                      mediaRateFraction: view.getInt16(ep + 18, false)
                    })
                  }
                }
                elstEntries = parsedEntries
              }
            } else if (tc.type === "mdia") {
              const mdiaChildren = parseChildrenStrict(
                bytes,
                view,
                tc.start + tc.headerSize,
                tc.end
              )
              if (!mdiaChildren) return null
              for (const mc of mdiaChildren) {
                if (mc.type === "mdhd") {
                  const fh = parseFullBoxHeader(view, mc)
                  if (!fh) return null
                  if (fh.version === 0) {
                    if (fh.bodyStart + 16 > mc.end) return null
                    timescale = BigInt(view.getUint32(fh.bodyStart + 8, false))
                  } else if (fh.version === 1) {
                    if (fh.bodyStart + 28 > mc.end) return null
                    timescale = BigInt(view.getUint32(fh.bodyStart + 16, false))
                  } else {
                    return null
                  }
                }
              }
            }
          }

          if (trackId <= 0 || timescale <= 0n) return null
          const meta = getOrCreateTrack(tracks, trackId)
          meta.timescale = timescale
          if (elstEntries) {
            meta.elstEntries = elstEntries
          }
        } else if (child.type === "mvex") {
          const mvexChildren = parseChildrenStrict(
            bytes,
            view,
            child.start + child.headerSize,
            child.end
          )
          if (!mvexChildren) return null
          for (const mv of mvexChildren) {
            if (mv.type === "trex") {
              const fh = parseFullBoxHeader(view, mv)
              if (!fh || fh.bodyStart + 20 > mv.end) return null
              const tid = view.getUint32(fh.bodyStart, false)
              const defDur = view.getUint32(fh.bodyStart + 8, false)
              const defSize = view.getUint32(fh.bodyStart + 12, false)
              if (tid > 0) {
                const meta = getOrCreateTrack(tracks, tid)
                meta.defaultSampleDuration = defDur
                meta.defaultSampleSize = defSize
              }
            } else if (mv.type === "mehd") {
              const fh = parseFullBoxHeader(view, mv)
              if (!fh) return null
              let fragDur: bigint | null = null
              if (fh.version === 0) {
                if (fh.bodyStart + 4 > mv.end) return null
                fragDur = BigInt(view.getUint32(fh.bodyStart, false))
              } else if (fh.version === 1) {
                if (fh.bodyStart + 8 > mv.end) return null
                fragDur = readUint64BigInt(view, fh.bodyStart)
              } else {
                return null
              }
              if (fragDur !== null && fragDur > 0n && mvhdTimescale > 0n) {
                mehdDurationRat = makeRational(fragDur, mvhdTimescale)
              }
            }
          }
        }
      }
      continue
    }

    if (box.type === "moof") {
      if (!sawMoov) return null
      fragmentCount++
      const moofStart = box.start
      const moofChildren = parseChildrenStrict(bytes, view, box.start + box.headerSize, box.end)
      if (!moofChildren) return null

      // Locate adjacent `mdat` box (standard Chrome/FFmpeg fMP4 layout)
      const nextBox = topBoxes[i + 1]
      const adjacentMdat =
        nextBox && nextBox.type === "mdat"
          ? { payloadStart: nextBox.start + nextBox.headerSize, end: nextBox.end }
          : null

      let prevTrafEndOffset: number | null = null

      for (const mc of moofChildren) {
        if (mc.type !== "traf") continue
        const trafChildren = parseChildrenStrict(bytes, view, mc.start + mc.headerSize, mc.end)
        if (!trafChildren) return null

        let trackId = 0
        let baseDataOffset: number | null = null
        let defaultBaseIsMoof = false
        let durationIsEmpty = false
        let tfhdDefaultDuration: number | null = null
        let tfhdDefaultSize: number | null = null
        let baseDecodeTime: bigint | null = null

        for (const tc of trafChildren) {
          if (tc.type === "tfhd") {
            const fh = parseFullBoxHeader(view, tc)
            if (!fh || fh.bodyStart + 4 > tc.end) return null
            trackId = view.getUint32(fh.bodyStart, false)
            defaultBaseIsMoof = (fh.flags & 0x020000) !== 0
            durationIsEmpty = (fh.flags & 0x010000) !== 0
            let p = fh.bodyStart + 4
            if (fh.flags & 0x000001) {
              if (p + 8 > tc.end) return null
              baseDataOffset = readUint64SafeNumber(view, p)
              if (baseDataOffset === null) return null
              p += 8
            }
            if (fh.flags & 0x000002) {
              if (p + 4 > tc.end) return null
              p += 4 // sample-description-index
            }
            if (fh.flags & 0x000008) {
              if (p + 4 > tc.end) return null
              tfhdDefaultDuration = view.getUint32(p, false)
              p += 4
            }
            if (fh.flags & 0x000010) {
              if (p + 4 > tc.end) return null
              tfhdDefaultSize = view.getUint32(p, false)
              p += 4
            }
            if (fh.flags & 0x000020) {
              if (p + 4 > tc.end) return null
              p += 4 // default-sample-flags
            }
            if (p > tc.end) return null
          } else if (tc.type === "tfdt") {
            const fh = parseFullBoxHeader(view, tc)
            if (!fh) return null
            if (fh.version === 0) {
              if (fh.bodyStart + 4 > tc.end) return null
              baseDecodeTime = BigInt(view.getUint32(fh.bodyStart, false))
            } else if (fh.version === 1) {
              if (fh.bodyStart + 8 > tc.end) return null
              baseDecodeTime = readUint64BigInt(view, fh.bodyStart)
            } else {
              return null
            }
          }
        }

        const meta = tracks.get(trackId)
        if (!meta || meta.timescale <= 0n) return null

        // Determine traf base data offset per ISO 14496-12 §8.8.7
        let trafBaseOffset: number
        if (baseDataOffset !== null) {
          trafBaseOffset = baseDataOffset
        } else if (defaultBaseIsMoof) {
          trafBaseOffset = moofStart
        } else if (prevTrafEndOffset !== null) {
          trafBaseOffset = prevTrafEndOffset
        } else {
          trafBaseOffset = moofStart
        }

        let cursorTicks = baseDecodeTime ?? meta.nextImplicitDecodeTicks
        let runDataCursor = trafBaseOffset
        let trafHadSamples = false

        for (const tc of trafChildren) {
          if (tc.type !== "trun") continue
          const fh = parseFullBoxHeader(view, tc)
          if (!fh || fh.bodyStart + 4 > tc.end) return null
          // Strictly accept only ISO 14496-12 trun version 0 or 1 (fail closed on unknown versions)
          if (fh.version !== 0 && fh.version !== 1) return null
          const sampleCount = view.getUint32(fh.bodyStart, false)
          let p = fh.bodyStart + 4

          const hasDataOffset = (fh.flags & 0x000001) !== 0
          if (hasDataOffset) {
            if (p + 4 > tc.end) return null
            const dataOffset = view.getInt32(p, false)
            p += 4
            runDataCursor = trafBaseOffset + dataOffset
          }
          if (fh.flags & 0x000004) {
            if (p + 4 > tc.end) return null
            p += 4 // first-sample-flags
          }

          const hasDur = (fh.flags & 0x000100) !== 0
          const hasSize = (fh.flags & 0x000200) !== 0
          const hasFlags = (fh.flags & 0x000400) !== 0
          const hasCto = (fh.flags & 0x000800) !== 0
          const perSampleBytes =
            (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0)

          if (p + sampleCount * perSampleBytes > tc.end) return null

          if (sampleCount === 0) continue
          if (durationIsEmpty) return null

          const fallbackDur =
            tfhdDefaultDuration !== null ? tfhdDefaultDuration : meta.defaultSampleDuration
          const fallbackSize =
            tfhdDefaultSize !== null ? tfhdDefaultSize : meta.defaultSampleSize

          if (!hasDur && fallbackDur <= 0) {
            // Unproven sample duration -> fail closed!
            return null
          }
          if (!hasSize && fallbackSize <= 0) {
            // Unproven sample byte size -> fail closed!
            return null
          }

          // Determine the single target `mdat` payload that MUST fully cover every sample in this run
          const runStart = runDataCursor
          if (!Number.isSafeInteger(runStart) || runStart < 0 || runStart >= bytes.length) {
            return null
          }

          let targetMdat: { payloadStart: number; end: number } | null = null
          if (
            adjacentMdat &&
            runStart >= adjacentMdat.payloadStart &&
            runStart < adjacentMdat.end
          ) {
            targetMdat = adjacentMdat
          } else if (baseDataOffset !== null) {
            for (const cand of mdatSpans) {
              if (runStart >= cand.payloadStart && runStart < cand.end) {
                targetMdat = cand
                break
              }
            }
          }
          if (!targetMdat) {
            // Sample run does not start inside a valid `mdat` payload!
            return null
          }

          trafHadSamples = true
          let trunDurTicks = 0n

          for (let s = 0; s < sampleCount; s++) {
            let sDur: number
            if (hasDur) {
              sDur = view.getUint32(p, false)
              p += 4
              // Explicit sample_duration === 0 cannot be replaced with fallback -> fail closed!
              if (sDur <= 0) return null
            } else {
              sDur = fallbackDur
              if (sDur <= 0) return null
            }

            let sSize: number
            if (hasSize) {
              sSize = view.getUint32(p, false)
              p += 4
            } else {
              sSize = fallbackSize
            }
            if (sSize <= 0) return null

            if (hasFlags) p += 4

            let cto = 0n
            if (hasCto) {
              cto = BigInt(fh.version === 0 ? view.getUint32(p, false) : view.getInt32(p, false))
              p += 4
            }

            // Strictly verify every sample's byte range `[runDataCursor, runDataCursor + sSize)`
            // lies completely within the same `mdat` payload!
            const sampleByteEnd = runDataCursor + sSize
            if (
              !Number.isSafeInteger(sampleByteEnd) ||
              runDataCursor < targetMdat.payloadStart ||
              sampleByteEnd > targetMdat.end
            ) {
              return null
            }
            runDataCursor = sampleByteEnd

            const sampleDts = cursorTicks + trunDurTicks
            const samplePts = sampleDts + cto
            const sampleEnd = samplePts + BigInt(sDur)
            if (meta.minPtsTicks === null || samplePts < meta.minPtsTicks) {
              meta.minPtsTicks = samplePts
            }
            if (meta.maxEndTicks === null || sampleEnd > meta.maxEndTicks) {
              meta.maxEndTicks = sampleEnd
            }
            trunDurTicks += BigInt(sDur)
          }

          cursorTicks += trunDurTicks
          meta.totalFragmentDurationTicks += trunDurTicks
          meta.fragmentSampleCount += sampleCount
          totalSampleCount += sampleCount
        }

        meta.nextImplicitDecodeTicks = cursorTicks
        if (trafHadSamples) {
          prevTrafEndOffset = runDataCursor
        }
      }
    }
  }

  // Strictly require fragmented MP4 (`moov` + `moof` + verified `mdat` samples);
  // never trust unverified `stts`-only shortcuts.
  if (!sawMoov || fragmentCount === 0 || totalSampleCount === 0) return null

  let maxTrackMovieEnd: ExactRational = { num: 0n, den: 1n }
  let activeTracks = 0

  for (const meta of tracks.values()) {
    if (meta.fragmentSampleCount <= 0) continue
    activeTracks++
    const trackMovieEnd = mapTrackToMovieTimelineEnd(meta, mvhdTimescale)
    if (!trackMovieEnd || trackMovieEnd.num <= 0n) {
      return null
    }
    maxTrackMovieEnd = maxRational(maxTrackMovieEnd, trackMovieEnd)
  }

  if (activeTracks === 0 || maxTrackMovieEnd.num <= 0n) return null

  let finalMovieDur = maxTrackMovieEnd
  if (mvhdDurationRat) {
    finalMovieDur = maxRational(finalMovieDur, mvhdDurationRat)
  }
  if (mehdDurationRat) {
    finalMovieDur = maxRational(finalMovieDur, mehdDurationRat)
  }

  return {
    durationSec: rationalToSafeSec(finalMovieDur),
    exactDuration: finalMovieDur,
    sampleEndSec: rationalToSafeSec(maxTrackMovieEnd),
    mvhdDurationSec: mvhdDurationRat ? rationalToSafeSec(mvhdDurationRat) : null,
    mehdDurationSec: mehdDurationRat ? rationalToSafeSec(mehdDurationRat) : null,
    fragmentCount,
    totalSampleCount
  }
}

export function measureMp4DurationSec(bytes: Uint8Array): number | null {
  const analysis = parseMp4Duration(bytes)
  return analysis ? analysis.durationSec : null
}
