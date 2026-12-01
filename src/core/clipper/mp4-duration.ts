// Strict ISO 14496-12 MP4 / fMP4 duration parser for MediaRecorder output verification.
// Validates every box boundary (fail closed on any truncation, including losing the final 1 byte)
// and computes exact proven presentation duration from `trun`/`tfhd`/`trex` (fragmented MP4)
// or `stts` (non-fragmented MP4) with ZERO inter-frame guessing.

export interface Mp4DurationAnalysis {
  durationSec: number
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

function readUint64Safe(view: DataView, offset: number): number | null {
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

interface TrackMeta {
  trackId: number
  timescale: number
  defaultSampleDuration: number
  sttsDurationTicks: number
  sttsSampleCount: number
  minDecodeTicks: number
  maxEndTicks: number
  totalFragmentDurationTicks: number
  fragmentSampleCount: number
}

function getOrCreateTrack(map: Map<number, TrackMeta>, trackId: number): TrackMeta {
  let meta = map.get(trackId)
  if (!meta) {
    meta = {
      trackId,
      timescale: 0,
      defaultSampleDuration: 0,
      sttsDurationTicks: 0,
      sttsSampleCount: 0,
      minDecodeTicks: Number.POSITIVE_INFINITY,
      maxEndTicks: Number.NEGATIVE_INFINITY,
      totalFragmentDurationTicks: 0,
      fragmentSampleCount: 0
    }
    map.set(trackId, meta)
  }
  return meta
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

/**
 * Structurally parses an ISO BMFF MP4 / fMP4 byte buffer and computes the exact proven
 * presentation duration.
 *
 * Fail-closed guarantees:
 * - Returns `null` on ANY truncated box (including losing the final 1 byte of the file),
 *   missing `ftyp`/`moov`, malformed `trun`/`tfhd`/`stts`, or unproven sample durations.
 * - Never estimates sample durations from inter-frame gaps.
 */
export function parseMp4Duration(bytes: Uint8Array): Mp4DurationAnalysis | null {
  if (bytes.length < 24) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const topBoxes = parseChildrenStrict(bytes, view, 0, bytes.length)
  if (!topBoxes || topBoxes.length < 2) return null

  const hasFtyp = topBoxes[0].type === "ftyp"
  if (!hasFtyp) return null

  const tracks = new Map<number, TrackMeta>()
  let mvhdDurationSec: number | null = null
  let mehdDurationSec: number | null = null
  let mvhdTimescale = 0
  let sawMoov = false
  let fragmentCount = 0
  let totalSampleCount = 0

  for (let i = 0; i < topBoxes.length; i++) {
    const box = topBoxes[i]

    if (box.type === "moov") {
      sawMoov = true
      const moovChildren = parseChildrenStrict(bytes, view, box.start + box.headerSize, box.end)
      if (!moovChildren) return null

      for (const child of moovChildren) {
        if (child.type === "mvhd") {
          const fh = parseFullBoxHeader(view, child)
          if (!fh) return null
          if (fh.version === 0) {
            if (fh.bodyStart + 16 > child.end) return null
            const ts = view.getUint32(fh.bodyStart + 8, false)
            const dur = view.getUint32(fh.bodyStart + 12, false)
            if (ts <= 0) return null
            mvhdTimescale = ts
            if (dur > 0 && dur !== 0xffffffff) {
              mvhdDurationSec = dur / ts
            }
          } else if (fh.version === 1) {
            if (fh.bodyStart + 28 > child.end) return null
            const ts = view.getUint32(fh.bodyStart + 16, false)
            const dur = readUint64Safe(view, fh.bodyStart + 20)
            if (ts <= 0 || dur === null) return null
            mvhdTimescale = ts
            if (dur > 0) {
              mvhdDurationSec = dur / ts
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
          let timescale = 0
          let sttsDur = 0
          let sttsCount = 0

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
                    timescale = view.getUint32(fh.bodyStart + 8, false)
                  } else if (fh.version === 1) {
                    if (fh.bodyStart + 28 > mc.end) return null
                    timescale = view.getUint32(fh.bodyStart + 16, false)
                  } else {
                    return null
                  }
                } else if (mc.type === "minf") {
                  const minfChildren = parseChildrenStrict(
                    bytes,
                    view,
                    mc.start + mc.headerSize,
                    mc.end
                  )
                  if (!minfChildren) return null
                  for (const minfc of minfChildren) {
                    if (minfc.type === "stbl") {
                      const stblChildren = parseChildrenStrict(
                        bytes,
                        view,
                        minfc.start + minfc.headerSize,
                        minfc.end
                      )
                      if (!stblChildren) return null
                      for (const sc of stblChildren) {
                        if (sc.type === "stts") {
                          const fh = parseFullBoxHeader(view, sc)
                          if (!fh || fh.bodyStart + 4 > sc.end) return null
                          const entryCount = view.getUint32(fh.bodyStart, false)
                          const tableStart = fh.bodyStart + 4
                          if (tableStart + entryCount * 8 > sc.end) return null
                          for (let e = 0; e < entryCount; e++) {
                            const cnt = view.getUint32(tableStart + e * 8, false)
                            const delta = view.getUint32(tableStart + e * 8 + 4, false)
                            sttsCount += cnt
                            sttsDur += cnt * delta
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }

          if (trackId <= 0 || timescale <= 0) return null
          const meta = getOrCreateTrack(tracks, trackId)
          meta.timescale = timescale
          meta.sttsDurationTicks += sttsDur
          meta.sttsSampleCount += sttsCount
          totalSampleCount += sttsCount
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
              if (tid > 0) {
                const meta = getOrCreateTrack(tracks, tid)
                meta.defaultSampleDuration = defDur
              }
            } else if (mv.type === "mehd") {
              const fh = parseFullBoxHeader(view, mv)
              if (!fh) return null
              let fragDur: number | null = null
              if (fh.version === 0) {
                if (fh.bodyStart + 4 > mv.end) return null
                fragDur = view.getUint32(fh.bodyStart, false)
              } else if (fh.version === 1) {
                if (fh.bodyStart + 8 > mv.end) return null
                fragDur = readUint64Safe(view, fh.bodyStart)
              } else {
                return null
              }
              if (fragDur !== null && fragDur > 0 && mvhdTimescale > 0) {
                mehdDurationSec = fragDur / mvhdTimescale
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
      const moofChildren = parseChildrenStrict(bytes, view, box.start + box.headerSize, box.end)
      if (!moofChildren) return null

      let moofHasSamples = false

      for (const mc of moofChildren) {
        if (mc.type !== "traf") continue
        const trafChildren = parseChildrenStrict(bytes, view, mc.start + mc.headerSize, mc.end)
        if (!trafChildren) return null

        let trackId = 0
        let tfhdDefaultDuration: number | null = null
        let baseDecodeTime: number | null = null

        for (const tc of trafChildren) {
          if (tc.type === "tfhd") {
            const fh = parseFullBoxHeader(view, tc)
            if (!fh || fh.bodyStart + 4 > tc.end) return null
            trackId = view.getUint32(fh.bodyStart, false)
            let p = fh.bodyStart + 4
            if (fh.flags & 0x000001) {
              if (p + 8 > tc.end) return null
              p += 8 // base-data-offset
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
              p += 4 // default-sample-size
            }
            if (fh.flags & 0x000020) {
              if (p + 4 > tc.end) return null
              p += 4 // default-sample-flags
            }
          } else if (tc.type === "tfdt") {
            const fh = parseFullBoxHeader(view, tc)
            if (!fh) return null
            if (fh.version === 0) {
              if (fh.bodyStart + 4 > tc.end) return null
              baseDecodeTime = view.getUint32(fh.bodyStart, false)
            } else if (fh.version === 1) {
              if (fh.bodyStart + 8 > tc.end) return null
              baseDecodeTime = readUint64Safe(view, fh.bodyStart)
              if (baseDecodeTime === null) return null
            } else {
              return null
            }
          }
        }

        const meta = tracks.get(trackId)
        if (!meta || meta.timescale <= 0) return null

        let cursorTicks = baseDecodeTime ?? meta.totalFragmentDurationTicks

        for (const tc of trafChildren) {
          if (tc.type !== "trun") continue
          const fh = parseFullBoxHeader(view, tc)
          if (!fh || fh.bodyStart + 4 > tc.end) return null
          const sampleCount = view.getUint32(fh.bodyStart, false)
          let p = fh.bodyStart + 4

          if (fh.flags & 0x000001) {
            if (p + 4 > tc.end) return null
            p += 4 // data-offset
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

          const fallbackDur =
            tfhdDefaultDuration !== null && tfhdDefaultDuration > 0
              ? tfhdDefaultDuration
              : meta.defaultSampleDuration

          if (sampleCount > 0 && !hasDur && fallbackDur <= 0) {
            // Unproven sample duration -> fail closed!
            return null
          }

          if (sampleCount > 0) {
            moofHasSamples = true
            if (cursorTicks < meta.minDecodeTicks) {
              meta.minDecodeTicks = cursorTicks
            }
          }

          let trunDurTicks = 0
          for (let s = 0; s < sampleCount; s++) {
            let sDur = fallbackDur
            if (hasDur) {
              sDur = view.getUint32(p, false)
              p += 4
              if (sDur === 0 && fallbackDur > 0) {
                sDur = fallbackDur
              }
            }
            if (hasSize) p += 4
            if (hasFlags) p += 4
            let cto = 0
            if (hasCto) {
              cto = fh.version === 0 ? view.getUint32(p, false) : view.getInt32(p, false)
              p += 4
            }
            const sampleEnd = cursorTicks + trunDurTicks + sDur + Math.max(0, cto)
            if (sampleEnd > meta.maxEndTicks) {
              meta.maxEndTicks = sampleEnd
            }
            trunDurTicks += sDur
          }

          cursorTicks += trunDurTicks
          meta.totalFragmentDurationTicks += trunDurTicks
          meta.fragmentSampleCount += sampleCount
          totalSampleCount += sampleCount
        }
      }

      // Every moof with samples must be followed by an mdat box within the file
      if (moofHasSamples) {
        const nextBox = topBoxes[i + 1]
        if (!nextBox || nextBox.type !== "mdat") return null
      }
    }
  }

  if (!sawMoov || totalSampleCount === 0) return null

  let maxTrackDurationSec = 0
  for (const meta of tracks.values()) {
    if (meta.timescale <= 0) continue

    if (meta.fragmentSampleCount > 0) {
      if (!Number.isFinite(meta.minDecodeTicks) || !Number.isFinite(meta.maxEndTicks)) {
        return null
      }
      const minSec = meta.minDecodeTicks / meta.timescale
      const spanSec =
        minSec >= 0 && minSec < 0.2
          ? meta.maxEndTicks / meta.timescale
          : Math.max(0, (meta.maxEndTicks - meta.minDecodeTicks) / meta.timescale)
      const sumSec = meta.totalFragmentDurationTicks / meta.timescale
      const trackSec = Math.max(spanSec, sumSec)
      if (trackSec > maxTrackDurationSec) {
        maxTrackDurationSec = trackSec
      }
    } else if (meta.sttsSampleCount > 0) {
      const sttsSec = meta.sttsDurationTicks / meta.timescale
      if (sttsSec > maxTrackDurationSec) {
        maxTrackDurationSec = sttsSec
      }
    }
  }

  if (maxTrackDurationSec <= 0) return null

  const durationSec = Math.max(
    maxTrackDurationSec,
    mvhdDurationSec ?? 0,
    mehdDurationSec ?? 0
  )

  return {
    durationSec,
    sampleEndSec: maxTrackDurationSec,
    mvhdDurationSec,
    mehdDurationSec,
    fragmentCount,
    totalSampleCount
  }
}

export function measureMp4DurationSec(bytes: Uint8Array): number | null {
  const analysis = parseMp4Duration(bytes)
  return analysis ? analysis.durationSec : null
}
