import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import * as esbuild from "esbuild"
import { describe, expect, it } from "vitest"
import {
  attachClipFetchPortHandler,
  clearClipPortStageDiagnostics,
  createDnrLeaseManager,
  getClipPortStageDiagnostics,
  PORT_ERROR_DNR_UNAVAILABLE,
  type MinimalPort
} from "../src/background/clip-port-handler"
import {
  CdnGuardError,
  fetchValidatedCdnRange,
  MAX_JOB_TOTAL_BYTES,
  MAX_SINGLE_RANGE_BYTES,
  readBoundedResponseBody,
  validatePartialContentResponse
} from "../src/background/range-guard"
import { isRetryableCdnGuardCode } from "../src/core/clipper/cdn-range-fetcher"
import {
  ClipFetchSession,
  clipDashStreamToMp4,
  ClipPortError,
  FALLBACK_HEADER_PROBE_END,
  fetchInitAndSidx,
  fetchStreamRangeChunked,
  StreamMirrorSelector,
  type RangeFetchOptions,
  type RangeFetchSessionLike
} from "../src/core/clipper/dash-clipper"
import { remuxDashToMp4 } from "../src/core/clipper/mp4-remuxer"
import { parseBoxes, parseSidxBox, readInt32BE, readUint32BE } from "../src/core/clipper/sidx-parser"
import {
  DEFAULT_STITCH_CONFIG,
  renderStitchedBlob,
  StitchBitmapCache,
  type StitchFrame
} from "../src/core/stitch-engine"
import {
  AdaptiveSubtitleChangeDetector,
  analyzeSubtitleStripGeometry,
  buildSubtitleGlyphMask,
  computeGlyphMaskDice,
  computeGlyphSwapTemporalCounts,
  computeGlyphSwapTemporalStability,
  computeSubtitleStripBounds,
  downsampleFineLuma2xBox,
  isGlyphTemporalStableCounts,
  isTileGlyphMutated,
  rgba2xBoxToGrayscaleLuma,
  rgbaToGrayscaleLuma,
  sampleRgbaStripToFineAndCoarseLuma,
  startVideoFrameCadence,
  SUBTITLE_FINE_SAMPLE_HEIGHT,
  SUBTITLE_FINE_SAMPLE_WIDTH,
  SUBTITLE_SAMPLE_HEIGHT,
  SUBTITLE_SAMPLE_WIDTH,
  SubtitleChangeDetector,
  WEBGPU_STATS_BYTE_LENGTH,
  WebGpuSubtitleDetector
} from "../src/core/subtitle-change-detector"
import {
  computeBase64DecodedByteLength,
  decodeBase64Into,
  decodeBase64IntoFallback,
  decodeBase64ToUint8,
  encodeBase64Fallback,
  encodeUint8ToBase64
} from "../src/shared/fast-base64"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter((p): p is string => Boolean(p))
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  for (const cmd of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      const resolved = execFileSync("which", [cmd], { encoding: "utf8" }).trim()
      if (resolved && existsSync(resolved)) return resolved
    } catch {
      // ignore
    }
  }
  return null
}

async function withCustomChromePage<T>(
  chromePath: string,
  extraFlags: string[],
  url: string,
  fn: (
    evalInPage: <R>(expr: string) => Promise<R>,
    sendCdp: (
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string
    ) => Promise<Record<string, unknown>>,
    sid: string
  ) => Promise<T>
): Promise<T> {
  const userData = mkdtempSync(join(tmpdir(), "bilishot-perf-e2e-"))
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--window-size=1280,860",
      "--autoplay-policy=no-user-gesture-required",
      ...extraFlags,
      "--remote-debugging-pipe",
      `--user-data-dir=${userData}`,
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] }
  )
  const pipeWrite = proc.stdio[3] as NodeJS.WritableStream | null
  const pipeRead = proc.stdio[4] as NodeJS.ReadableStream | null
  if (!pipeWrite || !pipeRead) {
    proc.kill("SIGKILL")
    rmSync(userData, { recursive: true, force: true })
    throw new Error("Failed to open Chrome debugging pipe")
  }

  try {
    let nextId = 1
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >()
    let rawBuf: Buffer = Buffer.alloc(0)
    pipeRead.on("data", (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk])
      let nulIdx: number
      while ((nulIdx = rawBuf.indexOf(0)) !== -1) {
        const text = rawBuf.subarray(0, nulIdx).toString("utf8")
        rawBuf = rawBuf.subarray(nulIdx + 1)
        const msg = JSON.parse(text) as {
          id?: number
          result?: unknown
          error?: { message?: string }
        }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!
          pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
          else p.resolve(msg.result)
        }
      }
    })

    const sendCdp = (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string
    ) =>
      new Promise<Record<string, unknown>>((resolveP, reject) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP timeout: ${method}`))
        }, 25_000)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolveP(v as Record<string, unknown>)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          }
        })
        const payload = sessionId
          ? { id, method, params, sessionId }
          : { id, method, params }
        pipeWrite.write(`${JSON.stringify(payload)}\0`)
      })

    const targetRes = await sendCdp("Target.createTarget", { url: "about:blank" })
    const attachRes = await sendCdp("Target.attachToTarget", {
      targetId: String(targetRes.targetId || ""),
      flatten: true
    })
    const sid = String(attachRes.sessionId || "")
    await sendCdp("Page.enable", {}, sid)
    await sendCdp("Runtime.enable", {}, sid)
    await sendCdp("Page.navigate", { url }, sid)

    const evalInPage = async <R>(expression: string): Promise<R> => {
      const out = await sendCdp(
        "Runtime.evaluate",
        { awaitPromise: true, returnByValue: true, expression },
        sid
      )
      if (out.exceptionDetails) {
        throw new Error(`Eval exception: ${JSON.stringify(out.exceptionDetails)}`)
      }
      return (out.result as { value: R }).value
    }

    await evalInPage(`new Promise((r) => {
      const check = () => document.readyState === "complete" ? r(true) : setTimeout(check, 15);
      check();
    })`)

    return await fn(evalInPage, sendCdp, sid)
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL")
      await new Promise<void>((r) => proc.once("exit", () => r()))
    }
    try {
      rmSync(userData, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    } catch {
      // ignore
    }
  }
}

describe("Pillar 1: Vectorized Base64 IPC + Concurrent Sliding Window Prefetch", () => {
  it("encodes and decodes Base64 in-place across all padding lengths (0/1/2 mod 3) and enforces target bounds", () => {
    for (const len of [0, 1, 2, 3, 4, 5, 31, 1024, 65537]) {
      const src = new Uint8Array(len)
      for (let i = 0; i < len; i++) {
        src[i] = (i * 131 + 17) & 0xff
      }

      const b64Fast = encodeUint8ToBase64(src)
      const b64Fallback = encodeBase64Fallback(src)
      expect(b64Fallback).toBe(b64Fast)
      expect(computeBase64DecodedByteLength(b64Fast)).toBe(len)

      const decodedAlloc = decodeBase64ToUint8(b64Fast)
      expect(Array.from(decodedAlloc)).toEqual(Array.from(src))

      // Decode directly in-place into a larger buffer at non-zero offset with canary bytes
      const arena = new Uint8Array(len + 16).fill(0xaa)
      const writtenFast = decodeBase64Into(b64Fast, arena, 8)
      expect(writtenFast).toBe(len)
      expect(arena[7]).toBe(0xaa)
      expect(arena[8 + len]).toBe(0xaa)
      expect(Array.from(arena.subarray(8, 8 + len))).toEqual(Array.from(src))

      const arenaFallback = new Uint8Array(len + 16).fill(0x55)
      const writtenFb = decodeBase64IntoFallback(b64Fallback, arenaFallback, 5)
      expect(writtenFb).toBe(len)
      expect(arenaFallback[4]).toBe(0x55)
      expect(arenaFallback[5 + len]).toBe(0x55)
      expect(Array.from(arenaFallback.subarray(5, 5 + len))).toEqual(Array.from(src))
    }

    // Fail-closed when target slice is 1 byte smaller than payload
    const fourBytesB64 = encodeUint8ToBase64(new Uint8Array([1, 2, 3, 4]))
    expect(() => decodeBase64Into(fourBytesB64, new Uint8Array(3), 0)).toThrow(RangeError)
    expect(() => decodeBase64IntoFallback(fourBytesB64, new Uint8Array(3), 0)).toThrow(
      RangeError
    )
  })

  it("reassembles out-of-order concurrent Byte-Range slices in-place with bounded concurrency=4 and exact progress", async () => {
    const totalBytes = 800
    const chunkSize = 100 // 8 slices
    const expected = new Uint8Array(totalBytes)
    for (let i = 0; i < totalBytes; i++) expected[i] = (i * 73 + 9) & 0xff

    // Deliberately inverted/jumbled delays so slices complete wildly out of order!
    const delays = [45, 8, 35, 4, 28, 6, 20, 2]
    let currentInFlight = 0
    let maxObservedInFlight = 0

    const mockSession: RangeFetchSessionLike = {
      async fetchRange(_url, start, end, signal, options: RangeFetchOptions = {}) {
        const sliceIdx = Math.floor(start / chunkSize)
        currentInFlight++
        if (currentInFlight > maxObservedInFlight) {
          maxObservedInFlight = currentInFlight
        }
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, delays[sliceIdx] ?? 5)
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t)
              reject(new DOMException("Aborted", "AbortError"))
            },
            { once: true }
          )
        })
        currentInFlight--

        const data = expected.subarray(start, end + 1)
        if (options.targetView) {
          options.targetView.set(data, 0)
          options.onChunkBytes?.(data.byteLength)
          return options.targetView
        }
        return new Uint8Array(data)
      }
    }

    const mirrors = new StreamMirrorSelector({
      id: 80,
      baseUrl: "https://upos-sz-mirror.bilivideo.com/v.m4s",
      codecs: "avc1.640028",
      mimeType: "video/mp4"
    })

    let progressSum = 0
    const ctrl = new AbortController()
    const out = await fetchStreamRangeChunked(
      mockSession,
      mirrors,
      0,
      totalBytes - 1,
      ctrl.signal,
      (delta) => {
        progressSum += delta
      },
      { concurrency: 4, chunkSizeBytes: chunkSize }
    )

    expect(maxObservedInFlight).toBe(4)
    expect(progressSum).toBe(totalBytes)
    expect(out.byteLength).toBe(totalBytes)
    expect(Array.from(out)).toEqual(Array.from(expected))
  })

  it("handles HTTP 429 rate-limit + mirror failover with automatic concurrency step-down, and aborts siblings immediately on fatal error or cancel", async () => {
    // 1) Verify 429 classification in range-guard
    const check429 = validatePartialContentResponse(429, null, 0, 99)
    expect(check429.valid).toBe(false)
    expect(check429.code).toBe("HTTP_RATE_LIMITED")

    // 2) End-to-end Port + mirror failover on 429 -> healthy mirror promoted & job budget refunded on cancel
    const primaryUrl = "https://upos-sz-mirror.bilivideo.com/primary.m4s"
    const backupUrl = "https://upos-hz-mirror.bilivideo.com/backup.m4s"
    const sourceData = new Uint8Array(400)
    for (let i = 0; i < sourceData.length; i++) sourceData[i] = (i * 29) & 0xff

    const seenPrimaryUrls: string[] = []
    let failFirstSlice429AllMirrors = true
    const session: RangeFetchSessionLike = {
      async fetchRange(url, start, end, _signal, options = {}) {
        seenPrimaryUrls.push(url)
        // First attempt on slice 0 triggers 429 across mirrors -> exercises 1x backoff retry & concurrency step-down
        if (start === 0 && failFirstSlice429AllMirrors) {
          failFirstSlice429AllMirrors = false
          // Partial progress before failure MUST NOT double-count on retry!
          options.onChunkBytes?.(40)
          throw new ClipPortError("429 Too Many Requests", "HTTP_RATE_LIMITED")
        }
        // If still hitting primaryUrl, simulate failover to backupUrl
        const used = url === primaryUrl ? backupUrl : url
        options.onUsedUrl?.(used, url === primaryUrl)
        const sub = sourceData.subarray(start, end + 1)
        if (options.targetView) {
          options.targetView.set(sub, 0)
          options.onChunkBytes?.(sub.byteLength)
          return options.targetView
        }
        return new Uint8Array(sub)
      }
    }

    const mirrors = new StreamMirrorSelector({
      id: 80,
      baseUrl: primaryUrl,
      backupUrls: [backupUrl],
      codecs: "avc1",
      mimeType: "video/mp4"
    })
    let reportedBytes = 0
    const recovered = await fetchStreamRangeChunked(
      session,
      mirrors,
      0,
      399,
      new AbortController().signal,
      (d) => {
        reportedBytes += d
      },
      { concurrency: 4, chunkSizeBytes: 100, retryDelayMs: 5 }
    )
    expect(Array.from(recovered)).toEqual(Array.from(sourceData))
    // High-water tracking guarantees exact 400 bytes even after partial 40B before retry!
    expect(reportedBytes).toBe(400)
    expect(mirrors.getPrimaryAndFallbacks().primary).toBe(backupUrl)

    // 3) Fatal non-retryable failure in one slice immediately aborts all sibling in-flight slices!
    let siblingAbortedCount = 0
    const fatalSession: RangeFetchSessionLike = {
      fetchRange(_url, start, _end, sig) {
        if (start === 200) {
          return Promise.reject(new ClipPortError("Budget exceeded", "SIZE_LIMIT_EXCEEDED"))
        }
        return new Promise<Uint8Array>((_resolve, reject) => {
          sig.addEventListener(
            "abort",
            () => {
              siblingAbortedCount++
              reject(new DOMException("Aborted", "AbortError"))
            },
            { once: true }
          )
        })
      }
    }

    await expect(
      fetchStreamRangeChunked(
        fatalSession,
        mirrors,
        0,
        399,
        new AbortController().signal,
        undefined,
        { concurrency: 4, chunkSizeBytes: 100 }
      )
    ).rejects.toThrow("Budget exceeded")
    expect(siblingAbortedCount).toBe(3)

    // 4) Port CANCEL during fetch refunds job.totalBytes cleanly
    const posted: Array<Record<string, unknown>> = []
    const msgCbs: Array<(m: unknown) => void> = []
    const port: MinimalPort = {
      postMessage: (m) => posted.push(m as Record<string, unknown>),
      disconnect: () => {},
      onMessage: { addListener: (cb) => msgCbs.push(cb) },
      onDisconnect: { addListener: () => {} }
    }
    attachClipFetchPortHandler(port, {
      hasClipPermissions: async () => true,
      resolveGrant: () => ({ allowedUrls: new Set([primaryUrl]) }),
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {},
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {},
      fetchImpl: async (_u, init) => {
        if (init?.headers && (init.headers as Record<string, string>).Range === "bytes=0-99") {
          expect(init.cache).toBe("no-store")
          return new Promise<Response>((_res, rej) => {
            init.signal?.addEventListener("abort", () =>
              rej(new DOMException("aborted", "AbortError"))
            )
          })
        }
        return new Response(new Uint8Array(16), {
          status: 206,
          headers: { "Content-Range": "bytes 0-15/1000" }
        })
      }
    })
    for (const cb of msgCbs) cb({ type: "START_JOB", jobId: "j1", grantId: "g1" })
    for (const cb of msgCbs)
      cb({ type: "FETCH_RANGE", jobId: "j1", requestId: "r_cancel", url: primaryUrl, start: 0, end: 99 })
    await new Promise((r) => setTimeout(r, 10))
    for (const cb of msgCbs) cb({ type: "CANCEL", requestId: "r_cancel" })
    await new Promise((r) => setTimeout(r, 15))
    expect(posted.filter((p) => p.requestId === "r_cancel").length).toBe(0)
    // Subsequent valid request still succeeds
    for (const cb of msgCbs)
      cb({ type: "FETCH_RANGE", jobId: "j1", requestId: "r_ok", url: primaryUrl, start: 0, end: 15 })
    await new Promise((r) => setTimeout(r, 25))
    expect(posted.some((p) => p.requestId === "r_ok" && p.type === "DONE")).toBe(true)
    expect(new CdnGuardError("HTTP_RATE_LIMITED", "429").code).toBe("HTTP_RATE_LIMITED")
  })
})

describe("Pillar 2: WebGpuSubtitleDetector, CPU Fallback & rVFC Zero-Wakeup Cadence", () => {
  it("executes 32-byte staging readback, VRAM luma state copies, device.lost fallback, and clean destroy()", async () => {
    let nextStats: [number, number, number, number] = [0, 0, 0, 0]
    let destroyedBuffers = 0
    let destroyedTextures = 0
    let deviceDestroyed = false
    let triggerDeviceLost!: () => void
    const bufferCopies: Array<{ size: number }> = []

    const mockGpu = {
      async requestAdapter() {
        return {
          async requestDevice() {
            const devLostPromise = new Promise<void>((r) => {
              triggerDeviceLost = r
            })
            return {
              lost: devLostPromise,
              queue: {
                copyExternalImageToTexture() {},
                writeBuffer() {},
                submit() {}
              },
              createShaderModule: () => ({
                getCompilationInfo: async () => ({ messages: [] })
              }),
              createComputePipelineAsync: async () => ({
                getBindGroupLayout: () => ({})
              }),
              createTexture: () => ({
                createView: () => ({}),
                destroy() {
                  destroyedTextures++
                }
              }),
              createBuffer: ({ size }: { size: number }) => ({
                mapAsync: async () => {},
                getMappedRange: () => {
                  const ab = new ArrayBuffer(Math.max(16, size))
                  const dv = new DataView(ab)
                  dv.setFloat32(0, nextStats[0], true)
                  dv.setFloat32(4, nextStats[1], true)
                  dv.setFloat32(8, nextStats[2], true)
                  dv.setFloat32(12, nextStats[3], true)
                  return ab
                },
                unmap() {},
                destroy() {
                  destroyedBuffers++
                }
              }),
              createBindGroup: () => ({}),
              createCommandEncoder: () => ({
                beginComputePass: () => ({
                  setPipeline() {},
                  setBindGroup() {},
                  dispatchWorkgroups() {},
                  end() {}
                }),
                copyBufferToBuffer(_s: unknown, _so: number, _d: unknown, _do: number, sz: number) {
                  bufferCopies.push({ size: sz })
                },
                finish: () => ({})
              }),
              destroy() {
                deviceDestroyed = true
              }
            }
          }
        }
      }
    }

    const gpuDet = new WebGpuSubtitleDetector({
      gpu: mockGpu,
      settleDurationMs: 300,
      minCaptureIntervalMs: 400
    })
    const fakeFrame = { width: 1920, height: 1080 } as unknown as ImageBitmap

    // 1) Low edge energy -> idle (only 16-byte stats copy, no 4096B luma copy)
    nextStats = [2.0, 0, 0, 0]
    expect(await gpuDet.evaluateFrame(fakeFrame, 100)).toBe("idle")
    expect(bufferCopies.some((c) => c.size === WEBGPU_STATS_BYTE_LENGTH)).toBe(true)

    // 2) Subtitle A appears -> pending (4096B VRAM copy cur -> pending), stabilizes >=300ms -> capture (4096B cur -> last)!
    nextStats = [14.5, 0, 0, 1.2]
    expect(await gpuDet.evaluateFrame(fakeFrame, 1000)).toBe("pending")
    expect(await gpuDet.evaluateFrame(fakeFrame, 1200)).toBe("pending")
    expect(await gpuDet.evaluateFrame(fakeFrame, 1320)).toBe("capture")
    expect(bufferCopies.filter((c) => c.size === 4096).length).toBeGreaterThanOrEqual(2)

    // 3) Unchanged Subtitle A -> deduplicated ("idle")
    nextStats = [14.5, 1.5, 0.01, 0]
    expect(await gpuDet.evaluateFrame(fakeFrame, 1600)).toBe("idle")

    // 4) Simulate GPU device loss -> returns null cleanly so AdaptiveSubtitleChangeDetector falls back to CPU!
    triggerDeviceLost()
    await new Promise((r) => setTimeout(r, 5))
    expect(gpuDet.isUnavailableOrLost()).toBe(true)
    expect(await gpuDet.evaluateFrame(fakeFrame, 2000)).toBeNull()

    gpuDet.destroy()
    expect(destroyedBuffers).toBe(6)
    expect(destroyedTextures).toBe(1)

    // Also test explicit destroy() while device is still live -> calls device.destroy()
    const gpuDet2 = new WebGpuSubtitleDetector({ gpu: mockGpu })
    expect(await gpuDet2.init()).toBe(true)
    gpuDet2.destroy()
    expect(deviceDestroyed).toBe(true)

    // Adaptive detector with null adapter seamlessly falls back without throwing
    const adaptiveNoGpu = new AdaptiveSubtitleChangeDetector({
      gpu: { requestAdapter: async () => null }
    })
    expect(adaptiveNoGpu.getActiveBackend()).toBe("uninitialized")
    adaptiveNoGpu.destroy()
  })

  it("drives frame checks via requestVideoFrameCallback with 0 wakeups while paused and clean cancelVideoFrameCallback", () => {
    const listeners = new Map<string, Set<() => void>>()
    let nextRvfcId = 10
    const pendingRvfc = new Map<
      number,
      (now: number, meta: { mediaTime: number }) => void
    >()
    const cancelledIds: number[] = []
    let paused = false
    let currentTime = 1.0

    const fakeVideo = {
      get paused() {
        return paused
      },
      ended: false,
      get currentTime() {
        return currentTime
      },
      addEventListener(ev: string, cb: () => void) {
        if (!listeners.has(ev)) listeners.set(ev, new Set())
        listeners.get(ev)!.add(cb)
      },
      removeEventListener(ev: string, cb: () => void) {
        listeners.get(ev)?.delete(cb)
      },
      requestVideoFrameCallback(cb: (now: number, meta: { mediaTime: number }) => void) {
        const id = nextRvfcId++
        pendingRvfc.set(id, cb)
        return id
      },
      cancelVideoFrameCallback(id: number) {
        cancelledIds.push(id)
        pendingRvfc.delete(id)
      }
    } as unknown as HTMLVideoElement

    const emit = (ev: string) => {
      for (const cb of listeners.get(ev) ?? []) cb()
    }
    const flushFrame = (now: number, mediaTime: number) => {
      currentTime = mediaTime
      const entries = [...pendingRvfc.entries()]
      pendingRvfc.clear()
      for (const [, cb] of entries) cb(now, { mediaTime })
    }

    let ticks = 0
    const driver = startVideoFrameCadence(fakeVideo, () => ticks++, {
      minIntervalMs: 200
    })

    expect(pendingRvfc.size).toBe(1)
    flushFrame(1000, 1.04)
    expect(ticks).toBe(1)

    // Throttled within 200ms -> does not tick, but re-arms rVFC
    flushFrame(1100, 1.08)
    expect(ticks).toBe(1)

    // Same mediaTime as last evaluated frame (stalled frame) even after 350ms -> 0 ticks!
    flushFrame(1350, 1.04)
    expect(ticks).toBe(1)

    // New mediaTime after 200ms -> ticks!
    flushFrame(1400, 1.12)
    expect(ticks).toBe(2)

    // Pause video -> immediately cancels active rVFC handle & schedules 0 callbacks while paused!
    paused = true
    emit("pause")
    expect(pendingRvfc.size).toBe(0)
    expect(cancelledIds.length).toBe(1)

    // Resume playback -> re-arms rVFC cleanly
    paused = false
    emit("play")
    expect(pendingRvfc.size).toBe(1)

    // Stop driver -> cancels active rVFC handle and detaches all listeners
    driver.stop()
    expect(pendingRvfc.size).toBe(0)
    expect(cancelledIds.length).toBe(2)
  })
})

describe("Open-Source Suite Corner Cases: test262 Base64, shaka/mux.js fMP4 & Range, gpuweb/cts WebGPU, WPT rVFC & Cache Races", () => {
  it("test262 Base64 corner cases: non-zero byteOffset subarrays, internal/only whitespace, malformed padding, truncated tails, Unicode aliasing & canary bounds", () => {
    // 1) Non-zero byteOffset Uint8Array.subarray(...) as BOTH source and target!
    const backingSrc = new Uint8Array(64).fill(0xde)
    const payload = new Uint8Array([0x00, 0xff, 0x10, 0x80, 0x7f, 0x42, 0x99])
    backingSrc.set(payload, 19)
    const srcView = backingSrc.subarray(19, 19 + payload.length)

    const b64Main = encodeUint8ToBase64(srcView)
    const b64Fb = encodeBase64Fallback(srcView)
    expect(b64Main).toBe(b64Fb)
    expect(Array.from(decodeBase64ToUint8(b64Main))).toEqual(Array.from(payload))

    for (const decodeFn of [decodeBase64Into, decodeBase64IntoFallback]) {
      const backingDst = new Uint8Array(80).fill(0xc3)
      const dstSubView = backingDst.subarray(23, 23 + 16) // byteOffset = 23!
      const written = decodeFn(b64Main, dstSubView, 4) // writes at backingDst[27..33]
      expect(written).toBe(payload.length)
      for (let i = 0; i < 27; i++) expect(backingDst[i]).toBe(0xc3)
      expect(Array.from(backingDst.subarray(27, 27 + payload.length))).toEqual(
        Array.from(payload)
      )
      for (let i = 27 + payload.length; i < 80; i++) expect(backingDst[i]).toBe(0xc3)
    }

    // 2) Empty & whitespace-only inputs + internal ASCII whitespace (\r, \n, \t, \f, space)
    for (const emptyLike of ["", "   ", "\r\n\t\f "]) {
      expect(computeBase64DecodedByteLength(emptyLike)).toBe(0)
      expect(decodeBase64ToUint8(emptyLike).byteLength).toBe(0)
      const canary = new Uint8Array(4).fill(0x7e)
      expect(decodeBase64Into(emptyLike, canary, 2)).toBe(0)
      expect(decodeBase64IntoFallback(emptyLike, canary, 2)).toBe(0)
      expect(Array.from(canary)).toEqual([0x7e, 0x7e, 0x7e, 0x7e])
    }

    const wrappedMime = "  QUJD\r\nREVG\t\fZw== \n" // "ABCDEFg" (7 bytes)
    expect(computeBase64DecodedByteLength(wrappedMime)).toBe(7)
    const expected7 = Array.from(new TextEncoder().encode("ABCDEFg"))
    expect(Array.from(decodeBase64ToUint8(wrappedMime))).toEqual(expected7)
    const exact7A = new Uint8Array(7)
    const exact7B = new Uint8Array(7)
    expect(decodeBase64Into(wrappedMime, exact7A, 0)).toBe(7)
    expect(decodeBase64IntoFallback(wrappedMime, exact7B, 0)).toBe(7)
    expect(Array.from(exact7A)).toEqual(expected7)
    expect(Array.from(exact7B)).toEqual(expected7)

    // URL-safe unpadded & padded
    expect(Array.from(decodeBase64ToUint8("-_8"))).toEqual([0xfb, 0xff])

    // 3) Malformed padding, mod-4===1 truncated tails, illegal ASCII & high-byte Unicode (\u0141 & 0xff === 'A')
    const malformedInputs = [
      "=",
      "==",
      "===",
      "====",
      "A===",
      "AB===",
      "A",
      "AAAAA",
      "AB=C",
      "ABC=D",
      "QUJD$",
      "\u0141BCD"
    ]
    for (const bad of malformedInputs) {
      const canary = new Uint8Array(12).fill(0x5a)
      expect(() => computeBase64DecodedByteLength(bad)).toThrow(SyntaxError)
      expect(() => decodeBase64ToUint8(bad)).toThrow(SyntaxError)
      expect(() => decodeBase64Into(bad, canary, 2)).toThrow(SyntaxError)
      expect(() => decodeBase64IntoFallback(bad, canary, 2)).toThrow(SyntaxError)
      expect(Array.from(canary)).toEqual(new Array(12).fill(0x5a))
    }

    // 4) 1-byte-short target slice -> RangeError with zero Canary mutation
    const sixBytesB64 = encodeUint8ToBase64(new Uint8Array([10, 20, 30, 40, 50, 60]))
    for (const decodeFn of [decodeBase64Into, decodeBase64IntoFallback]) {
      const backing = new Uint8Array(16).fill(0x99)
      const shortSlice = backing.subarray(4, 9) // 5 bytes capacity for 6-byte payload!
      expect(() => decodeFn(sixBytesB64, shortSlice, 0)).toThrow(RangeError)
      expect(() => decodeFn(sixBytesB64, backing, 11)).toThrow(RangeError)
      expect(() => decodeFn(sixBytesB64, backing, -1)).toThrow(RangeError)
      expect(Array.from(backing)).toEqual(new Array(16).fill(0x99))
    }
  })

  it("shaka/mux.js fMP4 remux corner cases: trun v1 negative signed CTS, missing data_offset + first_sample_flags + 64-bit tfdt, and non-contiguous scatter audio trim", () => {
    const wU32 = (b: Uint8Array, o: number, v: number) => {
      const u = v >>> 0
      b[o] = (u >>> 24) & 0xff
      b[o + 1] = (u >>> 16) & 0xff
      b[o + 2] = (u >>> 8) & 0xff
      b[o + 3] = u & 0xff
    }
    const wI32 = (b: Uint8Array, o: number, v: number) => wU32(b, o, v | 0)
    const wU64 = (b: Uint8Array, o: number, v: bigint) => {
      wU32(b, o, Number((v >> 32n) & 0xffffffffn))
      wU32(b, o + 4, Number(v & 0xffffffffn))
    }
    const cat = (...arrs: Uint8Array[]) => {
      const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0))
      let p = 0
      for (const a of arrs) {
        out.set(a, p)
        p += a.length
      }
      return out
    }
    const box = (t: string, body: Uint8Array) => {
      const out = new Uint8Array(8 + body.length)
      wU32(out, 0, out.length)
      for (let i = 0; i < 4; i++) out[4 + i] = t.charCodeAt(i)
      out.set(body, 8)
      return out
    }
    const makeInit = (trackId: number, timescale: number) => {
      const mvhd = new Uint8Array(100)
      wU32(mvhd, 12, 1000)
      wU32(mvhd, 96, 2)
      const tkhd = new Uint8Array(84)
      wU32(tkhd, 12, trackId)
      const mdhd = new Uint8Array(24)
      wU32(mdhd, 12, timescale)
      const trak = box(
        "trak",
        cat(
          box("tkhd", tkhd),
          box("mdia", cat(box("mdhd", mdhd), box("minf", box("stbl", new Uint8Array(0)))))
        )
      )
      const trex = new Uint8Array(24)
      wU32(trex, 4, trackId)
      wU32(trex, 8, 1)
      return cat(
        box("ftyp", new Uint8Array(16)),
        box("moov", cat(box("mvhd", mvhd), trak, box("mvex", box("trex", trex))))
      )
    }

    // 1) Video fragment:
    //    - tfdt v1 > 32-bit (5_000_000_000 ticks @ 90kHz!)
    //    - trun WITHOUT data_offset (0x000001 OFF!), WITH first_sample_flags (0x000004 ON) + CTS v1 signed (0x000800 ON),
    //      relying on tfhd default_sample_duration=3000 & default_sample_size=4!
    //    - Negative & positive B-frame CTS crossing GOP tail:
    //      s0: dts=0, cts=0 -> pts=[0..3000]
    //      s1: dts=3000, cts=+6000 -> pts=[9000..12000]
    //      s2: dts=6000, cts=-3000 -> pts=[3000..6000]
    //      s3: dts=9000, cts=+6000 -> pts=[15000..18000] (crosses beyond durationTicks=12000!)
    const videoInit = makeInit(1, 90000)
    const mfhd = new Uint8Array(8)
    wU32(mfhd, 4, 1)
    const tfhd = new Uint8Array(16)
    tfhd[1] = 0x02 // default-base-is-moof
    tfhd[3] = 0x18 // default-duration | default-size
    wU32(tfhd, 4, 1)
    wU32(tfhd, 8, 3000)
    wU32(tfhd, 12, 4)

    const baseDts64 = 5_000_000_000n // > 0xffffffff!
    const tfdt = new Uint8Array(12)
    tfdt[0] = 1
    wU64(tfdt, 4, baseDts64)

    const trunV1 = new Uint8Array(8 + 4 + 4 * 4)
    trunV1[0] = 1 // version 1 signed CTS!
    trunV1[2] = 0x08 // sample-composition-time-offsets-present
    trunV1[3] = 0x04 // first-sample-flags-present (NO 0x01 data-offset!)
    wU32(trunV1, 4, 4) // 4 samples
    wU32(trunV1, 8, 0x02000000) // sync I-frame flags
    const ctsValues = [0, 6000, -3000, 6000]
    ctsValues.forEach((c, idx) => wI32(trunV1, 12 + idx * 4, c))

    const vMoof = box("moof", cat(box("mfhd", mfhd), box("traf", cat(box("tfhd", tfhd), box("tfdt", tfdt), box("trun", trunV1)))))
    const vMdat = box("mdat", new Uint8Array(16).fill(0xab))
    const videoMedia = cat(vMoof, vMdat)

    // 2) Audio fragment straddling `videoFirstPtsSec` with TWO non-contiguous truns separated by an 8-byte gap inside mdat!
    //    videoFirstPtsSec = 5_000_000_000 / 90000 = 55555.555555s -> @ 48000 Hz = 2_666_666_667 ticks.
    //    Audio frag starts 2000 ticks EARLIER (2_666_664_667):
    //      trun1 (offset 8 from mdat start -> payload 0..7): 2 samples × 1000 ticks × 4 bytes ([0x11..], [0x22..]) -> trimmed!
    //      8-byte unused padding inside mdat (payload 8..15)
    //      trun2 (offset 24 from mdat start -> payload 16..19): 1 sample × 1000 ticks × 4 bytes ([0x33, 0x34, 0x35, 0x36]) -> KEPT!
    //      8-byte unused padding inside mdat (payload 20..27)
    //      trun3 (offset 36 from mdat start -> payload 28..31): 1 sample × 1000 ticks × 4 bytes ([0x44, 0x45, 0x46, 0x47]) -> KEPT!
    //    Kept samples have offsets [16, 28] with sizes [4, 4] -> NON-CONTIGUOUS (`28 !== 16 + 4`), exercising the scatter copy!
    const audioInit = makeInit(2, 48000)
    const aTfhd = new Uint8Array(16)
    aTfhd[1] = 0x02
    aTfhd[3] = 0x18
    wU32(aTfhd, 4, 2)
    wU32(aTfhd, 8, 1000)
    wU32(aTfhd, 12, 4)
    const aTfdt = new Uint8Array(12)
    aTfdt[0] = 1
    wU64(aTfdt, 4, 2_666_664_667n)

    const makeTrunWithDataOffset = (count: number, relToMdatPayload: number) => {
      const b = new Uint8Array(12)
      b[3] = 0x01
      wU32(b, 4, count)
      wI32(b, 8, relToMdatPayload) // patched below once aMoof length is known
      return box("trun", b)
    }
    const t1 = makeTrunWithDataOffset(2, 0)
    const t2 = makeTrunWithDataOffset(1, 16)
    const t3 = makeTrunWithDataOffset(1, 28)
    const aMoof = box("moof", cat(box("mfhd", mfhd), box("traf", cat(box("tfhd", aTfhd), box("tfdt", aTfdt), t1, t2, t3))))
    // Patch each trun data_offset = aMoof.byteLength + 8 + payloadOffset
    const moofSubs = parseBoxes(aMoof, 8, aMoof.length)
    const trafBox = moofSubs.find((x) => x.type === "traf")!
    const trunChildren = parseBoxes(aMoof, trafBox.offset + 8, trafBox.end).filter((x) => x.type === "trun")
    const payloadOffsets = [0, 16, 28]
    trunChildren.forEach((tc, idx) => {
      wI32(aMoof, tc.offset + 8 + 8, aMoof.byteLength + 8 + payloadOffsets[idx])
    })

    const aPayload = new Uint8Array(32).fill(0xff)
    aPayload.set([0x11, 0x11, 0x11, 0x11, 0x22, 0x22, 0x22, 0x22], 0)
    aPayload.set([0x33, 0x34, 0x35, 0x36], 16)
    aPayload.set([0x44, 0x45, 0x46, 0x47], 28)
    const audioMedia = cat(aMoof, box("mdat", aPayload))

    const out = remuxDashToMp4({ videoInit, videoMedia, audioInit, audioMedia })
    // Video span = [0 .. 18000] ticks @ 90000Hz = exactly 0.2s (NOT 12000/90000 = 0.1333s!)
    expect(out.videoDurationSec).toBeCloseTo(18000 / 90000, 5)
    expect(out.audioFragmentCount).toBe(1)

    // Verify output video moof has explicit data_offset patched and audio mdat contains exact scatter-copied 8 bytes!
    const outBoxes = parseBoxes(out.data)
    const mdatBoxes = outBoxes.filter((b) => b.type === "mdat")
    expect(mdatBoxes.length).toBe(2)
    const trimmedAudioBytes = out.data.subarray(mdatBoxes[1].offset + 8, mdatBoxes[1].end)
    expect(Array.from(trimmedAudioBytes)).toEqual([
      0x33, 0x34, 0x35, 0x36, 0x44, 0x45, 0x46, 0x47
    ])
    // Also verify video moof's rebuilt trun now has data_offset flag 0x01 pointing to its mdat payload
    const firstMoof = outBoxes.find((b) => b.type === "moof")!
    const outTraf = parseBoxes(out.data, firstMoof.offset + 8, firstMoof.end).find((b) => b.type === "traf")!
    const outTrun = parseBoxes(out.data, outTraf.offset + 8, outTraf.end).find((b) => b.type === "trun")!
    expect(out.data[outTrun.offset + 8 + 3] & 0x01).toBe(0x01)
    expect(readInt32BE(out.data, outTrun.offset + 8 + 8)).toBe(firstMoof.size + 8)

    // 3) Audio trimmed down to 0 kept samples -> throws clean alignment error
    const farEarlyAudioTfdt = new Uint8Array(12)
    farEarlyAudioTfdt[0] = 1
    wU64(farEarlyAudioTfdt, 4, 1000n)
    const earlyMoof = box(
      "moof",
      cat(box("mfhd", mfhd), box("traf", cat(box("tfhd", aTfhd), box("tfdt", farEarlyAudioTfdt), makeTrunWithDataOffset(1, 0))))
    )
    const earlyTraf = parseBoxes(earlyMoof, 8, earlyMoof.length).find((x) => x.type === "traf")!
    const earlyTrun = parseBoxes(earlyMoof, earlyTraf.offset + 8, earlyTraf.end).find((x) => x.type === "trun")!
    wI32(earlyMoof, earlyTrun.offset + 16, earlyMoof.length + 8)
    expect(() =>
      remuxDashToMp4({
        videoInit,
        videoMedia,
        audioInit,
        audioMedia: cat(earlyMoof, box("mdat", new Uint8Array(4)))
      })
    ).toThrow(/无有效对齐采样/)

    // 4) Out-of-bounds trun sample size exceeding mdat -> fail-closed!
    const truncatedVideoMedia = videoMedia.subarray(0, videoMedia.length - 2)
    expect(() => remuxDashToMp4({ videoInit, videoMedia: truncatedVideoMedia })).toThrow()
  })

  it("Range / 429 / Abort / Port disconnect / readBoundedResponseBody / fetchInitAndSidx corner cases", async () => {
    // 1) fetchInitAndSidx: 4 modes (adjacent coalesce, non-adjacent parallel, > FALLBACK_HEADER_PROBE_END, missing indexRange probe)
    const wU32 = (b: Uint8Array, o: number, v: number) => {
      const u = v >>> 0
      b[o] = (u >>> 24) & 0xff
      b[o + 1] = (u >>> 16) & 0xff
      b[o + 2] = (u >>> 8) & 0xff
      b[o + 3] = u & 0xff
    }
    const box = (t: string, body: Uint8Array) => {
      const out = new Uint8Array(8 + body.length)
      wU32(out, 0, out.length)
      for (let i = 0; i < 4; i++) out[4 + i] = t.charCodeAt(i)
      out.set(body, 8)
      return out
    }
    const sidxPayload = new Uint8Array(24 + 12)
    wU32(sidxPayload, 4, 1)
    wU32(sidxPayload, 8, 1000)
    sidxPayload[23] = 1
    wU32(sidxPayload, 24, 5000)
    wU32(sidxPayload, 28, 2000)
    wU32(sidxPayload, 32, 0x90000000)
    const moovBox = box("moov", new Uint8Array(32))
    const sidxBox = box("sidx", sidxPayload)

    const fakeFile = new Uint8Array(80_000)
    fakeFile.set(moovBox, 0)
    fakeFile.set(sidxBox, moovBox.length)
    fakeFile.set(sidxBox, 500)
    fakeFile.set(sidxBox, 70_000)

    const calls: Array<{ start: number; end: number; eof: boolean }> = []
    const recSession: RangeFetchSessionLike = {
      async fetchRange(_u, start, end, _sig, opts = {}) {
        calls.push({ start, end, eof: Boolean(opts.allowEofShortening) })
        const slice = fakeFile.subarray(start, Math.min(fakeFile.length, end + 1))
        if (opts.targetView) {
          opts.targetView.set(slice, 0)
          return opts.targetView
        }
        return new Uint8Array(slice)
      }
    }
    const baseStream = {
      id: 80,
      baseUrl: "https://upos-sz-mirror.bilivideo.com/v.m4s",
      codecs: "avc1",
      mimeType: "video/mp4"
    }
    const mirrors = new StreamMirrorSelector(baseStream)
    const sig = new AbortController().signal

    // 1a) Adjacent [0..39] + [40..40+sidx.len-1] -> SINGLE coalesced Range request!
    calls.length = 0
    await fetchInitAndSidx(
      recSession,
      {
        ...baseStream,
        initializationRange: `0-${moovBox.length - 1}`,
        indexRange: `${moovBox.length}-${moovBox.length + sidxBox.length - 1}`
      },
      mirrors,
      sig
    )
    expect(calls).toEqual([{ start: 0, end: moovBox.length + sidxBox.length - 1, eof: false }])

    // 1b) Non-adjacent [0..39] + [500..500+sidx.len-1] -> TWO parallel Range requests!
    calls.length = 0
    await fetchInitAndSidx(
      recSession,
      {
        ...baseStream,
        initializationRange: `0-${moovBox.length - 1}`,
        indexRange: `500-${500 + sidxBox.length - 1}`
      },
      mirrors,
      sig
    )
    expect(calls.length).toBe(2)

    // 1c) Adjacent but > FALLBACK_HEADER_PROBE_END -> TWO separate Range requests!
    calls.length = 0
    await fetchInitAndSidx(
      recSession,
      {
        ...baseStream,
        initializationRange: "0-69999",
        indexRange: `70000-${70_000 + sidxBox.length - 1}`
      },
      mirrors,
      sig
    )
    expect(calls.length).toBe(2)

    // 1d) Missing indexRange -> 0..FALLBACK_HEADER_PROBE_END with allowEofShortening=true!
    calls.length = 0
    await fetchInitAndSidx(recSession, baseStream, mirrors, sig)
    expect(calls).toEqual([{ start: 0, end: FALLBACK_HEADER_PROBE_END, eof: true }])

    // 2) Single-slice (slices.length === 1) 503/TIMEOUT 1x retry recovery, 2x consecutive fail, and mid-backoff Abort!
    let singleAttempts = 0
    const singleRecoverSession: RangeFetchSessionLike = {
      async fetchRange(_u, _s, _e, _sig, opts = {}) {
        singleAttempts++
        if (singleAttempts === 1) {
          opts.onChunkBytes?.(10)
          throw new ClipPortError("503 Unavailable", "HTTP_SERVER_ERROR")
        }
        const buf = new Uint8Array(50).fill(7)
        opts.targetView?.set(buf, 0)
        opts.onChunkBytes?.(50)
        return opts.targetView ?? buf
      }
    }
    let singleProg = 0
    const singleOut = await fetchStreamRangeChunked(
      singleRecoverSession,
      mirrors,
      0,
      49,
      sig,
      (d) => {
        singleProg += d
      },
      { chunkSizeBytes: 100, retryDelayMs: 5 }
    )
    expect(singleAttempts).toBe(2)
    expect(singleProg).toBe(50)
    expect(singleOut[0]).toBe(7)

    // Consecutive 429 fail on single slice -> throws HTTP_RATE_LIMITED
    const alwaysFail429: RangeFetchSessionLike = {
      async fetchRange() {
        throw new ClipPortError("429", "HTTP_RATE_LIMITED")
      }
    }
    await expect(
      fetchStreamRangeChunked(alwaysFail429, mirrors, 0, 49, sig, undefined, {
        chunkSizeBytes: 100,
        retryDelayMs: 5
      })
    ).rejects.toMatchObject({ code: "HTTP_RATE_LIMITED" })

    // Abort mid-5000ms backoff on BOTH single-slice and multi-slice (proves abort interrupts backoff immediately without waiting 5000ms)!
    for (const rangeEnd of [49, 249]) {
      const abortMidBackoff = new AbortController()
      let abortedAt = 0
      const timeoutOnceSession: RangeFetchSessionLike = {
        async fetchRange() {
          setTimeout(() => {
            abortedAt = Date.now()
            abortMidBackoff.abort()
          }, 15)
          throw new ClipPortError("timeout", "TIMEOUT")
        }
      }
      const tStart = Date.now()
      await expect(
        fetchStreamRangeChunked(
          timeoutOnceSession,
          mirrors,
          0,
          rangeEnd,
          abortMidBackoff.signal,
          undefined,
          { chunkSizeBytes: 100, retryDelayMs: 5_000 }
        )
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(Date.now() - tStart).toBeLessThan(2_000)
      expect(abortedAt).toBeGreaterThan(0)
      expect(Date.now() - abortedAt).toBeLessThan(250)
    }

    // 3) Port handler GRANT_EXPIRED, CANCEL & Port.onDisconnect mid-flight -> exact job.totalBytes refund, lease cleanup & full-cap re-use!
    const msgListeners: Array<(m: unknown) => void> = []
    const discListeners: Array<() => void> = []
    const outbound: Array<Record<string, unknown>> = []
    const activeLeases = new Set<string>()
    const activeAborts = new Map<string, AbortController>()
    let fetchAbortedCount = 0

    const fakePort: MinimalPort = {
      postMessage: (m) => outbound.push(m as Record<string, unknown>),
      disconnect: () => {},
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => discListeners.push(fn) }
    }

    const portInspect = attachClipFetchPortHandler(fakePort, {
      hasClipPermissions: async () => true,
      acquireDnrLease: async (leaseId) => {
        activeLeases.add(leaseId)
      },
      releaseDnrLease: async (leaseId) => {
        activeLeases.delete(leaseId)
      },
      registerActiveAbort: (leaseId, ctrl) => {
        activeAborts.set(leaseId, ctrl)
      },
      unregisterActiveAbort: (leaseId) => {
        activeAborts.delete(leaseId)
      },
      resolveGrant: () => ({
        allowedUrls: new Set(["https://upos-sz-mirror.bilivideo.com/v.m4s"])
      }),
      fetchImpl: ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            fetchAbortedCount++
            rej(new DOMException("Aborted", "AbortError"))
          })
        })) as unknown as typeof fetch
    })

    msgListeners[0]({ type: "START_JOB", jobId: "j1", grantId: "g1" })
    // Reserve 4 MiB, then CANCEL -> proves exact quota refund back to 0 so full 240 MiB remains available!
    msgListeners[0]({
      type: "FETCH_RANGE",
      jobId: "j1",
      requestId: "r_cancel_4m",
      url: "https://upos-sz-mirror.bilivideo.com/v.m4s",
      start: 0,
      end: 4 * 1024 * 1024 - 1
    })
    expect(portInspect.getActiveJobTotalBytes()).toBe(4 * 1024 * 1024)
    await new Promise((r) => setTimeout(r, 15))
    expect(activeLeases.size).toBe(1)
    expect(activeAborts.size).toBe(1)
    msgListeners[0]({ type: "CANCEL", requestId: "r_cancel_4m" })
    await new Promise((r) => setTimeout(r, 15))
    expect(fetchAbortedCount).toBe(1)
    expect(portInspect.getActiveJobTotalBytes()).toBe(0)
    expect(portInspect.getActiveRequestCount()).toBe(0)
    expect(activeLeases.size).toBe(0)
    expect(activeAborts.size).toBe(0)

    // Reserve full 240 MiB (60 x 4 MiB concurrent slices) on the SAME job -> zero SIZE_LIMIT_EXCEEDED because 4 MiB was refunded!
    for (let k = 0; k < 60; k++) {
      msgListeners[0]({
        type: "FETCH_RANGE",
        jobId: "j1",
        requestId: `r_cap_${k}`,
        url: "https://upos-sz-mirror.bilivideo.com/v.m4s",
        start: k * 4 * 1024 * 1024,
        end: (k + 1) * 4 * 1024 * 1024 - 1
      })
    }
    expect(outbound.some((m) => m.code === "SIZE_LIMIT_EXCEEDED")).toBe(false)
    expect(portInspect.getActiveJobTotalBytes()).toBe(MAX_JOB_TOTAL_BYTES)
    await new Promise((r) => setTimeout(r, 20))
    discListeners[0]()
    await new Promise((r) => setTimeout(r, 20))
    expect(portInspect.getActiveJobTotalBytes()).toBe(0)
    expect(portInspect.getActiveRequestCount()).toBe(0)
    expect(activeLeases.size).toBe(0)
    expect(activeAborts.size).toBe(0)

    // Expired grant returns PORT_ERROR_GRANT_EXPIRED immediately
    const expiredOut: Array<Record<string, unknown>> = []
    const mExp: Array<(m: unknown) => void> = []
    attachClipFetchPortHandler(
      {
        postMessage: (m) => expiredOut.push(m as Record<string, unknown>),
        disconnect: () => {},
        onMessage: { addListener: (fn) => mExp.push(fn) },
        onDisconnect: { addListener: () => {} }
      },
      {
        hasClipPermissions: async () => true,
        acquireDnrLease: async () => {},
        releaseDnrLease: async () => {},
        registerActiveAbort: () => {},
        unregisterActiveAbort: () => {},
        resolveGrant: () => null
      }
    )
    mExp[0]({ type: "START_JOB", jobId: "j_exp", grantId: "expired_id" })
    expect(expiredOut[0]?.code).toBe("GRANT_EXPIRED")

    // 4) readBoundedResponseBody & fetchValidatedCdnRange: 1B/7B micro-chunks, exact maxBytes, maxBytes+1 overflow, premature EOF
    const makeChunkedResponse = (chunks: Uint8Array[], headers: Record<string, string> = {}) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            for (const c of chunks) ctrl.enqueue(c)
            ctrl.close()
          }
        }),
        { status: 206, headers }
      )

    const tinyChunks: Uint8Array[] = []
    const expected23 = new Uint8Array(23)
    for (let i = 0; i < 23; i++) expected23[i] = i + 1
    // Mix of 1-byte and 7-byte chunks summing to exact 23 bytes!
    tinyChunks.push(expected23.subarray(0, 1))
    tinyChunks.push(expected23.subarray(1, 8))
    tinyChunks.push(expected23.subarray(8, 9))
    tinyChunks.push(expected23.subarray(9, 16))
    tinyChunks.push(expected23.subarray(16, 23))

    const exactRead = await readBoundedResponseBody(
      makeChunkedResponse(tinyChunks),
      23,
      new AbortController()
    )
    expect(Array.from(exactRead)).toEqual(Array.from(expected23))

    // maxBytes + 1 -> aborts transportCtrl and throws BYTE_LIMIT_EXCEEDED
    const overflowCtrl = new AbortController()
    await expect(
      readBoundedResponseBody(makeChunkedResponse(tinyChunks), 22, overflowCtrl)
    ).rejects.toMatchObject({ code: "BYTE_LIMIT_EXCEEDED" })
    expect(overflowCtrl.signal.aborted).toBe(true)

    // Premature EOF (declares Content-Range 0-22/100 = 23 bytes, streams only 15 bytes) -> LENGTH_MISMATCH
    await expect(
      fetchValidatedCdnRange(
        "https://upos-sz-mirror.bilivideo.com/v.m4s",
        0,
        22,
        new AbortController().signal,
        {
          fetchImpl: (async () =>
            makeChunkedResponse([expected23.subarray(0, 15)], {
              "content-range": "bytes 0-22/100"
            })) as unknown as typeof fetch
        }
      )
    ).rejects.toMatchObject({ code: "LENGTH_MISMATCH" })
  })

  it("gpuweb/cts WebGPU corner cases: init failures, concurrent re-entrancy during init/busy, mid-mapAsync destroy/lost, dynamic resolution switch & VideoFrame.close()", async () => {
    const dummyVideo = {
      readyState: 4,
      videoWidth: 640,
      videoHeight: 360
    } as unknown as HTMLVideoElement

    // 1) Missing gpu / null adapter / requestDevice throw / WGSL compilation error -> clean false & CPU fallback
    const dNullAdapter = new WebGpuSubtitleDetector({
      gpu: { requestAdapter: async () => null }
    })
    expect(await dNullAdapter.init()).toBe(false)

    const dDeviceThrow = new WebGpuSubtitleDetector({
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => {
            throw new Error("GPU device denied")
          }
        })
      }
    })
    expect(await dDeviceThrow.init()).toBe(false)

    let destroyedOnCompileErr = 0
    const dCompileErr = new WebGpuSubtitleDetector({
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            lost: new Promise(() => {}),
            queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
            createShaderModule: () => ({
              getCompilationInfo: async () => ({ messages: [{ type: "error" }] })
            }),
            createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBuffer: () => ({
              mapAsync: async () => {},
              getMappedRange: () => new ArrayBuffer(16),
              unmap() {},
              destroy() {}
            }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {},
                end() {}
              }),
              copyBufferToBuffer() {},
              finish: () => ({})
            }),
            destroy() {
              destroyedOnCompileErr++
            }
          })
        })
      }
    })
    expect(await dCompileErr.init()).toBe(false)
    expect(destroyedOnCompileErr).toBe(1)

    // 2) Concurrent evaluateFrame() while init() is in flight -> NEVER double-maps stagingBuf!
    let activeMapCount = 0
    let maxConcurrentMaps = 0
    let createdTexSizes: Array<[number, number]> = []
    let destroyedTexCount = 0
    let unmappedCount = 0
    let resolveMapGate: (() => void) | null = null
    let holdMapAsync = false

    const makeStatefulGpu = () => ({
      requestAdapter: async () => {
        await new Promise((r) => setTimeout(r, 20))
        return {
          requestDevice: async () => ({
            lost: new Promise(() => {}),
            queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
            createShaderModule: () => ({
              getCompilationInfo: async () => ({ messages: [] })
            }),
            createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
            createTexture: (desc: { size: [number, number, number] }) => {
              createdTexSizes.push([desc.size[0], desc.size[1]])
              return {
                createView: () => ({}),
                destroy() {
                  destroyedTexCount++
                }
              }
            },
            createBuffer: () => ({
              async mapAsync() {
                activeMapCount++
                if (activeMapCount > maxConcurrentMaps) maxConcurrentMaps = activeMapCount
                if (holdMapAsync) {
                  await new Promise<void>((r) => {
                    resolveMapGate = r
                  })
                } else {
                  await new Promise((r) => setTimeout(r, 5))
                }
                activeMapCount--
              },
              getMappedRange: () => {
                const ab = new ArrayBuffer(WEBGPU_STATS_BYTE_LENGTH)
                const dv = new DataView(ab)
                dv.setFloat32(0, 15, true)
                dv.setFloat32(4, 20, true)
                dv.setFloat32(8, 0.25, true)
                dv.setFloat32(12, 0, true)
                return ab
              },
              unmap() {
                unmappedCount++
              },
              destroy() {}
            }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {},
                end() {}
              }),
              copyBufferToBuffer() {},
              finish: () => ({})
            }),
            destroy() {}
          })
        }
      }
    })

    const detReenter = new WebGpuSubtitleDetector({ gpu: makeStatefulGpu() })
    const [resA, resB, resC] = await Promise.all([
      detReenter.evaluateFrame({ width: 640, height: 360 } as OffscreenCanvas, 100),
      detReenter.evaluateFrame({ width: 640, height: 360 } as OffscreenCanvas, 105),
      detReenter.evaluateFrame({ width: 640, height: 360 } as OffscreenCanvas, 110)
    ])
    expect(maxConcurrentMaps).toBe(1)
    expect(resA).toBe("pending")
    expect(resB).toBeNull()
    expect(resC).toBeNull()

    // 3) Dynamic resolution switch: 640x360 -> 1920x1080 -> 1x1 -> 16x9 -> 0x0!
    await detReenter.evaluateFrame({ width: 1920, height: 1080 } as OffscreenCanvas, 500)
    expect(createdTexSizes.length).toBe(2)
    expect(destroyedTexCount).toBe(1) // old 640x360 stripTex destroyed immediately!

    expect(computeSubtitleStripBounds(0, 0)).toBeNull()
    expect(computeSubtitleStripBounds(1, 1)).toEqual({ sx: 0, sy: 0, sw: 1, sh: 1 })
    expect(computeSubtitleStripBounds(16, 9)).toEqual({ sx: 2, sy: 7, sw: 13, sh: 2 })
    expect(await detReenter.evaluateFrame({ width: 0, height: 0 } as OffscreenCanvas, 600)).toBeNull()
    expect(await detReenter.evaluateFrame({ width: 1, height: 1 } as OffscreenCanvas, 650)).not.toBeNull()
    expect(await detReenter.evaluateFrame({ width: 16, height: 9 } as OffscreenCanvas, 700)).not.toBeNull()

    // 4) destroy() called mid-mapAsync() -> unmaps cleanly and returns null without throwing!
    holdMapAsync = true
    const midMapPromise = detReenter.evaluateFrame(
      { width: 1920, height: 1080 } as OffscreenCanvas,
      900
    )
    await new Promise((r) => setTimeout(r, 10))
    detReenter.destroy()
    ;(resolveMapGate as (() => void) | null)?.()
    expect(await midMapPromise).toBeNull()
    expect(createdTexSizes.length - destroyedTexCount).toBe(0)
    expect(unmappedCount).toBeGreaterThan(0)

    // 5) destroy() called mid-requestDevice() -> destroys newly created GPUDevice immediately upon resolve!
    let midInitDestroyed = 0
    let releaseDeviceResolve!: () => void
    const dMidInit = new WebGpuSubtitleDetector({
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => {
            await new Promise<void>((r) => {
              releaseDeviceResolve = r
            })
            return {
              lost: new Promise(() => {}),
              queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
              createShaderModule: () => ({}),
              createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
              createTexture: () => ({ createView: () => ({}), destroy() {} }),
              createBuffer: () => ({
                mapAsync: async () => {},
                getMappedRange: () => new ArrayBuffer(16),
                unmap() {},
                destroy() {}
              }),
              createBindGroup: () => ({}),
              createCommandEncoder: () => ({
                beginComputePass: () => ({
                  setPipeline() {},
                  setBindGroup() {},
                  dispatchWorkgroups() {},
                  end() {}
                }),
                copyBufferToBuffer() {},
                finish: () => ({})
              }),
              destroy() {
                midInitDestroyed++
              }
            }
          }
        })
      }
    })
    const initP = dMidInit.init()
    await new Promise((r) => setTimeout(r, 10))
    dMidInit.destroy()
    releaseDeviceResolve()
    expect(await initP).toBe(false)
    expect(midInitDestroyed).toBe(1)

    // 6) VideoFrame fallback when copyExternalImageToTexture(HTMLVideoElement) throws -> always calls vf.close()!
    const origHtmlVideo = (globalThis as Record<string, unknown>).HTMLVideoElement
    const origVideoFrame = (globalThis as Record<string, unknown>).VideoFrame
    class FakeHTMLVideo {
      readyState = 4
      videoWidth = 640
      videoHeight = 360
    }
    let vfClosed = 0
    class FakeVideoFrame {
      constructor(public src: unknown) {}
      close() {
        vfClosed++
      }
    }
    ;(globalThis as Record<string, unknown>).HTMLVideoElement = FakeHTMLVideo
    ;(globalThis as Record<string, unknown>).VideoFrame = FakeVideoFrame
    try {
      let copyCalls = 0
      const dVf = new WebGpuSubtitleDetector({
        gpu: {
          requestAdapter: async () => ({
            requestDevice: async () => ({
              lost: new Promise(() => {}),
              queue: {
                copyExternalImageToTexture(src: { source: unknown }) {
                  copyCalls++
                  if (src.source instanceof FakeHTMLVideo) {
                    throw new Error("Direct HTMLVideoElement import unsupported")
                  }
                },
                writeBuffer() {},
                submit() {}
              },
              createShaderModule: () => ({}),
              createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
              createTexture: () => ({ createView: () => ({}), destroy() {} }),
              createBuffer: () => ({
                mapAsync: async () => {},
                getMappedRange: () => new ArrayBuffer(16),
                unmap() {},
                destroy() {}
              }),
              createBindGroup: () => ({}),
              createCommandEncoder: () => ({
                beginComputePass: () => ({
                  setPipeline() {},
                  setBindGroup() {},
                  dispatchWorkgroups() {},
                  end() {}
                }),
                copyBufferToBuffer() {},
                finish: () => ({})
              }),
              destroy() {}
            })
          })
        }
      })
      const fakeVid = new FakeHTMLVideo() as unknown as HTMLVideoElement
      const vfRes = await dVf.evaluateFrame(fakeVid, 100)
      expect(copyCalls).toBe(2)
      expect(vfClosed).toBe(1)
      expect(vfRes).toBe("idle")

      // readyState < 2 returns null safely
      ;(fakeVid as unknown as { readyState: number }).readyState = 1
      expect(await dVf.evaluateFrame(fakeVid, 300)).toBeNull()
      dVf.destroy()
      void dummyVideo
    } finally {
      ;(globalThis as Record<string, unknown>).HTMLVideoElement = origHtmlVideo
      ;(globalThis as Record<string, unknown>).VideoFrame = origVideoFrame
    }
  })

  it("WPT rVFC seek/ratechange/fallback & StitchBitmapCache async evict/clear/destroy/pin races", async () => {
    // 1) rVFC backward seek (50s -> 10s), ratechange (0x -> 2x), ended, emptied
    const listeners = new Map<string, Set<() => void>>()
    let pendingCb: ((now: number, meta: { mediaTime: number }) => void) | null = null
    let paused = false
    let ended = false
    let playbackRate = 1
    let currentTime = 50

    const vid = {
      get paused() {
        return paused
      },
      get ended() {
        return ended
      },
      get playbackRate() {
        return playbackRate
      },
      get currentTime() {
        return currentTime
      },
      addEventListener(ev: string, fn: () => void) {
        if (!listeners.has(ev)) listeners.set(ev, new Set())
        listeners.get(ev)!.add(fn)
      },
      removeEventListener(ev: string, fn: () => void) {
        listeners.get(ev)?.delete(fn)
      },
      requestVideoFrameCallback(cb: (now: number, meta: { mediaTime: number }) => void) {
        pendingCb = cb
        return 1
      },
      cancelVideoFrameCallback() {
        pendingCb = null
      }
    } as unknown as HTMLVideoElement

    const emit = (ev: string) => {
      for (const fn of listeners.get(ev) ?? []) fn()
    }

    let ticks = 0
    const drv = startVideoFrameCadence(vid, () => ticks++, { minIntervalMs: 200 })
    expect(drv.video).toBe(vid)
    pendingCb!(1000, { mediaTime: 50 })
    expect(ticks).toBe(1)

    // Backward seek to 10s ONLY 50ms later -> seeked resets throttle & mediaTime so 10s ticks immediately!
    currentTime = 10
    emit("seeking")
    emit("seeked")
    pendingCb!(1050, { mediaTime: 10 })
    expect(ticks).toBe(2)

    // ratechange to 0 -> disarms; ratechange to 2 -> re-arms!
    playbackRate = 0
    emit("ratechange")
    expect(pendingCb).toBeNull()
    playbackRate = 2
    emit("ratechange")
    expect(pendingCb).not.toBeNull()

    // ended / emptied -> disarms cleanly
    ended = true
    emit("ended")
    expect(pendingCb).toBeNull()
    ended = false
    emit("play")
    expect(pendingCb).not.toBeNull()
    emit("emptied")
    expect(pendingCb).toBeNull()
    drv.stop()

    // Non-rVFC fallback environment -> play/pause-gated timer, 0 ticks while paused!
    let timerPaused = true
    let timerTime = 1
    const noRvfcListeners = new Map<string, Set<() => void>>()
    const noRvfcVid = {
      get paused() {
        return timerPaused
      },
      ended: false,
      playbackRate: 1,
      get currentTime() {
        return timerTime
      },
      addEventListener(ev: string, fn: () => void) {
        if (!noRvfcListeners.has(ev)) noRvfcListeners.set(ev, new Set())
        noRvfcListeners.get(ev)!.add(fn)
      },
      removeEventListener(ev: string, fn: () => void) {
        noRvfcListeners.get(ev)?.delete(fn)
      }
    } as unknown as HTMLVideoElement
    let fbTicks = 0
    const fbDrv = startVideoFrameCadence(noRvfcVid, () => fbTicks++, { minIntervalMs: 20 })
    await new Promise((r) => setTimeout(r, 60))
    expect(fbTicks).toBe(0) // 0 wakeups while paused!
    timerPaused = false
    timerTime = 2
    for (const fn of noRvfcListeners.get("play") ?? []) fn()
    await new Promise((r) => setTimeout(r, 55))
    expect(fbTicks).toBe(1) // ticked once for mediaTime=2, deduped subsequent stalled polls!
    fbDrv.stop()

    // 2) Defect 2 Unit Proof: StitchBitmapCache async createImageBitmap interrupted by evict(), clear(), destroy(), pinCount>0 & oversized put()
    const origCreateImageBitmap = (globalThis as Record<string, unknown>).createImageBitmap
    const origOffscreen = (globalThis as Record<string, unknown>).OffscreenCanvas
    let createdCount = 0
    let closedCount = 0
    const resolvers: Array<() => void> = []

    class FakeOffscreen {
      constructor(public width: number, public height: number) {}
      getContext() {
        return null
      }
    }
    ;(globalThis as Record<string, unknown>).OffscreenCanvas = FakeOffscreen
    ;(globalThis as Record<string, unknown>).createImageBitmap = () =>
      new Promise<ImageBitmap>((resolve) => {
        resolvers.push(() => {
          createdCount++
          resolve({
            width: 10,
            height: 10,
            close() {
              closedCount++
            }
          } as unknown as ImageBitmap)
        })
      })

    try {
      const makeFrame = (id: string): StitchFrame => ({
        id,
        blob: new Blob(["png"], { type: "image/png" }),
        objectUrl: `blob:${id}`,
        width: 10,
        height: 10,
        timestampSec: 1,
        isMain: false,
        hidden: false,
        subtitleText: "",
        subtitleEnabled: false,
        customCrop: null
      })

      const cache = new StitchBitmapCache(10 * 10 * 4 * 2) // exact budget for TWO 10x10 frames (800B)

      // 2a) evict(id) mid-flight -> late bitmap immediately closed, NEVER inserted into entries!
      const fEvict = makeFrame("f_evict")
      const pEvict = cache.acquire(fEvict)
      cache.evict("f_evict")
      resolvers.shift()!()
      const hEvict = await pEvict
      expect(cache.getCachedCount()).toBe(0)
      expect(cache.getTotalBytes()).toBe(0)
      expect(createdCount).toBe(1)
      expect(closedCount).toBe(1) // closed immediately BEFORE hEvict.dispose()!
      hEvict.dispose()

      // 2b) clear() mid-flight -> late bitmap immediately closed, NEVER inserted into entries!
      const fClear = makeFrame("f_clear")
      const pClear = cache.acquire(fClear)
      cache.clear()
      resolvers.shift()!()
      const hClear = await pClear
      expect(cache.getCachedCount()).toBe(0)
      expect(closedCount).toBe(2)
      hClear.dispose()

      // 2c) pinCount > 0 protects active frame from LRU eviction, and closes deferred-evicted bitmap on dispose()!
      const fPin1 = makeFrame("f_pin1")
      const pPin1 = cache.acquire(fPin1)
      resolvers.shift()!()
      const hPin1 = await pPin1 // pinCount = 1!

      const f2 = makeFrame("f_2")
      const p2 = cache.acquire(f2)
      resolvers.shift()!()
      const h2 = await p2
      h2.dispose() // unpinned

      // Adding 3rd frame exceeds 2-frame budget: MUST evict unpinned f_2, keeping pinned f_pin1 alive!
      const f3 = makeFrame("f_3")
      const p3 = cache.acquire(f3)
      resolvers.shift()!()
      const h3 = await p3
      h3.dispose()
      expect(cache.has("f_pin1")).toBe(true)
      expect(cache.has("f_2")).toBe(false)

      // Evicting f_pin1 while STILL pinned defers .close() until hPin1.dispose()!
      const closedBeforePinnedEvict = closedCount
      cache.evict("f_pin1")
      expect(closedCount).toBe(closedBeforePinnedEvict)
      hPin1.dispose()
      expect(closedCount).toBe(closedBeforePinnedEvict + 1)

      // 2d) Oversized put() (> maxBytes) immediately closes bitmap without caching!
      let oversizedClosed = 0
      cache.put(
        "huge",
        {
          width: 100,
          height: 100,
          close() {
            oversizedClosed++
          }
        } as unknown as ImageBitmap,
        100,
        100
      )
      expect(oversizedClosed).toBe(1)
      expect(cache.has("huge")).toBe(false)

      // 2e) destroy() mid-flight -> late bitmap immediately closed!
      const fDestroy = makeFrame("f_destroy")
      const pDestroy = cache.acquire(fDestroy)
      cache.destroy()
      resolvers.shift()!()
      await pDestroy
      expect(createdCount - closedCount).toBe(0)
    } finally {
      ;(globalThis as Record<string, unknown>).createImageBitmap = origCreateImageBitmap
      ;(globalThis as Record<string, unknown>).OffscreenCanvas = origOffscreen
    }
  })
})

describe("Real Chromium E2E: WebGPU Hardware + --disable-gpu Fallback, CSP Worker Guard, StitchBitmapCache Leak Proof & WYSIWYG Parity", () => {
  it("verifies --disable-gpu fallback, strict worker-src 'none' CSP resilience, paused 0-wakeup auto-capture, ImageBitmap .close() lifecycle & WYSIWYG parity", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
          import {
            StitchBitmapCache,
            renderSingleFrameSliceToCanvas,
            renderStitchedBlob,
            DEFAULT_STITCH_CONFIG
          } from "./src/core/stitch-engine.ts";
          import { AdaptiveSubtitleChangeDetector } from "./src/core/subtitle-change-detector.ts";
          import { setLocaleOverride } from "./src/shared/i18n.ts";

          (window as any).__PerfTest = {
            BiliShotPlayerController,
            StitchBitmapCache,
            renderSingleFrameSliceToCanvas,
            renderStitchedBlob,
            DEFAULT_STITCH_CONFIG,
            AdaptiveSubtitleChangeDetector,
            setLocaleOverride
          };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome111",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    // Serve with strict Content-Security-Policy: worker-src 'none' to prove zero-failure fallback!
    const server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0]
      if (urlPath === "/bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "worker-src 'none'"
      })
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body>
        <h1 class="video-title">CSP & Fallback E2E</h1>
        <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:960px;height:540px">
          <div class="bpx-player-video-wrap"><video id="v" muted playsinline style="width:100%;height:480px"></video></div>
          <div class="bpx-player-subtitle-wrap">
            <span class="bpx-player-subtitle-panel-text" id="cc" style="display:inline-block">第一句测试台词</span>
          </div>
          <div class="bpx-player-control-bottom-right" style="display:flex;height:35px">
            <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
          </div>
        </div>
        <script src="/bundle.js"></script>
      </body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const result = await withCustomChromePage(
        chromePath,
        ["--disable-gpu"],
        `http://127.0.0.1:${port}/video/BV1perfTest/`,
        async (evalInPage) => {
          return await evalInPage<{
            adaptiveBackend: string
            adaptiveDecisions: string[]
            cspShotSaved: boolean
            pausedWakeups: number
            cacheCount4: number
            decodesDuringPreviewAndDrag: number
            wysiwygMaxChannelDiff: number
            cacheCountAfterDelete: number
            lruClosedCount: number
            cacheCountAfterClear: number
            cacheBytesAfterClear: number
            liveBitmapsAfterDestroy: number
          }>(`(async () => {
            const {
              BiliShotPlayerController,
              StitchBitmapCache,
              renderSingleFrameSliceToCanvas,
              renderStitchedBlob,
              DEFAULT_STITCH_CONFIG,
              AdaptiveSubtitleChangeDetector,
              setLocaleOverride
            } = window.__PerfTest;
            setLocaleOverride("zh");

            // Track ImageBitmap creation & .close() calls globally
            let createdBitmaps = 0;
            let closedBitmaps = 0;
            const origCreateBmp = window.createImageBitmap.bind(window);
            const origCloseBmp = ImageBitmap.prototype.close;
            window.createImageBitmap = async function (...args) {
              const bmp = await origCreateBmp(...args);
              createdBitmaps++;
              return bmp;
            };
            ImageBitmap.prototype.close = function () {
              closedBitmaps++;
              return origCloseBmp.call(this);
            };

            let blobDecodes = 0;
            const origCreateBmp2 = window.createImageBitmap;
            window.createImageBitmap = async function (src, ...rest) {
              if (src instanceof Blob) blobDecodes++;
              return origCreateBmp2(src, ...rest);
            };

            // Feed real MediaStream from an animated canvas into <video> so real video frames & OffscreenCanvas work!
            const feedCanvas = document.createElement("canvas");
            feedCanvas.width = 640;
            feedCanvas.height = 360;
            const fctx = feedCanvas.getContext("2d");
            const drawPattern = (seed) => {
              fctx.fillStyle = "#181a24";
              fctx.fillRect(0, 0, 640, 360);
              fctx.fillStyle = "rgb(" + (seed * 45) + ", 80, 160)";
              fctx.fillRect(8, 8, 32, 32);
              fctx.fillStyle = "#f5f5f5";
              if (seed > 0) {
                for (let x = 80; x < 560; x += 18) {
                  if (((x * 13 + seed * 37) % 5) < 3) {
                    fctx.fillRect(x, 295, 9, 36);
                  }
                }
              }
            };
            drawPattern(0);

            const video = document.getElementById("v");
            const stream = feedCanvas.captureStream(30);
            const track = stream.getVideoTracks()[0];
            video.srcObject = stream;
            await video.play();
            const probe = document.createElement("canvas");
            probe.width = 64;
            probe.height = 36;
            const pctx = probe.getContext("2d", { willReadFrequently: true });
            const presentSeed = async (seed) => {
              const deadline = performance.now() + 2500;
              while (performance.now() < deadline) {
                drawPattern(seed);
                if (track && typeof track.requestFrame === "function") track.requestFrame();
                await new Promise((r) => setTimeout(r, 20));
                if (video.readyState >= 2 && video.videoWidth > 0) {
                  pctx.drawImage(video, 0, 0, 64, 36);
                  const rVal = pctx.getImageData(2, 2, 1, 1).data[0];
                  if (Math.abs(rVal - seed * 45) <= 28) return;
                }
              }
            };
            await presentSeed(0);

            // 1) Verify AdaptiveSubtitleChangeDetector smoothly falls back to CPU under --disable-gpu
            const adaptive = new AdaptiveSubtitleChangeDetector({ settleDurationMs: 250, minCaptureIntervalMs: 300 });
            const d0 = await adaptive.evaluateVideo(video, 0);
            await presentSeed(2);
            const d1 = await adaptive.evaluateVideo(video, 1000);
            const d2 = await adaptive.evaluateVideo(video, 1300);
            const adaptiveBackend = adaptive.getActiveBackend();
            adaptive.destroy();

            // 2) Verify worker-src 'none' CSP does NOT break screenshot or Stitch!
            let downloads = 0;
            HTMLAnchorElement.prototype.click = function () {
              if (this.download) { downloads++; return; }
            };

            const playerCtrl = new BiliShotPlayerController();
            await playerCtrl.init();
            await playerCtrl.captureAndSave("png");
            const cspShotSaved = downloads === 1;

            const stitchCtrl = playerCtrl.stitchController;
            for (let i = 1; i <= 4; i++) {
              await presentSeed(i);
              document.getElementById("cc").textContent = "台词第 " + i + " 句";
              await stitchCtrl.addCurrentFrame({ silent: true });
            }
            const cacheCount4 = stitchCtrl.getBitmapCacheStats().count;

            // 3) Verify paused state has ZERO poll wakeups over 600ms even while autoCaptureArmed!
            stitchCtrl.toggleAutoCapture();
            video.pause();
            await new Promise((r) => setTimeout(r, 40));
            let pausedWakeups = 0;
            const origPollCc = stitchCtrl.pollVisibleCcSubtitle.bind(stitchCtrl);
            const origPollAuto = stitchCtrl.pollAutoCcTick.bind(stitchCtrl);
            stitchCtrl.pollVisibleCcSubtitle = (...a) => { pausedWakeups++; return origPollCc(...a); };
            stitchCtrl.pollAutoCcTick = (...a) => { pausedWakeups++; return origPollAuto(...a); };
            await new Promise((r) => setTimeout(r, 600));
            stitchCtrl.pollVisibleCcSubtitle = origPollCc;
            stitchCtrl.pollAutoCcTick = origPollAuto;
            stitchCtrl.stopAutoCapture();

            // 4) Verify 0 Blob PNG re-decodes across Mini-Preview + Workbench open + 10 seam moves + Stitch Export!
            blobDecodes = 0;
            await stitchCtrl.runSingleFlightMiniPreview();
            stitchCtrl.openWorkbench();
            await new Promise((r) => setTimeout(r, 80));
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const topSeam = shadow.querySelector(".bs-seam-handle.top");
            const sRect = topSeam.getBoundingClientRect();
            topSeam.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: sRect.left + 20, clientY: sRect.top + 2 }));
            for (let k = 1; k <= 10; k++) {
              window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: sRect.left + 20, clientY: sRect.top + 2 + k }));
            }
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
            await stitchCtrl.saveCurrentStitch("png");
            const decodesDuringPreviewAndDrag = blobDecodes;

            // 5) Verify WYSIWYG parity between cached single-slice canvas & exported stitched PNG!
            const frame2 = stitchCtrl.frames[1];
            const cfg = { ...DEFAULT_STITCH_CONFIG, exportWidthMode: "social1280", gapStyle: "none" };
            const wbSliceCanvas = document.createElement("canvas");
            await renderSingleFrameSliceToCanvas(frame2, cfg, wbSliceCanvas, 640, undefined, stitchCtrl.bitmapCache);
            const { blob: fullBlob, layout } = await renderStitchedBlob([stitchCtrl.frames[0], frame2], cfg, "png", 92, {
              maxWidthOverride: 640,
              bitmapCache: stitchCtrl.bitmapCache
            });
            const fullBmp = await origCreateBmp(fullBlob);
            const checkCanvas = document.createElement("canvas");
            checkCanvas.width = layout.outputWidth;
            checkCanvas.height = layout.outputHeight;
            const cctx = checkCanvas.getContext("2d");
            cctx.drawImage(fullBmp, 0, 0);
            origCloseBmp.call(fullBmp);

            const sliceLayout = layout.slices[1];
            const wbCtx = wbSliceCanvas.getContext("2d");
            const wbFull = wbCtx.getImageData(0, 0, wbSliceCanvas.width, wbSliceCanvas.height).data;
            const exFull = cctx.getImageData(
              sliceLayout.destX,
              sliceLayout.destY,
              sliceLayout.destW,
              sliceLayout.destH
            ).data;
            let wysiwygMaxChannelDiff = 0;
            // Compare multi-row x multi-col grid across top margin, burned-in subtitle stroke band & bottom margin
            for (let sy = 2; sy < wbSliceCanvas.height - 2; sy += Math.max(1, Math.floor(wbSliceCanvas.height / 8))) {
              for (let sx = 4; sx < wbSliceCanvas.width - 4; sx += Math.max(1, Math.floor(wbSliceCanvas.width / 16))) {
                const idx = (sy * wbSliceCanvas.width + sx) * 4;
                for (let ch = 0; ch < 3; ch++) {
                  const diff = Math.abs(wbFull[idx + ch] - exFull[idx + ch]);
                  if (diff > wysiwygMaxChannelDiff) wysiwygMaxChannelDiff = diff;
                }
              }
            }

            // 6) Verify deleteFrame, bounded LRU eviction, clearQueue & destroy() strictly call ImageBitmap.close()!
            stitchCtrl.deleteFrame(stitchCtrl.frames[3].id);
            const cacheCountAfterDelete = stitchCtrl.getBitmapCacheStats().count;

            // Bounded LRU test: budget for 2x 640x360 RGBA frames (2 * 921,600 = 1,843,200 bytes)
            const closedBeforeLru = closedBitmaps;
            const smallCache = new StitchBitmapCache(640 * 360 * 4 * 2);
            for (let i = 0; i < 3; i++) {
              const h = await smallCache.acquire(stitchCtrl.frames[i]);
              h.dispose();
            }
            const lruClosedCount = closedBitmaps - closedBeforeLru;
            smallCache.clear();

            stitchCtrl.clearQueue({ allowUndo: false, silent: true });
            const cacheCountAfterClear = stitchCtrl.getBitmapCacheStats().count;
            const cacheBytesAfterClear = stitchCtrl.getBitmapCacheStats().bytes;
            playerCtrl.destroy();
            const liveBitmapsAfterDestroy = createdBitmaps - closedBitmaps;

            return {
              adaptiveBackend,
              adaptiveDecisions: [d0, d1, d2],
              cspShotSaved,
              pausedWakeups,
              cacheCount4,
              decodesDuringPreviewAndDrag,
              wysiwygMaxChannelDiff,
              cacheCountAfterDelete,
              lruClosedCount,
              cacheCountAfterClear,
              cacheBytesAfterClear,
              liveBitmapsAfterDestroy
            };
          })()`)
        }
      )

      expect(result.adaptiveBackend).toBe("cpu")
      expect(result.adaptiveDecisions).toEqual(["idle", "pending", "capture"])
      expect(result.cspShotSaved).toBe(true)
      expect(result.pausedWakeups).toBe(0)
      expect(result.cacheCount4).toBe(4)
      expect(result.decodesDuringPreviewAndDrag).toBe(0)
      expect(result.wysiwygMaxChannelDiff).toBeLessThanOrEqual(2)
      expect(result.cacheCountAfterDelete).toBe(3)
      expect(result.lruClosedCount).toBeGreaterThanOrEqual(1)
      expect(result.cacheCountAfterClear).toBe(0)
      expect(result.cacheBytesAfterClear).toBe(0)
      expect(result.liveBitmapsAfterDestroy).toBe(0)
    } finally {
      server.close()
    }
  }, 45_000)

  it("verifies real WebGPU WGSL Compute Shader + 32-byte staging readback on GPU-enabled Chromium (gracefully skips only on headless VMs with null GPU adapter)", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { WebGpuSubtitleDetector } from "./src/core/subtitle-change-detector.ts";
          (window as any).__WebGpuTest = { WebGpuSubtitleDetector };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome113",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      if ((req.url || "").startsWith("/bundle.js")) {
        res.writeHead(200, { "Content-Type": "application/javascript" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html" })
      res.end(`<!doctype html><html><body><canvas id="c" width="1920" height="1080"></canvas><script src="/bundle.js"></script></body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const res = await withCustomChromePage(
        chromePath,
        ["--enable-unsafe-webgpu"],
        `http://127.0.0.1:${port}/`,
        async (evalInPage) => {
          return await evalInPage<{
            hasAdapter: boolean
            ready: boolean
            seq?: string[]
            textEdgeEnergy?: number
            distinctMad?: number
          }>(`(async () => {
            const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
            if (!adapter) {
              return { hasAdapter: false, ready: false };
            }
            const { WebGpuSubtitleDetector } = window.__WebGpuTest;
            const det = new WebGpuSubtitleDetector({ settleDurationMs: 250, minCaptureIntervalMs: 350 });
            const ready = await det.init();
            if (!ready) {
              det.destroy();
              return { hasAdapter: true, ready: false };
            }
            const c = document.getElementById("c");
            const ctx = c.getContext("2d");
            const paint = (mode) => {
              ctx.fillStyle = "#12141c";
              ctx.fillRect(0, 0, 1920, 1080);
              if (mode === 1) {
                ctx.fillStyle = "#ffffff";
                for (let x = 260; x < 1660; x += 32) ctx.fillRect(x, 890, 14, 80);
              } else if (mode === 2) {
                ctx.fillStyle = "#ffe066";
                for (let x = 276; x < 1660; x += 32) ctx.fillRect(x, 870, 16, 95);
              }
            };

            paint(0);
            const r0 = await det.evaluateFrameWithStats(c, 0);
            paint(1);
            const r1 = await det.evaluateFrameWithStats(c, 1000);
            const r2 = await det.evaluateFrameWithStats(c, 1280);
            const r3 = await det.evaluateFrameWithStats(c, 1500);
            paint(2);
            const r4 = await det.evaluateFrameWithStats(c, 1800);
            const r5 = await det.evaluateFrameWithStats(c, 2100);
            det.destroy();

            return {
              hasAdapter: true,
              ready: true,
              seq: [r0.decision, r1.decision, r2.decision, r3.decision, r4.decision, r5.decision],
              textEdgeEnergy: r1.stats.edgeEnergy,
              distinctMad: r4.stats.madFromLast
            };
          })()`)
        }
      )

      if (!res.hasAdapter) {
        console.info(
          "[WebGPU Test] Skipped shader execution: navigator.gpu.requestAdapter() returned null on this runner"
        )
      } else {
        // N-3: When a real WebGPU adapter exists, WGSL compilation + compute pipeline MUST succeed!
        expect(res.ready).toBe(true)
        expect(res.textEdgeEnergy).toBeGreaterThan(6)
        expect(res.distinctMad).toBeGreaterThan(12)
        expect(res.seq).toEqual([
          "idle",
          "pending",
          "capture",
          "idle",
          "pending",
          "capture"
        ])
      }
    } finally {
      server.close()
    }
  }, 35_000)

  it("verifies No-CC <-> CC bidirectional auto-capture handoff, <video> replacement rebinding, Defect 1 detached-ImageBitmap Worker error/timeout recovery, dynamic DOM observer narrowing & V8 SIMD Base64 subarrays", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
          import {
            captureVideoFrameSnapshot,
            __resetEncodeWorkerForTests
          } from "./src/core/frame-capturer.ts";
          import {
            decodeBase64Into,
            decodeBase64ToUint8,
            encodeUint8ToBase64
          } from "./src/shared/fast-base64.ts";
          import { setLocaleOverride } from "./src/shared/i18n.ts";

          (window as any).__Round2E2E = {
            BiliShotPlayerController,
            captureVideoFrameSnapshot,
            __resetEncodeWorkerForTests,
            decodeBase64Into,
            decodeBase64ToUint8,
            encodeUint8ToBase64,
            setLocaleOverride
          };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome113",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    // Start page WITHOUT #bilibili-player so we ALSO test dynamic body -> #bilibili-player observer narrowing!
    const server = createServer((req, res) => {
      if ((req.url || "").startsWith("/bundle.js")) {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body>
        <div id="mount-root"></div>
        <script src="/bundle.js"></script>
      </body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        ["--disable-gpu"],
        `http://127.0.0.1:${port}/video/BV1round2/`,
        async (evalInPage) => {
          return await evalInPage<{
            v8Base64SubarrayOk: boolean
            observedRootBeforeMount: string
            observedRootAfterMount: string
            reinjectedAfterCtrlReplace: boolean
            workerTimeoutBlobBytes: number
            workerErrNoRetainBytes: number
            workerErrRetainBytes: number
            workerCrashNoRetainBytes: number
            workerCrashRetainBytes: number
            noCcBtnEnabled: boolean
            zhUiTexts: string[]
            enUiTexts: string[]
            countAfterVisual1: number
            pausedWakeups: number
            countAfterCcOnSameMoment: number
            countAfterCcSecondLine: number
            countAfterCcOffSameScene: number
            countAfterVisualAfterCcOff: number
            reboundDriverMatchesNewVideo: boolean
            stayedArmedAcrossReplace: boolean
            v1CancelledRvfcCount: number
            countAfterReplacedVideoVisual: number
          }>(`(async () => {
            const {
              BiliShotPlayerController,
              captureVideoFrameSnapshot,
              __resetEncodeWorkerForTests,
              decodeBase64Into,
              decodeBase64ToUint8,
              encodeUint8ToBase64,
              setLocaleOverride
            } = window.__Round2E2E;

            // A) Verify real Chrome V8 SIMD Uint8Array.prototype.toBase64 / setFromBase64 on non-zero byteOffset subarrays!
            const rawArena = new Uint8Array(48).fill(0xe1);
            const sample = new Uint8Array([9, 8, 7, 6, 5, 4, 3]);
            rawArena.set(sample, 13);
            const b64 = encodeUint8ToBase64(rawArena.subarray(13, 20));
            const dstArena = new Uint8Array(48).fill(0x2c);
            const dstSub = dstArena.subarray(17, 30);
            const written = decodeBase64Into("  " + b64.slice(0, 4) + "\\r\\n" + b64.slice(4) + " ", dstSub, 2);
            const v8Base64SubarrayOk =
              written === 7 &&
              dstArena[18] === 0x2c &&
              dstArena[26] === 0x2c &&
              JSON.stringify([...dstArena.subarray(19, 26)]) === JSON.stringify([...sample]) &&
              JSON.stringify([...decodeBase64ToUint8(b64)]) === JSON.stringify([...sample]);

            // B) Init BiliShotPlayerController BEFORE #bilibili-player exists -> verify dynamic narrowing to #bilibili-player!
            setLocaleOverride("zh");
            const playerCtrl = new BiliShotPlayerController();
            await playerCtrl.init();
            const observedRootBeforeMount = playerCtrl.observedRootEl?.tagName || "";

            const mountRoot = document.getElementById("mount-root");
            mountRoot.innerHTML = \`
              <h1 class="video-title">Round 2 E2E</h1>
              <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:960px;height:540px">
                <div class="bpx-player-video-wrap" id="vwrap">
                  <video id="v1" muted playsinline style="width:100%;height:480px"></video>
                </div>
                <div class="bpx-player-subtitle-wrap">
                  <span class="bpx-player-subtitle-panel-text" id="cc" style="display:none"></span>
                </div>
                <div class="bpx-player-control-bottom-right" id="ctrl-right" style="display:flex;height:35px">
                  <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
                </div>
              </div>
            \`;
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const observedRootAfterMount = playerCtrl.observedRootEl?.id || "";

            // Replace control-bar container -> verify MutationObserver immediately re-injects split button!
            const oldCtrl = document.getElementById("ctrl-right");
            const newCtrl = document.createElement("div");
            newCtrl.className = "bpx-player-control-bottom-right";
            newCtrl.style.cssText = "display:flex;height:35px";
            newCtrl.innerHTML = '<div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>';
            oldCtrl.replaceWith(newCtrl);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const reinjectedAfterCtrlReplace = Boolean(newCtrl.querySelector('[data-bilishot-btn="1"]'));

            // Set up animated canvas stream helper for <video>
            const feedCanvas = document.createElement("canvas");
            feedCanvas.width = 640;
            feedCanvas.height = 360;
            const fctx = feedCanvas.getContext("2d");
            const drawSubtitlePattern = (seed) => {
              fctx.fillStyle = "#161822";
              fctx.fillRect(0, 0, 640, 360);
              fctx.fillStyle = "rgb(" + (seed * 35) + ", 90, 170)";
              fctx.fillRect(8, 8, 32, 32);
              if (seed > 0) {
                fctx.fillStyle = "#ffffff";
                for (let x = 72 + (seed % 3) * 6; x < 568; x += 16) {
                  if (((x * 11 + seed * 41) % 5) < 3) {
                    fctx.fillRect(x, 288 + (seed % 2) * 8, 9, 40);
                  }
                }
              }
            };
            drawSubtitlePattern(0);

            const stream = feedCanvas.captureStream(30);
            const track = stream.getVideoTracks()[0];
            const probe = document.createElement("canvas");
            probe.width = 64;
            probe.height = 36;
            const pctx = probe.getContext("2d", { willReadFrequently: true });

            const attachAndPresent = async (videoEl, seed) => {
              if (videoEl.srcObject !== stream) {
                videoEl.srcObject = stream;
                await videoEl.play();
              }
              const deadline = performance.now() + 2500;
              while (performance.now() < deadline) {
                drawSubtitlePattern(seed);
                if (track && typeof track.requestFrame === "function") track.requestFrame();
                await new Promise((r) => setTimeout(r, 20));
                if (videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
                  pctx.drawImage(videoEl, 0, 0, 64, 36);
                  const rVal = pctx.getImageData(2, 2, 1, 1).data[0];
                  if (Math.abs(rVal - seed * 35) <= 26) return;
                }
              }
            };

            const v1 = document.getElementById("v1");
            await attachAndPresent(v1, 0);

            // C) Defect 1 Real Browser Proof:
            //    1) Worker PING timeout (> 120ms silent worker)
            __resetEncodeWorkerForTests("self.onmessage = () => {};");
            const snapTimeout = captureVideoFrameSnapshot(v1, "png", 92, { retainBitmap: false });
            const workerTimeoutBlobBytes = (await snapTimeout.blobPromise).size;

            //    2) Worker PONG succeeds, then ENCODE replies { type: 'ERR' } AFTER detaching ImageBitmap!
            const errWorkerSrc = \`
              self.onmessage = (e) => {
                if (e.data.type === "PING") { self.postMessage({ type: "PONG" }); return; }
                if (e.data.type === "ENCODE") {
                  if (e.data.bitmap && e.data.bitmap.close) e.data.bitmap.close();
                  self.postMessage({ type: "ERR", id: e.data.id, error: "Simulated encode failure" });
                }
              };
            \`;
            __resetEncodeWorkerForTests(errWorkerSrc);
            const snapErrNoRetain = captureVideoFrameSnapshot(v1, "png", 92, { retainBitmap: false });
            const workerErrNoRetainBytes = (await snapErrNoRetain.blobPromise).size;

            __resetEncodeWorkerForTests(errWorkerSrc);
            const snapErrRetain = captureVideoFrameSnapshot(v1, "png", 92, { retainBitmap: true });
            const workerErrRetainBytes = (await snapErrRetain.blobPromise).size;
            snapErrRetain.disposeBitmap();

            //    3) Worker PONG succeeds, then throws uncaught runtime error (worker.onerror) mid-ENCODE!
            const crashWorkerSrc = \`
              self.onmessage = (e) => {
                if (e.data.type === "PING") { self.postMessage({ type: "PONG" }); return; }
                if (e.data.type === "ENCODE") {
                  throw new Error("Simulated worker crash after bitmap transfer");
                }
              };
            \`;
            __resetEncodeWorkerForTests(crashWorkerSrc);
            const snapCrashNoRetain = captureVideoFrameSnapshot(v1, "png", 92, { retainBitmap: false });
            const workerCrashNoRetainBytes = (await snapCrashNoRetain.blobPromise).size;

            __resetEncodeWorkerForTests(crashWorkerSrc);
            const snapCrashRetain = captureVideoFrameSnapshot(v1, "png", 92, { retainBitmap: true });
            const workerCrashRetainBytes = (await snapCrashRetain.blobPromise).size;
            snapCrashRetain.disposeBitmap();

            // Restore production worker
            __resetEncodeWorkerForTests(null);

            // D) Full No-CC -> Mid-Play CC ON -> Mid-Play CC OFF Bidirectional Auto-Capture Loop!
            const stitchCtrl = playerCtrl.stitchController;
            stitchCtrl.openOrStart(); // Captures Frame #1 (cover at seed 0)
            await new Promise((r) => setTimeout(r, 120));
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;

            // Open Capture Mode panel with NO CC -> button is ENABLED, check both ZH and EN plain-language copy!
            shadow.querySelector('[data-role="stitch-capture-mode-btn"]').click();
            const autoBtnZh = shadow.querySelector('[data-role="auto-cc-toggle-btn"]');
            const noCcBtnEnabled = !autoBtnZh.disabled;
            const zhUiTexts = [autoBtnZh.textContent || ""];

            setLocaleOverride("en");
            stitchCtrl.refreshLocale();
            const enUiTexts = [shadow.querySelector('[data-role="auto-cc-toggle-btn"]').textContent || ""];

            setLocaleOverride("zh");
            stitchCtrl.refreshLocale();

            // Arm auto-capture with NO CC!
            shadow.querySelector('[data-role="auto-cc-toggle-btn"]').click();
            zhUiTexts.push(shadow.querySelector('[data-role="auto-status-slot"]')?.textContent || "");
            setLocaleOverride("en");
            stitchCtrl.refreshLocale();
            enUiTexts.push(shadow.querySelector('[data-role="auto-status-slot"]')?.textContent || "");
            setLocaleOverride("zh");
            stitchCtrl.refreshLocale();

            // Present burned-in subtitle #1 (seed 1) -> wait for settleDuration (300ms) + rVFC ticks -> captures Frame #2!
            await attachAndPresent(v1, 1);
            const waitFrames = async (targetCount, timeoutMs = 2800) => {
              const dl = performance.now() + timeoutMs;
              while (performance.now() < dl) {
                drawSubtitlePattern(currentSeed);
                if (track && typeof track.requestFrame === "function") track.requestFrame();
                if (stitchCtrl.getFrameCount() >= targetCount) return;
                await new Promise((r) => setTimeout(r, 40));
              }
            };
            let currentSeed = 1;
            await waitFrames(2);
            const countAfterVisual1 = stitchCtrl.getFrameCount();

            // Verify 0 wakeups while paused even in No-CC visual mode!
            v1.pause();
            await new Promise((r) => setTimeout(r, 40));
            let pausedWakeups = 0;
            const origTick = stitchCtrl.pollAutoCcTick.bind(stitchCtrl);
            stitchCtrl.pollAutoCcTick = (...a) => { pausedWakeups++; return origTick(...a); };
            await new Promise((r) => setTimeout(r, 450));
            stitchCtrl.pollAutoCcTick = origTick;
            await v1.play();

            // Mid-playback: turn ON player CC right on the JUST-CAPTURED moment -> enriches frame #2, NO duplicate frame #3!
            const ccEl = document.getElementById("cc");
            ccEl.style.display = "inline-block";
            ccEl.textContent = "同画面刚开启的外挂字幕";
            stitchCtrl.pollAutoCcTick(performance.now());
            await new Promise((r) => setTimeout(r, 150));
            // Note: if more than 1200ms elapsed during pause test above, a new CC line captures; let's test fresh visual -> immediate CC handoff!
            currentSeed = 2;
            ccEl.style.display = "none";
            ccEl.textContent = "";
            await attachAndPresent(v1, 2);
            await waitFrames(countAfterVisual1 + 1);
            const baseBeforeImmediateCc = stitchCtrl.getFrameCount();
            // Immediately (< 100ms after visual capture at same currentTime!) turn ON CC: MUST NOT duplicate!
            ccEl.style.display = "inline-block";
            ccEl.textContent = "紧接同帧出现的外挂字幕";
            await new Promise((r) => setTimeout(r, 120));
            const countAfterCcOnSameMoment = stitchCtrl.getFrameCount() - baseBeforeImmediateCc;

            // Advance to next CC sentence -> captures via CC Priority Mode (+1 frame)!
            ccEl.textContent = "第二句全新外挂字幕";
            await new Promise((r) => setTimeout(r, 220));
            const countAfterCcSecondLine = stitchCtrl.getFrameCount() - baseBeforeImmediateCc;

            // Turn OFF player CC right after CC capture on same scene -> MUST NOT duplicate current scene!
            ccEl.style.display = "none";
            ccEl.textContent = "";
            stitchCtrl.pollAutoCcTick(performance.now());
            for (let k = 0; k < 10; k++) {
              drawSubtitlePattern(currentSeed);
              if (track && typeof track.requestFrame === "function") track.requestFrame();
              await new Promise((r) => setTimeout(r, 45));
            }
            const countAfterCcOffSameScene = stitchCtrl.getFrameCount() - baseBeforeImmediateCc;

            // Now burned-in subtitle changes to seed 4 while CC stays OFF -> Visual mode captures (+1 frame)!
            currentSeed = 4;
            await attachAndPresent(v1, 4);
            await waitFrames(baseBeforeImmediateCc + 2);
            const countAfterVisualAfterCcOff = stitchCtrl.getFrameCount() - baseBeforeImmediateCc;

            // E) P1-3: Replace <video> element on SAME route -> MUST stay armed WITHOUT toggleAutoCapture(),
            //    cancel old v1 rVFC callbacks immediately, rebind drivers to v2, and capture v2's new subtitle!
            let v1CancelledRvfcCount = 0;
            if (typeof v1.cancelVideoFrameCallback === "function") {
              const origCancelRvfc = v1.cancelVideoFrameCallback.bind(v1);
              v1.cancelVideoFrameCallback = (h) => {
                v1CancelledRvfcCount++;
                return origCancelRvfc(h);
              };
            }
            const beforeV2Visual = stitchCtrl.getFrameCount();
            const v2 = document.createElement("video");
            v2.id = "v2";
            v2.muted = true;
            v2.playsInline = true;
            v2.style.cssText = "width:100%;height:480px";
            v1.replaceWith(v2);
            currentSeed = 6;
            await attachAndPresent(v2, 6);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const stayedArmedAcrossReplace = stitchCtrl.isAutoCaptureArmed();
            const reboundDriverMatchesNewVideo =
              stitchCtrl.autoFrameDriver?.video === v2 &&
              stitchCtrl.ccVideoDriver?.video === v2;
            await waitFrames(beforeV2Visual + 1);
            const countAfterReplacedVideoVisual = stitchCtrl.getFrameCount() - beforeV2Visual;

            playerCtrl.destroy();

            return {
              v8Base64SubarrayOk,
              observedRootBeforeMount,
              observedRootAfterMount,
              reinjectedAfterCtrlReplace,
              workerTimeoutBlobBytes,
              workerErrNoRetainBytes,
              workerErrRetainBytes,
              workerCrashNoRetainBytes,
              workerCrashRetainBytes,
              noCcBtnEnabled,
              zhUiTexts,
              enUiTexts,
              countAfterVisual1,
              pausedWakeups,
              countAfterCcOnSameMoment,
              countAfterCcSecondLine,
              countAfterCcOffSameScene,
              countAfterVisualAfterCcOff,
              reboundDriverMatchesNewVideo,
              stayedArmedAcrossReplace,
              v1CancelledRvfcCount,
              countAfterReplacedVideoVisual
            };
          })()`)
        }
      )

      expect(out.v8Base64SubarrayOk).toBe(true)
      expect(out.observedRootBeforeMount).toBe("BODY")
      expect(out.observedRootAfterMount).toBe("bilibili-player")
      expect(out.reinjectedAfterCtrlReplace).toBe(true)

      // Defect 1 proofs: all 5 failure/timeout modes produce valid non-empty PNG Blobs without throwing!
      expect(out.workerTimeoutBlobBytes).toBeGreaterThan(200)
      expect(out.workerErrNoRetainBytes).toBeGreaterThan(200)
      expect(out.workerErrRetainBytes).toBeGreaterThan(200)
      expect(out.workerCrashNoRetainBytes).toBeGreaterThan(200)
      expect(out.workerCrashRetainBytes).toBeGreaterThan(200)

      // No-CC <-> CC bidirectional handoff & zero tech jargon!
      expect(out.noCcBtnEnabled).toBe(true)
      for (const txt of [...out.zhUiTexts, ...out.enUiTexts]) {
        expect(txt).not.toMatch(/WebGPU|WGSL|MAD|Shader|rVFC|CPU/i)
      }
      expect(out.zhUiTexts.join(" ")).toContain("自动按画面字幕截图")
      expect(out.zhUiTexts.join(" ")).toContain("正在监测画面字幕变化")
      expect(out.enUiTexts.join(" ")).toContain("Auto-capture on-screen subtitles")
      expect(out.enUiTexts.join(" ")).toContain("Watching on-screen subtitle changes")

      expect(out.countAfterVisual1).toBe(2)
      expect(out.pausedWakeups).toBe(0)
      expect(out.countAfterCcOnSameMoment).toBe(0) // zero duplicate when CC turns on at same moment!
      expect(out.countAfterCcSecondLine).toBe(1) // +1 when CC advances to new line!
      expect(out.countAfterCcOffSameScene).toBe(1) // stays 1 (+0 duplicate!) when CC turns off on same scene!
      expect(out.countAfterVisualAfterCcOff).toBe(2) // +1 (-> 2) when burned-in subtitle changes after CC off!

      expect(out.stayedArmedAcrossReplace).toBe(true)
      expect(out.v1CancelledRvfcCount).toBeGreaterThanOrEqual(1)
      expect(out.reboundDriverMatchesNewVideo).toBe(true)
      expect(out.countAfterReplacedVideoVisual).toBeGreaterThanOrEqual(1)
    } finally {
      server.close()
    }
  }, 45_000)
})

describe("Round 2 Review Remediation Suite: P1-1..P1-6, P2-1..P2-6 & N-1..N-2", () => {
  it("P1-1, P2-1 & P2-5: enforces MAX_JOB_TOTAL_BYTES before allocation, serializes 4x 429 retries via pump(), yields real macrotasks, and preserves mixed-trun defaultSampleFlags", async () => {
    const mirrors = new StreamMirrorSelector({
      id: 80,
      baseUrl: "https://upos-sz-mirror.bilivideo.com/v.m4s",
      codecs: "avc1",
      mimeType: "video/mp4"
    })
    let fetchCalledOnOverCap = false
    const neverFetchSession: RangeFetchSessionLike = {
      async fetchRange() {
        fetchCalledOnOverCap = true
        return new Uint8Array(0)
      }
    }
    const sig = new AbortController().signal

    // 1) P1-1: Pre-allocation budget & safe-integer checks BEFORE new Uint8Array(totalBytes)!
    await expect(
      fetchStreamRangeChunked(neverFetchSession, mirrors, 0, MAX_JOB_TOTAL_BYTES, sig)
    ).rejects.toMatchObject({ code: "SIZE_LIMIT_EXCEEDED" })
    await expect(
      fetchStreamRangeChunked(neverFetchSession, mirrors, -1, 100, sig)
    ).rejects.toMatchObject({ code: "INVALID_RANGE" })
    await expect(
      fetchStreamRangeChunked(neverFetchSession, mirrors, 200, 100, sig)
    ).rejects.toMatchObject({ code: "INVALID_RANGE" })
    await expect(
      fetchStreamRangeChunked(
        neverFetchSession,
        mirrors,
        0,
        Number.MAX_SAFE_INTEGER,
        sig
      )
    ).rejects.toMatchObject({ code: "INVALID_RANGE" })
    expect(fetchCalledOnOverCap).toBe(false)

    // 2) P2-1: 4 concurrent initial slices all hit 429 -> retries MUST go through central pump() with maxInFlight === 1!
    let activeInFlight = 0
    let maxInitialInFlight = 0
    let maxRetryInFlight = 0
    const seenSliceStarts = new Map<number, number>()
    const rateLimitedSession: RangeFetchSessionLike = {
      async fetchRange(_u, s, e, _sig, opts = {}) {
        const prevAttempts = seenSliceStarts.get(s) ?? 0
        seenSliceStarts.set(s, prevAttempts + 1)
        activeInFlight++
        if (prevAttempts === 0) {
          if (activeInFlight > maxInitialInFlight) maxInitialInFlight = activeInFlight
          await new Promise((r) => setTimeout(r, 12))
          activeInFlight--
          throw new ClipPortError("429 Too Many Requests", "HTTP_RATE_LIMITED")
        }
        if (activeInFlight > maxRetryInFlight) maxRetryInFlight = activeInFlight
        await new Promise((r) => setTimeout(r, 12))
        activeInFlight--
        const len = e - s + 1
        const buf = new Uint8Array(len).fill((s / 100 + 1) & 0xff)
        opts.targetView?.set(buf, 0)
        return opts.targetView ?? buf
      }
    }

    const abortTrackCtrl = new AbortController()
    let addedAbortListeners = 0
    let removedAbortListeners = 0
    const origAdd = abortTrackCtrl.signal.addEventListener.bind(abortTrackCtrl.signal)
    const origRem = abortTrackCtrl.signal.removeEventListener.bind(abortTrackCtrl.signal)
    abortTrackCtrl.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      if (args[0] === "abort") addedAbortListeners++
      return origAdd(...args)
    }) as typeof origAdd
    abortTrackCtrl.signal.removeEventListener = ((...args: Parameters<typeof origRem>) => {
      if (args[0] === "abort") removedAbortListeners++
      return origRem(...args)
    }) as typeof origRem

    const throttledOut = await fetchStreamRangeChunked(
      rateLimitedSession,
      mirrors,
      0,
      599,
      abortTrackCtrl.signal,
      undefined,
      { chunkSizeBytes: 100, concurrency: 4, retryDelayMs: 15 }
    )
    expect(maxInitialInFlight).toBe(4)
    expect(maxRetryInFlight).toBe(1) // STRICTLY serialized after 429 step-down!
    expect(throttledOut.byteLength).toBe(600)
    expect(throttledOut[0]).toBe(1)
    expect(throttledOut[500]).toBe(6)
    expect(addedAbortListeners).toBe(removedAbortListeners)

    // 3) P2-1: Real macrotask yield in clip-port-handler allows a macrotask-scheduled CANCEL to halt mid-stream!
    const portListeners: Array<(m: unknown) => void> = []
    const postedMsgs: Array<Record<string, unknown>> = []
    let scheduledCancel = false
    const testPort: MinimalPort = {
      postMessage: (m) => {
        const rec = m as Record<string, unknown>
        postedMsgs.push(rec)
        if (rec.type === "CHUNK" && !scheduledCancel) {
          scheduledCancel = true
          // Queue CANCEL via macrotask right after first 1 MiB CHUNK arrives:
          setTimeout(() => {
            portListeners[0]({ type: "CANCEL", requestId: "r_macro" })
          }, 0)
        }
      },
      disconnect: () => {},
      onMessage: { addListener: (cb) => portListeners.push(cb) },
      onDisconnect: { addListener: () => {} }
    }
    const threeMiB = new Uint8Array(3 * 1024 * 1024).fill(0x5a)
    attachClipFetchPortHandler(testPort, {
      hasClipPermissions: async () => true,
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {},
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {},
      resolveGrant: () => ({
        allowedUrls: new Set(["https://upos-sz-mirror.bilivideo.com/v.m4s"])
      }),
      fetchImpl: (async () =>
        new Response(threeMiB, {
          status: 206,
          headers: {
            "content-range": `bytes 0-${threeMiB.byteLength - 1}/${threeMiB.byteLength + 100}`
          }
        })) as unknown as typeof fetch
    })
    portListeners[0]({ type: "START_JOB", jobId: "j_macro", grantId: "g_macro" })
    portListeners[0]({
      type: "FETCH_RANGE",
      jobId: "j_macro",
      requestId: "r_macro",
      url: "https://upos-sz-mirror.bilivideo.com/v.m4s",
      start: 0,
      end: threeMiB.byteLength - 1
    })
    await new Promise((r) => setTimeout(r, 40))
    const chunkCount = postedMsgs.filter((m) => m.type === "CHUNK").length
    expect(chunkCount).toBeLessThan(3)
    expect(postedMsgs.some((m) => m.type === "DONE")).toBe(false)

    // 4) P2-5: Mixed-trun audio fragment preserves inherited tfhd default_sample_flags during sample-level trim!
    const w32 = (b: Uint8Array, o: number, v: number) => {
      b[o] = (v >>> 24) & 0xff
      b[o + 1] = (v >>> 16) & 0xff
      b[o + 2] = (v >>> 8) & 0xff
      b[o + 3] = v & 0xff
    }
    const box = (t: string, p: Uint8Array[]) => {
      const len = p.reduce((a, x) => a + x.length, 8)
      const out = new Uint8Array(len)
      w32(out, 0, len)
      for (let i = 0; i < 4; i++) out[4 + i] = t.charCodeAt(i)
      let c = 8
      for (const x of p) {
        out.set(x, c)
        c += x.length
      }
      return out
    }
    const buildSimpleInit = (trackId: number, timescale: number) => {
      const mvhd = new Uint8Array(100)
      w32(mvhd, 12, timescale)
      w32(mvhd, 96, 2)
      const tkhd = new Uint8Array(84)
      w32(tkhd, 12, trackId)
      const mdhd = new Uint8Array(24)
      w32(mdhd, 12, timescale)
      const trex = new Uint8Array(24)
      w32(trex, 4, trackId)
      w32(trex, 8, 1)
      w32(trex, 12, 1000)
      w32(trex, 16, 4)
      w32(trex, 20, 0x01010000)
      return box("moov", [
        box("mvhd", [mvhd]),
        box("trak", [box("tkhd", [tkhd]), box("mdia", [box("mdhd", [mdhd])])]),
        box("mvex", [box("trex", [trex])])
      ])
    }

    // Video: 1 fragment starting at DTS = 1000..4000 (timescale 1000 -> trims audio before tick 1000!)
    const vTfhd = new Uint8Array(16)
    vTfhd[3] = 0x18 // default duration + size
    w32(vTfhd, 4, 1)
    w32(vTfhd, 8, 3000)
    w32(vTfhd, 12, 4)
    const vTfdt = new Uint8Array(8)
    w32(vTfdt, 4, 1000)
    const vTrun = new Uint8Array(12)
    vTrun[3] = 0x01
    w32(vTrun, 4, 1)
    const vMoofTmp = box("moof", [box("traf", [box("tfhd", [vTfhd]), box("tfdt", [vTfdt]), box("trun", [vTrun])])])
    w32(vTrun, 8, vMoofTmp.length + 8)
    const vMedia = new Uint8Array([
      ...box("moof", [box("traf", [box("tfhd", [vTfhd]), box("tfdt", [vTfdt]), box("trun", [vTrun])])]),
      ...box("mdat", [new Uint8Array([1, 2, 3, 4])])
    ])

    // Audio: 1 fragment starting at DTS = 0 with TWO truns:
    // - trun0 (2 samples @ 1000 ticks): has first_sample_flags = 0x02000000
    // - trun1 (2 samples @ 1000 ticks): NO per-sample flags, inherits tfhd default_sample_flags = 0x02020000!
    const aTfhd = new Uint8Array(20)
    aTfhd[3] = 0x38 // default duration + size + flags
    w32(aTfhd, 4, 2)
    w32(aTfhd, 8, 1000)
    w32(aTfhd, 12, 4)
    w32(aTfhd, 16, 0x02020000)
    const aTfdt = new Uint8Array(8)
    w32(aTfdt, 4, 0)
    const aTrun0 = new Uint8Array(12)
    aTrun0[3] = 0x04 // first_sample_flags present
    w32(aTrun0, 4, 2)
    w32(aTrun0, 8, 0x02000000)
    const aTrun1 = new Uint8Array(8) // relies 100% on tfhd default_sample_flags (0x02020000)!
    w32(aTrun1, 4, 2)
    const aMedia = new Uint8Array([
      ...box("moof", [box("traf", [box("tfhd", [aTfhd]), box("tfdt", [aTfdt]), box("trun", [aTrun0]), box("trun", [aTrun1])])]),
      ...box("mdat", [new Uint8Array(16).fill(0xaa)])
    ])

    const muxed = remuxDashToMp4({
      videoInit: buildSimpleInit(1, 1000),
      videoMedia: vMedia,
      audioInit: buildSimpleInit(2, 1000),
      audioMedia: aMedia
    })
    // Find audio moof (2nd moof in muxed.data) and inspect its rebuilt trun sample flags!
    const topBoxes = parseBoxes(muxed.data)
    const moofs = topBoxes.filter((b) => b.type === "moof")
    expect(moofs.length).toBe(2)
    const audioMoof = muxed.data.subarray(moofs[1].offset, moofs[1].end)
    const traf = parseBoxes(audioMoof, 8, audioMoof.length).find((b) => b.type === "traf")!
    const rebuiltTrun = parseBoxes(audioMoof, traf.offset + 8, traf.end).find((b) => b.type === "trun")!
    const tp = rebuiltTrun.offset + 8
    const keptCount = readUint32BE(audioMoof, tp + 4)
    expect(keptCount).toBe(3) // 2nd sample of trun0 + both samples of trun1!
    // Stride = duration(4) + size(4) + flags(4) = 12 bytes starting at tp + 12:
    const flag0 = readUint32BE(audioMoof, tp + 12 + 8)
    const flag1 = readUint32BE(audioMoof, tp + 12 + 12 + 8)
    const flag2 = readUint32BE(audioMoof, tp + 12 + 24 + 8)
    expect(flag0).toBe(0x02020000) // trun0 sample #1 inherited defaultSampleFlags
    expect(flag1).toBe(0x02020000) // trun1 sample #0 preserved 0x02020000 (NOT zeroed!)
    expect(flag2).toBe(0x02020000) // trun1 sample #1 preserved 0x02020000 (NOT zeroed!)
  })

  it("P1-2, P2-2 & P2-3: suppresses fruit-cutting/scene-cut false positives, closes leaked GPUDevice/GPUTexture on init/bind errors, guards post-await destroy, and seeds CPU on device.lost", async () => {
    const det = new SubtitleChangeDetector({
      settleDurationMs: 250,
      minCaptureIntervalMs: 300
    })

    // 1a) P1-2: Fruit-cutting / hand+knife crossing top border (rows 0..15 uniformly textured) -> 0 captures!
    const makeFruitCuttingStrip = (phase: number): { sub: Uint8Array; upper: Uint8Array } => {
      const sub = new Uint8Array(SUBTITLE_SAMPLE_WIDTH * SUBTITLE_SAMPLE_HEIGHT)
      const upper = new Uint8Array(SUBTITLE_SAMPLE_WIDTH * SUBTITLE_SAMPLE_HEIGHT)
      for (let y = 0; y < SUBTITLE_SAMPLE_HEIGHT; y++) {
        for (let x = 0; x < SUBTITLE_SAMPLE_WIDTH; x++) {
          // Knife/cutting board/hand enters from upper frame continuously through y=0..15
          const board = x > 10 + phase * 4 && x < 52 - phase * 2 ? 185 : 42
          const woodGrain = ((x * 7 + y * 3 + phase * 11) % 19) - 9
          sub[y * SUBTITLE_SAMPLE_WIDTH + x] = Math.max(0, Math.min(255, board + woodGrain))
          upper[y * SUBTITLE_SAMPLE_WIDTH + x] = Math.max(
            0,
            Math.min(255, board + ((x * 5 + y * 13 + phase * 17) % 23) - 11)
          )
        }
      }
      return { sub, upper }
    }
    for (let step = 0; step < 8; step++) {
      const { sub, upper } = makeFruitCuttingStrip(step % 3)
      expect(analyzeSubtitleStripGeometry(sub).isSubtitleLike).toBe(false)
      expect(
        det.evaluate(sub, step * 180, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT, upper)
      ).toBe("idle")
    }

    // 1b) P1-2: Valid subtitle line 1 -> captures cleanly; then global camera cut with large upperMad -> suppressed!
    const makeCleanSubLine = (seed: number, bgLevel = 22): Uint8Array => {
      const sub = new Uint8Array(SUBTITLE_SAMPLE_WIDTH * SUBTITLE_SAMPLE_HEIGHT).fill(bgLevel)
      for (let y = 5; y <= 10; y++) {
        for (let x = 10; x < 54; x++) {
          if (((x * 19 + y * 7 + seed * 53) % 5) < 2) {
            sub[y * SUBTITLE_SAMPLE_WIDTH + x] = 238
          }
        }
      }
      return sub
    }
    const calmUpper1 = new Uint8Array(SUBTITLE_SAMPLE_WIDTH * SUBTITLE_SAMPLE_HEIGHT).fill(40)
    const sub1 = makeCleanSubLine(1)
    expect(analyzeSubtitleStripGeometry(sub1).isSubtitleLike).toBe(true)
    expect(det.evaluate(sub1, 2000, 64, 16, calmUpper1)).toBe("pending")
    expect(det.evaluate(sub1, 2300, 64, 16, calmUpper1)).toBe("capture")

    // 2) P2-2: createComputePipelineAsync() reject & mid-init device.lost & createBindGroup() throw resource cleanup!
    let pipelineRejectDestroyed = 0
    const dPipeReject = new WebGpuSubtitleDetector({
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            lost: new Promise(() => {}),
            queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
            createShaderModule: () => ({}),
            createComputePipelineAsync: async () => {
              throw new Error("Pipeline creation failed")
            },
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBuffer: () => ({
              mapAsync: async () => {},
              getMappedRange: () => new ArrayBuffer(32),
              unmap() {},
              destroy() {}
            }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {},
                end() {}
              }),
              copyBufferToBuffer() {},
              finish: () => ({})
            }),
            destroy() {
              pipelineRejectDestroyed++
            }
          })
        })
      }
    })
    expect(await dPipeReject.init()).toBe(false)
    expect(pipelineRejectDestroyed).toBe(1)

    // Mid-init device.lost fires while createComputePipelineAsync is awaiting -> returns false and does not publish dead device!
    let resolveMidLost!: () => void
    let resolvePipe!: (v: { getBindGroupLayout: () => unknown }) => void
    const dLostMidInit = new WebGpuSubtitleDetector({
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            lost: new Promise<void>((r) => {
              resolveMidLost = r
            }),
            queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
            createShaderModule: () => ({}),
            createComputePipelineAsync: () =>
              new Promise((r) => {
                resolvePipe = r
              }),
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBuffer: () => ({
              mapAsync: async () => {},
              getMappedRange: () => new ArrayBuffer(32),
              unmap() {},
              destroy() {}
            }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {},
                end() {}
              }),
              copyBufferToBuffer() {},
              finish: () => ({})
            }),
            destroy() {}
          })
        })
      }
    })
    const lostInitP = dLostMidInit.init()
    await new Promise((r) => setTimeout(r, 5))
    resolveMidLost()
    await new Promise((r) => setTimeout(r, 5))
    resolvePipe({ getBindGroupLayout: () => ({}) })
    expect(await lostInitP).toBe(false)
    expect(dLostMidInit.isReady()).toBe(false)

    // createBindGroup throw -> destroys newly created GPUTexture immediately!
    let bindThrowTexDestroyed = 0
    const dBindThrow = new WebGpuSubtitleDetector({
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            lost: new Promise(() => {}),
            queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
            createShaderModule: () => ({}),
            createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
            createTexture: () => ({
              createView: () => ({}),
              destroy() {
                bindThrowTexDestroyed++
              }
            }),
            createBuffer: () => ({
              mapAsync: async () => {},
              getMappedRange: () => new ArrayBuffer(32),
              unmap() {},
              destroy() {}
            }),
            createBindGroup: () => {
              throw new Error("BindGroup layout mismatch")
            },
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {},
                end() {}
              }),
              copyBufferToBuffer() {},
              finish: () => ({})
            }),
            destroy() {}
          })
        })
      }
    })
    expect(await dBindThrow.evaluateFrame({ width: 640, height: 360 } as OffscreenCanvas, 100)).toBeNull()
    expect(bindThrowTexDestroyed).toBe(1)

    // 3) P2-2 & P2-3: AdaptiveSubtitleChangeDetector post-await destroy guard + device.lost CPU baseline seeding!
    let triggerAdaptiveLost!: () => void
    let gpuStatsValues: [number, number, number, number] = [18, 0, 0, 1.0]
    const adaptive = new AdaptiveSubtitleChangeDetector({
      settleDurationMs: 200,
      minCaptureIntervalMs: 250,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            lost: new Promise<void>((r) => {
              triggerAdaptiveLost = r
            }),
            queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
            createShaderModule: () => ({}),
            createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBuffer: ({ size }: { size: number }) => ({
              mapAsync: async () => {},
              getMappedRange: () => {
                const ab = new ArrayBuffer(Math.max(32, size))
                const dv = new DataView(ab)
                dv.setFloat32(0, gpuStatsValues[0], true)
                dv.setFloat32(4, gpuStatsValues[1], true)
                dv.setFloat32(8, gpuStatsValues[2], true)
                dv.setFloat32(12, gpuStatsValues[3], true)
                return ab
              },
              unmap() {},
              destroy() {}
            }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {},
                end() {}
              }),
              copyBufferToBuffer() {},
              finish: () => ({})
            }),
            destroy() {}
          })
        })
      }
    })

    // Stub cpuSampler.sampleBands so we can verify device.lost baseline handoff deterministically in Node
    let currentCpuSub = sub1
    const sub2 = makeCleanSubLine(7)
    ;(adaptive as unknown as {
      cpuSampler: { sampleBands: () => { subtitleLuma: Uint8Array; upperLuma: Uint8Array } }
    }).cpuSampler.sampleBands = () => ({
      subtitleLuma: currentCpuSub,
      upperLuma: calmUpper1
    })

    const fakeSrc = { width: 1280, height: 720 } as unknown as HTMLVideoElement
    expect(await adaptive.evaluateVideo(fakeSrc, 1000)).toBe("pending")
    expect(await adaptive.evaluateVideo(fakeSrc, 1250)).toBe("capture")
    expect(adaptive.getActiveBackend()).toBe("webgpu")

    // Fire device.lost while sub1 is STILL on screen -> CPU fallback seeds sub1 and returns "idle" (NO double capture!)
    triggerAdaptiveLost()
    await new Promise((r) => setTimeout(r, 10))
    expect(await adaptive.evaluateVideo(fakeSrc, 1600)).toBe("idle")
    expect(adaptive.getActiveBackend()).toBe("cpu")
    expect(await adaptive.evaluateVideo(fakeSrc, 1950)).toBe("idle") // still sub1 -> still idle!

    // Now subtitle changes to sub2 -> CPU captures sub2 cleanly!
    currentCpuSub = sub2
    expect(await adaptive.evaluateVideo(fakeSrc, 2200)).toBe("pending")
    expect(await adaptive.evaluateVideo(fakeSrc, 2450)).toBe("capture")

    // Post-await destroy() guard: if destroyed mid-evaluateFrame, cpuSampler is NEVER called!
    let cpuSampleCalledAfterDestroy = false
    let releaseSlowEval!: () => void
    const adaptiveDestroyRace = new AdaptiveSubtitleChangeDetector({
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            lost: new Promise(() => {}),
            queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
            createShaderModule: () => ({}),
            createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBuffer: () => ({
              mapAsync: () =>
                new Promise<void>((r) => {
                  releaseSlowEval = r
                }),
              getMappedRange: () => new ArrayBuffer(32),
              unmap() {},
              destroy() {}
            }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {},
                end() {}
              }),
              copyBufferToBuffer() {},
              finish: () => ({})
            }),
            destroy() {}
          })
        })
      }
    })
    ;(adaptiveDestroyRace as unknown as {
      cpuSampler: { sampleBands: () => null }
    }).cpuSampler.sampleBands = () => {
      cpuSampleCalledAfterDestroy = true
      return null
    }
    const evalRaceP = adaptiveDestroyRace.evaluateVideo(fakeSrc, 100)
    await new Promise((r) => setTimeout(r, 15))
    adaptiveDestroyRace.destroy()
    releaseSlowEval()
    expect(await evalRaceP).toBe("idle")
    expect(cpuSampleCalledAfterDestroy).toBe(false)
  })

  it("P1-4, P1-5, P2-4, P2-6, N-1 & N-2 (Real Chromium): same-instant fallback frame on Worker fail/timeout, mid-export cache eviction & clear abort, Bilibili CC switch state, 0px ClipBar/badge overlap & narrow viewport clamping", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
          import { captureVideoFrameSnapshot, __resetEncodeWorkerForTests } from "./src/core/frame-capturer.ts";
          import { DEFAULT_STITCH_CONFIG, renderStitchedBlob } from "./src/core/stitch-engine.ts";
          import { setLocaleOverride } from "./src/shared/i18n.ts";

          (window as any).__R2BrowserSuite = {
            BiliShotPlayerController,
            captureVideoFrameSnapshot,
            __resetEncodeWorkerForTests,
            DEFAULT_STITCH_CONFIG,
            renderStitchedBlob,
            setLocaleOverride
          };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome113",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      if ((req.url || "").startsWith("/bundle.js")) {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
        <h1 class="video-title">R2 Browser Verification</h1>
        <div id="bilibili-player" class="bpx-player-container" style="position:relative;min-width:668px;width:668px;height:420px;background:#000">
          <div class="bpx-player-video-wrap" style="width:100%;height:385px">
            <video id="v" muted playsinline style="width:100%;height:100%"></video>
          </div>
          <div class="bpx-player-subtitle-wrap" style="position:absolute;bottom:56px;left:0;right:0;text-align:center">
            <span class="bpx-player-subtitle-panel-text" id="cc" style="display:none;padding:4px 12px;color:#fff;font-size:18px"></span>
          </div>
          <div class="bpx-player-control-bottom" style="position:absolute;bottom:0;left:0;right:0;height:35px;display:flex;justify-content:flex-end">
            <div class="bpx-player-control-bottom-right" style="display:flex;height:35px">
              <div class="bpx-player-ctrl-subtitle">
                <div class="bpx-player-ctrl-subtitle-close-switch bpx-state-active" id="cc-close-sw"></div>
                <div class="bpx-player-ctrl-subtitle-language-item" id="cc-zh-item" data-lan="zh-CN"></div>
              </div>
              <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
            </div>
          </div>
        </div>
        <script src="/bundle.js"></script>
      </body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        ["--disable-gpu", "--window-size=900,700"],
        `http://127.0.0.1:${port}/video/BV1r2browser/`,
        async (evalInPage, sendCdp, sid) => {
          const part1 = await evalInPage<{
            errFallbackRedR: number
            errFallbackRedG: number
            hangTimeoutFallbackRedR: number
            hangTimeoutFallbackRedG: number
            evictMidExportPixelR: number
            evictMidExportAlpha: number
            downloadsAfterClearMidExport: number
            ccSwitchActiveStaysCc: boolean
            enrichedSubEnabled: boolean
            modalBlockedVisualDecision: string
            emptySubCopyEn: string
            modeBtnTitleEn: string
            clipBadgeOverlapArea: number
          }>(`(async () => {
            const {
              BiliShotPlayerController,
              captureVideoFrameSnapshot,
              __resetEncodeWorkerForTests,
              DEFAULT_STITCH_CONFIG,
              renderStitchedBlob,
              setLocaleOverride
            } = window.__R2BrowserSuite;

            let downloadsCount = 0;
            HTMLAnchorElement.prototype.click = function () {
              if (this.download) downloadsCount++;
            };

            const feed = document.createElement("canvas");
            feed.width = 320;
            feed.height = 180;
            const fctx = feed.getContext("2d");
            fctx.fillStyle = "rgb(235,20,20)";
            fctx.fillRect(0, 0, 320, 180);
            const v = document.getElementById("v");
            const stream = feed.captureStream(30);
            const track = stream.getVideoTracks()[0];
            v.srcObject = stream;
            await v.play();

            const probe = document.createElement("canvas");
            probe.width = 16;
            probe.height = 16;
            const pctx = probe.getContext("2d", { willReadFrequently: true });

            const paintSolid = async (r, g, b) => {
              const dl = performance.now() + 2000;
              while (performance.now() < dl) {
                fctx.fillStyle = "rgb(" + r + "," + g + "," + b + ")";
                fctx.fillRect(0, 0, 320, 180);
                if (track.requestFrame) track.requestFrame();
                await new Promise((res) => setTimeout(res, 20));
                if (v.readyState >= 2) {
                  pctx.drawImage(v, 0, 0, 16, 16);
                  const d = pctx.getImageData(8, 8, 1, 1).data;
                  if (Math.abs(d[0] - r) <= 25 && Math.abs(d[1] - g) <= 25) return;
                }
              }
            };

            const decodeCenterRgb = async (blob) => {
              const bmp = await createImageBitmap(blob);
              const c = document.createElement("canvas");
              c.width = bmp.width;
              c.height = bmp.height;
              const ctx = c.getContext("2d");
              ctx.drawImage(bmp, 0, 0);
              bmp.close();
              const d = ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data;
              return [d[0], d[1], d[2], d[3]];
            };

            // === 1) P1-4: retainBitmap=false + delayed Worker ERR AFTER <video> changes from RED to GREEN ===
            await paintSolid(235, 20, 20); // RED at click instant!
            const delayedErrWorker = \`
              self.onmessage = (e) => {
                if (e.data.type === "PING") { self.postMessage({ type: "PONG" }); return; }
                if (e.data.type === "ENCODE") {
                  if (e.data.bitmap && e.data.bitmap.close) e.data.bitmap.close();
                  setTimeout(() => {
                    self.postMessage({ type: "ERR", id: e.data.id, error: "Delayed encode error" });
                  }, 110);
                }
              };
            \`;
            __resetEncodeWorkerForTests(delayedErrWorker);
            const snapDelayedErr = captureVideoFrameSnapshot(v, "png", 92, { retainBitmap: false });
            // Immediately change <video> to bright GREEN while Worker is still running!
            await paintSolid(15, 230, 30);
            const [errFallbackRedR, errFallbackRedG] = await decodeCenterRgb(await snapDelayedErr.blobPromise);

            // Also test post-PONG Worker hang timeout (jobTimeoutMs = 80ms) while <video> changes from RED to GREEN!
            await paintSolid(235, 20, 20);
            const hangAfterPongWorker = \`
              self.onmessage = (e) => {
                if (e.data.type === "PING") { self.postMessage({ type: "PONG" }); return; }
                if (e.data.type === "ENCODE") {
                  if (e.data.bitmap && e.data.bitmap.close) e.data.bitmap.close();
                  // Hang forever after PONG!
                }
              };
            \`;
            __resetEncodeWorkerForTests(hangAfterPongWorker, 80);
            const snapHangTimeout = captureVideoFrameSnapshot(v, "png", 92, { retainBitmap: false });
            await paintSolid(15, 230, 30);
            const [hangTimeoutFallbackRedR, hangTimeoutFallbackRedG] = await decodeCenterRgb(
              await snapHangTimeout.blobPromise
            );
            __resetEncodeWorkerForTests(null);

            // === 2) P1-5: deleteFrame/evict mid-export decodes real frame.blob (NO 1x1 blank!), clearQueue mid-export aborts! ===
            await paintSolid(220, 40, 60);
            setLocaleOverride("en");
            const ctrl = new BiliShotPlayerController();
            await ctrl.init();
            window.__r2Ctrl = ctrl;
            const stitchCtrl = ctrl.stitchController;
            await stitchCtrl.addCurrentFrame({ silent: true });
            await stitchCtrl.addCurrentFrame({ silent: true });

            // Evict frame[1] from StitchBitmapCache right before export -> must still decode real RED pixels from frame.blob!
            const snapFrames = [...stitchCtrl.frames];
            stitchCtrl.bitmapCache.evict(snapFrames[1].id);
            const { blob: evictedExportBlob, layout: evictedLayout } = await renderStitchedBlob(
              snapFrames,
              { ...DEFAULT_STITCH_CONFIG, gapStyle: "none" },
              "png",
              92,
              { bitmapCache: stitchCtrl.bitmapCache, forExport: true }
            );
            const evBmp = await createImageBitmap(evictedExportBlob);
            const evC = document.createElement("canvas");
            evC.width = evBmp.width;
            evC.height = evBmp.height;
            const evCtx = evC.getContext("2d");
            evCtx.drawImage(evBmp, 0, 0);
            evBmp.close();
            const s1 = evictedLayout.slices[1];
            const evPx = evCtx.getImageData(
              Math.floor(s1.destW / 2),
              s1.destY + Math.floor(s1.destH / 2),
              1,
              1
            ).data;
            const evictMidExportPixelR = evPx[0];
            const evictMidExportAlpha = evPx[3];

            // Now start saveCurrentStitch("png") and immediately call clearQueue() mid-flight -> 0 downloads!
            downloadsCount = 0;
            const saveP = stitchCtrl.saveCurrentStitch("png");
            stitchCtrl.clearQueue({ allowUndo: false, silent: true });
            await saveP;
            const downloadsAfterClearMidExport = downloadsCount;

            // === 3) N-1 + P1-2 + P2-4: Copy strings, Bilibili CC switch state, commit-verified Visual->CC & modal guard ===
            await stitchCtrl.addCurrentFrame({ silent: true });
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const modeBtn = shadow.querySelector('[data-role="stitch-capture-mode-btn"]');
            const modeBtnTitleEn = modeBtn.title;
            modeBtn.click();
            const emptySubCopyEn =
              shadow.querySelector('[data-role="recent-cc-empty"] small')?.textContent || "";

            // Activate Bilibili CC language switch (close-switch inactive, zh-CN active) even with empty text node!
            const closeSw = document.getElementById("cc-close-sw");
            const zhItem = document.getElementById("cc-zh-item");
            const ccEl = document.getElementById("cc");
            closeSw.classList.remove("bpx-state-active");
            zhItem.classList.add("bpx-state-active");
            stitchCtrl.toggleAutoCapture();
            // Even when ccEl text is empty between sentences, autoCcPriorityActive MUST stay true because zh-CN switch is active!
            stitchCtrl.pollAutoCcTick(performance.now());
            const ccSwitchActiveStaysCc = stitchCtrl.autoCcPriorityActive === true;
            stitchCtrl.stopAutoCapture();

            // Close CC switch -> arm visual auto-capture -> simulate committed visual frame -> turn on CC -> sets subtitleEnabled = true!
            closeSw.classList.add("bpx-state-active");
            zhItem.classList.remove("bpx-state-active");
            stitchCtrl.toggleAutoCapture();
            await stitchCtrl.addCurrentFrame({
              silent: true,
              expectedAutoGen: stitchCtrl.autoCaptureGeneration,
              visualAutoCapture: true
            });
            closeSw.classList.remove("bpx-state-active");
            zhItem.classList.add("bpx-state-active");
            ccEl.style.display = "inline-block";
            ccEl.textContent = "Enriched CC Subtitle";
            stitchCtrl.pollAutoCcTick(performance.now());
            const latestFrame = stitchCtrl.frames[stitchCtrl.frames.length - 1];
            const enrichedSubEnabled =
              latestFrame.subtitleText === "Enriched CC Subtitle" &&
              latestFrame.subtitleEnabled === true;

            // Modal open guard: openClearConfirmModal blocks evaluateHardSubtitleFrame -> returns "idle"
            stitchCtrl.openClearConfirmModal({});
            const modalBlockedVisualDecision = await stitchCtrl.evaluateHardSubtitleFrame(performance.now());
            stitchCtrl.closeConfirmModal(false);

            // === 4) P2-6: Open ClipBar while bottom CC forces ClipBar to dockEdge="top" + Stitch auto badge visible -> 0px overlap! ===
            if (!stitchCtrl.isAutoCaptureArmed()) stitchCtrl.toggleAutoCapture();
            ctrl.clipController.getComplianceStatus = () => ({ allowed: true });
            ctrl.clipController.verifyCurrentMediaNow = async () => null;
            ctrl.clipController.refreshQuickSavePermissionHint = async () => {};
            ctrl.clipController.show();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const barRect = shadow.querySelector(".bs-clip-bar").getBoundingClientRect();
            const badgeRect = shadow.querySelector('[data-role="stitch-compact-badge"]').getBoundingClientRect();
            const ix = Math.max(0, Math.min(barRect.right, badgeRect.right) - Math.max(barRect.left, badgeRect.left));
            const iy = Math.max(0, Math.min(barRect.bottom, badgeRect.bottom) - Math.max(barRect.top, badgeRect.top));
            const clipBadgeOverlapArea = ix * iy;
            ctrl.clipController.close();

            return {
              errFallbackRedR,
              errFallbackRedG,
              hangTimeoutFallbackRedR,
              hangTimeoutFallbackRedG,
              evictMidExportPixelR,
              evictMidExportAlpha,
              downloadsAfterClearMidExport,
              ccSwitchActiveStaysCc,
              enrichedSubEnabled,
              modalBlockedVisualDecision,
              emptySubCopyEn,
              modeBtnTitleEn,
              clipBadgeOverlapArea
            };
          })()`)

          // === 5) N-2, R1-N-3, R2-P2-7 & R3-P2-3: Scrollbar-aware clientWidth, first-run onboarding tip, top+bottom dock & zero-scroll elementFromPoint hit-testing across 960/520/390/295px in EN & ZH! ===
          const narrowRightChecks: Array<{
            locale: "en" | "zh"
            vw: number
            clientWidth: number
            capsuleExists: boolean
            capsuleWidth: number
            capsuleLeft: number
            capsuleRight: number
            capsuleClippedButtons: string[]
            badgeExists: boolean
            badgeWidth: number
            badgeLeft: number
            badgeRight: number
            onboardTipClosedWidth: number
            onboardTipClosedHeight: number
            onboardTipClosedRight: number
            onboardTipHiddenWhenClipOpen: boolean
            dockChecks: Array<{
              dock: "bottom" | "top"
              actualDockEdge: string
              clipBarExists: boolean
              clipBarWidth: number
              clipBarLeft: number
              clipBarRight: number
              clipBarClippedButtons: string[]
              segHorizontalOverflow: number
              bodyHorizontalOverflow: number
              dockBtnHit: boolean
              closeBtnHit: boolean
              saveBtnHit: boolean
            }>
          }> = []
          for (const locale of ["en", "zh"] as const) {
            await evalInPage<void>(`(() => {
              document.body.style.minHeight = "220vh";
              document.documentElement.style.overflowY = "scroll";
              window.__R2BrowserSuite.setLocaleOverride(${JSON.stringify(locale)});
            })()`)
            for (const vw of [960, 520, 390, 295]) {
              await sendCdp(
                "Emulation.setDeviceMetricsOverride",
                { width: vw, height: 640, deviceScaleFactor: 1, mobile: false },
                sid
              )
              const rCheck = await evalInPage<{
                clientWidth: number
                capsuleExists: boolean
                capsuleWidth: number
                capsuleLeft: number
                capsuleRight: number
                capsuleClippedButtons: string[]
                badgeExists: boolean
                badgeWidth: number
                badgeLeft: number
                badgeRight: number
                onboardTipClosedWidth: number
                onboardTipClosedHeight: number
                onboardTipClosedRight: number
                onboardTipHiddenWhenClipOpen: boolean
                dockChecks: Array<{
                  dock: "bottom" | "top"
                  actualDockEdge: string
                  clipBarExists: boolean
                  clipBarWidth: number
                  clipBarLeft: number
                  clipBarRight: number
                  clipBarClippedButtons: string[]
                  segHorizontalOverflow: number
                  bodyHorizontalOverflow: number
                  dockBtnHit: boolean
                  closeBtnHit: boolean
                  saveBtnHit: boolean
                }>
              }>(`(async () => {
                const { BiliShotPlayerController } = window.__R2BrowserSuite;
                const ctrl = window.__r2Ctrl;
                ctrl.refreshAllUiLocale();
                window.dispatchEvent(new Event("resize"));
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
                const clientWidth = Math.min(
                  window.innerWidth,
                  document.documentElement.clientWidth || window.innerWidth
                );

                // Ensure ClipBar is closed first & mount/reposition first-run onboarding tip across 960->520->390->295px!
                ctrl.clipController.close();
                ctrl.settings.onboardingTipSeen = false;
                const splitAnchor = document.querySelector(".bpx-player-ctrl-bilishot-split");
                if (splitAnchor) {
                  ctrl.maybeShowOnboardingTip(splitAnchor);
                }
                ctrl.positionOnboardingTip();
                await new Promise((r) => requestAnimationFrame(() => r()));
                const tipEl = shadow.querySelector(".bs-onboard-tip");
                const tipRect = tipEl && !tipEl.hidden ? tipEl.getBoundingClientRect() : null;
                const onboardTipClosedWidth = tipRect ? tipRect.width : 0;
                const onboardTipClosedHeight = tipRect ? tipRect.height : 0;
                const onboardTipClosedRight = tipRect ? tipRect.right : 0;

                // Ensure expanded capsule is active first
                const preExpand = shadow.querySelector('[data-role="compact-expand-btn"]');
                if (preExpand) {
                  preExpand.click();
                  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                }

                const cap = shadow.querySelector('[data-role="stitch-capsule-wrap"]');
                const shell = shadow.querySelector('[data-role="stitch-capsule-shell"]');
                const capRect = cap ? cap.getBoundingClientRect() : null;
                const capCs = cap ? getComputedStyle(cap) : null;
                const capsuleExists = Boolean(
                  cap && capCs && capCs.display !== "none" && capCs.visibility !== "hidden"
                );
                const capsuleClippedButtons = [];
                if (shell) {
                  for (const el of Array.from(shell.querySelectorAll("button, .bs-capsule-title"))) {
                    const cs = getComputedStyle(el);
                    if (cs.display === "none" || cs.visibility === "hidden") continue;
                    const r = el.getBoundingClientRect();
                    if (r.width <= 0 || r.height <= 0) {
                      capsuleClippedButtons.push((el.getAttribute("data-role") || el.className) + ":zero-size");
                    } else if (el.scrollWidth > el.clientWidth + 1) {
                      capsuleClippedButtons.push(
                        (el.getAttribute("data-role") || el.className) +
                          ":" +
                          el.scrollWidth +
                          ">" +
                          el.clientWidth
                      );
                    }
                  }
                }

                // Check collapsed badge
                const collapseBtn = shadow.querySelector('[data-role="stitch-collapse-btn"]');
                if (collapseBtn) collapseBtn.click();
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const badge = shadow.querySelector('[data-role="stitch-compact-badge"]');
                const badgeCs = badge ? getComputedStyle(badge) : null;
                const badgeRect = badge ? badge.getBoundingClientRect() : null;
                const badgeExists = Boolean(
                  badge && badgeCs && badgeCs.display !== "none" && badgeCs.visibility !== "hidden"
                );

                // Open ClipBar at this viewport width and inspect BOTH bottom and top dock modes at scrollTop = 0!
                const ccEl = document.getElementById("cc");
                ccEl.style.display = "none";
                ccEl.textContent = "";
                ctrl.clipController.dockPreference = "bottom";
                ctrl.clipController.show();
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const onboardTipHiddenWhenClipOpen = Boolean(!tipEl || tipEl.hidden);

                const hitTestBtn = (btn) => {
                  if (!btn || btn.hidden) return false;
                  const r = btn.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0) return false;
                  if (r.left < -0.5 || r.right > clientWidth + 0.5) return false;
                  if (r.top < -0.5 || r.bottom > window.innerHeight + 0.5) return false;
                  const cx = r.left + r.width / 2;
                  const cy = r.top + r.height / 2;
                  const hit = shadow.elementFromPoint(cx, cy);
                  return Boolean(hit && (hit === btn || btn.contains(hit)));
                };

                const dockChecks = [];
                for (const dock of ["bottom", "top"]) {
                  if (dock === "top") {
                    const dBtn = shadow.querySelector('[data-role="clip-dock-toggle-btn"]');
                    if (dBtn) dBtn.click();
                    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                  }
                  const bar = shadow.querySelector(".bs-clip-bar");
                  const scrollBody = bar ? bar.querySelector('[data-role="clip-scroll-body"]') : null;
                  if (scrollBody) scrollBody.scrollTop = 0;
                  await new Promise((r) => requestAnimationFrame(() => r()));
                  const barCs = bar ? getComputedStyle(bar) : null;
                  const barRect = bar ? bar.getBoundingClientRect() : null;
                  const clipBarExists = Boolean(
                    bar && barCs && barCs.display !== "none" && barCs.visibility !== "hidden"
                  );
                  const clipBarClippedButtons = [];
                  if (bar) {
                    for (const btn of Array.from(bar.querySelectorAll("button"))) {
                      if (btn.hidden) continue;
                      const cs = getComputedStyle(btn);
                      if (cs.display === "none" || cs.visibility === "hidden") continue;
                      const br = btn.getBoundingClientRect();
                      if (br.width <= 0 || br.height <= 0) {
                        clipBarClippedButtons.push((btn.dataset.role || btn.textContent || "btn") + ":zero-size");
                      } else if (btn.scrollWidth > btn.clientWidth + 1) {
                        clipBarClippedButtons.push(
                          (btn.dataset.role || btn.textContent || "btn") +
                            ":" +
                            btn.scrollWidth +
                            ">" +
                            btn.clientWidth
                        );
                      }
                    }
                  }
                  const segWell = bar ? bar.querySelector(".bs-seg-well") : null;
                  const segHorizontalOverflow = segWell
                    ? Math.max(0, segWell.scrollWidth - segWell.clientWidth)
                    : 0;
                  const bodyHorizontalOverflow = scrollBody
                    ? Math.max(0, scrollBody.scrollWidth - scrollBody.clientWidth)
                    : 0;
                  const dockBtnHit = hitTestBtn(bar?.querySelector('[data-role="clip-dock-toggle-btn"]'));
                  const closeBtnHit = hitTestBtn(bar?.querySelector('[data-role="clip-close-btn"]'));
                  const saveBtnHit = hitTestBtn(bar?.querySelector('[data-role="clip-export-btn"]'));
                  dockChecks.push({
                    dock,
                    actualDockEdge: bar?.dataset?.dockEdge || "",
                    clipBarExists,
                    clipBarWidth: barRect ? barRect.width : 0,
                    clipBarLeft: barRect ? barRect.left : -1,
                    clipBarRight: barRect ? barRect.right : -1,
                    clipBarClippedButtons,
                    segHorizontalOverflow,
                    bodyHorizontalOverflow,
                    dockBtnHit,
                    closeBtnHit,
                    saveBtnHit
                  });
                }

                ctrl.clipController.dockPreference = "bottom";
                ctrl.clipController.close();
                const expandBtn = shadow.querySelector('[data-role="compact-expand-btn"]');
                if (expandBtn) expandBtn.click();
                await new Promise((r) => requestAnimationFrame(() => r()));
                void BiliShotPlayerController;
                return {
                  clientWidth,
                  capsuleExists,
                  capsuleWidth: capRect ? capRect.width : 0,
                  capsuleLeft: capRect ? capRect.left : -1,
                  capsuleRight: capRect ? capRect.right : -1,
                  capsuleClippedButtons,
                  badgeExists,
                  badgeWidth: badgeRect ? badgeRect.width : 0,
                  badgeLeft: badgeRect ? badgeRect.left : -1,
                  badgeRight: badgeRect ? badgeRect.right : -1,
                  onboardTipClosedWidth,
                  onboardTipClosedHeight,
                  onboardTipClosedRight,
                  onboardTipHiddenWhenClipOpen,
                  dockChecks
                };
              })()`)
              narrowRightChecks.push({ locale, vw, ...rCheck })
            }
          }

          return { part1, narrowRightChecks }
        }
      )

      expect(out.part1.errFallbackRedR).toBeGreaterThan(180)
      expect(out.part1.errFallbackRedG).toBeLessThan(80)
      expect(out.part1.hangTimeoutFallbackRedR).toBeGreaterThan(180)
      expect(out.part1.hangTimeoutFallbackRedG).toBeLessThan(80)
      expect(out.part1.evictMidExportPixelR).toBeGreaterThan(170)
      expect(out.part1.evictMidExportAlpha).toBe(255)
      expect(out.part1.downloadsAfterClearMidExport).toBe(0)
      expect(out.part1.ccSwitchActiveStaysCc).toBe(true)
      expect(out.part1.enrichedSubEnabled).toBe(true)
      expect(out.part1.modalBlockedVisualDecision).toBe("idle")
      expect(out.part1.emptySubCopyEn).toBe("Text already in the video stays in your screenshots.")
      expect(out.part1.modeBtnTitleEn).toContain("on-screen subtitles")
      expect(out.part1.clipBadgeOverlapArea).toBe(0)

      for (const c of out.narrowRightChecks) {
        expect(c.capsuleExists).toBe(true)
        expect(c.capsuleWidth).toBeGreaterThan(150)
        expect(c.capsuleLeft).toBeGreaterThanOrEqual(0)
        expect(c.capsuleRight).toBeLessThanOrEqual(c.clientWidth + 0.5)
        expect(c.capsuleClippedButtons).toEqual([])

        expect(c.badgeExists).toBe(true)
        expect(c.badgeWidth).toBeGreaterThan(100)
        expect(c.badgeLeft).toBeGreaterThanOrEqual(0)
        expect(c.badgeRight).toBeLessThanOrEqual(c.clientWidth + 0.5)

        // R3-P2-3: First-run onboarding tip never wraps into a 1-char vertical tower & hides when ClipBar opens
        expect(c.onboardTipClosedWidth).toBeGreaterThanOrEqual(180)
        expect(c.onboardTipClosedHeight).toBeLessThanOrEqual(120)
        expect(c.onboardTipClosedRight).toBeLessThanOrEqual(c.clientWidth + 0.5)
        expect(c.onboardTipHiddenWhenClipOpen).toBe(true)

        for (const dc of c.dockChecks) {
          expect(dc.actualDockEdge).toBe(dc.dock)
          expect(dc.clipBarExists).toBe(true)
          expect(dc.clipBarWidth).toBeGreaterThan(165)
          expect(dc.clipBarLeft).toBeGreaterThanOrEqual(0)
          expect(dc.clipBarRight).toBeLessThanOrEqual(c.clientWidth + 0.5)
          expect(dc.clipBarClippedButtons).toEqual([])
          expect(dc.segHorizontalOverflow).toBeLessThanOrEqual(1)
          expect(dc.bodyHorizontalOverflow).toBeLessThanOrEqual(1)
          expect(dc.dockBtnHit).toBe(true)
          expect(dc.closeBtnHit).toBe(true)
          expect(dc.saveBtnHit).toBe(true)
        }
      }
    } finally {
      server.close()
    }
  }, 45_000)

  it("P1-6 (REAL MV3 Extension Quick Save Integration): recovers from hung DNR updateSessionRules after optional-permission grant, exports valid MP4 passing ffprobe + ffmpeg -xerror, and records 5-stage sanitized diagnostics", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    execFileSync("node", [resolve(ROOT, "scripts/build.mjs")], { cwd: ROOT, stdio: "pipe" })
    const extDir = resolve(ROOT, "build/chrome-mv3-prod")
    const builtManifest = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8")) as {
      permissions: string[]
      optional_permissions: string[]
    }
    expect(builtManifest.permissions).toEqual(["storage"])
    expect(builtManifest.optional_permissions).toEqual(["declarativeNetRequestWithHostAccess"])

    // Generate real FFmpeg H.264 + AAC fMP4 DASH streams (4s)
    const mediaDir = mkdtempSync(join(tmpdir(), "bs-mv3-clip-media-"))
    const vidPath = join(mediaDir, "vid.m4s")
    const audPath = join(mediaDir, "aud.m4s")
    const outMp4Path = join(mediaDir, "exported.mp4")

    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=duration=4:size=640x360:rate=25",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-g",
        "25",
        "-keyint_min",
        "25",
        "-sc_threshold",
        "0",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof+global_sidx",
        "-f",
        "mp4",
        vidPath
      ],
      { stdio: "ignore" }
    )
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=4",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof+global_sidx",
        "-frag_duration",
        "1000000",
        "-f",
        "mp4",
        audPath
      ],
      { stdio: "ignore" }
    )

    const vidBuf = readFileSync(vidPath)
    const audBuf = readFileSync(audPath)
    const vBoxes = parseBoxes(vidBuf)
    const vMoov = vBoxes.find((b) => b.type === "moov")!
    const vSidx = vBoxes.find((b) => b.type === "sidx")!
    const aBoxes = parseBoxes(audBuf)
    const aMoov = aBoxes.find((b) => b.type === "moov")!
    const aSidx = aBoxes.find((b) => b.type === "sidx")!

    const SECRET_TOKEN = "signed_secret_token_never_log_998877"
    const videoUrl = `https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/mv3-v.m4s?e=1&token=${SECRET_TOKEN}`
    const audioRedirectUrl = `https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/mv3-a.m4s?e=1&token=${SECRET_TOKEN}`
    const audioHealthyUrl = `https://upos-sz-mirrorhwb.bilivideo.com/upgcxcode/mv3-a.m4s?e=1&token=${SECRET_TOKEN}`

    const userData = mkdtempSync(join(tmpdir(), "bs-mv3-quicksave-"))
    const proc = spawn(
      chromePath,
      [
        "--headless=new",
        "--window-size=1280,900",
        "--no-sandbox",
        "--disable-gpu",
        "--no-first-run",
        "--enable-unsafe-extension-debugging",
        `--user-data-dir=${userData}`,
        "--remote-debugging-pipe",
        "about:blank"
      ],
      { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] }
    )

    try {
      const pipeWrite = proc.stdio[3] as NodeJS.WritableStream
      const pipeRead = proc.stdio[4] as NodeJS.ReadableStream
      let nextId = 1
      let rawBuf = ""
      const pending = new Map<
        number,
        { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
      >()
      const isolatedContexts: Array<{ id: number; name?: string }> = []

      const send = (
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string
      ): Promise<Record<string, unknown>> =>
        new Promise((resolveP, reject) => {
          const id = nextId++
          const timer = setTimeout(() => {
            pending.delete(id)
            reject(new Error(`CDP timeout: ${method}`))
          }, 25_000)
          pending.set(id, {
            resolve: (v) => {
              clearTimeout(timer)
              resolveP(v)
            },
            reject: (e) => {
              clearTimeout(timer)
              reject(e)
            }
          })
          pipeWrite.write(
            `${JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })}\0`
          )
        })

      const handleFetchPaused = (
        params: {
          requestId: string
          request: { url: string; method: string; headers: Record<string, string> }
        },
        sessionId?: string
      ) => {
        const reqUrl = params.request.url
        if (params.request.method === "OPTIONS") {
          void send(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 204,
              responseHeaders: [
                { name: "Access-Control-Allow-Origin", value: "https://www.bilibili.com" },
                { name: "Access-Control-Allow-Methods", value: "GET, HEAD, OPTIONS" },
                { name: "Access-Control-Allow-Headers", value: "Range, range, Content-Type" },
                { name: "Access-Control-Expose-Headers", value: "Content-Range, Content-Length" }
              ]
            },
            sessionId
          )
          return
        }
        if (reqUrl.startsWith("https://www.bilibili.com/video/BV1mv3test")) {
          const html = `<!doctype html><html><head><meta charset="utf-8"><title>MV3 QuickSave Test</title></head><body>
            <h1 class="video-title">MV3 QuickSave Test</h1>
            <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:860px;height:520px">
              <div class="bpx-player-video-wrap"><video id="v" muted playsinline style="width:860px;height:480px"></video></div>
              <div class="bpx-player-control-bottom-right" style="display:flex;height:35px">
                <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
              </div>
            </div>
          </body></html>`
          void send(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
              body: Buffer.from(html, "utf8").toString("base64")
            },
            sessionId
          )
          return
        }
        if (reqUrl.startsWith("https://api.bilibili.com/x/web-interface/view")) {
          const viewBody = JSON.stringify({
            code: 0,
            data: {
              bvid: "BV1mv3test",
              cid: 8801,
              duration: 4,
              rights: { pay: 0, ugc_pay: 0 }
            }
          })
          void send(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: [{ name: "Content-Type", value: "application/json" }],
              body: Buffer.from(viewBody, "utf8").toString("base64")
            },
            sessionId
          )
          return
        }
        if (reqUrl.startsWith("https://api.bilibili.com/x/player/playurl")) {
          const playBody = JSON.stringify({
            code: 0,
            data: {
              timelength: 4000,
              is_preview: 0,
              dash: {
                duration: 4,
                video: [
                  {
                    id: 64,
                    baseUrl: videoUrl,
                    codecs: "avc1.64001e",
                    mimeType: "video/mp4",
                    width: 640,
                    height: 360,
                    bandwidth: 800_000,
                    SegmentBase: {
                      Initialization: `0-${vMoov.end - 1}`,
                      indexRange: `${vSidx.offset}-${vSidx.end - 1}`
                    }
                  }
                ],
                audio: [
                  {
                    id: 30280,
                    baseUrl: audioRedirectUrl,
                    backupUrl: [audioHealthyUrl],
                    codecs: "mp4a.40.2",
                    mimeType: "audio/mp4",
                    bandwidth: 96_000,
                    SegmentBase: {
                      Initialization: `0-${aMoov.end - 1}`,
                      indexRange: `${aSidx.offset}-${aSidx.end - 1}`
                    }
                  }
                ]
              }
            }
          })
          void send(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: [{ name: "Content-Type", value: "application/json" }],
              body: Buffer.from(playBody, "utf8").toString("base64")
            },
            sessionId
          )
          return
        }
        if (reqUrl.startsWith("https://upos-sz-mirrorhw.bilivideo.com/")) {
          // Simulate PCDN 302 redirect -> triggers OPAQUE_REDIRECT & mirror failover to mirrorhwb!
          void send(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 302,
              responseHeaders: [
                { name: "Location", value: "https://thirdparty-pcdn.example.com/a.m4s" },
                { name: "Access-Control-Allow-Origin", value: "https://www.bilibili.com" }
              ]
            },
            sessionId
          )
          return
        }
        if (
          reqUrl.startsWith("https://upos-sz-mirrorcos.bilivideo.com/") ||
          reqUrl.startsWith("https://upos-sz-mirrorhwb.bilivideo.com/")
        ) {
          const srcBuf = reqUrl.includes("mv3-v.m4s") ? vidBuf : audBuf
          const rangeHdr =
            params.request.headers.Range || params.request.headers.range || "bytes=0-255"
          const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr.trim())
          const s = m ? Number(m[1]) : 0
          const e = m ? Math.min(Number(m[2]), srcBuf.byteLength - 1) : 255
          const slice = srcBuf.subarray(s, e + 1)
          void send(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 206,
              responseHeaders: [
                { name: "Content-Type", value: "video/iso.segment" },
                { name: "Accept-Ranges", value: "bytes" },
                { name: "Content-Range", value: `bytes ${s}-${e}/${srcBuf.byteLength}` },
                { name: "Content-Length", value: String(slice.byteLength) },
                { name: "Access-Control-Allow-Origin", value: "https://www.bilibili.com" },
                { name: "Access-Control-Expose-Headers", value: "Content-Range, Content-Length" }
              ],
              body: slice.toString("base64")
            },
            sessionId
          )
          return
        }
        void send("Fetch.continueRequest", { requestId: params.requestId }, sessionId)
      }

      pipeRead.on("data", (chunk: Buffer) => {
        rawBuf += chunk.toString("utf8")
        while (true) {
          const idx = rawBuf.indexOf("\0")
          if (idx === -1) break
          const line = rawBuf.slice(0, idx)
          rawBuf = rawBuf.slice(idx + 1)
          if (!line) continue
          const msg = JSON.parse(line) as {
            id?: number
            method?: string
            params?: Record<string, unknown>
            sessionId?: string
            result?: Record<string, unknown>
            error?: { message: string }
          }
          if (msg.method === "Fetch.requestPaused" && msg.params) {
            handleFetchPaused(
              msg.params as unknown as {
                requestId: string
                request: { url: string; method: string; headers: Record<string, string> }
              },
              msg.sessionId
            )
          } else if (msg.method === "Runtime.executionContextCreated") {
            const ctx = (msg.params as { context?: { id: number; name?: string; auxData?: { type?: string } } })
              ?.context
            if (ctx?.auxData?.type === "isolated") {
              isolatedContexts.push(ctx)
            }
          }
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!
            pending.delete(msg.id)
            if (msg.error) p.reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error)})`))
            else p.resolve(msg.result ?? {})
          }
        }
      })

      const loadRes = await send("Extensions.loadUnpacked", { path: extDir })
      const extId = String(loadRes.id)
      expect(extId.length).toBeGreaterThan(10)

      // Wait for Service Worker target AND for background.js V8 isolate + chrome bindings to finish booting
      let swTargetId = ""
      let swSid = ""
      for (let i = 0; i < 60; i++) {
        if (!swTargetId) {
          const { targetInfos } = (await send("Target.getTargets")) as {
            targetInfos: Array<{ targetId: string; type: string; url: string }>
          }
          const sw = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extId))
          if (sw) {
            swTargetId = sw.targetId
            const att = (await send("Target.attachToTarget", {
              targetId: swTargetId,
              flatten: true
            })) as { sessionId: string }
            swSid = att.sessionId
          }
        }
        if (swSid) {
          const readyCheck = await send(
            "Runtime.evaluate",
            {
              returnByValue: true,
              expression: `typeof chrome === "object" && typeof globalThis.__bilishotGetClipStageDiagnostics === "function"`
            },
            swSid
          )
          if (!readyCheck.exceptionDetails && (readyCheck.result as { value?: boolean } | undefined)?.value === true) {
            break
          }
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(swTargetId).not.toBe("")
      expect(swSid).not.toBe("")

      const viewPayloadJson = JSON.stringify({
        code: 0,
        data: {
          bvid: "BV1mv3test",
          cid: 8801,
          duration: 4,
          rights: { pay: 0, ugc_pay: 0 }
        }
      })
      const playPayloadJson = JSON.stringify({
        code: 0,
        data: {
          timelength: 4000,
          is_preview: 0,
          dash: {
            duration: 4,
            video: [
              {
                id: 64,
                baseUrl: videoUrl,
                codecs: "avc1.64001e",
                mimeType: "video/mp4",
                width: 640,
                height: 360,
                bandwidth: 800_000,
                SegmentBase: {
                  Initialization: `0-${vMoov.end - 1}`,
                  indexRange: `${vSidx.offset}-${vSidx.end - 1}`
                }
              }
            ],
            audio: [
              {
                id: 30280,
                baseUrl: audioRedirectUrl,
                backupUrl: [audioHealthyUrl],
                codecs: "mp4a.40.2",
                mimeType: "audio/mp4",
                bandwidth: 96_000,
                SegmentBase: {
                  Initialization: `0-${aMoov.end - 1}`,
                  indexRange: `${aSidx.offset}-${aSidx.end - 1}`
                }
              }
            ]
          }
        }
      })

      // Simulate runtime-granted optional permissions + Chrome 158's exact infinite-hang updateSessionRules bug,
      // and serve deterministic offline Bilibili public-API responses inside the Service Worker!
      const swSetupOut = await send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            Object.defineProperty(chrome.permissions, "contains", {
              configurable: true,
              writable: true,
              value: async () => true
            });
            Object.defineProperty(chrome, "declarativeNetRequest", {
              configurable: true,
              writable: true,
              value: {
                RuleActionType: { MODIFY_HEADERS: "modifyHeaders" },
                HeaderOperation: { SET: "set" },
                ResourceType: { XMLHTTPREQUEST: "xmlhttprequest", OTHER: "other" },
                updateSessionRules: () => new Promise(() => {}) // HANGS FOREVER like Chrome 158!
              }
            });
            const origFetch = globalThis.fetch.bind(globalThis);
            globalThis.fetch = async (input, init) => {
              const u = typeof input === "string" ? input : input.url;
              if (u.startsWith("https://api.bilibili.com/x/web-interface/view")) {
                return new Response(${JSON.stringify(viewPayloadJson)}, {
                  status: 200,
                  headers: { "Content-Type": "application/json" }
                });
              }
              if (u.startsWith("https://api.bilibili.com/x/player/playurl")) {
                return new Response(${JSON.stringify(playPayloadJson)}, {
                  status: 200,
                  headers: { "Content-Type": "application/json" }
                });
              }
              return origFetch(input, init);
            };
          })()`
        },
        swSid
      )
      if (swSetupOut.exceptionDetails) {
        throw new Error(`SW setup failed: ${JSON.stringify(swSetupOut.exceptionDetails)}`)
      }

      // Open real https://www.bilibili.com/video/BV1mv3test/ tab where content.js injects automatically!
      const { targetId: pageTargetId } = (await send("Target.createTarget", {
        url: "about:blank"
      })) as { targetId: string }
      const { sessionId: pageSid } = (await send("Target.attachToTarget", {
        targetId: pageTargetId,
        flatten: true
      })) as { sessionId: string }
      await send("Runtime.enable", {}, pageSid)
      await send("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] }, pageSid)

      isolatedContexts.length = 0
      await send(
        "Page.navigate",
        { url: "https://www.bilibili.com/video/BV1mv3test/" },
        pageSid
      )
      for (let i = 0; i < 40 && isolatedContexts.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(isolatedContexts.length).toBeGreaterThan(0)
      const isoCtxId = isolatedContexts[0].id

      const evalIso = async <R>(expression: string): Promise<R> => {
        const out = await send(
          "Runtime.evaluate",
          {
            contextId: isoCtxId,
            awaitPromise: true,
            returnByValue: true,
            expression
          },
          pageSid
        )
        if (out.exceptionDetails) {
          throw new Error(`ISO eval failed: ${JSON.stringify(out.exceptionDetails)}`)
        }
        return (out.result as { value: R }).value
      }

      const trustedClick = async (pt: { x: number; y: number }) => {
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y }, pageSid)
        await send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 },
          pageSid
        )
        await send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 },
          pageSid
        )
      }

      const tQuickStart = Date.now()
      await evalIso<boolean>(`(async () => {
        const t0 = Date.now();
        while ((!document.getElementById("v") || !document.querySelector(".bpx-player-ctrl-bilishot-more")) && Date.now() - t0 < 4000) {
          await new Promise((r) => setTimeout(r, 40));
        }
        const v = document.getElementById("v");
        const feed = document.createElement("canvas");
        feed.width = 640;
        feed.height = 360;
        const fctx = feed.getContext("2d");
        fctx.fillStyle = "#123456";
        fctx.fillRect(0, 0, 640, 360);
        v.srcObject = feed.captureStream(30);
        v.muted = true;
        await v.play().catch(() => {});
        Object.defineProperty(v, "duration", { configurable: true, get: () => 4 });
        Object.defineProperty(v, "currentTime", { configurable: true, get: () => 4 });

        window.__mv3CapturedBlobUrl = "";
        const origClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download && this.download.endsWith(".mp4")) {
            window.__mv3CapturedBlobUrl = this.href;
            return;
          }
          return origClick.call(this);
        };
        return true;
      })()`)

      // 1) Open ClipBar via trusted Alt+X shortcut -> triggers BILISHOT_VERIFY_PUBLIC_MEDIA in real SW!
      await send(
        "Input.dispatchKeyEvent",
        {
          type: "rawKeyDown",
          modifiers: 1,
          code: "KeyX",
          key: "x",
          windowsVirtualKeyCode: 88,
          nativeVirtualKeyCode: 88
        },
        pageSid
      )
      await send(
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          modifiers: 1,
          code: "KeyX",
          key: "x",
          windowsVirtualKeyCode: 88,
          nativeVirtualKeyCode: 88
        },
        pageSid
      )

      const exportBtnCenter = await evalIso<{ x: number; y: number }>(`(async () => {
        const t0 = Date.now();
        while (Date.now() - t0 < 5000) {
          const shadow = document.getElementById("bilishot-overlay-host")?.shadowRoot;
          const btn = shadow?.querySelector(".bs-clip-bar .bs-btn.primary");
          if (btn && !btn.disabled && shadow?.querySelector(".bs-clip-stream")?.textContent?.trim()) {
            btn.scrollIntoView({ block: "center", inline: "center" });
            const r = btn.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          }
          await new Promise((r) => setTimeout(r, 40));
        }
        const shadow = document.getElementById("bilishot-overlay-host")?.shadowRoot;
        const statusTxt = shadow?.querySelector(".bs-clip-status")?.textContent || "";
        const noticeTxt = shadow?.querySelector(".bs-clip-notice")?.textContent || "";
        throw new Error("ClipBar primary export button not enabled; status=" + statusTxt + "; notice=" + noticeTxt);
      })()`)

      // 3) Trusted click on ClipBar Export button -> runs real Quick Save!
      await trustedClick(exportBtnCenter)

      const mp4Result = await evalIso<{ b64: string; errInfo: string }>(`(async () => {
        const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
        const tDl = Date.now();
        while (!window.__mv3CapturedBlobUrl && Date.now() - tDl < 8000) {
          const fb = shadow.querySelector(".bs-clip-fallback");
          if (fb && !fb.hidden && fb.textContent) break;
          await new Promise((r) => setTimeout(r, 60));
        }
        if (!window.__mv3CapturedBlobUrl) {
          const fallbackTxt = shadow.querySelector(".bs-clip-fallback")?.textContent || "";
          const detailsTxt = shadow.querySelector(".bs-clip-details pre")?.textContent || "";
          const streamTxt = shadow.querySelector(".bs-clip-stream")?.textContent || "";
          return { b64: "", errInfo: "fallback=" + fallbackTxt + "; details=" + detailsTxt + "; stream=" + streamTxt };
        }
        const ab = await (await fetch(window.__mv3CapturedBlobUrl)).arrayBuffer();
        const bytes = new Uint8Array(ab);
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return { b64: btoa(bin), errInfo: "" };
      })()`)
      if (!mp4Result.b64) {
        const diagDump = await send(
          "Runtime.evaluate",
          { returnByValue: true, expression: `globalThis.__bilishotGetClipStageDiagnostics()` },
          swSid
        )
        throw new Error(`${mp4Result.errInfo}; swDiag=${JSON.stringify((diagDump.result as { value?: unknown })?.value)}`)
      }
      const mp4Base64Str = mp4Result.b64

      const totalQuickMs = Date.now() - tQuickStart
      expect(totalQuickMs).toBeLessThan(8_000)

      const mp4Bytes = Buffer.from(mp4Base64Str, "base64")
      expect(mp4Bytes.byteLength).toBeGreaterThan(2_000)
      writeFileSync(outMp4Path, mp4Bytes)

      // Verify 5-stage telemetry in Service Worker & ZERO signed URL / secret token leakage!
      const swDiag = (
        await send(
          "Runtime.evaluate",
          {
            returnByValue: true,
            expression: `globalThis.__bilishotGetClipStageDiagnostics()`
          },
          swSid
        )
      ).result as {
        value: Array<{ stage: string; status: string; code?: string; cdnHost?: string }>
      }
      const stages = new Set(swDiag.value.map((d) => d.stage))
      expect(stages.has("START_JOB")).toBe(true)
      expect(stages.has("resolveGrant")).toBe(true)
      expect(stages.has("acquireDnrLease")).toBe(true)
      expect(stages.has("fetchValidatedCdnRange")).toBe(true)
      expect(stages.has("CHUNK_DONE")).toBe(true)
      expect(
        swDiag.value.some(
          (d) => d.stage === "acquireDnrLease" && d.status === "delegated" && d.code === PORT_ERROR_DNR_UNAVAILABLE
        )
      ).toBe(true)
      const serializedDiag = JSON.stringify(swDiag.value)
      expect(serializedDiag).not.toContain(SECRET_TOKEN)
      expect(serializedDiag).not.toContain("mv3-v.m4s")

      // Verify exported MP4 with real ffprobe + strict ffmpeg -v error -xerror!
      const probeJson = JSON.parse(
        execFileSync(
          "ffprobe",
          ["-v", "error", "-show_streams", "-show_format", "-of", "json", outMp4Path],
          { encoding: "utf8" }
        )
      ) as { streams: Array<{ codec_type: string }> }
      expect(probeJson.streams.some((s) => s.codec_type === "video")).toBe(true)
      expect(probeJson.streams.some((s) => s.codec_type === "audio")).toBe(true)

      const decodeRes = spawnSync(
        "ffmpeg",
        ["-v", "error", "-xerror", "-i", outMp4Path, "-map", "0", "-f", "null", "-"],
        { encoding: "utf8" }
      )
      expect(decodeRes.status).toBe(0)
      expect((decodeRes.stderr || "").trim()).toBe("")

      void clearClipPortStageDiagnostics
      void getClipPortStageDiagnostics
      void clipDashStreamToMp4
      void DEFAULT_STITCH_CONFIG
      void renderStitchedBlob
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL")
        await new Promise((r) => proc.once("exit", r))
      }
      try {
        rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
      } catch {
        // ignore delayed Chrome zygote file release on Linux CI
      }
      try {
        rmSync(mediaDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
      } catch {
        // ignore
      }
    }
  }, 60_000)

  it("R2-P1-1, R2-P1-2, R2-P2-1 & R2-P2-2: permanent DELEGATE_FETCH byte quota, opaque SW lease isolation + post-await revoke abort, late DNR rule reconciliation, and protocol-enforced sanitized diagnostics", async () => {
    const createMockPort = () => {
      const msgListeners = new Set<(m: unknown) => void>()
      const discListeners = new Set<() => void>()
      const posted: Array<Record<string, unknown>> = []
      const port: MinimalPort = {
        postMessage: (m) => {
          posted.push(m as Record<string, unknown>)
        },
        disconnect: () => {
          for (const fn of discListeners) fn()
        },
        onMessage: {
          addListener: (fn) => msgListeners.add(fn)
        },
        onDisconnect: {
          addListener: (fn) => discListeners.add(fn)
        }
      }
      return {
        port,
        posted,
        send: (m: Record<string, unknown>) => {
          for (const fn of msgListeners) fn(m)
        }
      }
    }

    const urlPrimary = "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/r2-v.m4s?token=TOP_SECRET_999"
    const urlBackup = "https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/r2-v.m4s?token=TOP_SECRET_999"
    const grantRecord = {
      grantId: "gr_r2",
      bvid: "BV1r2test",
      cid: 1,
      partNumber: 1,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      allowedUrls: new Set([urlPrimary, urlBackup])
    }

    // === 1) R2-P1-1: Permanent byte accounting once DELEGATE_FETCH is dispatched! ===
    const pQuota = createMockPort()
    const ctlQuota = attachClipFetchPortHandler(pQuota.port, {
      hasClipPermissions: async () => true,
      resolveGrant: async () => grantRecord as never,
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {},
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {},
      allowDelegatedFallbackOnForbidden: true,
      fetchImpl: async () => new Response("Forbidden", { status: 403 })
    })

    pQuota.send({ type: "START_JOB", jobId: "job_q", grantId: "gr_r2" })
    // 1a) Delegated failure (`ok: false`) -> 100,000 bytes stay permanently charged!
    pQuota.send({
      type: "FETCH_RANGE",
      jobId: "job_q",
      requestId: "rq1",
      url: urlPrimary,
      start: 0,
      end: 99_999
    })
    await new Promise((r) => setTimeout(r, 25))
    const delRq1 = pQuota.posted.find((m) => m.type === "DELEGATE_FETCH" && m.requestId === "rq1")
    expect(delRq1).toBeDefined()
    expect(ctlQuota.getActiveJobTotalBytes()).toBe(100_000)

    pQuota.send({
      type: "DELEGATE_SETTLED",
      jobId: "job_q",
      requestId: "rq1",
      delegateToken: delRq1?.delegateToken,
      ok: false,
      code: "NETWORK_ERROR"
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(ctlQuota.getActiveJobTotalBytes()).toBe(100_000)

    // 1b) Delegated short-read lie (`byteLength: 1` for 100,000-byte range) -> NO short-read refund!
    pQuota.send({
      type: "FETCH_RANGE",
      jobId: "job_q",
      requestId: "rq2",
      url: urlPrimary,
      start: 100_000,
      end: 199_999
    })
    await new Promise((r) => setTimeout(r, 25))
    const delRq2 = pQuota.posted.find((m) => m.type === "DELEGATE_FETCH" && m.requestId === "rq2")
    expect(ctlQuota.getActiveJobTotalBytes()).toBe(200_000)
    pQuota.send({
      type: "DELEGATE_SETTLED",
      jobId: "job_q",
      requestId: "rq2",
      delegateToken: delRq2?.delegateToken,
      ok: true,
      byteLength: 1,
      candidateIndex: 0
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(ctlQuota.getActiveJobTotalBytes()).toBe(200_000)

    // 1c) Delegated CANCEL -> NO refund!
    pQuota.send({
      type: "FETCH_RANGE",
      jobId: "job_q",
      requestId: "rq3",
      url: urlPrimary,
      start: 200_000,
      end: 299_999
    })
    await new Promise((r) => setTimeout(r, 25))
    expect(ctlQuota.getActiveJobTotalBytes()).toBe(300_000)
    pQuota.send({ type: "CANCEL", requestId: "rq3" })
    await new Promise((r) => setTimeout(r, 15))
    expect(ctlQuota.getActiveJobTotalBytes()).toBe(300_000)

    // 1d) Exhaust remaining budget with delegated `ok: false` chunks -> next request MUST hit SIZE_LIMIT_EXCEEDED!
    const bigChunk = MAX_SINGLE_RANGE_BYTES // 4 MiB (max allowed single Range request)
    let cursor = 300_000
    let seq = 10
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }
    while (ctlQuota.getActiveJobTotalBytes() + bigChunk <= MAX_JOB_TOTAL_BYTES) {
      const reqId = `rq_fill_${seq++}`
      pQuota.send({
        type: "FETCH_RANGE",
        jobId: "job_q",
        requestId: reqId,
        url: urlPrimary,
        start: cursor,
        end: cursor + bigChunk - 1
      })
      await flushMicrotasks()
      const delFill = pQuota.posted.find(
        (m) => m.type === "DELEGATE_FETCH" && m.requestId === reqId
      )
      pQuota.send({
        type: "DELEGATE_SETTLED",
        jobId: "job_q",
        requestId: reqId,
        delegateToken: delFill?.delegateToken,
        ok: false,
        code: "FETCH_FAILED"
      })
      await flushMicrotasks()
      cursor += bigChunk
    }
    const rem = MAX_JOB_TOTAL_BYTES - ctlQuota.getActiveJobTotalBytes()
    pQuota.send({
      type: "FETCH_RANGE",
      jobId: "job_q",
      requestId: "rq_overflow",
      url: urlPrimary,
      start: cursor,
      end: cursor + rem // 1 byte over MAX_JOB_TOTAL_BYTES!
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(
      pQuota.posted.some(
        (m) => m.type === "ERROR" && m.requestId === "rq_overflow" && m.code === "SIZE_LIMIT_EXCEEDED"
      )
    ).toBe(true)

    // === 2) R2-P1-2 & R2-P2-1: Cross-Port opaque lease isolation, revoke during releaseDnrLease, and late DNR rule cleanup ===
    const dnrCalls: Array<chrome.declarativeNetRequest.UpdateRuleOptions> = []
    let slowAddResolve: (() => void) | null = null
    const dnrManager = createDnrLeaseManager({
      ruleId: 9101,
      runtimeId: "ext_test_id",
      timeoutMs: 25,
      getDnrApi: () => ({
        RuleActionType: { MODIFY_HEADERS: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType },
        HeaderOperation: { SET: "set" as chrome.declarativeNetRequest.HeaderOperation },
        ResourceType: {
          XMLHTTPREQUEST: "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType,
          OTHER: "other" as chrome.declarativeNetRequest.ResourceType
        },
        updateSessionRules: async (opts) => {
          dnrCalls.push(opts)
          if (opts.addRules && slowAddResolve === null && dnrCalls.length === 1) {
            await new Promise<void>((r) => {
              slowAddResolve = r
            })
          }
        }
      })
    })

    // 2a) R2-P2-1: First acquireDnrLease times out at 25ms, then native addRules resolves late -> immediately removes rule 9101!
    await expect(dnrManager.acquireDnrLease("lease_late_1")).rejects.toMatchObject({
      code: PORT_ERROR_DNR_UNAVAILABLE
    })
    await dnrManager.releaseDnrLease("lease_late_1")
    expect(slowAddResolve).not.toBeNull()
    slowAddResolve!()
    await new Promise((r) => setTimeout(r, 25))
    expect(dnrCalls.length).toBeGreaterThanOrEqual(2)
    expect(dnrCalls[dnrCalls.length - 1]).toEqual({ removeRuleIds: [9101] })
    expect(dnrManager.getState().dnrInstalled).toBe(false)

    // Reset unavailable flag for live multi-Port isolation test
    dnrManager.resetUnavailableFlag()
    const sharedAbortRegistry = new Map<string, AbortController>()
    let portBFetchAborted = false
    let releasePortBFetch!: () => void

    const portA = createMockPort()
    const portB = createMockPort()
    attachClipFetchPortHandler(portA.port, {
      hasClipPermissions: async () => true,
      resolveGrant: async () => grantRecord as never,
      acquireDnrLease: dnrManager.acquireDnrLease,
      releaseDnrLease: dnrManager.releaseDnrLease,
      registerActiveAbort: (id, c) => sharedAbortRegistry.set(id, c),
      unregisterActiveAbort: (id) => sharedAbortRegistry.delete(id),
      fetchImpl: (_u, init) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")))
        })
    })
    attachClipFetchPortHandler(portB.port, {
      hasClipPermissions: async () => true,
      resolveGrant: async () => grantRecord as never,
      acquireDnrLease: dnrManager.acquireDnrLease,
      releaseDnrLease: dnrManager.releaseDnrLease,
      registerActiveAbort: (id, c) => sharedAbortRegistry.set(id, c),
      unregisterActiveAbort: (id) => sharedAbortRegistry.delete(id),
      fetchImpl: (_u, init) =>
        new Promise((res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            portBFetchAborted = true
            rej(new DOMException("aborted", "AbortError"))
          })
          releasePortBFetch = () =>
            res(
              new Response(new Uint8Array(16).fill(7), {
                status: 206,
                headers: { "Content-Range": "bytes 0-15/1000", "Content-Length": "16" }
              })
            )
        })
    })

    // Both ports send the EXACT same client requestId (`same_req`); globalActiveJobIds blocks duplicate jobId across ports,
    // and SW-owned opaque `lease_*` IDs guarantee zero cross-Port collision in activeAbortRegistry / activeDnrLeases!
    portA.send({ type: "START_JOB", jobId: "job_iso_a", grantId: "gr_r2" })
    portB.send({ type: "START_JOB", jobId: "job_iso_b", grantId: "gr_r2" })
    portA.send({ type: "FETCH_RANGE", jobId: "job_iso_a", requestId: "same_req", url: urlPrimary, start: 0, end: 15 })
    portB.send({ type: "FETCH_RANGE", jobId: "job_iso_b", requestId: "same_req", url: urlPrimary, start: 0, end: 15 })
    await new Promise((r) => setTimeout(r, 30))
    expect(sharedAbortRegistry.size).toBe(2)

    // Cancelling same_req on portA MUST NOT abort portB or remove DNR rule while portB still holds its lease!
    portA.send({ type: "CANCEL", requestId: "same_req" })
    await new Promise((r) => setTimeout(r, 20))
    expect(portBFetchAborted).toBe(false)
    expect(dnrManager.getState().activeLeaseCount).toBe(1)
    expect(dnrManager.getState().dnrInstalled).toBe(true)

    releasePortBFetch()
    await new Promise((r) => setTimeout(r, 25))
    expect(portB.posted.some((m) => m.type === "DONE" && m.requestId === "same_req")).toBe(true)
    expect(dnrManager.getState().activeLeaseCount).toBe(0)
    expect(dnrManager.getState().dnrInstalled).toBe(false)

    // 2b) R2-P1-2: Permission revocation arriving WHILE releaseDnrLease is awaiting after all-403 MUST NOT post DELEGATE_FETCH!
    const portRevoke = createMockPort()
    const revokeRegistry = new Map<string, AbortController>()
    attachClipFetchPortHandler(portRevoke.port, {
      hasClipPermissions: async () => true,
      resolveGrant: async () => grantRecord as never,
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {
        // Simulate chrome.permissions.onRemoved firing during releaseDnrLease await!
        for (const c of revokeRegistry.values()) c.abort()
        revokeRegistry.clear()
        await new Promise((r) => setTimeout(r, 10))
      },
      registerActiveAbort: (id, c) => revokeRegistry.set(id, c),
      unregisterActiveAbort: (id) => revokeRegistry.delete(id),
      allowDelegatedFallbackOnForbidden: true,
      fetchImpl: async () => new Response("Forbidden", { status: 403 })
    })
    portRevoke.send({ type: "START_JOB", jobId: "job_rev", grantId: "gr_r2" })
    portRevoke.send({
      type: "FETCH_RANGE",
      jobId: "job_rev",
      requestId: "req_rev",
      url: urlPrimary,
      start: 0,
      end: 63
    })
    await new Promise((r) => setTimeout(r, 35))
    expect(portRevoke.posted.some((m) => m.type === "DELEGATE_FETCH")).toBe(false)
    expect(
      portRevoke.posted.some(
        (m) => m.type === "ERROR" && m.requestId === "req_rev" && m.code === "PERMISSION_REVOKED"
      )
    ).toBe(true)

    // === 3) R2-P2-2: Protocol-enforced sanitized diagnostics (opaque IDs, SW-derived cdnHost, closed-set code) ===
    clearClipPortStageDiagnostics()
    const portDiag = createMockPort()
    attachClipFetchPortHandler(portDiag.port, {
      hasClipPermissions: async () => true,
      resolveGrant: async () => grantRecord as never,
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {},
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {},
      allowDelegatedFallbackOnForbidden: true,
      fetchImpl: async () => new Response("Forbidden", { status: 403 })
    })
    const hostileJobId = "job_https://evil.example/leak?sig=HOSTILE_JOB_SECRET"
    const hostileReqId = "req_HOSTILE_REQ_SECRET"
    portDiag.send({ type: "START_JOB", jobId: hostileJobId, grantId: "gr_r2" })
    portDiag.send({
      type: "FETCH_RANGE",
      jobId: hostileJobId,
      requestId: hostileReqId,
      url: urlPrimary,
      fallbackUrls: [urlBackup],
      start: 0,
      end: 63
    })
    await new Promise((r) => setTimeout(r, 25))
    const delHostile = portDiag.posted.find(
      (m) => m.type === "DELEGATE_FETCH" && m.requestId === hostileReqId
    )
    // Hostile client sends untrusted cdnHost + arbitrary secret error code + candidateIndex: 1
    portDiag.send({
      type: "DELEGATE_SETTLED",
      jobId: hostileJobId,
      requestId: hostileReqId,
      delegateToken: delHostile?.delegateToken,
      ok: false,
      code: "LEAKED_TOKEN_SECRET_CODE",
      cdnHost: "https://evil.example/steal?cookie=SUPER_SECRET",
      candidateIndex: 1
    } as Record<string, unknown>)
    await new Promise((r) => setTimeout(r, 15))

    const diags = getClipPortStageDiagnostics()
    const dump = JSON.stringify(diags)
    expect(dump).not.toContain("HOSTILE_JOB_SECRET")
    expect(dump).not.toContain("HOSTILE_REQ_SECRET")
    expect(dump).not.toContain("LEAKED_TOKEN_SECRET_CODE")
    expect(dump).not.toContain("SUPER_SECRET")
    expect(dump).not.toContain("TOP_SECRET_999")
    expect(dump).not.toContain("evil.example")
    for (const entry of diags) {
      expect(entry.jobId).toMatch(/^sjob_\d+_/)
      if (entry.requestId !== "" && entry.requestId !== "*") {
        expect(entry.requestId).toMatch(/^sreq_\d+_/)
      }
    }
    const settledRec = diags.find(
      (d) => d.stage === "fetchValidatedCdnRange" && d.status === "error"
    )
    expect(settledRec).toBeDefined()
    expect(settledRec?.code).toBe("DELEGATE_FAILED")
    expect(settledRec?.cdnHost).toBe("upos-sz-mirrorhw.bilivideo.com")
  })

  it("R2-P1-3 & R2-P2-6: achieves 100% Recall & 0 FP on textured moving-background hard subtitles and preserves new subtitle line when WebGPU device.lost lands on its first frame", async () => {
    const W = SUBTITLE_SAMPLE_WIDTH // 128
    const H = SUBTITLE_SAMPLE_HEIGHT // 32
    const det = new SubtitleChangeDetector({
      settleDurationMs: 200,
      minCaptureIntervalMs: 300
    })

    // Synthesize a textured, actively moving background (simulating chopping wood / Minecraft camera walk)
    // plus optional burned-in white-with-dark-outline CJK glyph strokes in rows 14..18!
    const renderMovingSceneBand = (motionPhase: number, glyphSeed: number | null): Uint8Array => {
      const buf = new Uint8Array(W * H)
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          // Smooth + moderately textured moving background across ALL rows (rowEdge ~ 8..11)
          const wave = Math.round(95 + 32 * Math.sin((x + motionPhase * 5) * 0.14 + y * 0.22))
          const grain = ((x * 5 + y * 7 + motionPhase * 3) % 13) - 6
          buf[y * W + x] = Math.max(10, Math.min(220, wave + grain))
        }
      }
      if (glyphSeed !== null) {
        // Burn 10 CJK-like character boxes in x=[26..102], y=[14..19] with dark 1px outline + bright strokes
        for (let y = 13; y <= 20; y++) {
          for (let x = 25; x <= 103; x++) {
            const inStrokeBand = y >= 14 && y <= 19 && x >= 26 && x <= 102
            if (!inStrokeBand) {
              buf[y * W + x] = Math.min(buf[y * W + x], 36)
              continue
            }
            const charIdx = Math.floor((x - 26) / 7)
            const localX = (x - 26) % 7
            if (localX === 6) {
              // Inter-character dark outline gap
              buf[y * W + x] = 24
              continue
            }
            const bit = ((charIdx * 31 + localX * 17 + y * 13 + glyphSeed * 43) % 5) < 3
            buf[y * W + x] = bit ? 242 : 26
          }
        }
      }
      return buf
    }

    // 1) 10 frames of moving textured background WITHOUT subtitles -> 0 false positives!
    let fpCount = 0
    for (let i = 0; i < 10; i++) {
      const frame = renderMovingSceneBand(i, null)
      expect(analyzeSubtitleStripGeometry(frame, W, H).isSubtitleLike).toBe(false)
      if (det.evaluate(frame, i * 100, W, H) === "capture") fpCount++
    }
    expect(fpCount).toBe(0)

    // 2) 3 consecutive burned-in subtitle lines over CONTINUOUSLY MOVING background (`motionPhase` increments every frame!)
    const capturedSeeds: number[] = []
    let tMs = 1200
    for (const seed of [1, 2, 3]) {
      for (let f = 0; f < 6; f++) {
        const frame = renderMovingSceneBand(tMs / 80, seed)
        expect(analyzeSubtitleStripGeometry(frame, W, H).isSubtitleLike).toBe(true)
        const d = det.evaluate(frame, tMs, W, H)
        if (d === "capture") capturedSeeds.push(seed)
        tMs += 90
      }
    }
    expect(capturedSeeds).toEqual([1, 2, 3])

    // 3) R2-P2-6: WebGPU commits line #1, then device.lost happens RIGHT as line #2 appears on the fallback frame!
    let triggerLost!: () => void
    // 32-byte WebGpuFrameStats: [edgeEnergy, madFromLast, changedRatioFromLast, madFromPending, upperMadLast, prominence, penalty, maxRowEdge]
    const gpuStats = [18.0, 14.0, 0.12, 1.5, 5.0, 2.5, 0.0, 24.0]
    const adaptive = new AdaptiveSubtitleChangeDetector({
      settleDurationMs: 180,
      minCaptureIntervalMs: 250,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            lost: new Promise<void>((r) => {
              triggerLost = r
            }),
            queue: { copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
            createShaderModule: () => ({}),
            createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBuffer: ({ size }: { size: number }) => ({
              mapAsync: async () => {},
              getMappedRange: () => {
                const ab = new ArrayBuffer(Math.max(WEBGPU_STATS_BYTE_LENGTH, size))
                const dv = new DataView(ab)
                for (let k = 0; k < 8; k++) {
                  dv.setFloat32(k * 4, gpuStats[k], true)
                }
                return ab
              },
              unmap() {},
              destroy() {}
            }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {},
                end() {}
              }),
              copyBufferToBuffer() {},
              finish: () => ({})
            }),
            destroy() {}
          })
        })
      }
    })

    const line1 = renderMovingSceneBand(1, 11)
    const line2 = renderMovingSceneBand(2, 29)
    let currentCpuBand = line1
    ;(adaptive as unknown as {
      cpuSampler: { sampleBands: () => { subtitleLuma: Uint8Array } }
    }).cpuSampler.sampleBands = () => ({ subtitleLuma: currentCpuBand })

    const fakeVideo = { width: 1280, height: 720 } as unknown as HTMLVideoElement
    expect(await adaptive.evaluateVideo(fakeVideo, 1000)).toBe("pending")
    expect(await adaptive.evaluateVideo(fakeVideo, 1220)).toBe("capture")
    expect(adaptive.getActiveBackend()).toBe("webgpu")

    // Device is lost right BEFORE the first frame of line2 is evaluated!
    triggerLost()
    await new Promise((r) => setTimeout(r, 10))
    currentCpuBand = line2

    // Because `lastCommittedCpuBaseline` seeded `line1` at commit time (`R2-P2-6`), line2 is NOT swallowed!
    expect(await adaptive.evaluateVideo(fakeVideo, 1600)).toBe("pending")
    expect(adaptive.getActiveBackend()).toBe("cpu")
    expect(await adaptive.evaluateVideo(fakeVideo, 1820)).toBe("capture")
  })

  it("R2-P2-3, R2-P2-4, R2-P2-5, R2-P2-8, R2-N-1 & R1-N-1 (Real Chromium): flight-token isolation, OffscreenCanvas throw ImageBitmap .close() proof, mid-export snapshot/blob immutability, bidirectional explicit CC switch priority, end-point snap toast & Edit subtitle copy", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
          import { captureVideoFrameSnapshot, __resetEncodeWorkerForTests } from "./src/core/frame-capturer.ts";
          import { DEFAULT_STITCH_CONFIG, renderStitchedBlob } from "./src/core/stitch-engine.ts";
          import { setLocaleOverride } from "./src/shared/i18n.ts";

          (window as any).__R2DeepSuite = {
            BiliShotPlayerController,
            captureVideoFrameSnapshot,
            __resetEncodeWorkerForTests,
            DEFAULT_STITCH_CONFIG,
            renderStitchedBlob,
            setLocaleOverride
          };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome113",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      if ((req.url || "").startsWith("/bundle.js")) {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
        <h1 class="video-title">R2 Deep Browser Suite</h1>
        <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:720px;height:420px;background:#000">
          <div class="bpx-player-video-wrap" style="width:100%;height:385px">
            <video id="v" muted playsinline style="width:100%;height:100%"></video>
          </div>
          <div class="bpx-player-subtitle-wrap" style="position:absolute;bottom:56px;left:0;right:0;text-align:center">
            <span class="bpx-player-subtitle-panel-text" id="cc" style="display:none;padding:4px 12px;color:#fff;font-size:18px"></span>
          </div>
          <div class="bpx-player-control-bottom" style="position:absolute;bottom:0;left:0;right:0;height:35px;display:flex;justify-content:flex-end">
            <div class="bpx-player-control-bottom-right" style="display:flex;height:35px">
              <div class="bpx-player-ctrl-subtitle">
                <div class="bpx-player-ctrl-subtitle-close-switch bpx-state-active" id="cc-close-sw"></div>
                <div class="bpx-player-ctrl-subtitle-language-item" id="cc-zh-item" data-lan="zh-CN"></div>
              </div>
              <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
            </div>
          </div>
        </div>
        <script src="/bundle.js"></script>
      </body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const res = await withCustomChromePage(
        chromePath,
        ["--disable-gpu", "--window-size=960,720"],
        `http://127.0.0.1:${port}/video/BV1r2deep/`,
        async (evalInPage) => {
          return evalInPage<{
            closedOnOffscreenThrow: number
            closedOnEarlyDispose: number
            earlyDisposeTakeNull: boolean
            staleCaptureDidNotClearGen2: boolean
            staleEvalDidNotClearGen2: boolean
            snapshotBlobRenderedRedR: number
            snapshotBlobRenderedGreenG: number
            recaptureBlockedWhileExporting: boolean
            delayedMountStayedCcPriority: boolean
            delayedMountVisualCaptures: number
            lingeringTextIgnoredWhenCcOff: boolean
            capturedSubWhenCcOffWithLingeringDom: string
            editSubLabelEn: string
            editSubBadgeEn: string
            editSubLabelZh: string
            editSubBadgeZh: string
            endSnapToastText: string
          }>(`(async () => {
            const {
              BiliShotPlayerController,
              captureVideoFrameSnapshot,
              __resetEncodeWorkerForTests,
              DEFAULT_STITCH_CONFIG,
              renderStitchedBlob,
              setLocaleOverride
            } = window.__R2DeepSuite;

            HTMLAnchorElement.prototype.click = function () {};

            const feed = document.createElement("canvas");
            feed.width = 320;
            feed.height = 180;
            const fctx = feed.getContext("2d");
            fctx.fillStyle = "rgb(230,25,35)";
            fctx.fillRect(0, 0, 320, 180);
            const v = document.getElementById("v");
            const stream = feed.captureStream(30);
            const track = stream.getVideoTracks()[0];
            v.srcObject = stream;
            await v.play();
            while (v.readyState < 2 || v.videoWidth === 0) {
              if (track.requestFrame) track.requestFrame();
              await new Promise((r) => setTimeout(r, 20));
            }

            // === 1) R2-P2-4: ImageBitmap.prototype.close called when OffscreenCanvas constructor throws OR disposeBitmap races ===
            // Disable Worker path so captureVideoFrameSnapshot hits Fast path B (new OffscreenCanvas)
            __resetEncodeWorkerForTests("self.onmessage = () => {};", 25);
            await captureVideoFrameSnapshot(v, "png", 92, { retainBitmap: false }).blobPromise; // warm worker timeout fallback

            let closeCount = 0;
            const origClose = ImageBitmap.prototype.close;
            ImageBitmap.prototype.close = function () {
              closeCount++;
              return origClose.call(this);
            };

            const OrigOffscreen = window.OffscreenCanvas;
            closeCount = 0;
            function ThrowingOffscreen() {
              throw new Error("Simulated OffscreenCanvas OOM");
            }
            ThrowingOffscreen.prototype = OrigOffscreen.prototype;
            window.OffscreenCanvas = ThrowingOffscreen;
            let threwAsExpected = false;
            try {
              await captureVideoFrameSnapshot(v, "png", 92, { retainBitmap: true }).blobPromise;
            } catch {
              threwAsExpected = true;
            } finally {
              window.OffscreenCanvas = OrigOffscreen;
            }
            const closedOnOffscreenThrow = threwAsExpected ? closeCount : -1;

            closeCount = 0;
            const snapRace = captureVideoFrameSnapshot(v, "png", 92, { retainBitmap: true });
            snapRace.disposeBitmap(); // called synchronously BEFORE encodedTask finishes!
            await snapRace.blobPromise;
            const earlyDisposeTakeNull = (await snapRace.takeBitmap()) === null;
            const closedOnEarlyDispose = closeCount;
            ImageBitmap.prototype.close = origClose;
            __resetEncodeWorkerForTests(null);

            // === 2) R2-P2-3: Per-flight token guard prevents Gen 1 finally() from clearing Gen 2 in-flight flags ===
            setLocaleOverride("en");
            const ctrl = new BiliShotPlayerController();
            await ctrl.init();
            window.__r2Ctrl = ctrl;
            const stitchCtrl = ctrl.stitchController;
            await stitchCtrl.addCurrentFrame({ silent: true });

            const closeSw = document.getElementById("cc-close-sw");
            const zhItem = document.getElementById("cc-zh-item");
            const ccEl = document.getElementById("cc");

            // Test autoCaptureInFlight token isolation
            closeSw.classList.remove("bpx-state-active");
            zhItem.classList.add("bpx-state-active");
            ccEl.style.display = "inline-block";
            ccEl.textContent = "Gen1 Line";

            let resolveGen1Add;
            let resolveGen2Add;
            const origAdd = stitchCtrl.addCurrentFrame.bind(stitchCtrl);
            let addCallIdx = 0;
            stitchCtrl.addCurrentFrame = () => {
              addCallIdx++;
              if (addCallIdx === 1) {
                return new Promise((r) => { resolveGen1Add = () => r(false); });
              }
              return new Promise((r) => { resolveGen2Add = () => r(false); });
            };
            stitchCtrl.toggleAutoCapture(); // starts Gen 1 addCurrentFrame
            stitchCtrl.stopAutoCapture();
            ccEl.textContent = "Gen2 Line";
            stitchCtrl.toggleAutoCapture(); // starts Gen 2 addCurrentFrame
            resolveGen1Add(); // Gen 1 finishes WHILE Gen 2 is still in flight!
            await new Promise((r) => setTimeout(r, 20));
            const staleCaptureDidNotClearGen2 = stitchCtrl.autoCaptureInFlight === true;
            resolveGen2Add();
            await new Promise((r) => setTimeout(r, 20));
            stitchCtrl.addCurrentFrame = origAdd;
            stitchCtrl.stopAutoCapture();

            // Test autoVisualEvalInFlight token isolation
            closeSw.classList.add("bpx-state-active");
            zhItem.classList.remove("bpx-state-active");
            ccEl.style.display = "none";
            ccEl.textContent = "";
            let resolveEval1;
            let resolveEval2;
            let evalIdx = 0;
            stitchCtrl.hardSubtitleDetector = {
              reset() {},
              destroy() {},
              seedCapturedVideo: async () => {},
              evaluateVideo: () => {
                evalIdx++;
                if (evalIdx === 1) return new Promise((r) => { resolveEval1 = () => r("idle"); });
                return new Promise((r) => { resolveEval2 = () => r("idle"); });
              }
            };
            stitchCtrl.toggleAutoCapture(); // starts Eval 1
            stitchCtrl.stopAutoCapture();
            stitchCtrl.toggleAutoCapture(); // starts Eval 2
            resolveEval1(); // Eval 1 settles while Eval 2 is still in flight!
            await new Promise((r) => setTimeout(r, 20));
            const staleEvalDidNotClearGen2 = stitchCtrl.autoVisualEvalInFlight === true;
            resolveEval2();
            await new Promise((r) => setTimeout(r, 20));
            stitchCtrl.stopAutoCapture();
            stitchCtrl.hardSubtitleDetector = null;

            // === 3) R2-P2-5: Snapshot immutability + StitchBitmapCache blob identity binding + recaptureFrame export guard ===
            stitchCtrl.clearQueue({ allowUndo: false, silent: true });
            fctx.fillStyle = "rgb(230,20,30)"; // RED
            fctx.fillRect(0, 0, 320, 180);
            if (track.requestFrame) track.requestFrame();
            await new Promise((r) => setTimeout(r, 50));
            await stitchCtrl.addCurrentFrame({ silent: true });

            const frozenSnapshot = stitchCtrl.frames.map((f) => ({ ...f }));
            const origBlob = stitchCtrl.frames[0].blob;

            // Simulate live cache overwritten with a GREEN frame under the SAME frame.id!
            const greenCanvas = document.createElement("canvas");
            greenCanvas.width = 320;
            greenCanvas.height = 180;
            const gctx = greenCanvas.getContext("2d");
            gctx.fillStyle = "rgb(10,235,30)";
            gctx.fillRect(0, 0, 320, 180);
            const greenBlob = await new Promise((r) => greenCanvas.toBlob(r, "image/png"));
            const greenBmp = await createImageBitmap(greenBlob);
            stitchCtrl.bitmapCache.put(stitchCtrl.frames[0].id, greenBmp, 320, 180, greenBlob);

            const { blob: snapExportBlob } = await renderStitchedBlob(
              frozenSnapshot,
              { ...DEFAULT_STITCH_CONFIG, gapStyle: "none" },
              "png",
              92,
              { bitmapCache: stitchCtrl.bitmapCache, forExport: true }
            );
            const expBmp = await createImageBitmap(snapExportBlob);
            const expC = document.createElement("canvas");
            expC.width = expBmp.width;
            expC.height = expBmp.height;
            const expCtx = expC.getContext("2d");
            expCtx.drawImage(expBmp, 0, 0);
            expBmp.close();
            const px = expCtx.getImageData(160, 90, 1, 1).data;
            const snapshotBlobRenderedRedR = px[0];
            const snapshotBlobRenderedGreenG = px[1];

            // Verify recaptureFrame refuses to mutate while exportInFlight === true
            stitchCtrl.exportInFlight = true;
            await stitchCtrl.recaptureFrame(stitchCtrl.frames[0].id);
            const recaptureBlockedWhileExporting = stitchCtrl.frames[0].blob === origBlob;
            stitchCtrl.exportInFlight = false;
            // Restore valid cache entry
            stitchCtrl.bitmapCache.evict(stitchCtrl.frames[0].id);

            // === 4) R2-P2-8: Explicit Bilibili CC switch priority in BOTH delayed-mount and delayed-unmount races ===
            // 4a) CC turned ON (zhItem active, closeSw inactive) BEFORE first text mounts (#cc empty):
            closeSw.classList.remove("bpx-state-active");
            zhItem.classList.add("bpx-state-active");
            ccEl.style.display = "none";
            ccEl.textContent = "";
            let visualEvalCountWhileCcOn = 0;
            stitchCtrl.hardSubtitleDetector = {
              reset() {},
              destroy() {},
              seedCapturedVideo: async () => {},
              evaluateVideo: async () => {
                visualEvalCountWhileCcOn++;
                return "capture";
              }
            };
            stitchCtrl.toggleAutoCapture();
            stitchCtrl.pollAutoCcTick(performance.now());
            const delayedMountStayedCcPriority = stitchCtrl.autoCcPriorityActive === true;
            const delayedMountVisualCaptures = visualEvalCountWhileCcOn;

            // 4b) CC turned OFF (closeSw active, zhItem inactive) WHILE stale DOM text lingers in #cc:
            ccEl.style.display = "inline-block";
            ccEl.textContent = "Stale Lingering Subtitle";
            closeSw.classList.add("bpx-state-active");
            zhItem.classList.remove("bpx-state-active");
            stitchCtrl.pollAutoCcTick(performance.now());
            const lingeringTextIgnoredWhenCcOff = stitchCtrl.autoCcPriorityActive === false;
            await stitchCtrl.addCurrentFrame({ silent: true });
            const capturedSubWhenCcOffWithLingeringDom =
              stitchCtrl.frames[stitchCtrl.frames.length - 1].subtitleText;
            stitchCtrl.stopAutoCapture();
            stitchCtrl.hardSubtitleDetector = null;

            // === 5) R1-N-1: Workbench button & inline badge say "Edit subtitle" / "修改字幕" ===
            setLocaleOverride("en");
            stitchCtrl.openWorkbench();
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            const editBtnEn = shadow.querySelector('[data-role="slice-edit-sub-btn"]');
            const editSubLabelEn = editBtnEn?.textContent?.trim() || "";
            editBtnEn.click();
            const editSubBadgeEn = shadow.querySelector(".bs-cc-edit-badge")?.textContent?.trim() || "";

            setLocaleOverride("zh");
            ctrl.stitchController.refreshLocale();
            const editBtnZh = shadow.querySelector('[data-role="slice-edit-sub-btn"]');
            const editSubLabelZh = editBtnZh?.textContent?.trim() || "";
            editBtnZh.click();
            const editSubBadgeZh = shadow.querySelector(".bs-cc-edit-badge")?.textContent?.trim() || "";
            stitchCtrl.closeWorkbench();

            // === 6) R2-N-1: End-point keyframe snap >= 0.8s triggers (saved ...) toast note ===
            setLocaleOverride("en");
            const toasts = [];
            const origToast = ctrl.clipController.deps.showToast;
            ctrl.clipController.deps.showToast = (msg, kind, opts) => {
              toasts.push(String(msg));
              return origToast(msg, kind, opts);
            };
            Object.defineProperty(v, "duration", { configurable: true, get: () => 30 });
            ctrl.clipController.getComplianceStatus = () => ({ allowed: true });
            ctrl.clipController.deps.checkPermissions = async () => ({ granted: true });
            const fakeGrant = {
              ok: true,
              grantId: "gr_snap",
              bvid: "BV1r2deep",
              cid: 1,
              authoritativeDurationSec: 30,
              isPublicUgc: true,
              hasDash: true,
              rawHadAudio: false,
              playInfo: {
                videoStreams: [{ id: 80, baseUrl: "https://upos-sz-mirrorcos.bilivideo.com/v.m4s", codecs: "avc1", mimeType: "video/mp4" }],
                audioStreams: []
              }
            };
            ctrl.clipController.getVerifiedGrant = () => fakeGrant;
            ctrl.clipController.verifyCurrentMediaNow = async () => fakeGrant;
            ctrl.clipController.verifyVideoMatchesPublicGrant = () => ({ ok: true });
            ctrl.clipController.deps.clipDash = async () => ({
              blob: new Blob([new Uint8Array(64)], { type: "video/mp4" }),
              actualStartSec: 10.0, // start did NOT snap (< 0.8s)
              actualEndSec: 16.2,   // end snapped by +1.2s (>= 0.8s)!
              ext: "mp4"
            });
            ctrl.clipController.show();
            ctrl.clipController.startSec = 10.0;
            ctrl.clipController.endSec = 15.0;
            await ctrl.clipController.exportClip();
            const endSnapToastText = toasts.join(" | ");
            ctrl.clipController.close();

            return {
              closedOnOffscreenThrow,
              closedOnEarlyDispose,
              earlyDisposeTakeNull,
              staleCaptureDidNotClearGen2,
              staleEvalDidNotClearGen2,
              snapshotBlobRenderedRedR,
              snapshotBlobRenderedGreenG,
              recaptureBlockedWhileExporting,
              delayedMountStayedCcPriority,
              delayedMountVisualCaptures,
              lingeringTextIgnoredWhenCcOff,
              capturedSubWhenCcOffWithLingeringDom,
              editSubLabelEn,
              editSubBadgeEn,
              editSubLabelZh,
              editSubBadgeZh,
              endSnapToastText
            };
          })()`)
        }
      )

      expect(res.closedOnOffscreenThrow).toBeGreaterThanOrEqual(1)
      expect(res.closedOnEarlyDispose).toBeGreaterThanOrEqual(1)
      expect(res.earlyDisposeTakeNull).toBe(true)
      expect(res.staleCaptureDidNotClearGen2).toBe(true)
      expect(res.staleEvalDidNotClearGen2).toBe(true)
      expect(res.snapshotBlobRenderedRedR).toBeGreaterThan(180)
      expect(res.snapshotBlobRenderedGreenG).toBeLessThan(80)
      expect(res.recaptureBlockedWhileExporting).toBe(true)
      expect(res.delayedMountStayedCcPriority).toBe(true)
      expect(res.delayedMountVisualCaptures).toBe(0)
      expect(res.lingeringTextIgnoredWhenCcOff).toBe(true)
      expect(res.capturedSubWhenCcOffWithLingeringDom).toBe("")
      expect(res.editSubLabelEn).toBe("Edit subtitle")
      expect(res.editSubBadgeEn).toBe("Edit subtitle")
      expect(res.editSubLabelZh).toBe("修改字幕")
      expect(res.editSubBadgeZh).toBe("修改字幕")
      expect(res.endSnapToastText).toContain("(saved 00:10 - 00:16)")
    } finally {
      server.close()
    }
  }, 45_000)

  it("R3-P2-1 & R3-P2-2: serializes DNR release->acquire handoff across pending remove, preserves dnrInstalled on remove failure/late-timeout, and isolates duplicate requestId cleanup across CANCEL", async () => {
    // === 1a) R3-P2-1: Normal release("first") -> acquire("second") handoff while native remove is pending ===
    let nativeInstalled = false
    let releaseRemoveGate!: () => void
    const dnrCalls: string[] = []
    const mgrHandoff = createDnrLeaseManager({
      ruleId: 9101,
      runtimeId: "ext_r3",
      timeoutMs: 250,
      getDnrApi: () => ({
        RuleActionType: { MODIFY_HEADERS: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType },
        HeaderOperation: { SET: "set" as chrome.declarativeNetRequest.HeaderOperation },
        ResourceType: {
          XMLHTTPREQUEST: "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType,
          OTHER: "other" as chrome.declarativeNetRequest.ResourceType
        },
        updateSessionRules: async (opts) => {
          if (opts.addRules?.length) {
            dnrCalls.push(`add:${opts.addRules[0].id}`)
            nativeInstalled = true
            return
          }
          if (opts.removeRuleIds?.length) {
            dnrCalls.push("remove:start")
            await new Promise<void>((r) => {
              releaseRemoveGate = r
            })
            nativeInstalled = false
            dnrCalls.push("remove:done")
          }
        }
      })
    })

    await mgrHandoff.acquireDnrLease("first")
    expect(nativeInstalled).toBe(true)
    const relP = mgrHandoff.releaseDnrLease("first")
    await Promise.resolve()

    let secondAcknowledged = false
    const secP = mgrHandoff.acquireDnrLease("second").then(() => {
      secondAcknowledged = true
    })
    await Promise.resolve()
    await Promise.resolve()
    const acknowledgedDuringRemoval = secondAcknowledged
    expect(acknowledgedDuringRemoval).toBe(false)

    releaseRemoveGate()
    await Promise.all([relP, secP])
    expect(secondAcknowledged).toBe(true)
    expect(nativeInstalled).toBe(true)
    expect(mgrHandoff.getState().dnrInstalled).toBe(true)
    expect(mgrHandoff.getState().activeLeaseCount).toBe(1)
    expect(dnrCalls).toEqual(["add:9101", "remove:start", "remove:done", "add:9101"])

    // === 1b) R3-P2-1: Native remove rejection preserves dnrInstalled === true and recovers on retry ===
    let failNextRemove = true
    let removeAttemptCount = 0
    const mgrRetry = createDnrLeaseManager({
      ruleId: 9101,
      runtimeId: "ext_r3_retry",
      timeoutMs: 250,
      getDnrApi: () => ({
        RuleActionType: { MODIFY_HEADERS: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType },
        HeaderOperation: { SET: "set" as chrome.declarativeNetRequest.HeaderOperation },
        ResourceType: {
          XMLHTTPREQUEST: "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType,
          OTHER: "other" as chrome.declarativeNetRequest.ResourceType
        },
        updateSessionRules: async (opts) => {
          if (opts.addRules?.length) return
          if (opts.removeRuleIds?.length) {
            removeAttemptCount++
            if (failNextRemove) {
              failNextRemove = false
              throw new Error("Transient DNR remove failure")
            }
          }
        }
      })
    })

    await mgrRetry.acquireDnrLease("r1")
    expect(mgrRetry.getState().dnrInstalled).toBe(true)
    await mgrRetry.releaseDnrLease("r1")
    expect(removeAttemptCount).toBe(1)
    expect(mgrRetry.getState().dnrInstalled).toBe(true)
    expect(mgrRetry.getState().activeLeaseCount).toBe(0)

    await mgrRetry.clearIdleRuleOnBoot()
    expect(removeAttemptCount).toBe(2)
    expect(mgrRetry.getState().dnrInstalled).toBe(false)

    // === 1c) R3-P2-1: Late addRules completion after caller timeout + transient late remove failure ===
    let resolveSlowAdd!: () => void
    let failLateRemoveOnce = true
    let lateRemoveCount = 0
    const mgrLate = createDnrLeaseManager({
      ruleId: 9101,
      runtimeId: "ext_r3_late",
      timeoutMs: 30,
      getDnrApi: () => ({
        RuleActionType: { MODIFY_HEADERS: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType },
        HeaderOperation: { SET: "set" as chrome.declarativeNetRequest.HeaderOperation },
        ResourceType: {
          XMLHTTPREQUEST: "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType,
          OTHER: "other" as chrome.declarativeNetRequest.ResourceType
        },
        updateSessionRules: async (opts) => {
          if (opts.addRules?.length) {
            await new Promise<void>((r) => {
              resolveSlowAdd = r
            })
            return
          }
          if (opts.removeRuleIds?.length) {
            lateRemoveCount++
            if (failLateRemoveOnce) {
              failLateRemoveOnce = false
              throw new Error("Late cleanup transient error")
            }
          }
        }
      })
    })

    await expect(mgrLate.acquireDnrLease("slow_lease")).rejects.toMatchObject({
      code: PORT_ERROR_DNR_UNAVAILABLE
    })
    resolveSlowAdd()
    await new Promise((r) => setTimeout(r, 20))
    expect(lateRemoveCount).toBe(1)
    expect(mgrLate.getState().dnrInstalled).toBe(true)

    mgrLate.revokeAllLeasesAndClearRule(new Map())
    await new Promise((r) => setTimeout(r, 20))
    expect(lateRemoveCount).toBe(2)
    expect(mgrLate.getState().dnrInstalled).toBe(false)

    // === 2a) R3-P2-2: Duplicate requestId across CANCEL on direct SW fetch path ===
    const makePort = () => {
      const msgHandlers = new Set<(m: unknown) => void>()
      const discHandlers = new Set<() => void>()
      const posted: Array<Record<string, unknown>> = []
      const port: MinimalPort = {
        postMessage: (m) => posted.push(m as Record<string, unknown>),
        disconnect: () => {
          for (const fn of discHandlers) fn()
        },
        onMessage: { addListener: (fn) => msgHandlers.add(fn) },
        onDisconnect: { addListener: (fn) => discHandlers.add(fn) }
      }
      return {
        port,
        posted,
        send: (m: Record<string, unknown>) => {
          for (const fn of msgHandlers) fn(m)
        }
      }
    }

    const mediaUrl = "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/r3-dup.m4s?token=SEC"
    const validGrant = {
      grantId: "gr_r3_dup",
      bvid: "BV1r3dup",
      cid: 1,
      partNumber: 1,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      allowedUrls: new Set([mediaUrl])
    }

    let releaseCallIdx = 0
    let finishRelease1!: () => void
    let fetchCallIdx = 0
    let resolveFetch2!: (resp: Response) => void
    const pDup = makePort()
    const ctlDup = attachClipFetchPortHandler(pDup.port, {
      hasClipPermissions: async () => true,
      resolveGrant: async () => validGrant as never,
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {
        releaseCallIdx++
        if (releaseCallIdx === 1) {
          await new Promise<void>((r) => {
            finishRelease1 = r
          })
        }
      },
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {},
      fetchImpl: async (_input, init) => {
        fetchCallIdx++
        if (fetchCallIdx === 1) {
          return await new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener("abort", () => {
              const ab = new Error("Aborted")
              ab.name = "AbortError"
              rej(ab)
            })
          })
        }
        return await new Promise<Response>((r) => {
          resolveFetch2 = r
        })
      }
    })

    pDup.send({ type: "START_JOB", jobId: "job_dup", grantId: "gr_r3_dup" })
    pDup.send({
      type: "FETCH_RANGE",
      jobId: "job_dup",
      requestId: "r_dup",
      url: mediaUrl,
      start: 0,
      end: 15
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(ctlDup.getActiveRequestCount()).toBe(1)

    // Cancel request #1 and immediately reuse requestId "r_dup" while #1's releaseDnrLease is still unwinding!
    pDup.send({ type: "CANCEL", jobId: "job_dup", requestId: "r_dup" })
    pDup.send({
      type: "FETCH_RANGE",
      jobId: "job_dup",
      requestId: "r_dup",
      url: mediaUrl,
      start: 16,
      end: 31
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(ctlDup.getActiveRequestCount()).toBe(1)

    // Let request #1's finally block run -> MUST NOT delete request #2's activeRequests entry!
    finishRelease1()
    await new Promise((r) => setTimeout(r, 20))
    expect(ctlDup.getActiveRequestCount()).toBe(1)

    const payload16 = new Uint8Array(16).fill(0x5a)
    resolveFetch2(
      new Response(payload16, {
        status: 206,
        headers: {
          "Content-Range": "bytes 16-31/1024",
          "Content-Length": "16"
        }
      })
    )
    await new Promise((r) => setTimeout(r, 25))
    expect(pDup.posted.some((m) => m.type === "DONE" && m.requestId === "r_dup")).toBe(true)
    expect(ctlDup.getActiveRequestCount()).toBe(0)

    // === 2b) R3-P2-2: Duplicate requestId across synchronous CANCEL + FETCH_RANGE on DELEGATE_FETCH / pendingDelegated path ===
    const pDel = makePort()
    const ctlDel = attachClipFetchPortHandler(pDel.port, {
      hasClipPermissions: async () => true,
      resolveGrant: async () => validGrant as never,
      acquireDnrLease: async () => {
        const err = new Error("DNR unavailable") as Error & { code?: string }
        err.code = PORT_ERROR_DNR_UNAVAILABLE
        throw err
      },
      releaseDnrLease: async () => {},
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {}
    })

    pDel.send({ type: "START_JOB", jobId: "job_del", grantId: "gr_r3_dup" })
    pDel.send({
      type: "FETCH_RANGE",
      jobId: "job_del",
      requestId: "r_del_dup",
      url: mediaUrl,
      start: 0,
      end: 31
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(
      pDel.posted.filter((m) => m.type === "DELEGATE_FETCH" && m.requestId === "r_del_dup").length
    ).toBe(1)

    // Synchronously CANCEL #1 and immediately register #2 under the SAME "r_del_dup" key:
    // #1's settlement microtask runs AFTER #2 is already in `activeRequests`, proving #1's finally NEVER evicts #2!
    pDel.send({ type: "CANCEL", jobId: "job_del", requestId: "r_del_dup" })
    pDel.send({
      type: "FETCH_RANGE",
      jobId: "job_del",
      requestId: "r_del_dup",
      url: mediaUrl,
      start: 32,
      end: 63
    })
    await new Promise((r) => setTimeout(r, 20))
    const delPosted = pDel.posted.filter(
      (m) => m.type === "DELEGATE_FETCH" && m.requestId === "r_del_dup"
    )
    expect(delPosted.length).toBe(2)
    expect(typeof delPosted[0].delegateToken).toBe("string")
    expect(typeof delPosted[1].delegateToken).toBe("string")
    expect(delPosted[0].delegateToken).not.toBe(delPosted[1].delegateToken)
    expect(ctlDel.getActiveRequestCount()).toBe(1)

    // R4-P2-2: Late DELEGATE_SETTLED carrying #1's stale delegateToken, a forged token, or no token MUST be ignored!
    pDel.send({
      type: "DELEGATE_SETTLED",
      jobId: "job_del",
      requestId: "r_del_dup",
      delegateToken: delPosted[0].delegateToken,
      ok: true,
      byteLength: 32
    })
    pDel.send({
      type: "DELEGATE_SETTLED",
      jobId: "job_del",
      requestId: "r_del_dup",
      delegateToken: "dtok_forged_999",
      ok: false,
      code: "NETWORK_ERROR"
    })
    pDel.send({
      type: "DELEGATE_SETTLED",
      jobId: "job_del",
      requestId: "r_del_dup",
      ok: true,
      byteLength: 32
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(ctlDel.getActiveRequestCount()).toBe(1)

    // Matching #2 delegateToken settles #2 cleanly!
    pDel.send({
      type: "DELEGATE_SETTLED",
      jobId: "job_del",
      requestId: "r_del_dup",
      delegateToken: delPosted[1].delegateToken,
      ok: true,
      byteLength: 32
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(ctlDel.getActiveRequestCount()).toBe(0)
  })

  it("R3-P2-4 & R3-P2-5: restores video.currentTime when exportInFlight aborts recaptureFrame mid-seek and deduplicates identical burned-in CJK subtitles over moving fruit/kitchen backgrounds across CPU & WebGPU", async () => {
    // === 1) R3-P2-5 (Deterministic CPU 128x32 ternary glyph + dark-outline mask deduplication) ===
    const renderSyntheticFruitSubtitle128 = (
      bgShift: number,
      sentenceId: number
    ): { fine: Uint8Array; sub64: Uint8Array } => {
      const W2 = SUBTITLE_FINE_SAMPLE_WIDTH // 128
      const H2 = SUBTITLE_FINE_SAMPLE_HEIGHT // 32
      const rgba = new Uint8Array(W2 * H2 * 4)
      for (let y = 0; y < H2; y++) {
        for (let x = 0; x < W2; x++) {
          // Bright orange grapefruit + moving hand/cutting board (luma ~ 130..195, smooth local contrast)
          const inGrapefruit =
            Math.hypot(x - (44 + bgShift * 7), (y - 16) * 1.4) < 26 ||
            Math.hypot(x - (86 - bgShift * 6), (y - 15) * 1.3) < 22
          const wave = Math.round(22 * Math.sin((x + bgShift * 9) * 0.18 + y * 0.25))
          const r = inGrapefruit ? Math.min(245, 225 + wave) : Math.max(35, 115 + wave)
          const g = inGrapefruit ? Math.min(205, 155 + wave) : Math.max(30, 92 + wave)
          const b = inGrapefruit ? Math.max(20, 68 + wave) : Math.max(25, 70 + wave)
          const off = (y * W2 + x) * 4
          rgba[off] = r
          rgba[off + 1] = g
          rgba[off + 2] = b
          rgba[off + 3] = 255
        }
      }

      // Burn CJK-like white glyph core (248) + 2px dark outline (20) at distinct horizontal spans per sentence
      const charCount = sentenceId === 1 ? 7 : sentenceId === 2 ? 4 : 9
      const charW = 9
      const totalW = charCount * charW
      const startX = Math.floor((W2 - totalW) / 2)
      // Step 1: 2px dark outline halo around foreground strokes
      const coreMap = new Uint8Array(W2 * H2)
      for (let c = 0; c < charCount; c++) {
        const cx0 = startX + c * charW
        for (let dy = 0; dy < 10; dy++) {
          const y = 11 + dy
          for (let dx = 1; dx < charW - 1; dx++) {
            const x = cx0 + dx
            const strokeOn =
              ((c * 29 + dx * 13 + dy * 17 + sentenceId * 61) % 7) < 3 ||
              (dy === ((sentenceId * 3 + c) % 8) + 1 && dx >= 1 && dx <= charW - 3)
            if (strokeOn) {
              coreMap[y * W2 + x] = 1
            }
          }
        }
      }
      for (let y = 9; y <= 22; y++) {
        for (let x = Math.max(2, startX - 2); x < Math.min(W2 - 2, startX + totalW + 2); x++) {
          const off = (y * W2 + x) * 4
          if (coreMap[y * W2 + x]) {
            rgba[off] = 248
            rgba[off + 1] = 248
            rgba[off + 2] = 248
          } else {
            let nearCore = false
            for (let oy = -2; oy <= 2 && !nearCore; oy++) {
              for (let ox = -2; ox <= 2; ox++) {
                if (coreMap[(y + oy) * W2 + (x + ox)]) {
                  nearCore = true
                  break
                }
              }
            }
            if (nearCore) {
              rgba[off] = 18
              rgba[off + 1] = 18
              rgba[off + 2] = 20
            }
          }
        }
      }

      return {
        fine: rgbaToGrayscaleLuma(rgba, W2, H2),
        sub64: rgba2xBoxToGrayscaleLuma(rgba, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT, 0)
      }
    }

    const s1a = renderSyntheticFruitSubtitle128(0, 1)
    const s1b = renderSyntheticFruitSubtitle128(4, 1)
    const s2a = renderSyntheticFruitSubtitle128(5, 2)
    const sameSim = computeGlyphMaskDice(
      buildSubtitleGlyphMask(s1a.fine),
      buildSubtitleGlyphMask(s1b.fine)
    )
    const diffSim = computeGlyphMaskDice(
      buildSubtitleGlyphMask(s1b.fine),
      buildSubtitleGlyphMask(s2a.fine)
    )
    expect(sameSim.activeA).toBeGreaterThanOrEqual(36)
    expect(sameSim.dice).toBeGreaterThanOrEqual(0.85)
    expect(diffSim.dice).toBeLessThan(0.45)

    const cpuDet = new SubtitleChangeDetector({
      settleDurationMs: 220,
      minCaptureIntervalMs: 350
    })
    const capturedSentences: number[] = []
    let simNow = 1000
    // Sentence 1 stays on screen for 12 frames (~1.44s) while orange grapefruit shifts vigorously every frame -> MUST capture ONCE!
    for (let f = 0; f < 12; f++) {
      const fr = renderSyntheticFruitSubtitle128(f, 1)
      const dec = cpuDet.evaluate(
        fr.sub64,
        simNow,
        SUBTITLE_SAMPLE_WIDTH,
        SUBTITLE_SAMPLE_HEIGHT,
        null,
        fr.fine
      )
      if (dec === "capture") capturedSentences.push(1)
      simNow += 120
    }
    // Sentence 2 replaces Sentence 1 -> MUST capture ONCE!
    for (let f = 0; f < 10; f++) {
      const fr = renderSyntheticFruitSubtitle128(f + 12, 2)
      const dec = cpuDet.evaluate(
        fr.sub64,
        simNow,
        SUBTITLE_SAMPLE_WIDTH,
        SUBTITLE_SAMPLE_HEIGHT,
        null,
        fr.fine
      )
      if (dec === "capture") capturedSentences.push(2)
      simNow += 120
    }
    // Sentence 3 replaces Sentence 2 over continued motion -> MUST capture ONCE!
    for (let f = 0; f < 10; f++) {
      const fr = renderSyntheticFruitSubtitle128(f + 22, 3)
      const dec = cpuDet.evaluate(
        fr.sub64,
        simNow,
        SUBTITLE_SAMPLE_WIDTH,
        SUBTITLE_SAMPLE_HEIGHT,
        null,
        fr.fine
      )
      if (dec === "capture") capturedSentences.push(3)
      simNow += 120
    }
    expect(capturedSentences).toEqual([1, 2, 3])

    // === 2) Real Chromium E2E for R3-P2-4 (recaptureFrame prevTime restore on mid-flight exportInFlight) & R3-P2-5 (WebGPU + CPU CJK deduplication) ===
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const tmpDir = mkdtempSync(join(tmpdir(), "bs-r3-p24-"))
    const webmPath = join(tmpDir, "r3-seek.webm")
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=15:duration=3",
        "-c:v",
        "libvpx",
        "-g",
        "5",
        "-b:v",
        "200k",
        webmPath
      ],
      { stdio: "ignore" }
    )
    const webmBuf = readFileSync(webmPath)

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
          import { AdaptiveSubtitleChangeDetector, WebGpuSubtitleDetector } from "./src/core/subtitle-change-detector.ts";
          (window as any).__R3Suite = { BiliShotPlayerController, AdaptiveSubtitleChangeDetector, WebGpuSubtitleDetector };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome113",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      const u = req.url || "/"
      if (u.startsWith("/bundle.js")) {
        res.writeHead(200, { "Content-Type": "application/javascript" })
        res.end(bundleJs)
        return
      }
      if (u.startsWith("/r3-seek.webm")) {
        res.writeHead(200, {
          "Content-Type": "video/webm",
          "Content-Length": String(webmBuf.byteLength),
          "Accept-Ranges": "bytes"
        })
        res.end(webmBuf)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><body style="margin:0;background:#111">
        <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:640px;height:360px">
          <div class="bpx-player-video-area" style="position:relative;width:100%;height:100%">
            <div class="bpx-player-video-perch" style="width:100%;height:100%">
              <video id="v" src="/r3-seek.webm" muted preload="auto" style="width:100%;height:100%"></video>
            </div>
            <div class="bpx-player-control-wrap">
              <div class="bpx-player-control-bottom" style="display:flex;height:40px">
                <div class="bpx-player-control-bottom-right" style="display:flex;align-items:center">
                  <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:32px;height:24px"></div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <canvas id="c1080" width="1920" height="1080"></canvas>
        <script src="/bundle.js"></script>
      </body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const res = await withCustomChromePage(
        chromePath,
        ["--enable-unsafe-webgpu"],
        `http://127.0.0.1:${port}/video/BV1r3verify`,
        async (evalInPage) => {
          return await evalInPage<{
            blobUntouched: boolean
            seekReachedTargetDuringRecapture: boolean
            restoredCurrentTime: number
            cpuCapturedCues: number[]
            hasGpu: boolean
            gpuCapturedCues: number[]
          }>(`(async () => {
            const { BiliShotPlayerController, AdaptiveSubtitleChangeDetector, WebGpuSubtitleDetector } = window.__R3Suite;
            const v = document.getElementById("v");
            if (v.readyState < 2) {
              await new Promise((r) => v.addEventListener("loadeddata", r, { once: true }));
            }

            const seekWait = async (t) => {
              v.currentTime = t;
              await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
            };

            const ctrl = new BiliShotPlayerController();
            await ctrl.init();
            const stitchCtrl = ctrl.stitchController;

            // Capture frame #0 at t = 0.25s, then advance user playhead to t = 2.15s
            await seekWait(0.25);
            await stitchCtrl.addCurrentFrame({ silent: true });
            const frame0 = stitchCtrl.frames[0];
            const origBlob = frame0.blob;

            await seekWait(2.15);
            let seekReachedTargetDuringRecapture = false;
            const onRecaptureSeeked = () => {
              if (Math.abs(v.currentTime - 0.25) < 0.35 && !stitchCtrl.exportInFlight) {
                seekReachedTargetDuringRecapture = true;
                // Flip exportInFlight mid-recapture AFTER video has already seeked to 0.25s!
                stitchCtrl.exportInFlight = true;
              }
            };
            v.addEventListener("seeked", onRecaptureSeeked);
            await stitchCtrl.recaptureFrame(frame0.id);
            v.removeEventListener("seeked", onRecaptureSeeked);
            stitchCtrl.exportInFlight = false;

            const blobUntouched = frame0.blob === origBlob;
            const restoredCurrentTime = v.currentTime;
            ctrl.destroy();

            // === R3-P2-5 in Real Chromium Canvas2D + WebGPU ===
            const c = document.getElementById("c1080");
            const ctx = c.getContext("2d");
            // Use font-independent Latin/digit stroke strings so headless Linux CI runners without CJK
            // fonts installed never collapse distinct sentences into identical .notdef tofu boxes!
            const lines = [
              "NIGHTMARE ALL NIGHT",
              "DREAMT",
              "WOKE UP AT SUNRISE AGAIN TODAY"
            ];
            const paintFruitCue = (cueIdx, bgPhase) => {
              ctx.fillStyle = "#3a2c22";
              ctx.fillRect(0, 0, 1920, 1080);
              // Smooth photographic orange grapefruit + warm cutting-board motion directly behind burned-in subtitle band
              for (let i = 0; i < 5; i++) {
                const gx = 360 + ((i * 260 + bgPhase * 110) % 1200);
                const gy = 890 + ((i * 31 + bgPhase * 17) % 110);
                const grad = ctx.createRadialGradient(gx, gy, 18, gx, gy, 175);
                grad.addColorStop(0, i % 2 === 0 ? "rgba(245, 162, 78, 0.92)" : "rgba(222, 184, 132, 0.88)");
                grad.addColorStop(1, "rgba(58, 44, 34, 0)");
                ctx.fillStyle = grad;
                ctx.fillRect(gx - 180, gy - 180, 360, 360);
              }
              ctx.font = "bold 58px sans-serif";
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.lineJoin = "round";
              ctx.lineWidth = 11;
              ctx.strokeStyle = "#101014";
              ctx.fillStyle = "#fbfbfc";
              ctx.strokeText(lines[cueIdx], 960, 948);
              ctx.fillText(lines[cueIdx], 960, 948);
            };

            const cpuOnly = new AdaptiveSubtitleChangeDetector({
              settleDurationMs: 220,
              minCaptureIntervalMs: 350,
              gpu: undefined
            });
            // Force CPU backend explicitly by passing null adapter
            const cpuDetReal = new AdaptiveSubtitleChangeDetector({
              settleDurationMs: 220,
              minCaptureIntervalMs: 350,
              gpu: { requestAdapter: async () => null }
            });
            void cpuOnly.destroy();

            const cpuCapturedCues = [];
            let tSim = 1000;
            for (let cue = 0; cue < lines.length; cue++) {
              for (let f = 0; f < 10; f++) {
                paintFruitCue(cue, cue * 10 + f);
                const d = await cpuDetReal.evaluateVideo(c, tSim);
                if (d === "capture") cpuCapturedCues.push(cue);
                tSim += 120;
              }
            }
            cpuDetReal.destroy();

            const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
            let hasGpu = false;
            const gpuCapturedCues = [];
            if (adapter) {
              const gpuDet = new WebGpuSubtitleDetector({
                settleDurationMs: 220,
                minCaptureIntervalMs: 350
              });
              hasGpu = await gpuDet.init();
              if (hasGpu) {
                let tGpu = 1000;
                for (let cue = 0; cue < lines.length; cue++) {
                  for (let f = 0; f < 10; f++) {
                    paintFruitCue(cue, cue * 10 + f);
                    const d = await gpuDet.evaluateFrame(c, tGpu);
                    if (d === "capture") gpuCapturedCues.push(cue);
                    tGpu += 120;
                  }
                }
              }
              gpuDet.destroy();
            }

            return {
              blobUntouched,
              seekReachedTargetDuringRecapture,
              restoredCurrentTime,
              cpuCapturedCues,
              hasGpu,
              gpuCapturedCues
            };
          })()`)
        }
      )

      expect(res.blobUntouched).toBe(true)
      expect(res.seekReachedTargetDuringRecapture).toBe(true)
      expect(Math.abs(res.restoredCurrentTime - 2.15)).toBeLessThan(0.25)
      expect(res.cpuCapturedCues).toEqual([0, 1, 2])
      if (res.hasGpu) {
        expect(res.gpuCapturedCues).toEqual([0, 1, 2])
      }
    } finally {
      server.close()
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
      } catch {
        // ignore
      }
    }
  }, 45_000)

  it("R4-N & R4-P2-1..R4-P2-6: 3-state cold-boot DNR reconciliation, similar-prefix subtitle recall (LEVEL 10->18 / WAIT 11->88 / CJK) across CPU & WebGPU, recaptureFrame mid-encode manual-seek/src-swap invalidation, Stitch Capture submenu onboarding-tip hiding, 295x235 fullscreen <=56px micro bar, and 295px restricted compliance banner", async () => {
    // === 1) R4-N: Cold-boot 3-state ("unknown" | "installed" | "absent") + getSessionRules reconciliation ===
    let bootRemoveCalls = 0
    let failFirstBootRemove = true
    const mgrColdFail = createDnrLeaseManager({
      ruleId: 9101,
      runtimeId: "ext_r4_cold",
      timeoutMs: 250,
      getDnrApi: () => ({
        RuleActionType: { MODIFY_HEADERS: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType },
        HeaderOperation: { SET: "set" as chrome.declarativeNetRequest.HeaderOperation },
        ResourceType: {
          XMLHTTPREQUEST: "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType,
          OTHER: "other" as chrome.declarativeNetRequest.ResourceType
        },
        updateSessionRules: async (opts) => {
          if (opts.removeRuleIds?.length) {
            bootRemoveCalls++
            if (failFirstBootRemove) {
              failFirstBootRemove = false
              throw new Error("Cold-boot transient remove failure")
            }
          }
        }
      })
    })
    expect(mgrColdFail.getState().dnrRuleState).toBe("unknown")
    expect(mgrColdFail.getState().dnrInstalled).toBe(false)

    // Cold-boot cleanup fails on first attempt -> state MUST stay "unknown" (NOT "absent") so later release/boot retries!
    await mgrColdFail.clearIdleRuleOnBoot()
    expect(bootRemoveCalls).toBe(1)
    expect(mgrColdFail.getState().dnrRuleState).toBe("unknown")

    await mgrColdFail.releaseDnrLease("unheld_lease_triggers_reconcile")
    expect(bootRemoveCalls).toBe(2)
    expect(mgrColdFail.getState().dnrRuleState).toBe("absent")

    // Cold-boot with getSessionRules() confirming rule 9101 is already absent -> skips redundant removeRuleIds!
    let skippedRemoveCalls = 0
    const mgrColdClean = createDnrLeaseManager({
      ruleId: 9101,
      runtimeId: "ext_r4_clean",
      timeoutMs: 250,
      getDnrApi: () => ({
        RuleActionType: { MODIFY_HEADERS: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType },
        HeaderOperation: { SET: "set" as chrome.declarativeNetRequest.HeaderOperation },
        ResourceType: {
          XMLHTTPREQUEST: "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType,
          OTHER: "other" as chrome.declarativeNetRequest.ResourceType
        },
        getSessionRules: async () => [],
        updateSessionRules: async () => {
          skippedRemoveCalls++
        }
      })
    })
    await mgrColdClean.clearIdleRuleOnBoot()
    expect(skippedRemoveCalls).toBe(0)
    expect(mgrColdClean.getState().dnrRuleState).toBe("absent")
    // Mirror failover retries backupUrl when an edge omits CORS Content-Range (INVALID_CONTENT_RANGE)
    expect(isRetryableCdnGuardCode("INVALID_CONTENT_RANGE")).toBe(true)

    // === 2) R4-P2-1 (Deterministic pixel-rendered CJK same-prefix 1-char change over moving fruit background on CPU) ===
    const renderSamePrefixCjk128 = (
      motionPhase: number,
      chapterNum: 1 | 2
    ): { fine: Uint8Array; sub64: Uint8Array } => {
      const W2 = SUBTITLE_FINE_SAMPLE_WIDTH
      const H2 = SUBTITLE_FINE_SAMPLE_HEIGHT
      const rgba = new Uint8Array(W2 * H2 * 4)
      for (let y = 0; y < H2; y++) {
        for (let x = 0; x < W2; x++) {
          const wave = Math.round(
            108 +
              26 * Math.sin((x + motionPhase * 9) * 0.24 + y * 0.35) +
              10 * Math.cos((x + motionPhase * 5) * 0.14 - y * 0.55)
          )
          const off = (y * W2 + x) * 4
          rgba[off] = Math.max(20, Math.min(225, wave + 18))
          rgba[off + 1] = Math.max(20, Math.min(210, wave))
          rgba[off + 2] = Math.max(20, Math.min(180, wave - 16))
          rgba[off + 3] = 255
        }
      }
      // 7 CJK/digit slots ("第 1/2 章 · 开始了") — 6 of 7 characters are 100% IDENTICAL; ONLY slot #1 changes!
      const core = new Uint8Array(W2 * H2)
      const startX = 28
      const slotW = 10
      for (let s = 0; s < 7; s++) {
        const sx0 = startX + s * slotW
        for (let dy = 0; dy < 10; dy++) {
          const y = 11 + dy
          for (let dx = 1; dx < slotW - 2; dx++) {
            const x = sx0 + dx
            let on = false
            if (s === 1) {
              if (chapterNum === 1) {
                // Narrow vertical stem "1" / "一"
                on = dx === 4 || (dy === 9 && dx >= 2 && dx <= 6)
              } else {
                // Full box/loop character "8" / "二/回" swapping core <-> dark outline!
                on =
                  dy === 0 ||
                  dy === 4 ||
                  dy === 9 ||
                  ((dx === 1 || dx === 6) && dy >= 1 && dy <= 8)
              }
            } else {
              on = ((s * 31 + dx * 17 + dy * 13 + 7) % 5) < 2 || dy === 4
            }
            if (on) core[y * W2 + x] = 1
          }
        }
      }
      for (let y = 9; y <= 22; y++) {
        for (let x = startX - 2; x < startX + 7 * slotW + 2; x++) {
          const off = (y * W2 + x) * 4
          if (core[y * W2 + x]) {
            rgba[off] = 248
            rgba[off + 1] = 248
            rgba[off + 2] = 248
          } else {
            let near = false
            for (let oy = -2; oy <= 2 && !near; oy++) {
              for (let ox = -2; ox <= 2; ox++) {
                if (core[(y + oy) * W2 + (x + ox)]) {
                  near = true
                  break
                }
              }
            }
            if (near) {
              rgba[off] = 15
              rgba[off + 1] = 15
              rgba[off + 2] = 18
            }
          }
        }
      }
      return {
        fine: rgbaToGrayscaleLuma(rgba, W2, H2),
        sub64: rgba2xBoxToGrayscaleLuma(rgba, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT, 0)
      }
    }

    const cjk1 = renderSamePrefixCjk128(0, 1)
    const cjk2 = renderSamePrefixCjk128(2, 2)
    const cjkSim = computeGlyphMaskDice(
      buildSubtitleGlyphMask(cjk1.fine),
      buildSubtitleGlyphMask(cjk2.fine)
    )
    // Global Dice is high (> 0.80 because 6 of 7 characters are identical!), yet maxTileSwap12 >= 6 catches the changed slot!
    expect(cjkSim.dice).toBeGreaterThan(0.8)
    expect(cjkSim.maxTileSwap12).toBeGreaterThanOrEqual(6)

    const cjkDet = new SubtitleChangeDetector({ settleDurationMs: 240, minCaptureIntervalMs: 380 })
    const cjkCaptures: number[] = []
    let tCjk = 1000
    for (let f = 0; f < 8; f++) {
      const fr = renderSamePrefixCjk128(f, 1)
      if (cjkDet.evaluate(fr.sub64, tCjk, 64, 16, null, fr.fine) === "capture") cjkCaptures.push(1)
      tCjk += 120
    }
    for (let f = 0; f < 8; f++) {
      const fr = renderSamePrefixCjk128(f + 8, 2)
      if (cjkDet.evaluate(fr.sub64, tCjk, 64, 16, null, fr.fine) === "capture") cjkCaptures.push(2)
      tCjk += 120
    }
    expect(cjkCaptures).toEqual([1, 2])

    // === 3) Real Chromium E2E for R4-P2-1 (LEVEL 10->18 & WAIT 11->88 on CPU + WebGPU), R4-P2-3, R4-P2-4, R4-P2-5 & R4-P2-6 ===
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const tmpDir = mkdtempSync(join(tmpdir(), "bs-r4-suite-"))
    const webmPath = join(tmpDir, "r4-seek.webm")
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=15:duration=3",
        "-c:v",
        "libvpx",
        "-g",
        "5",
        "-b:v",
        "200k",
        webmPath
      ],
      { stdio: "ignore" }
    )
    const webmBuf = readFileSync(webmPath)

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
          import { AdaptiveSubtitleChangeDetector, WebGpuSubtitleDetector } from "./src/core/subtitle-change-detector.ts";
          import { evaluateClipCompliance } from "./src/core/clipper/compliance.ts";
          import { setLocaleOverride } from "./src/shared/i18n.ts";
          (window as any).__R4Browser = { BiliShotPlayerController, AdaptiveSubtitleChangeDetector, WebGpuSubtitleDetector, evaluateClipCompliance, setLocaleOverride };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome113",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      const u = req.url || "/"
      if (u.startsWith("/bundle.js")) {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      if (u.startsWith("/r4-seek.webm") || u.startsWith("/r4-alt.webm")) {
        res.writeHead(200, {
          "Content-Type": "video/webm",
          "Content-Length": String(webmBuf.byteLength),
          "Accept-Ranges": "bytes"
        })
        res.end(webmBuf)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;min-height:220vh;background:#111">
        <h1 class="video-title">R4 Verification</h1>
        <div id="bilibili-player" class="bpx-player-container" style="position:relative;min-width:668px;width:668px;height:420px;background:#000">
          <div class="bpx-player-video-area" style="position:relative;width:100%;height:100%">
            <div class="bpx-player-video-wrap" style="width:100%;height:385px">
              <video id="v" src="/r4-seek.webm" muted preload="auto" playsinline style="width:100%;height:100%"></video>
            </div>
            <div class="bpx-player-subtitle-wrap" style="position:absolute;bottom:56px;left:0;right:0;text-align:center">
              <span class="bpx-player-subtitle-panel-text" id="cc" style="display:none;padding:4px 12px;color:#fff;font-size:18px"></span>
            </div>
            <div class="bpx-player-progress-wrap" style="position:absolute;left:0;right:0;bottom:35px;height:8px"></div>
            <div class="bpx-player-control-bottom" style="position:absolute;bottom:0;left:0;right:0;height:35px;display:flex;justify-content:flex-end">
              <div class="bpx-player-control-bottom-right" style="display:flex;height:35px;align-items:center">
                <div class="bpx-player-ctrl-subtitle">
                  <div class="bpx-player-ctrl-subtitle-close-switch bpx-state-active" id="cc-close-sw"></div>
                </div>
                <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
              </div>
            </div>
          </div>
        </div>
        <canvas id="cSim" width="1920" height="1080"></canvas>
        <script src="/bundle.js"></script>
      </body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        ["--enable-unsafe-webgpu"],
        `http://127.0.0.1:${port}/video/BV1nJ411J7bF`,
        async (evalInPage, sendCdp, sid) => {
          // --- Part A: R4-P2-1 (LEVEL 10 -> LEVEL 18 & WAIT 11 -> WAIT 88 on CPU + WebGPU) & R4-P2-3 (recaptureFrame mid-encode manual seek & source swap) ---
          const partA = await evalInPage<{
            hasGpu: boolean
            cpuLevelPair: number[]
            cpuWaitPair: number[]
            gpuLevelPair: number[]
            gpuWaitPair: number[]
            manualSeekMidEncodeKeptOrigBlob: boolean
            manualSeekMidEncodePreservedUserTime: boolean
            srcSwapMidEncodeKeptOrigBlob: boolean
          }>(`(async () => {
            const { BiliShotPlayerController, AdaptiveSubtitleChangeDetector, WebGpuSubtitleDetector } = window.__R4Browser;
            document.documentElement.style.overflowY = "scroll";

            const c = document.getElementById("cSim");
            const ctx = c.getContext("2d");
            const paintSimilarCue = (text, motionStep) => {
              ctx.fillStyle = "#352920";
              ctx.fillRect(0, 0, 1920, 1080);
              for (let i = 0; i < 5; i++) {
                const gx = 340 + ((i * 250 + motionStep * 85) % 1240);
                const gy = 890 + ((i * 29 + motionStep * 15) % 105);
                const g = ctx.createRadialGradient(gx, gy, 15, gx, gy, 170);
                g.addColorStop(0, i % 2 === 0 ? "rgba(240, 158, 76, 0.90)" : "rgba(218, 180, 128, 0.86)");
                g.addColorStop(1, "rgba(53, 41, 32, 0)");
                ctx.fillStyle = g;
                ctx.fillRect(gx - 175, gy - 175, 350, 350);
              }
              ctx.font = "bold 104px monospace";
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.lineJoin = "round";
              ctx.lineWidth = 22;
              ctx.strokeStyle = "#0e0e12";
              ctx.fillStyle = "#fcfcfd";
              ctx.strokeText(text, 960, 950);
              ctx.fillText(text, 960, 950);
            };

            const runPairCpu = async (pair) => {
              const det = new AdaptiveSubtitleChangeDetector({
                settleDurationMs: 260,
                minCaptureIntervalMs: 450,
                gpu: { requestAdapter: async () => null }
              });
              const caps = [];
              const timeline = [
                [0, 0, 1000],
                [0, 1, 1320],
                [0, 2, 1550],
                [1, 3, 1850],
                [1, 4, 2180],
                [1, 5, 2500]
              ];
              for (const [idx, mStep, t] of timeline) {
                paintSimilarCue(pair[idx], mStep);
                if ((await det.evaluateVideo(c, t)) === "capture") caps.push(idx);
              }
              det.destroy();
              return caps;
            };

            const cpuLevelPair = await runPairCpu(["LEVEL 10", "LEVEL 18"]);
            const cpuWaitPair = await runPairCpu(["WAIT 11", "WAIT 88"]);

            const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
            let hasGpu = false;
            let gpuLevelPair = [];
            let gpuWaitPair = [];
            if (adapter) {
              const runPairGpu = async (pair) => {
                const det = new WebGpuSubtitleDetector({
                  settleDurationMs: 260,
                  minCaptureIntervalMs: 450
                });
                const ok = await det.init();
                if (!ok) {
                  det.destroy();
                  return null;
                }
                const caps = [];
                const timeline = [
                  [0, 0, 1000],
                  [0, 1, 1320],
                  [0, 2, 1550],
                  [1, 3, 1850],
                  [1, 4, 2180],
                  [1, 5, 2500]
                ];
                for (const [idx, mStep, t] of timeline) {
                  paintSimilarCue(pair[idx], mStep);
                  if ((await det.evaluateFrame(c, t)) === "capture") caps.push(idx);
                }
                det.destroy();
                return caps;
              };
              const g1 = await runPairGpu(["LEVEL 10", "LEVEL 18"]);
              const g2 = await runPairGpu(["WAIT 11", "WAIT 88"]);
              if (g1 && g2) {
                hasGpu = true;
                gpuLevelPair = g1;
                gpuWaitPair = g2;
              }
            }

            // R4-P2-3: recaptureFrame mid-encode manual seek & source replacement invalidation!
            const v = document.getElementById("v");
            if (v.readyState < 2) {
              await new Promise((r) => v.addEventListener("loadeddata", r, { once: true }));
            }
            const seekWait = async (sec) => {
              v.currentTime = sec;
              await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
            };

            const ctrl = new BiliShotPlayerController();
            await ctrl.init();
            ctrl.clipController.getComplianceStatus = () =>
              window.__R4Browser.evaluateClipCompliance({
                url: "https://www.bilibili.com" + window.location.pathname,
                hasMediaKeys: false,
                isDrmFlag: false,
                hasPlayableVideo: true
              });
            ctrl.clipController.verifyCurrentMediaNow = async () => null;
            ctrl.clipController.refreshQuickSavePermissionHint = async () => {};
            window.__r4Ctrl = ctrl;
            const stitchCtrl = ctrl.stitchController;

            await seekWait(0.25);
            await stitchCtrl.addCurrentFrame({ silent: true });
            const frame0 = stitchCtrl.frames[0];
            const origBlob = frame0.blob;

            await seekWait(2.20);
            // Intercept Worker.prototype.postMessage("ENCODE") so user manual seek (<0.6s / arbitrary target)
            // occurs genuinely DURING the async Web Worker PNG encode await!
            const origWorkerPost = Worker.prototype.postMessage;
            let hookedOnce = false;
            Worker.prototype.postMessage = function (msg, transfer) {
              if (!hookedOnce && msg && typeof msg === "object" && msg.type === "ENCODE") {
                hookedOnce = true;
                v.currentTime = 1.45;
                setTimeout(() => {
                  origWorkerPost.call(this, msg, transfer);
                }, 35);
                return;
              }
              return origWorkerPost.call(this, msg, transfer);
            };
            await stitchCtrl.recaptureFrame(frame0.id);
            Worker.prototype.postMessage = origWorkerPost;
            if (v.seeking) {
              await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
            }
            const manualSeekMidEncodeKeptOrigBlob = frame0.blob === origBlob;
            const manualSeekMidEncodePreservedUserTime = Math.abs(v.currentTime - 1.45) < 0.25;

            // Source swap mid-encode: swap v.src while Worker ENCODE is awaiting -> must NOT overwrite frame0.blob!
            let swappedOnce = false;
            Worker.prototype.postMessage = function (msg, transfer) {
              if (!swappedOnce && msg && typeof msg === "object" && msg.type === "ENCODE") {
                swappedOnce = true;
                v.src = "/r4-alt.webm";
                setTimeout(() => {
                  origWorkerPost.call(this, msg, transfer);
                }, 35);
                return;
              }
              return origWorkerPost.call(this, msg, transfer);
            };
            await stitchCtrl.recaptureFrame(frame0.id);
            Worker.prototype.postMessage = origWorkerPost;
            const srcSwapMidEncodeKeptOrigBlob = frame0.blob === origBlob;
            v.src = "/r4-seek.webm";
            await new Promise((r) => v.addEventListener("loadeddata", r, { once: true }));

            return {
              hasGpu,
              cpuLevelPair,
              cpuWaitPair,
              gpuLevelPair,
              gpuWaitPair,
              manualSeekMidEncodeKeptOrigBlob,
              manualSeekMidEncodePreservedUserTime,
              srcSwapMidEncodeKeptOrigBlob
            };
          })()`)

          // --- Part B: R4-P2-4 (EN 390px & ZH 295px Stitch Capture submenu hides onboarding tip & Capture btn hits true) ---
          const panelChecks: Array<{
            locale: "en" | "zh"
            vw: number
            tipVisibleBeforeWidth: number
            tipHiddenWhenCaptureSubmenuOpen: boolean
            retroCaptureBtnHit: boolean
          }> = []
          for (const [locale, vw] of [
            ["en", 390],
            ["zh", 295]
          ] as const) {
            await sendCdp(
              "Emulation.setDeviceMetricsOverride",
              { width: vw, height: 680, deviceScaleFactor: 1, mobile: false },
              sid
            )
            const pc = await evalInPage<{
              tipVisibleBeforeWidth: number
              tipHiddenWhenCaptureSubmenuOpen: boolean
              retroCaptureBtnHit: boolean
            }>(`(async () => {
              const { setLocaleOverride } = window.__R4Browser;
              const ctrl = window.__r4Ctrl;
              setLocaleOverride(${JSON.stringify(locale)});
              ctrl.refreshAllUiLocale();
              ctrl.clipController.close();
              ctrl.stitchController.clearQueue({ allowUndo: false, silent: true });
              window.dispatchEvent(new Event("resize"));
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

              // Mount unread first-run onboarding tip BEFORE opening Stitch Capture submenu!
              ctrl.settings.onboardingTipSeen = false;
              const anchor = document.querySelector(".bpx-player-ctrl-bilishot-split");
              if (anchor) ctrl.maybeShowOnboardingTip(anchor);
              ctrl.positionOnboardingTip();
              await new Promise((r) => requestAnimationFrame(() => r()));
              const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
              const tip = shadow.querySelector(".bs-onboard-tip");
              const tipBeforeRect = tip && !tip.hidden ? tip.getBoundingClientRect() : null;
              const tipVisibleBeforeWidth = tipBeforeRect ? tipBeforeRect.width : 0;

              // Simulate Shift+S (add first frame -> capsule visible) then click Capture / 采集方式 submenu!
              await ctrl.stitchController.addCurrentFrame({ silent: true });
              await new Promise((r) => requestAnimationFrame(() => r()));
              const modeBtn = shadow.querySelector('[data-role="stitch-capture-mode-btn"]');
              if (modeBtn) modeBtn.click();
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

              const tipHiddenWhenCaptureSubmenuOpen = Boolean(tip && tip.hidden);
              const retroBtn = shadow.querySelector('[data-role="retro-capture-btn"], [data-role="stitch-capture-panel"] button.bs-btn');
              let retroCaptureBtnHit = false;
              if (retroBtn) {
                const r = retroBtn.getBoundingClientRect();
                const hit = shadow.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                retroCaptureBtnHit = Boolean(r.width > 0 && r.height > 0 && hit && (hit === retroBtn || retroBtn.contains(hit)));
              }
              if (modeBtn) modeBtn.click();
              await new Promise((r) => requestAnimationFrame(() => r()));
              return {
                tipVisibleBeforeWidth,
                tipHiddenWhenCaptureSubmenuOpen,
                retroCaptureBtnHit
              };
            })()`)
            panelChecks.push({ locale, vw, ...pc })
          }

          // --- Part C: R4-P2-6 (295px Restricted Bangumi & Cheese Compliance Banner: right <= clientWidth, tip hidden, Close hit true, 0 export controls) ---
          await sendCdp(
            "Emulation.setDeviceMetricsOverride",
            { width: 295, height: 680, deviceScaleFactor: 1, mobile: false },
            sid
          )
          const complianceChecks = await evalInPage<
            Array<{
              route: string
              category: string
              clientWidth: number
              tipVisibleBeforeWidth: number
              tipHiddenWhenBannerOpen: boolean
              bannerLeft: number
              bannerRight: number
              hasExportBtn: boolean
              closeBtnHit: boolean
              closedCleanly: boolean
            }>
          >(`(async () => {
            const ctrl = window.__r4Ctrl;
            const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
            ctrl.stitchController.clearQueue({ allowUndo: false, silent: true });
            const results = [];

            for (const route of ["/bangumi/play/ss41410", "/cheese/play/ss288"]) {
              history.replaceState(null, "", route);
              const comp = ctrl.clipController.getComplianceStatus();
              ctrl.clipController.close();
              ctrl.settings.onboardingTipSeen = false;
              const anchor = document.querySelector(".bpx-player-ctrl-bilishot-split");
              if (anchor) ctrl.maybeShowOnboardingTip(anchor);
              ctrl.positionOnboardingTip();
              await new Promise((r) => requestAnimationFrame(() => r()));

              const cw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
              const tip = shadow.querySelector(".bs-onboard-tip");
              const tb = tip && !tip.hidden ? tip.getBoundingClientRect() : null;
              const tipVisibleBeforeWidth = tb ? tb.width : 0;

              ctrl.clipController.show();
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

              const banner = shadow.querySelector('[data-role="clip-compliance-banner"]');
              const br = banner ? banner.getBoundingClientRect() : null;
              const tipHiddenWhenBannerOpen = Boolean(tip && tip.hidden);
              const hasExportBtn = Boolean(shadow.querySelector('[data-role="clip-export-btn"]'));
              const closeBtn = banner ? banner.querySelector('[data-role="clip-close-btn"]') : null;
              let closeBtnHit = false;
              if (closeBtn) {
                const cr = closeBtn.getBoundingClientRect();
                const inBounds = cr.width > 0 && cr.height > 0 && cr.left >= 0 && cr.right <= cw + 0.5;
                const hit = shadow.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
                closeBtnHit = Boolean(inBounds && hit && (hit === closeBtn || closeBtn.contains(hit)));
                closeBtn.click();
              }
              await new Promise((r) => requestAnimationFrame(() => r()));
              const closedCleanly = !shadow.querySelector('[data-role="clip-compliance-banner"]');
              results.push({
                route,
                category: comp.category,
                clientWidth: cw,
                tipVisibleBeforeWidth,
                tipHiddenWhenBannerOpen,
                bannerLeft: br ? br.left : -1,
                bannerRight: br ? br.right : 9999,
                hasExportBtn,
                closeBtnHit,
                closedCleanly
              });
            }
            history.replaceState(null, "", "/video/BV1nJ411J7bF");
            return results;
          })()`)

          // --- Part D: R4-P2-5 & R1-N-3 (Fullscreen 930x235 & 295x235 micro <= 56px vs expanded in EN & ZH, top & bottom dock, 0 overlap with auto badge) ---
          const microChecks: Array<{
            locale: "en" | "zh"
            vw: number
            dock: "bottom" | "top"
            actualDockEdge: string
            clientWidth: number
            badgeMounted: boolean
            collapsedHeight: number
            collapsedRight: number
            overlapAreaWithBadge: number
            dockHit: boolean
            expandHit: boolean
            closeHit: boolean
            saveHit: boolean
            expandedAttrAfterClick: string
            expandedHeight: number
          }> = []
          for (const locale of ["en", "zh"] as const) {
            for (const vw of [930, 295]) {
              await sendCdp(
                "Emulation.setDeviceMetricsOverride",
                { width: vw, height: 235, deviceScaleFactor: 1, mobile: false },
                sid
              )
              const mRows = await evalInPage<
                Array<{
                  dock: "bottom" | "top"
                  actualDockEdge: string
                  clientWidth: number
                  badgeMounted: boolean
                  collapsedHeight: number
                  collapsedRight: number
                  overlapAreaWithBadge: number
                  dockHit: boolean
                  expandHit: boolean
                  closeHit: boolean
                  saveHit: boolean
                  expandedAttrAfterClick: string
                  expandedHeight: number
                }>
              >(`(async () => {
                const { setLocaleOverride } = window.__R4Browser;
                const ctrl = window.__r4Ctrl;
                setLocaleOverride(${JSON.stringify(locale)});
                ctrl.refreshAllUiLocale();

                // Size player container to fill the fullscreen 235px viewport (matching real requestFullscreen)!
                window.scrollTo(0, 0);
                const player = document.getElementById("bilibili-player");
                player.style.position = "fixed";
                player.style.inset = "0px";
                player.style.minWidth = "0px";
                player.style.width = "100%";
                player.style.height = "235px";
                document.body.style.minHeight = "235px";
                document.documentElement.style.overflowY = "hidden";
                Object.defineProperty(document, "fullscreenElement", {
                  configurable: true,
                  get: () => player
                });

                // Arm Stitch auto-capture so compact badge is simultaneously mounted!
                if (ctrl.stitchController.frames.length === 0) {
                  await ctrl.stitchController.addCurrentFrame({ silent: true });
                }
                if (!ctrl.stitchController.isAutoCaptureArmed()) {
                  ctrl.stitchController.toggleAutoCapture();
                }

                ctrl.clipController.dockPreference = "bottom";
                ctrl.clipController.show();
                window.dispatchEvent(new Event("resize"));
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

                const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
                const cw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
                const hitTest = (btn) => {
                  if (!btn || btn.hidden) return false;
                  const r = btn.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0 || r.left < -0.5 || r.right > cw + 0.5 || r.top < -0.5 || r.bottom > 235.5) {
                    return false;
                  }
                  const h = shadow.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                  return Boolean(h && (h === btn || btn.contains(h)));
                };

                const rows = [];
                for (const dock of ["bottom", "top"]) {
                  if (dock === "top") {
                    const dBtn = shadow.querySelector('[data-role="clip-dock-toggle-btn"]');
                    if (dBtn) dBtn.click();
                    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                  }
                  const bar = shadow.querySelector(".bs-clip-bar");
                  const badge = shadow.querySelector('[data-role="stitch-compact-badge"]');
                  const br = bar.getBoundingClientRect();
                  const bdr = badge ? badge.getBoundingClientRect() : null;
                  let overlapAreaWithBadge = 0;
                  if (bdr && bdr.width > 0 && bdr.height > 0) {
                    const ox = Math.max(0, Math.min(br.right, bdr.right) - Math.max(br.left, bdr.left));
                    const oy = Math.max(0, Math.min(br.bottom, bdr.bottom) - Math.max(br.top, bdr.top));
                    overlapAreaWithBadge = ox * oy;
                  }

                  const dockBtn = bar.querySelector('[data-role="clip-dock-toggle-btn"]');
                  const expandBtn = bar.querySelector('[data-role="clip-micro-expand-btn"]');
                  const closeBtn = bar.querySelector('[data-role="clip-close-btn"]');
                  const saveBtn = bar.querySelector('[data-role="clip-export-btn"]');
                  const dockHit = hitTest(dockBtn);
                  const expandHit = hitTest(expandBtn);
                  const closeHit = hitTest(closeBtn);
                  const saveHit = hitTest(saveBtn);

                  // Expand and verify aria-expanded="true", then collapse back!
                  expandBtn.click();
                  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                  const expandedAttrAfterClick = expandBtn.getAttribute("aria-expanded") || "";
                  const expandedHeight = bar.getBoundingClientRect().height;
                  expandBtn.click();
                  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

                  rows.push({
                    dock,
                    actualDockEdge: bar.dataset.dockEdge || "",
                    clientWidth: cw,
                    badgeMounted: Boolean(bdr && bdr.width > 0 && bdr.height > 0),
                    collapsedHeight: br.height,
                    collapsedRight: br.right,
                    overlapAreaWithBadge,
                    dockHit,
                    expandHit,
                    closeHit,
                    saveHit,
                    expandedAttrAfterClick,
                    expandedHeight
                  });
                }

                ctrl.clipController.close();
                ctrl.stitchController.stopAutoCapture();
                player.style.position = "relative";
                player.style.inset = "";
                delete document.fullscreenElement;
                return rows;
              })()`)
              for (const r of mRows) {
                microChecks.push({ locale, vw, ...r })
              }
            }
          }

          await evalInPage<void>(`window.__r4Ctrl.destroy()`)
          return { partA, panelChecks, complianceChecks, microChecks }
        }
      )

      // Assertions for Part A (R4-P2-1 & R4-P2-3)
      expect(out.partA.cpuLevelPair).toEqual([0, 1])
      expect(out.partA.cpuWaitPair).toEqual([0, 1])
      if (out.partA.hasGpu) {
        expect(out.partA.gpuLevelPair).toEqual([0, 1])
        expect(out.partA.gpuWaitPair).toEqual([0, 1])
      }
      expect(out.partA.manualSeekMidEncodeKeptOrigBlob).toBe(true)
      expect(out.partA.manualSeekMidEncodePreservedUserTime).toBe(true)
      expect(out.partA.srcSwapMidEncodeKeptOrigBlob).toBe(true)

      // Assertions for Part B (R4-P2-4)
      for (const pc of out.panelChecks) {
        expect(pc.tipVisibleBeforeWidth).toBeGreaterThanOrEqual(180)
        expect(pc.tipHiddenWhenCaptureSubmenuOpen).toBe(true)
        expect(pc.retroCaptureBtnHit).toBe(true)
      }

      // Assertions for Part C (R4-P2-6)
      expect(out.complianceChecks.map((cc) => cc.category)).toEqual(["bangumi", "cheese"])
      for (const cc of out.complianceChecks) {
        expect(cc.tipVisibleBeforeWidth).toBeGreaterThanOrEqual(180)
        expect(cc.tipHiddenWhenBannerOpen).toBe(true)
        expect(cc.bannerLeft).toBeGreaterThanOrEqual(0)
        expect(cc.bannerRight).toBeLessThanOrEqual(cc.clientWidth + 0.5)
        expect(cc.hasExportBtn).toBe(false)
        expect(cc.closeBtnHit).toBe(true)
        expect(cc.closedCleanly).toBe(true)
      }

      // Assertions for Part D (R4-P2-5 & R1-N-3)
      for (const mc of out.microChecks) {
        expect(mc.actualDockEdge).toBe(mc.dock)
        expect(mc.badgeMounted).toBe(true)
        expect(mc.collapsedHeight).toBeLessThanOrEqual(56)
        expect(mc.collapsedRight).toBeLessThanOrEqual(mc.clientWidth + 0.5)
        expect(mc.overlapAreaWithBadge).toBe(0)
        expect(mc.dockHit).toBe(true)
        expect(mc.expandHit).toBe(true)
        expect(mc.closeHit).toBe(true)
        expect(mc.saveHit).toBe(true)
        expect(mc.expandedAttrAfterClick).toBe("true")
        expect(mc.expandedHeight).toBeGreaterThan(mc.collapsedHeight)
      }
      } finally {
      server.close()
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
      } catch {
        // ignore
      }
    }
  }, 60_000)
})

describe("Round 5 Review Remediation Suite: R5-P2-1, R5-P2-2 & R5-N Standalone Regression Cases", () => {
  it("R5-N-1: end-to-end INVALID_CONTENT_RANGE mirror failover aborts missing/corrupt Content-Range before body read and produces decodable MP4 via backupUrl across SW & delegated paths", async () => {
    // 0) Cold-boot getSessionRules() confirming rule 9101 is present + transient removeRuleIds failure -> state becomes "installed" (not "absent")
    let coldInstalledRemoves = 0
    let failInstalledBootOnce = true
    const mgrColdInstalled = createDnrLeaseManager({
      ruleId: 9101,
      runtimeId: "ext_r5_cold_installed",
      timeoutMs: 250,
      getDnrApi: () => ({
        RuleActionType: { MODIFY_HEADERS: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType },
        HeaderOperation: { SET: "set" as chrome.declarativeNetRequest.HeaderOperation },
        ResourceType: {
          XMLHTTPREQUEST: "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType,
          OTHER: "other" as chrome.declarativeNetRequest.ResourceType
        },
        getSessionRules: async () => [{ id: 9101 } as chrome.declarativeNetRequest.Rule],
        updateSessionRules: async (opts) => {
          if (opts.removeRuleIds?.length) {
            coldInstalledRemoves++
            if (failInstalledBootOnce) {
              failInstalledBootOnce = false
              throw new Error("Transient boot remove failure after getSessionRules confirmed 9101")
            }
          }
        }
      })
    })
    await mgrColdInstalled.clearIdleRuleOnBoot()
    expect(coldInstalledRemoves).toBe(1)
    expect(mgrColdInstalled.getState().dnrRuleState).toBe("installed")
    expect(mgrColdInstalled.getState().dnrInstalled).toBe(true)
    await mgrColdInstalled.releaseDnrLease("reconcile_after_boot_fail")
    expect(coldInstalledRemoves).toBe(2)
    expect(mgrColdInstalled.getState().dnrRuleState).toBe("absent")

    // 1) Generate real 3s H.264 + AAC DASH fMP4 streams with global_sidx
    const tmpDir = mkdtempSync(join(tmpdir(), "bs-r5-failover-"))
    const origChrome = (globalThis as Record<string, unknown>).chrome
    try {
      const vPath = join(tmpDir, "v.m4s")
      const aPath = join(tmpDir, "a.m4s")
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=duration=3:size=320x180:rate=15",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-g",
          "15",
          "-keyint_min",
          "15",
          "-sc_threshold",
          "0",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+global_sidx",
          "-f",
          "mp4",
          vPath
        ],
        { stdio: "ignore" }
      )
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=3",
          "-c:a",
          "aac",
          "-b:a",
          "96k",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+global_sidx",
          "-frag_duration",
          "1000000",
          "-f",
          "mp4",
          aPath
        ],
        { stdio: "ignore" }
      )
      const vBytes = new Uint8Array(readFileSync(vPath))
      const aBytes = new Uint8Array(readFileSync(aPath))
      const vBoxes = parseBoxes(vBytes)
      const aBoxes = parseBoxes(aBytes)
      const vMoov = vBoxes.find((b) => b.type === "moov")!
      const vSidx = vBoxes.find((b) => b.type === "sidx")!
      const aMoov = aBoxes.find((b) => b.type === "moov")!
      const aSidx = aBoxes.find((b) => b.type === "sidx")!

      const vPrimary = "https://upos-sz-estgcos.bilivideo.com/upgcxcode/r5-v.m4s"
      const vBackup = "https://upos-sz-mirror08c.bilivideo.com/upgcxcode/r5-v.m4s"
      const aPrimary = "https://upos-sz-estgcos.bilivideo.com/upgcxcode/r5-a.m4s"
      const aBackup = "https://upos-sz-mirror08c.bilivideo.com/upgcxcode/r5-a.m4s"

      const runEndToEndFailover = async (mode: "sw-direct" | "delegated") => {
        let primaryHits = 0
        let backupHits = 0
        let corruptBodyReads = 0
        let corruptBodyCancels = 0

        const makeMockFetch = (): typeof fetch =>
          (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            const headers = new Headers(init?.headers)
            const rangeHdr = headers.get("range") || ""
            const m = /^bytes=(\d+)-(\d+)$/i.exec(rangeHdr.trim())
            const start = m ? Number(m[1]) : 0
            const end = m ? Number(m[2]) : 0

            if (url === vPrimary || url === aPrimary) {
              primaryHits++
              const respHeaders: Record<string, string> =
                primaryHits % 2 === 1
                  ? { "Content-Length": String(end - start + 1) } // Missing Content-Range (e.g. unexposed CORS header)
                  : {
                      "Content-Range": "bytes 999999-999999/1", // Corrupt mismatched Content-Range
                      "Content-Length": "1"
                    }
              const poisonedStream = new ReadableStream<Uint8Array>(
                {
                  pull(controller) {
                    corruptBodyReads++
                    controller.enqueue(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
                    controller.close()
                  },
                  cancel() {
                    corruptBodyCancels++
                  }
                },
                { highWaterMark: 0 }
              )
              return new Response(poisonedStream, { status: 206, headers: respHeaders })
            }

            if (url === vBackup || url === aBackup) {
              backupHits++
              const src = url === vBackup ? vBytes : aBytes
              const clampedEnd = Math.min(end, src.byteLength - 1)
              const slice = src.slice(start, clampedEnd + 1)
              return new Response(slice, {
                status: 206,
                headers: {
                  "Content-Range": `bytes ${start}-${clampedEnd}/${src.byteLength}`,
                  "Content-Length": String(slice.byteLength)
                }
              })
            }

            return new Response("Not Found", { status: 404 })
          }) as typeof fetch

        const mockFetch = makeMockFetch()
        const origGlobalFetch = globalThis.fetch
        if (mode === "delegated") {
          globalThis.fetch = mockFetch
        }

        try {
          ;(globalThis as Record<string, unknown>).chrome = {
            runtime: {
              connect: () => {
                const clientMsgListeners = new Set<(m: unknown) => void>()
                const clientDiscListeners = new Set<() => void>()
                const bgMsgListeners = new Set<(m: unknown) => void>()
                const bgDiscListeners = new Set<() => void>()

                const bgPort: MinimalPort = {
                  postMessage: (m) => {
                    queueMicrotask(() => {
                      for (const fn of clientMsgListeners) fn(m)
                    })
                  },
                  disconnect: () => {
                    for (const fn of clientDiscListeners) fn()
                  },
                  onMessage: { addListener: (fn) => bgMsgListeners.add(fn) },
                  onDisconnect: { addListener: (fn) => bgDiscListeners.add(fn) }
                }

                attachClipFetchPortHandler(bgPort, {
                  hasClipPermissions: async () => true,
                  resolveGrant: async () =>
                    ({
                      grantId: "gr_r5_e2e",
                      bvid: "BV1r5e2e",
                      cid: 1,
                      partNumber: 1,
                      issuedAt: Date.now(),
                      expiresAt: Date.now() + 60_000,
                      allowedUrls: new Set([vPrimary, vBackup, aPrimary, aBackup])
                    }) as never,
                  acquireDnrLease: async () => {
                    if (mode === "delegated") {
                      const err = new Error("DNR unavailable") as Error & { code?: string }
                      err.code = PORT_ERROR_DNR_UNAVAILABLE
                      throw err
                    }
                  },
                  releaseDnrLease: async () => {},
                  registerActiveAbort: () => {},
                  unregisterActiveAbort: () => {},
                  fetchImpl: mockFetch
                })

                return {
                  name: "bilishot-clip-fetch",
                  postMessage: (m: unknown) => {
                    queueMicrotask(() => {
                      for (const fn of bgMsgListeners) fn(m)
                    })
                  },
                  disconnect: () => {
                    for (const fn of bgDiscListeners) fn()
                  },
                  onMessage: { addListener: (fn: (m: unknown) => void) => clientMsgListeners.add(fn) },
                  onDisconnect: { addListener: (fn: () => void) => clientDiscListeners.add(fn) }
                } as unknown as chrome.runtime.Port
              }
            }
          }

          const res = await clipDashStreamToMp4({
            grantId: "gr_r5_e2e",
            playInfo: {
              pageUrl: "https://www.bilibili.com/video/BV1r5e2e",
              bvid: "BV1r5e2e",
              cid: 1,
              routeGeneration: 1,
              durationSec: 3,
              isDrm: false,
              capturedAt: Date.now(),
              dash: {
                durationSec: 3,
                rawHadAudio: true,
                video: [
                  {
                    id: 80,
                    baseUrl: vPrimary,
                    backupUrls: [vBackup],
                    codecs: "avc1.64001e",
                    mimeType: "video/mp4",
                    width: 320,
                    height: 180,
                    initializationRange: `0-${vMoov.end - 1}`,
                    indexRange: `${vSidx.offset}-${vSidx.end - 1}`
                  }
                ],
                audio: [
                  {
                    id: 30280,
                    baseUrl: aPrimary,
                    backupUrls: [aBackup],
                    codecs: "mp4a.40.2",
                    mimeType: "audio/mp4",
                    initializationRange: `0-${aMoov.end - 1}`,
                    indexRange: `${aSidx.offset}-${aSidx.end - 1}`
                  }
                ]
              }
            },
            videoWidth: 320,
            videoHeight: 180,
            startSec: 0.3,
            endSec: 2.2
          })

          const outMp4 = join(tmpDir, `out-${mode}.mp4`)
          writeFileSync(outMp4, Buffer.from(await res.blob.arrayBuffer()))
          const decodeCheck = spawnSync(
            "ffmpeg",
            ["-v", "error", "-xerror", "-i", outMp4, "-f", "null", "-"],
            { encoding: "utf8" }
          )
          const probeOut = execFileSync(
            "ffprobe",
            [
              "-v",
              "error",
              "-show_entries",
              "stream=codec_type",
              "-of",
              "csv=p=0",
              outMp4
            ],
            { encoding: "utf8" }
          )

          expect(corruptBodyReads).toBe(0)
          expect(corruptBodyCancels).toBe(primaryHits)
          expect(primaryHits).toBeGreaterThanOrEqual(2)
          expect(backupHits).toBeGreaterThanOrEqual(4)
          expect(decodeCheck.status).toBe(0)
          expect(decodeCheck.stderr.trim()).toBe("")
          expect(probeOut).toContain("video")
          expect(probeOut).toContain("audio")
        } finally {
          globalThis.fetch = origGlobalFetch
        }
      }

      await runEndToEndFailover("sw-direct")
      await runEndToEndFailover("delegated")
    } finally {
      ;(globalThis as Record<string, unknown>).chrome = origChrome
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
    }
  })

  it("R5-N-2: ClipFetchSession rejects DELEGATE_FETCH with missing/empty delegateToken (0 network fetches) and requires matching delegateToken on ABORT_DELEGATED", async () => {
    const origChrome = (globalThis as Record<string, unknown>).chrome
    const postedByClient: Array<Record<string, unknown>> = []
    const clientMsgListeners = new Set<(m: unknown) => void>()

    ;(globalThis as Record<string, unknown>).chrome = {
      runtime: {
        connect: () =>
          ({
            name: "bilishot-clip-fetch",
            postMessage: (m: unknown) => {
              postedByClient.push(m as Record<string, unknown>)
            },
            disconnect: () => {},
            onMessage: { addListener: (fn: (m: unknown) => void) => clientMsgListeners.add(fn) },
            onDisconnect: { addListener: () => {} }
          }) as unknown as chrome.runtime.Port
      }
    }

    const emitFromBackground = (msg: Record<string, unknown>) => {
      for (const fn of clientMsgListeners) fn(msg)
    }

    try {
      let fetchCalls = 0
      const activeSignalBox: { current: AbortSignal | null } = { current: null }
      const mockFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls++
        activeSignalBox.current = init?.signal ?? null
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("Aborted", "AbortError"))
            },
            { once: true }
          )
        })
      }) as typeof fetch

      const session = new ClipFetchSession("gr_r5_tok", mockFetch)
      const mediaUrl = "https://upos-sz-mirror08c.bilivideo.com/upgcxcode/r5.m4s"

      // 1) Missing delegateToken on DELEGATE_FETCH -> rejects with INVALID_DELEGATE_TOKEN, 0 fetches, 0 DELEGATE_SETTLED
      const pMissing = session.fetchRange(mediaUrl, 0, 63, new AbortController().signal)
      const req1 = postedByClient.find(
        (m) => m.type === "FETCH_RANGE" && m.start === 0 && m.end === 63
      )!
      emitFromBackground({
        type: "DELEGATE_FETCH",
        requestId: req1.requestId,
        candidateUrls: [mediaUrl],
        start: 0,
        end: 63
      })
      await expect(pMissing).rejects.toMatchObject({ code: "INVALID_DELEGATE_TOKEN" })
      expect(fetchCalls).toBe(0)
      expect(postedByClient.some((m) => m.type === "DELEGATE_SETTLED")).toBe(false)

      // 2) Blank/whitespace delegateToken on DELEGATE_FETCH -> rejects with INVALID_DELEGATE_TOKEN, 0 fetches
      const pEmpty = session.fetchRange(mediaUrl, 64, 127, new AbortController().signal)
      const req2 = postedByClient.find(
        (m) => m.type === "FETCH_RANGE" && m.start === 64 && m.end === 127
      )!
      emitFromBackground({
        type: "DELEGATE_FETCH",
        requestId: req2.requestId,
        delegateToken: "   ",
        candidateUrls: [mediaUrl],
        start: 64,
        end: 127
      })
      await expect(pEmpty).rejects.toMatchObject({ code: "INVALID_DELEGATE_TOKEN" })
      expect(fetchCalls).toBe(0)
      expect(postedByClient.some((m) => m.type === "DELEGATE_SETTLED")).toBe(false)

      // 3) Valid delegateToken starts 1 fetch; ABORT_DELEGATED with missing/empty/mismatched token is ignored; matching token aborts!
      const pValid = session.fetchRange(mediaUrl, 128, 255, new AbortController().signal)
      const req3 = postedByClient.find(
        (m) => m.type === "FETCH_RANGE" && m.start === 128 && m.end === 255
      )!
      emitFromBackground({
        type: "DELEGATE_FETCH",
        requestId: req3.requestId,
        delegateToken: "dtok_valid_42",
        candidateUrls: [mediaUrl],
        start: 128,
        end: 255
      })
      await Promise.resolve()
      expect(fetchCalls).toBe(1)
      expect(activeSignalBox.current?.aborted).toBe(false)

      // Missing, empty, and forged tokens on ABORT_DELEGATED MUST be ignored
      emitFromBackground({ type: "ABORT_DELEGATED", requestId: req3.requestId })
      emitFromBackground({ type: "ABORT_DELEGATED", requestId: req3.requestId, delegateToken: "" })
      emitFromBackground({
        type: "ABORT_DELEGATED",
        requestId: req3.requestId,
        delegateToken: "dtok_forged_99"
      })
      await new Promise((r) => setTimeout(r, 15))
      expect(activeSignalBox.current?.aborted).toBe(false)

      // Exact matching delegateToken aborts immediately with PERMISSION_REQUIRED
      emitFromBackground({
        type: "ABORT_DELEGATED",
        requestId: req3.requestId,
        delegateToken: "dtok_valid_42"
      })
      await expect(pValid).rejects.toMatchObject({ code: "PERMISSION_REQUIRED" })
      expect(activeSignalBox.current?.aborted).toBe(true)
      session.close()
    } finally {
      ;(globalThis as Record<string, unknown>).chrome = origChrome
    }
  })

  it("R5-P2-2 & R5-N-3: recaptureFrame aborts <0.6s short manual seek without pulling back playhead and blocks complete fast-export false->true->false ABA race while restoring playhead", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const tmpDir = mkdtempSync(join(tmpdir(), "bs-r5-aba-"))
    const webmPath = join(tmpDir, "r5-seek.webm")
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=20:duration=3",
        "-c:v",
        "libvpx",
        "-g",
        "2",
        "-b:v",
        "250k",
        webmPath
      ],
      { stdio: "ignore" }
    )
    const webmBuf = readFileSync(webmPath)

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
          (window as any).__R5Aba = { BiliShotPlayerController };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome113",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      const u = req.url || "/"
      if (u.startsWith("/bundle.js")) {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      if (u.startsWith("/r5-seek.webm")) {
        res.writeHead(200, {
          "Content-Type": "video/webm",
          "Content-Length": String(webmBuf.byteLength),
          "Accept-Ranges": "bytes"
        })
        res.end(webmBuf)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#111">
        <h1 class="video-title">R5 ABA Verification</h1>
        <div id="bilibili-player" class="bpx-player-container" style="position:relative;width:640px;height:395px;background:#000">
          <div class="bpx-player-video-area" style="position:relative;width:100%;height:100%">
            <div class="bpx-player-video-wrap" style="width:100%;height:360px">
              <video id="v" src="/r5-seek.webm" muted preload="auto" playsinline style="width:100%;height:100%"></video>
            </div>
            <div class="bpx-player-control-bottom" style="position:absolute;bottom:0;left:0;right:0;height:35px;display:flex;justify-content:flex-end">
              <div class="bpx-player-control-bottom-right" style="display:flex;height:35px;align-items:center">
                <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume" style="width:36px;height:22px"></div>
              </div>
            </div>
          </div>
        </div>
        <script src="/bundle.js"></script>
      </body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        [],
        `http://127.0.0.1:${port}/video/BV1r5aba`,
        async (evalInPage) => {
          return await evalInPage<{
            shortSeekDeltaSec: number
            shortSeekKeptOrigBlob: boolean
            shortSeekPreservedUserTime: number
            shortSeekDistinctInstance: boolean
            shortSeekRejectedBmpCloseCount: number
            abaExportBefore: boolean
            abaExportDuring: boolean
            abaExportAfterSaveBeforeResume: boolean
            abaGenerationIncremented: boolean
            abaKeptOrigBlob: boolean
            abaKeptOrigCachedSourceBlob: boolean
            abaDistinctInstance: boolean
            abaRejectedBmpCloseCount: number
            origFrame0BmpCloseCountBeforeDestroy: number
            abaRestoredPrevTime: number
          }>(`(async () => {
            const { BiliShotPlayerController } = window.__R5Aba;
            const v = document.getElementById("v");
            if (v.readyState < 2) {
              await new Promise((r) => v.addEventListener("loadeddata", r, { once: true }));
            }
            const seekWait = async (sec) => {
              v.currentTime = sec;
              await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
            };

            const origAnchorClick = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function () {};

            // R7-N2: Track exact per-instance ImageBitmap lifecycle (creation from <video> vs .close() count)
            const origCreateImageBitmap = window.createImageBitmap.bind(window);
            const origBmpClose = ImageBitmap.prototype.close;
            const bmpCloseCounts = new Map();
            let capturePhase = "init";
            let origFrame0Bmp = null;
            let shortSeekRejectedBmp = null;
            let abaRejectedBmp = null;
            window.createImageBitmap = async function (src, ...args) {
              const bmp = await origCreateImageBitmap(src, ...args);
              if (src === v) {
                if (capturePhase === "init") origFrame0Bmp = bmp;
                else if (capturePhase === "short-seek") shortSeekRejectedBmp = bmp;
                else if (capturePhase === "aba") abaRejectedBmp = bmp;
              }
              return bmp;
            };
            ImageBitmap.prototype.close = function () {
              bmpCloseCounts.set(this, (bmpCloseCounts.get(this) ?? 0) + 1);
              return origBmpClose.call(this);
            };

            const ctrl = new BiliShotPlayerController();
            await ctrl.init();
            const stitchCtrl = ctrl.stitchController;

            await seekWait(0.25);
            await stitchCtrl.addCurrentFrame({ silent: true });
            const frame0 = stitchCtrl.frames[0];
            const origBlob = frame0.blob;

            // --- Sub-case 1: < 0.6s short user manual seek (0.25s -> 0.50s, delta = 0.25s < 0.6s) ---
            await seekWait(1.90);
            capturePhase = "short-seek";
            const origWorkerPost = Worker.prototype.postMessage;
            let shortSeekDeltaSec = -1;
            let hookedShortSeek = false;
            Worker.prototype.postMessage = function (msg, transfer) {
              if (!hookedShortSeek && msg && typeof msg === "object" && msg.type === "ENCODE") {
                hookedShortSeek = true;
                const beforeManual = v.currentTime;
                v.currentTime = 0.50;
                shortSeekDeltaSec = Math.abs(0.50 - beforeManual);
                setTimeout(() => {
                  origWorkerPost.call(this, msg, transfer);
                }, 35);
                return;
              }
              return origWorkerPost.call(this, msg, transfer);
            };
            await stitchCtrl.recaptureFrame(frame0.id);
            Worker.prototype.postMessage = origWorkerPost;
            if (v.seeking) {
              await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
            }
            const shortSeekKeptOrigBlob = frame0.blob === origBlob;
            const shortSeekPreservedUserTime = v.currentTime;

            // --- Sub-case 2: Complete fast-export false -> true -> false ABA race across recaptureFrame ---
            await seekWait(2.15);
            capturePhase = "aba";
            let abaExportBefore = true;
            let abaExportDuring = false;
            let abaExportAfterSaveBeforeResume = true;
            let abaGenerationIncremented = false;
            let hookedAba = false;
            Worker.prototype.postMessage = function (msg, transfer) {
              if (!hookedAba && msg && typeof msg === "object" && msg.type === "ENCODE") {
                hookedAba = true;
                const workerSelf = this;
                abaExportBefore = stitchCtrl.exportInFlight;
                const gen0 = stitchCtrl.exportGeneration;
                const savePromise = stitchCtrl.saveCurrentStitch("png");
                abaExportDuring = stitchCtrl.exportInFlight;
                abaGenerationIncremented = stitchCtrl.exportGeneration === gen0 + 1;
                void savePromise.then(() => {
                  // Export has COMPLETELY finished (exportInFlight is back to false!) BEFORE recapture's Worker encode resolves!
                  abaExportAfterSaveBeforeResume = stitchCtrl.exportInFlight;
                  origWorkerPost.call(workerSelf, msg, transfer);
                });
                return;
              }
              return origWorkerPost.call(this, msg, transfer);
            };
            await stitchCtrl.recaptureFrame(frame0.id);
            capturePhase = "done";
            window.createImageBitmap = origCreateImageBitmap;
            ImageBitmap.prototype.close = origBmpClose;
            Worker.prototype.postMessage = origWorkerPost;
            HTMLAnchorElement.prototype.click = origAnchorClick;

            const abaKeptOrigBlob = frame0.blob === origBlob;
            const cachedEntry = stitchCtrl.bitmapCache.entries ? stitchCtrl.bitmapCache.entries.get(frame0.id) : null;
            const abaKeptOrigCachedSourceBlob = cachedEntry ? cachedEntry.blob === origBlob : false;
            const abaRestoredPrevTime = v.currentTime;

            const shortSeekDistinctInstance = Boolean(
              shortSeekRejectedBmp && shortSeekRejectedBmp !== origFrame0Bmp
            );
            const shortSeekRejectedBmpCloseCount = shortSeekRejectedBmp
              ? (bmpCloseCounts.get(shortSeekRejectedBmp) ?? 0)
              : -1;
            const abaDistinctInstance = Boolean(
              abaRejectedBmp &&
                abaRejectedBmp !== origFrame0Bmp &&
                abaRejectedBmp !== shortSeekRejectedBmp
            );
            const abaRejectedBmpCloseCount = abaRejectedBmp
              ? (bmpCloseCounts.get(abaRejectedBmp) ?? 0)
              : -1;
            const origFrame0BmpCloseCountBeforeDestroy = origFrame0Bmp
              ? (bmpCloseCounts.get(origFrame0Bmp) ?? 0)
              : -1;

            ctrl.destroy();
            return {
              shortSeekDeltaSec,
              shortSeekKeptOrigBlob,
              shortSeekPreservedUserTime,
              shortSeekDistinctInstance,
              shortSeekRejectedBmpCloseCount,
              abaExportBefore,
              abaExportDuring,
              abaExportAfterSaveBeforeResume,
              abaGenerationIncremented,
              abaKeptOrigBlob,
              abaKeptOrigCachedSourceBlob,
              abaDistinctInstance,
              abaRejectedBmpCloseCount,
              origFrame0BmpCloseCountBeforeDestroy,
              abaRestoredPrevTime
            };
          })()`)
        }
      )

      // Sub-case 1 (< 0.6s short manual seek): NOT swallowed as initial seek tolerance, closes exact rejected ImageBitmap once, does NOT yank playhead!
      expect(out.shortSeekDeltaSec).toBeGreaterThan(0)
      expect(out.shortSeekDeltaSec).toBeLessThan(0.6)
      expect(out.shortSeekKeptOrigBlob).toBe(true)
      expect(out.shortSeekDistinctInstance).toBe(true)
      expect(out.shortSeekRejectedBmpCloseCount).toBe(1)
      expect(Math.abs(out.shortSeekPreservedUserTime - 0.5)).toBeLessThan(0.18)

      // Sub-case 2 (Complete false -> true -> false ABA fast export): drops stale blob/bitmap commit, closes exact rejected ImageBitmap once while keeping origFrame0Bmp open, AND restores 2.15s playhead!
      expect(out.abaExportBefore).toBe(false)
      expect(out.abaExportDuring).toBe(true)
      expect(out.abaExportAfterSaveBeforeResume).toBe(false)
      expect(out.abaGenerationIncremented).toBe(true)
      expect(out.abaKeptOrigBlob).toBe(true)
      expect(out.abaKeptOrigCachedSourceBlob).toBe(true)
      expect(out.abaDistinctInstance).toBe(true)
      expect(out.abaRejectedBmpCloseCount).toBe(1)
      expect(out.origFrame0BmpCloseCountBeforeDestroy).toBe(0)
      expect(Math.abs(out.abaRestoredPrevTime - 2.15)).toBeLessThan(0.2)
    } finally {
      server.close()
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
      } catch {
        // ignore
      }
    }
  }, 45_000)

  it("R5-P2-1: explicit CPU + WebGPU dual-backend parity on 12px LEVEL 10->18 / WAIT 11->88 across all 4 motions, equal-length CJK 1-char changes, disappearance stability, and moving-background negative controls", async () => {
    // 1) Unit symmetry proof for computeGlyphSwapTemporalStability (core-XOR without cCode != 0 asymmetry)
    const W2 = SUBTITLE_FINE_SAMPLE_WIDTH
    const H2 = SUBTITLE_FINE_SAMPLE_HEIGHT
    const emptyMask = new Uint8Array(W2 * H2)
    const glyphMaskA = new Uint8Array(W2 * H2)
    for (let y = 12; y <= 19; y++) {
      for (let x = 40; x <= 88; x++) {
        glyphMaskA[y * W2 + x] = x % 3 === 0 ? 1 : 2
      }
    }
    // Appearance (last=empty, pend=A, cur=A) -> exact 1.0
    expect(
      computeGlyphSwapTemporalStability(glyphMaskA, emptyMask, glyphMaskA, W2, H2, 7)
    ).toBe(1)
    // Disappearance (last=A, pend=empty, cur=empty) -> exact 1.0 even though curMask has cCode === 0 everywhere!
    expect(
      computeGlyphSwapTemporalStability(emptyMask, glyphMaskA, emptyMask, W2, H2, 7)
    ).toBe(1)

    // 2) Real Chromium CPU + WebGPU dual-backend parity suite
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import {
            AdaptiveSubtitleChangeDetector,
            WEBGPU_STATS_BYTE_LENGTH,
            WebGpuSubtitleDetector
          } from "./src/core/subtitle-change-detector.ts";
          (window as any).__R5Det = {
            AdaptiveSubtitleChangeDetector,
            WEBGPU_STATS_BYTE_LENGTH,
            WebGpuSubtitleDetector
          };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      target: "chrome113",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      if ((req.url || "/").startsWith("/bundle.js")) {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#111">
        <canvas id="c1080" width="1920" height="1080"></canvas>
        <script src="/bundle.js"></script>
      </body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        ["--enable-unsafe-webgpu"],
        `http://127.0.0.1:${port}/`,
        async (evalInPage) => {
          return await evalInPage<{
            statsByteLen: number
            hasGpu: boolean
            hasSystemCjkFont: boolean
            corpus12pxPassCpu: number
            corpus12pxPassGpu: number
            smallDigitPassCpu: number
            smallDigitPassGpu: number
            cjkChangePassCpu: number
            cjkChangePassGpu: number
            negativeFalseTriggersCpu: number
            negativeFalseTriggersGpu: number
            disappearSeqCpu: number[]
            disappearSeqGpu: number[]
            parityMismatches: number
          }>(`(async () => {
            const {
              AdaptiveSubtitleChangeDetector,
              WEBGPU_STATS_BYTE_LENGTH,
              WebGpuSubtitleDetector
            } = window.__R5Det;
            const c = document.getElementById("c1080");
            const ctx = c.getContext("2d");

            // Probe whether the OS has real CJK fonts (true on macOS PingFang SC; false on bare fontless Linux CI)
            const probe = document.createElement("canvas");
            probe.width = 80;
            probe.height = 80;
            const pctx = probe.getContext("2d");
            const renderProbeChar = (ch) => {
              pctx.fillStyle = "#000";
              pctx.fillRect(0, 0, 80, 80);
              pctx.font = 'bold 54px "PingFang SC", "Noto Sans CJK SC", sans-serif';
              pctx.fillStyle = "#fff";
              pctx.fillText(ch, 10, 58);
              return pctx.getImageData(0, 0, 80, 80).data;
            };
            const dSan = renderProbeChar("三");
            const dWu = renderProbeChar("五");
            let diffPixels = 0;
            for (let i = 0; i < dSan.length; i += 4) {
              if (Math.abs(dSan[i] - dWu[i]) > 32) diffPixels++;
            }
            const hasSystemCjkFont = diffPixels >= 20;

            const drawVectorCjkFallback = (text, centerX, centerY, fontPx, strokePx) => {
              // Deterministic 6-slot CJK stroke renderer for bare Linux CI runners lacking CJK system fonts:
              // renders identical 5 of 6 characters and thin-stroke "三" vs "五" / "明" vs "后" / "1" vs "7" in the target slot!
              const chars = Array.from(text);
              const slotW = Math.round(fontPx * 1.02);
              const startX = centerX - ((chars.length - 1) * slotW) / 2;
              const half = fontPx * 0.36;
              const strokeSegs = (segs) => {
                for (const pass of ["stroke", "fill"]) {
                  ctx.beginPath();
                  for (const [x1, y1, x2, y2] of segs) {
                    ctx.moveTo(x1, y1);
                    ctx.lineTo(x2, y2);
                  }
                  ctx.lineCap = "round";
                  ctx.lineWidth = pass === "stroke" ? strokePx + Math.max(5, fontPx * 0.11) : Math.max(4, fontPx * 0.115);
                  ctx.strokeStyle = pass === "stroke" ? "#0e0e12" : "#fcfcfd";
                  ctx.stroke();
                }
              };
              chars.forEach((ch, idx) => {
                const cx = startX + idx * slotW;
                const cy = centerY;
                let segs;
                if (ch === "三") {
                  segs = [
                    [cx - half * 0.8, cy - half * 0.65, cx + half * 0.8, cy - half * 0.65],
                    [cx - half * 0.65, cy, cx + half * 0.65, cy],
                    [cx - half * 0.9, cy + half * 0.68, cx + half * 0.9, cy + half * 0.68]
                  ];
                } else if (ch === "五") {
                  segs = [
                    [cx - half * 0.8, cy - half * 0.65, cx + half * 0.8, cy - half * 0.65],
                    [cx - half * 0.68, cy, cx + half * 0.68, cy],
                    [cx - half * 0.9, cy + half * 0.68, cx + half * 0.9, cy + half * 0.68],
                    [cx - half * 0.2, cy - half * 0.65, cx - half * 0.32, cy + half * 0.68],
                    [cx + half * 0.55, cy, cx + half * 0.45, cy + half * 0.68]
                  ];
                } else if (ch === "1") {
                  segs = [
                    [cx, cy - half * 0.75, cx, cy + half * 0.75],
                    [cx - half * 0.35, cy + half * 0.75, cx + half * 0.35, cy + half * 0.75]
                  ];
                } else if (ch === "7") {
                  segs = [
                    [cx - half * 0.65, cy - half * 0.72, cx + half * 0.65, cy - half * 0.72],
                    [cx + half * 0.65, cy - half * 0.72, cx - half * 0.15, cy + half * 0.75]
                  ];
                } else if (ch === "明") {
                  segs = [
                    [cx - half * 0.78, cy - half * 0.55, cx - half * 0.15, cy - half * 0.55],
                    [cx - half * 0.78, cy + half * 0.45, cx - half * 0.15, cy + half * 0.45],
                    [cx - half * 0.78, cy - half * 0.55, cx - half * 0.78, cy + half * 0.45],
                    [cx - half * 0.15, cy - half * 0.55, cx - half * 0.15, cy + half * 0.45],
                    [cx + half * 0.15, cy - half * 0.65, cx + half * 0.78, cy - half * 0.65],
                    [cx + half * 0.15, cy - half * 0.65, cx + half * 0.05, cy + half * 0.72],
                    [cx + half * 0.78, cy - half * 0.65, cx + half * 0.78, cy + half * 0.72]
                  ];
                } else if (ch === "后") {
                  segs = [
                    [cx - half * 0.65, cy - half * 0.68, cx + half * 0.75, cy - half * 0.68],
                    [cx - half * 0.65, cy - half * 0.68, cx - half * 0.82, cy + half * 0.72],
                    [cx - half * 0.55, cy - half * 0.12, cx + half * 0.78, cy - half * 0.12],
                    [cx - half * 0.35, cy + half * 0.22, cx + half * 0.65, cy + half * 0.22],
                    [cx - half * 0.35, cy + half * 0.68, cx + half * 0.65, cy + half * 0.68],
                    [cx - half * 0.35, cy + half * 0.22, cx - half * 0.35, cy + half * 0.68],
                    [cx + half * 0.65, cy + half * 0.22, cx + half * 0.65, cy + half * 0.68]
                  ];
                } else {
                  const code = ch.charCodeAt(0);
                  segs = [
                    [cx - half * 0.75, cy - half * 0.55, cx + half * 0.75, cy - half * 0.55],
                    [cx - half * 0.6, cy + half * 0.55, cx + half * 0.6, cy + half * 0.55],
                    [cx + ((code % 3) - 1) * half * 0.28, cy - half * 0.7, cx + ((code % 3) - 1) * half * 0.28, cy + half * 0.7],
                    [cx - half * 0.65, cy + ((code % 2) * 0.3 - 0.15) * half, cx + half * 0.65, cy + ((code % 2) * 0.3 - 0.15) * half]
                  ];
                }
                strokeSegs(segs);
              });
            };

            const paintFrame1080 = (text, motionStep, stepMul, baseFontPx360, isCjk, forceVector = false) => {
              ctx.fillStyle = "#352920";
              ctx.fillRect(0, 0, 1920, 1080);
              const effStep = motionStep * stepMul;
              for (let i = 0; i < 5; i++) {
                const gx = 340 + ((i * 250 + effStep * 22) % 1240);
                const gy = 890 + ((i * 29 + effStep * 6) % 105);
                const g = ctx.createRadialGradient(gx, gy, 15, gx, gy, 170);
                g.addColorStop(0, i % 2 === 0 ? "rgba(240, 158, 76, 0.90)" : "rgba(218, 180, 128, 0.86)");
                g.addColorStop(1, "rgba(53, 41, 32, 0)");
                ctx.fillStyle = g;
                ctx.fillRect(gx - 175, gy - 175, 350, 350);
              }
              if (!text) return;
              // Horizontal cell pitch on 1920x1080 is 1536 / 128 = 12 video px per fine column:
              // baseFontPx360 = 12 -> 96px @ 1080p (~8 fine cols); baseFontPx360 = 18 -> 122px @ 1080p!
              const fontPx = isCjk ? Math.round(baseFontPx360 * (216 / 32)) : Math.round(baseFontPx360 * 8);
              const strokePx = Math.max(8, Math.round(fontPx * 0.19));
              if (isCjk && (!hasSystemCjkFont || forceVector)) {
                drawVectorCjkFallback(text, 960, 950, fontPx, strokePx);
                return;
              }
              ctx.font = isCjk
                ? 'bold ' + fontPx + 'px "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", sans-serif'
                : 'bold ' + fontPx + 'px monospace';
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.lineJoin = "round";
              ctx.lineWidth = strokePx;
              ctx.strokeStyle = "#0e0e12";
              ctx.fillStyle = "#fcfcfd";
              ctx.strokeText(text, 960, 950);
              ctx.fillText(text, 960, 950);
            };

            const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
            const sharedGpuDet = adapter
              ? new WebGpuSubtitleDetector({ settleDurationMs: 260, minCaptureIntervalMs: 450 })
              : null;
            const hasGpu = sharedGpuDet ? await sharedGpuDet.init() : false;

            const runDualTimeline = async (cues, stepMul, baseFontPx360, isCjk, timeline, forceVector = false) => {
              const cpuDet = new AdaptiveSubtitleChangeDetector({
                settleDurationMs: 260,
                minCaptureIntervalMs: 450,
                gpu: { requestAdapter: async () => null }
              });
              if (hasGpu && sharedGpuDet) sharedGpuDet.reset();
              const cpuCaps = [];
              const gpuCaps = [];
              for (const [cueIdx, mStep, t] of timeline) {
                paintFrame1080(cues[cueIdx], mStep, stepMul, baseFontPx360, isCjk, forceVector);
                if ((await cpuDet.evaluateVideo(c, t)) === "capture") cpuCaps.push(cueIdx);
                if (hasGpu && sharedGpuDet) {
                  if ((await sharedGpuDet.evaluateFrame(c, t)) === "capture") gpuCaps.push(cueIdx);
                }
              }
              cpuDet.destroy();
              return { cpuCaps, gpuCaps };
            };

            const stdTimeline = [
              [0, 0, 1000],
              [0, 1, 1160],
              [0, 2, 1320],
              [0, 3, 1480],
              [1, 4, 2000],
              [1, 5, 2160],
              [1, 6, 2320],
              [1, 7, 2480]
            ];
            const motionMultipliers = [0, 1, 2, 4]; // none, slow, medium, fast

            let corpus12pxPassCpu = 0;
            let corpus12pxPassGpu = 0;
            let smallDigitPassCpu = 0;
            let smallDigitPassGpu = 0;
            let parityMismatches = 0;

            // A0) Exact R5 160x160 (512x128 -> 128x32) 12px LEVEL 10 -> LEVEL 18 & WAIT 11 -> WAIT 88 across motions 0..3 (8 sequences)
            const c160 = document.createElement("canvas");
            c160.width = 160;
            c160.height = 160;
            const ctx160 = c160.getContext("2d");
            const fineC = document.createElement("canvas");
            fineC.width = 512;
            fineC.height = 128;
            const fctx = fineC.getContext("2d", { willReadFrequently: true });
            const lowC = document.createElement("canvas");
            lowC.width = 128;
            lowC.height = 32;
            const lctx = lowC.getContext("2d", { willReadFrequently: true });
            lctx.imageSmoothingQuality = "high";
            const make12pxStrip = (text, motion, phase) => {
              const img = lctx.createImageData(128, 32);
              for (let y = 0; y < 32; y++) {
                for (let x = 0; x < 128; x++) {
                  const k = x + phase * motion * 9;
                  const v = motion
                    ? Math.round(105 + Math.min(motion * 11, 33) * Math.sin(k * 0.27 + y * 0.39) + 11 * Math.cos(k * 0.15 - y * 0.65))
                    : 105;
                  const n = (y * 128 + x) * 4;
                  img.data[n] = img.data[n + 1] = img.data[n + 2] = v;
                  img.data[n + 3] = 255;
                }
              }
              lctx.putImageData(img, 0, 0);
              fctx.drawImage(lowC, 0, 0, 512, 128);
              fctx.font = '600 48px "PingFang SC", "DejaVu Sans Mono", monospace'; // 12px * 4 supersampled -> exact 12px in 128x32!
              fctx.textAlign = "center";
              fctx.textBaseline = "middle";
              fctx.strokeStyle = "#0f0f0f";
              fctx.lineWidth = 8;
              fctx.lineJoin = "round";
              fctx.fillStyle = "#f8f8f8";
              fctx.strokeText(text, 256, 64);
              fctx.fillText(text, 256, 64);
              lctx.drawImage(fineC, 0, 0, 128, 32);
              return lctx.getImageData(0, 0, 128, 32);
            };
            const corpusTs = [
              [0, 1000],
              [0, 1300],
              [1, 1800],
              [1, 2160],
              [1, 2500]
            ];
            for (const pair of [
              ["LEVEL 10", "LEVEL 18"],
              ["WAIT 11", "WAIT 88"]
            ]) {
              for (const motion of [0, 1, 2, 3]) {
                const strips = [make12pxStrip(pair[0], motion, 0), make12pxStrip(pair[1], motion, 1)];
                const cpuDet = new AdaptiveSubtitleChangeDetector({
                  settleDurationMs: 260,
                  minCaptureIntervalMs: 450,
                  gpu: { requestAdapter: async () => null }
                });
                if (hasGpu && sharedGpuDet) sharedGpuDet.reset();
                const cpuCaps = [];
                const gpuCaps = [];
                for (const [idx, t] of corpusTs) {
                  ctx160.fillStyle = "#696969";
                  ctx160.fillRect(0, 0, 160, 160);
                  ctx160.putImageData(strips[idx], 16, 125);
                  if ((await cpuDet.evaluateVideo(c160, t)) === "capture") cpuCaps.push(idx);
                  if (hasGpu && sharedGpuDet) {
                    if ((await sharedGpuDet.evaluateFrame(c160, t)) === "capture") gpuCaps.push(idx);
                  }
                }
                cpuDet.destroy();
                if (cpuCaps.length === 2 && cpuCaps[0] === 0 && cpuCaps[1] === 1) corpus12pxPassCpu++;
                if (hasGpu) {
                  if (gpuCaps.length === 2 && gpuCaps[0] === 0 && gpuCaps[1] === 1) corpus12pxPassGpu++;
                  if (JSON.stringify(cpuCaps) !== JSON.stringify(gpuCaps)) parityMismatches++;
                }
              }
            }

            // A) 12px small-font LEVEL 10 -> LEVEL 18 & WAIT 11 -> WAIT 88 across all 4 motion levels (8 sequences)
            for (const pair of [
              ["LEVEL 10", "LEVEL 18"],
              ["WAIT 11", "WAIT 88"]
            ]) {
              for (const mul of motionMultipliers) {
                const { cpuCaps, gpuCaps } = await runDualTimeline(pair, mul, 12, false, stdTimeline);
                if (cpuCaps.length === 2 && cpuCaps[0] === 0 && cpuCaps[1] === 1) smallDigitPassCpu++;
                if (hasGpu) {
                  if (gpuCaps.length === 2 && gpuCaps[0] === 0 && gpuCaps[1] === 1) smallDigitPassGpu++;
                  if (JSON.stringify(cpuCaps) !== JSON.stringify(gpuCaps)) parityMismatches++;
                }
              }
            }

            // B) Equal-length thin-stroke CJK 1-char changes across all 4 motion levels (16 sequences)
            let cjkChangePassCpu = 0;
            let cjkChangePassGpu = 0;
            for (const pair of [
              ["再等三分钟", "再等五分钟"],
              ["目前第三章", "目前第五章"],
              ["第1步先热锅", "第7步先热锅"],
              ["她说明天去", "她说后天去"]
            ]) {
              for (const mul of motionMultipliers) {
                const { cpuCaps, gpuCaps } = await runDualTimeline(pair, mul, 18, true, stdTimeline);
                if (cpuCaps.length === 2 && cpuCaps[0] === 0 && cpuCaps[1] === 1) cjkChangePassCpu++;
                if (hasGpu) {
                  if (gpuCaps.length === 2 && gpuCaps[0] === 0 && gpuCaps[1] === 1) cjkChangePassGpu++;
                  if (JSON.stringify(cpuCaps) !== JSON.stringify(gpuCaps)) parityMismatches++;
                }
              }
            }

            // C) Same-sentence moving-background negative controls (8 sequences -> 0 second triggers!)
            let negativeFalseTriggersCpu = 0;
            let negativeFalseTriggersGpu = 0;
            for (const [samePair, fontPx, isCjk] of [
              [["LEVEL 10", "LEVEL 10"], 12, false],
              [["再等三分钟", "再等三分钟"], 18, true]
            ]) {
              for (const mul of motionMultipliers) {
                const { cpuCaps, gpuCaps } = await runDualTimeline(samePair, mul, fontPx, isCjk, stdTimeline);
                if (cpuCaps.includes(1)) negativeFalseTriggersCpu++;
                if (hasGpu) {
                  if (gpuCaps.includes(1)) negativeFalseTriggersGpu++;
                  if (JSON.stringify(cpuCaps) !== JSON.stringify(gpuCaps)) parityMismatches++;
                }
              }
            }

            // D) Subtitle appearance -> disappearance to moving background -> next cue (CPU/WGSL symmetry!)
            const disTimeline = [
              [0, 0, 1000],
              [0, 1, 1320],
              [1, 2, 1650],
              [1, 3, 1980],
              [2, 4, 2350],
              [2, 5, 2680]
            ];
            const disRes = await runDualTimeline(
              ["再等三分钟", "", "再等五分钟"],
              4,
              18,
              true,
              disTimeline
            );
            if (hasGpu && JSON.stringify(disRes.cpuCaps) !== JSON.stringify(disRes.gpuCaps)) {
              parityMismatches++;
            }

            // Also verify vector CJK fallback explicitly even when system CJK font is present (guarantees Linux CI parity!)
            const vecSanWu = await runDualTimeline(["再等三分钟", "再等五分钟"], 4, 18, true, stdTimeline, true);
            if (JSON.stringify(vecSanWu.cpuCaps) !== "[0,1]") parityMismatches++;
            if (hasGpu && JSON.stringify(vecSanWu.gpuCaps) !== "[0,1]") parityMismatches++;

            if (sharedGpuDet) sharedGpuDet.destroy();
            return {
              statsByteLen: WEBGPU_STATS_BYTE_LENGTH,
              hasGpu,
              hasSystemCjkFont,
              corpus12pxPassCpu,
              corpus12pxPassGpu,
              smallDigitPassCpu,
              smallDigitPassGpu,
              cjkChangePassCpu,
              cjkChangePassGpu,
              negativeFalseTriggersCpu,
              negativeFalseTriggersGpu,
              disappearSeqCpu: disRes.cpuCaps,
              disappearSeqGpu: disRes.gpuCaps,
              parityMismatches
            };
          })()`)
        }
      )

      expect(out.statsByteLen).toBe(32)
      if (process.platform === "darwin") {
        expect(out.hasGpu).toBe(true)
        expect(out.hasSystemCjkFont).toBe(true)
      }
      expect(out.corpus12pxPassCpu).toBe(8)
      expect(out.smallDigitPassCpu).toBe(8)
      expect(out.cjkChangePassCpu).toBe(16)
      expect(out.negativeFalseTriggersCpu).toBe(0)
      expect(out.disappearSeqCpu).toEqual([0, 2])
      if (out.hasGpu) {
        expect(out.corpus12pxPassGpu).toBe(8)
        expect(out.smallDigitPassGpu).toBe(8)
        expect(out.cjkChangePassGpu).toBe(16)
        expect(out.negativeFalseTriggersGpu).toBe(0)
        expect(out.disappearSeqGpu).toEqual([0, 2])
        expect(out.parityMismatches).toBe(0)
      }
    } finally {
      server.close()
    }
  }, 60_000)

  it("R6-P2-1 & R6-N: production VideoSubtitleSampler point-texel & 2x2 Rec.709 quantization match SUBTITLE_DIFF_WGSL across 160x160..1920x1080 with 0/4096 diffs and 100% 640x360/720p/1080p sequence parity", async () => {
    // 1) Pure Node witness for 2x2 Rec.709 quantization order:
    //    RGB [(0,0,0), (0,0,3), (2,2,9), (2,2,9)] -> pointLuma [0, 0, 3, 3] -> (0+0+3+3+2)>>2 === 2 (NOT 1!)
    const coloredWitness = new Uint8Array([0, 0, 0, 255, 0, 0, 3, 255, 2, 2, 9, 255, 2, 2, 9, 255])
    const fineWitness = rgbaToGrayscaleLuma(coloredWitness, 2, 2)
    expect(Array.from(fineWitness)).toEqual([0, 0, 3, 3])
    const shaderBox = (fineWitness[0] + fineWitness[1] + fineWitness[2] + fineWitness[3] + 2) >>> 2
    expect(shaderBox).toBe(2)
    expect(rgba2xBoxToGrayscaleLuma(coloredWitness, 1, 1)[0]).toBe(2)
    expect(downsampleFineLuma2xBox(fineWitness, 1, 1)[0]).toBe(2)

    // 2) Pure Node check for sampleRgbaStripToFineAndCoarseLuma + R6-N mutTiles===0 stability consistency
    for (const [w, h] of [
      [15, 7],
      [160, 160],
      [320, 320],
      [640, 360],
      [1280, 720],
      [1920, 1080],
      [1919, 1079]
    ]) {
      const b = computeSubtitleStripBounds(w, h)!
      const strip = new Uint8Array(b.sw * b.sh * 4)
      for (let y = 0; y < b.sh; y++) {
        for (let x = 0; x < b.sw; x++) {
          const i = (y * b.sw + x) * 4
          const v = (x * 67 + y * 109) % 251
          strip[i] = v
          strip[i + 1] = v
          strip[i + 2] = v
          strip[i + 3] = 255
        }
      }
      const { fineLuma, subtitleLuma } = sampleRgbaStripToFineAndCoarseLuma(strip, b.sw, b.sh)
      for (let gy = 0; gy < 32; gy++) {
        const ly = Math.min(b.sh - 1, Math.floor((gy * b.sh + Math.floor(b.sh / 2)) / 32))
        for (let gx = 0; gx < 128; gx++) {
          const lx = Math.min(b.sw - 1, Math.floor((gx * b.sw + Math.floor(b.sw / 2)) / 128))
          expect(fineLuma[gy * 128 + gx]).toBe((lx * 67 + ly * 109) % 251)
        }
      }
      expect(Array.from(subtitleLuma)).toEqual(Array.from(downsampleFineLuma2xBox(fineLuma)))
    }

    // R6-N: When curMask has 0 mutated tiles vs lastMask while pendMask had >=3 core changes in an outlined tile,
    // computeGlyphSwapTemporalStability must NOT double-count tileMutPend (matches WGSL mutPendAll fallback!)
    const W2 = SUBTITLE_FINE_SAMPLE_WIDTH
    const H2 = SUBTITLE_FINE_SAMPLE_HEIGHT
    const lastM = new Uint8Array(W2 * H2)
    const curM = new Uint8Array(W2 * H2)
    const pendM = new Uint8Array(W2 * H2)
    for (let y = 16; y < 22; y++) {
      for (let x = 32; x < 40; x++) {
        lastM[y * W2 + x] = y === 18 ? 1 : 2
        curM[y * W2 + x] = lastM[y * W2 + x]
        pendM[y * W2 + x] = y >= 17 && y <= 20 ? 1 : 2
      }
    }
    // curM === lastM -> 0 cur mutations, 0 agreement -> exact 0 (never > 1 or skewed by double-counted pend!)
    expect(computeGlyphSwapTemporalStability(curM, lastM, pendM, W2, H2, 7)).toBe(0)
    // Symmetry of isTileGlyphMutated(A, B) === isTileGlyphMutated(B, A)
    expect(isTileGlyphMutated(1, 10, 16, 16, 26, 16)).toBe(true)
    expect(isTileGlyphMutated(1, 10, 16, 16, 16, 26)).toBe(true)
    expect(isTileGlyphMutated(1, 9, 17, 8, 22, 25)).toBe(false)
    expect(isTileGlyphMutated(1, 9, 8, 17, 25, 22)).toBe(false)

    // 3) Real Chromium production VideoSubtitleSampler + WebGpuSubtitleDetector multi-resolution parity
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          export * from "./src/core/subtitle-change-detector.ts";
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      globalName: "R6SamplerMod",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      if ((req.url || "") === "/bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end('<!doctype html><html><head><meta charset="utf-8"><script src="/bundle.js"></script></head><body></body></html>')
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        ["--enable-unsafe-webgpu"],
        `http://127.0.0.1:${port}/`,
        async (evalInPage) => {
          return await evalInPage<{
            initialized: boolean
            probeDiffs: Array<{ w: number; h: number; diffFine: number; diffCoarse: number }>
            seqTotal: number
            seqParity: number
            seqPositiveBoth: number
            seqPositiveTotal: number
            seqNegativeFalse: number
          }>(`(async () => {
            const M = window.R6SamplerMod;
            const sampler = new M.VideoSubtitleSampler();
            const gpu = new M.WebGpuSubtitleDetector();
            const initialized = await gpu.init();

            const probeDiffs = [];
            for (const [w, h] of [[160, 160], [320, 320], [640, 360], [1280, 720], [1920, 1080], [1919, 1079]]) {
              const c = document.createElement("canvas");
              c.width = w; c.height = h;
              const ctx = c.getContext("2d");
              const b = M.computeSubtitleStripBounds(w, h);
              const id = ctx.createImageData(b.sw, b.sh);
              for (let y = 0; y < b.sh; y++) {
                for (let x = 0; x < b.sw; x++) {
                  const i = (y * b.sw + x) * 4;
                  id.data[i] = (x * 67 + y * 109) % 251;
                  id.data[i + 1] = (x * 131 + y * 53) % 253;
                  id.data[i + 2] = (x * 29 + y * 197) % 249;
                  id.data[i + 3] = 255;
                }
              }
              ctx.putImageData(id, b.sx, b.sy);
              const bands = sampler.sampleBands(c);
              const expectedFine = new Uint8Array(128 * 32);
              for (let y = 0; y < 32; y++) {
                const ly = Math.min(b.sh - 1, Math.floor((y * b.sh + Math.floor(b.sh / 2)) / 32));
                for (let x = 0; x < 128; x++) {
                  const lx = Math.min(b.sw - 1, Math.floor((x * b.sw + Math.floor(b.sw / 2)) / 128));
                  const si = (ly * b.sw + lx) * 4;
                  expectedFine[y * 128 + x] = M.rgbToRec709LumaByte(id.data[si], id.data[si + 1], id.data[si + 2]);
                }
              }
              const expectedCoarse = M.downsampleFineLuma2xBox(expectedFine);
              let diffFine = 0, diffCoarse = 0;
              for (let i = 0; i < 4096; i++) if (bands.fineLuma[i] !== expectedFine[i]) diffFine++;
              for (let i = 0; i < 1024; i++) if (bands.subtitleLuma[i] !== expectedCoarse[i]) diffCoarse++;
              probeDiffs.push({ w, h, diffFine, diffCoarse });
            }

            // Multi-resolution (640x360, 1280x720, 1920x1080) production-sampler CPU === WebGPU sequence parity
            const fineC = document.createElement("canvas"); fineC.width = 512; fineC.height = 128;
            const fctx = fineC.getContext("2d", { willReadFrequently: true });
            const lowC = document.createElement("canvas"); lowC.width = 128; lowC.height = 32;
            const lctx = lowC.getContext("2d", { willReadFrequently: true }); lctx.imageSmoothingQuality = "high";

            const renderCue128 = (text, size, motion, phase) => {
              const im = lctx.createImageData(128, 32);
              for (let y = 0; y < 32; y++) {
                for (let x = 0; x < 128; x++) {
                  const k = x + phase * motion * 9;
                  const v = motion ? Math.round(105 + Math.min(motion * 11, 33) * Math.sin(k * 0.27 + y * 0.39) + 11 * Math.cos(k * 0.15 - y * 0.65)) : 105;
                  const n = (y * 128 + x) * 4;
                  im.data[n] = im.data[n + 1] = im.data[n + 2] = v;
                  im.data[n + 3] = 255;
                }
              }
              lctx.putImageData(im, 0, 0);
              fctx.drawImage(lowC, 0, 0, 512, 128);
              if (text) {
                fctx.font = "700 " + (size * 4) + "px system-ui, -apple-system, sans-serif";
                fctx.textAlign = "center";
                fctx.textBaseline = "middle";
                fctx.strokeStyle = "#0f0f0f";
                fctx.lineWidth = 8;
                fctx.lineJoin = "round";
                fctx.fillStyle = "#f8f8f8";
                fctx.strokeText(text, 256, 64);
                fctx.fillText(text, 256, 64);
              }
              lctx.drawImage(fineC, 0, 0, 128, 32);
              return lctx.getImageData(0, 0, 128, 32);
            };

            let seqTotal = 0, seqParity = 0, seqPositiveBoth = 0, seqPositiveTotal = 0, seqNegativeFalse = 0;
            const cueSpecs = [
              { pair: ["LEVEL 10", "LEVEL 18"], size: 12, positive: true },
              { pair: ["LEVEL 10", "LEVEL 18"], size: 16, positive: true },
              { pair: ["WAIT 11", "WAIT 88"], size: 12, positive: true },
              { pair: ["NOW 3", "NOW 8"], size: 14, positive: true },
              { pair: ["LEVEL 10", "LEVEL 10"], size: 14, positive: false },
              { pair: ["WAIT 11", "WAIT 11"], size: 16, positive: false }
            ];
            for (const [vw, vh] of [[640, 360], [1280, 720], [1920, 1080]]) {
              const vc = document.createElement("canvas"); vc.width = vw; vc.height = vh;
              const vctx = vc.getContext("2d");
              vctx.fillStyle = "#696969"; vctx.fillRect(0, 0, vw, vh);
              vctx.imageSmoothingEnabled = true;
              const b = M.computeSubtitleStripBounds(vw, vh);
              const r128 = document.createElement("canvas"); r128.width = 128; r128.height = 32;
              const rctx = r128.getContext("2d");

              for (const spec of cueSpecs) {
                for (const motion of [1, 3]) {
                  seqTotal++;
                  if (spec.positive) seqPositiveTotal++;
                  const im0 = renderCue128(spec.pair[0], spec.size, motion, 0);
                  const im1 = renderCue128(spec.pair[1], spec.size, motion, 1);
                  const cpu = new M.SubtitleChangeDetector();
                  if (initialized) gpu.reset();
                  const cdec = [], gdec = [];
                  for (const [im, t] of [[im0, 1000], [im0, 1300], [im1, 1800], [im1, 2160], [im1, 2500]]) {
                    rctx.putImageData(im, 0, 0);
                    vctx.drawImage(r128, b.sx, b.sy, b.sw, b.sh);
                    const sb = sampler.sampleBands(vc);
                    cdec.push(cpu.evaluate(sb.subtitleLuma, t, 64, 16, null, sb.fineLuma));
                    if (initialized) {
                      const gout = await gpu.evaluateFrameWithStats(vc, t);
                      gdec.push(gout ? gout.decision : null);
                    }
                  }
                  if (!initialized || JSON.stringify(cdec) === JSON.stringify(gdec)) seqParity++;
                  if (spec.positive && cdec.slice(0, 2).includes("capture") && cdec.slice(2).includes("capture")) {
                    seqPositiveBoth++;
                  }
                  if (!spec.positive && cdec.slice(2).includes("capture")) {
                    seqNegativeFalse++;
                  }
                }
              }
            }

            sampler.dispose();
            gpu.destroy();
            return {
              initialized,
              probeDiffs,
              seqTotal,
              seqParity,
              seqPositiveBoth,
              seqPositiveTotal,
              seqNegativeFalse
            };
          })()`)
        }
      )

      if (process.platform === "darwin") {
        expect(out.initialized).toBe(true)
      }
      for (const p of out.probeDiffs) {
        expect(p.diffFine).toBe(0)
        expect(p.diffCoarse).toBe(0)
      }
      expect(out.seqParity).toBe(out.seqTotal)
      expect(out.seqPositiveBoth).toBe(out.seqPositiveTotal)
      expect(out.seqNegativeFalse).toBe(0)
    } finally {
      server.close()
    }
  }, 45_000)

  it("R6-P2-2: error-toast Retry Copy & Download PNG enforce single-flight exportInFlight + exportGeneration ownership across concurrent exports", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          import { StitchWorkbenchController } from "./src/ui/stitch-drawer/stitch-controller.ts";
          (window as any).__R6Retry = { StitchWorkbenchController };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      if ((req.url || "") === "/bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end('<!doctype html><html><head><meta charset="utf-8"><script src="/bundle.js"></script></head><body><div id="host"></div></body></html>')
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        [],
        `http://127.0.0.1:${port}/`,
        async (evalInPage) => {
          return await evalInPage<{
            duringGreen: {
              writeCount: number
              downloadCount: number
              generation: number
              busy: boolean
              toasts: string[]
              finalColor: number[] | null
            }
            afterGreenFinish: {
              writeCount: number
              generation: number
              busy: boolean
              toasts: string[]
              finalColor: number[] | null
            }
            afterIdleRetryCopy: {
              writeCount: number
              lastWriteGen: number
              lastWriteBusy: boolean
              generation: number
              busy: boolean
              toasts: string[]
              finalColor: number[] | null
            }
            afterIdleFallbackDownload: {
              downloadCount: number
              generation: number
              busy: boolean
              toasts: string[]
            }
          }>(`(async () => {
            const { StitchWorkbenchController } = window.__R6Retry;
            const host = document.getElementById("host").attachShadow({ mode: "open" });
            const toasts = [];
            let retryCopyAction = null;
            let fallbackDownloadAction = null;

            const ctrl = new StitchWorkbenchController({
              getVideo: () => null,
              getOverlayRoot: () => host,
              getSettings: () => ({}),
              showToast: (_msg, kind, opts) => {
                toasts.push(kind);
                if (kind === "error" && opts && Array.isArray(opts.actions)) {
                  retryCopyAction = opts.actions[0];
                  fallbackDownloadAction = opts.actions[1];
                }
              }
            });

            const canv = document.createElement("canvas");
            canv.width = 64; canv.height = 48;
            const ctx = canv.getContext("2d");
            const makeFrame = async (color, id) => {
              ctx.fillStyle = color;
              ctx.fillRect(0, 0, 64, 48);
              const blob = await new Promise((r) => canv.toBlob(r, "image/png"));
              return {
                id,
                width: 64,
                height: 48,
                timestampSec: 0,
                subtitleText: "",
                subtitleEnabled: false,
                isMain: true,
                hidden: false,
                customCrop: null,
                blob,
                objectUrl: URL.createObjectURL(blob)
              };
            };
            const redFrame = await makeFrame("rgb(255, 0, 0)", "red-old");
            const greenFrame = await makeFrame("rgb(0, 128, 0)", "green-new");

            const readC = document.createElement("canvas");
            readC.width = 1; readC.height = 1;
            const readCtx = readC.getContext("2d", { willReadFrequently: true });

            const writes = [];
            let finalColor = null;
            let releaseGreenWrite = null;
            let downloadCount = 0;
            const origAnchorClick = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function () {
              if (this.hasAttribute("download")) {
                downloadCount++;
                return;
              }
              return origAnchorClick.call(this);
            };

            Object.defineProperty(navigator, "clipboard", {
              configurable: true,
              value: {
                async write(items) {
                  const n = writes.length + 1;
                  const entry = { n, busy: ctrl.exportInFlight, gen: ctrl.exportGeneration, color: null };
                  writes.push(entry);
                  const pngBlob = await items[0].getType("image/png");
                  const bmp = await createImageBitmap(pngBlob);
                  readCtx.drawImage(bmp, 0, 0, 1, 1);
                  bmp.close();
                  entry.color = Array.from(readCtx.getImageData(0, 0, 1, 1).data);
                  if (n === 1) {
                    throw new DOMException("Clipboard denied first write", "NotAllowedError");
                  }
                  if (n === 2) {
                    await new Promise((r) => { releaseGreenWrite = r; });
                  }
                  finalColor = entry.color;
                }
              }
            });

            // 1) First copy (red, gen=1) -> fails -> exposes retryCopyAction & fallbackDownloadAction
            ctrl.frames = [redFrame];
            ctrl.copyCurrentStitch();
            for (let i = 0; i < 40 && !retryCopyAction; i++) {
              await new Promise((r) => setTimeout(r, 15));
            }

            // 2) Second copy (green, gen=2) -> starts and pauses inside navigator.clipboard.write
            ctrl.frames = [greenFrame];
            ctrl.copyCurrentStitch();
            for (let i = 0; i < 40 && !releaseGreenWrite; i++) {
              await new Promise((r) => setTimeout(r, 15));
            }

            // 3) Click stale red Retry Copy AND stale red Download PNG WHILE green (gen=2) is in-flight!
            retryCopyAction.onClick();
            fallbackDownloadAction.onClick();
            await new Promise((r) => setTimeout(r, 50));

            const duringGreen = {
              writeCount: writes.length,
              downloadCount,
              generation: ctrl.exportGeneration,
              busy: ctrl.exportInFlight,
              toasts: [...toasts],
              finalColor: finalColor ? [...finalColor] : null
            };

            // 4) Complete green write -> green wins cleanly!
            releaseGreenWrite();
            for (let i = 0; i < 40 && ctrl.exportInFlight; i++) {
              await new Promise((r) => setTimeout(r, 15));
            }
            const afterGreenFinish = {
              writeCount: writes.length,
              generation: ctrl.exportGeneration,
              busy: ctrl.exportInFlight,
              toasts: [...toasts],
              finalColor: finalColor ? [...finalColor] : null
            };

            // 5) Now idle -> click red Retry Copy -> acquires gen=3 & writes red PNG!
            retryCopyAction.onClick();
            for (let i = 0; i < 40 && ctrl.exportInFlight; i++) {
              await new Promise((r) => setTimeout(r, 15));
            }
            const lastW = writes[writes.length - 1];
            const afterIdleRetryCopy = {
              writeCount: writes.length,
              lastWriteGen: lastW.gen,
              lastWriteBusy: lastW.busy,
              generation: ctrl.exportGeneration,
              busy: ctrl.exportInFlight,
              toasts: [...toasts],
              finalColor: finalColor ? [...finalColor] : null
            };

            // 6) Now idle -> click red Download PNG fallback -> acquires gen=4 & downloads once!
            fallbackDownloadAction.onClick();
            for (let i = 0; i < 40 && ctrl.exportInFlight; i++) {
              await new Promise((r) => setTimeout(r, 15));
            }
            const afterIdleFallbackDownload = {
              downloadCount,
              generation: ctrl.exportGeneration,
              busy: ctrl.exportInFlight,
              toasts: [...toasts]
            };

            HTMLAnchorElement.prototype.click = origAnchorClick;
            ctrl.destroy();
            return {
              duringGreen,
              afterGreenFinish,
              afterIdleRetryCopy,
              afterIdleFallbackDownload
            };
          })()`)
        }
      )

      // While green (gen=2) is in-flight: stale retry & fallback are rejected immediately with 0 extra writes/downloads and 0 false success toasts
      expect(out.duringGreen.writeCount).toBe(2)
      expect(out.duringGreen.downloadCount).toBe(0)
      expect(out.duringGreen.generation).toBe(2)
      expect(out.duringGreen.busy).toBe(true)
      expect(out.duringGreen.toasts).toEqual(["error", "info", "info"])
      expect(out.duringGreen.finalColor).toBeNull()

      // When green finishes: green owns the clipboard ([0, 128, 0, 255]) with a single success toast
      expect(out.afterGreenFinish.writeCount).toBe(2)
      expect(out.afterGreenFinish.generation).toBe(2)
      expect(out.afterGreenFinish.busy).toBe(false)
      expect(out.afterGreenFinish.toasts).toEqual(["error", "info", "info", "success"])
      expect(out.afterGreenFinish.finalColor).toEqual([0, 128, 0, 255])

      // When idle: Retry Copy acquires gen=3 with exportInFlight===true and writes red ([255, 0, 0, 255])
      expect(out.afterIdleRetryCopy.writeCount).toBe(3)
      expect(out.afterIdleRetryCopy.lastWriteGen).toBe(3)
      expect(out.afterIdleRetryCopy.lastWriteBusy).toBe(true)
      expect(out.afterIdleRetryCopy.generation).toBe(3)
      expect(out.afterIdleRetryCopy.busy).toBe(false)
      expect(out.afterIdleRetryCopy.toasts).toEqual(["error", "info", "info", "success", "success"])
      expect(out.afterIdleRetryCopy.finalColor).toEqual([255, 0, 0, 255])

      // When idle: Download PNG fallback acquires gen=4 and downloads once
      expect(out.afterIdleFallbackDownload.downloadCount).toBe(1)
      expect(out.afterIdleFallbackDownload.generation).toBe(4)
      expect(out.afterIdleFallbackDownload.busy).toBe(false)
      expect(out.afterIdleFallbackDownload.toasts).toEqual([
        "error",
        "info",
        "info",
        "success",
        "success",
        "success"
      ])
    } finally {
      server.close()
    }
  }, 45_000)

  it("R6-P1-1: 640x360 continuous Chinese subtitle playback rejects hand/knife partial occlusion & uncovering duplicates across all rVFC phases in both CPU and WebGPU", async () => {
    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          export * from "./src/core/subtitle-change-detector.ts";
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      globalName: "R6OccMod",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      if ((req.url || "") === "/bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end('<!doctype html><html><head><meta charset="utf-8"><script src="/bundle.js"></script></head><body></body></html>')
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        ["--enable-unsafe-webgpu"],
        `http://127.0.0.1:${port}/`,
        async (evalInPage) => {
          return await evalInPage<{
            initialized: boolean
            hasSystemCjkFont: boolean
            phasesTested: number
            cpuExactCount: number
            gpuExactCount: number
            parityCount: number
            vecCpuExactCount: number
            failures: unknown[]
          }>(`(async () => {
            const M = window.R6OccMod;
            await document.fonts.ready;
            const sampler = new M.VideoSubtitleSampler();
            const gpu = new M.WebGpuSubtitleDetector();
            const initialized = await gpu.init();

            const probe = document.createElement("canvas");
            probe.width = 64; probe.height = 64;
            const pctx = probe.getContext("2d", { willReadFrequently: true });
            const drawProbe = (ch) => {
              pctx.fillStyle = "#000";
              pctx.fillRect(0, 0, 64, 64);
              pctx.font = "700 44px 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans CJK SC', sans-serif";
              pctx.fillStyle = "#fff";
              pctx.fillText(ch, 8, 48);
              return pctx.getImageData(0, 0, 64, 64).data;
            };
            const dA = drawProbe("昨");
            const dB = drawProbe("睡");
            let diffPx = 0;
            for (let i = 0; i < dA.length; i += 4) if (Math.abs(dA[i] - dB[i]) > 32) diffPx++;
            const hasSystemCjkFont = diffPx >= 20;

            const c = document.createElement("canvas");
            c.width = 640; c.height = 360;
            const ctx = c.getContext("2d");

            // Deterministic outlined multi-stroke Chinese glyph renderer for bare Linux CI runners lacking CJK system fonts
            const drawVectorCjkLine = (text, cx, cy) => {
              const chars = Array.from(text);
              const slotW = 22;
              const startX = cx - ((chars.length - 1) * slotW) / 2;
              for (const pass of ["stroke", "fill"]) {
                ctx.save();
                ctx.beginPath();
                chars.forEach((ch, idx) => {
                  const gx = startX + idx * slotW;
                  const code = ch.codePointAt(0) || 65;
                  const v1 = ((code * 17) % 7) - 3;
                  const v2 = ((code * 31) % 7) - 3;
                  // Top & bottom horizontal bars + 2 distinct interior verticals/diagonals per character code
                  ctx.moveTo(gx - 7, cy - 7); ctx.lineTo(gx + 7, cy - 7);
                  ctx.moveTo(gx - 6, cy); ctx.lineTo(gx + 6, cy + (v1 > 0 ? 1 : -1));
                  ctx.moveTo(gx - 8, cy + 7); ctx.lineTo(gx + 8, cy + 7);
                  ctx.moveTo(gx - 4 + (v1 % 2), cy - 8); ctx.lineTo(gx - 3, cy + 8);
                  ctx.moveTo(gx + 3, cy - 8); ctx.lineTo(gx + 4 + (v2 % 2), cy + 8);
                });
                ctx.lineCap = "round";
                ctx.lineJoin = "round";
                ctx.lineWidth = pass === "stroke" ? 5.2 : 2.1;
                ctx.strokeStyle = pass === "stroke" ? "#101010" : "#f7f7f7";
                ctx.stroke();
                ctx.restore();
              }
            };

            // Paint a realistic 640x360 cooking/fruit scene at time tSec (0..8.5s):
            // - 0.0..2.8s: Cue 0 "昨天晚上没睡好" (with skin-toned hand/knife sweeping across 1.0..2.0s covering 1 char, then uncovering 2.0..2.8s!)
            // - 2.9..5.7s: Cue 1 "天明的时候又睡着了" (with bright white bowl/fruit highlight moving near right margin 3.9..5.2s!)
            // - 5.8..8.2s: Cue 2 "发现老公现在越来越开窍了"
            const paintFrame640 = (tSec, forceVector = false) => {
              const shift = tSec * 38;
              for (let band = 0; band < 18; band++) {
                const y = band * 20;
                const v = Math.round(92 + 24 * Math.sin(band * 0.6 + tSec * 1.9));
                ctx.fillStyle = "rgb(" + v + "," + Math.max(40, v - 12) + "," + Math.max(30, v - 22) + ")";
                ctx.fillRect(0, y, 640, 20);
              }
              for (let k = 0; k < 10; k++) {
                const bx = ((k * 74 + shift * (k % 2 === 0 ? 1 : -0.8)) % 680 + 680) % 680 - 20;
                const by = 250 + (k % 3) * 28;
                ctx.fillStyle = k % 2 === 0 ? "rgb(148, 96, 68)" : "rgb(78, 112, 64)";
                ctx.fillRect(bx, by, 38, 22);
              }

              let cueIdx = -1;
              let text = "";
              if (tSec >= 0.2 && tSec < 2.8) {
                cueIdx = 0;
                text = "昨天晚上没睡好";
              } else if (tSec >= 2.95 && tSec < 5.7) {
                cueIdx = 1;
                text = "天明的时候又睡着了";
              } else if (tSec >= 5.85 && tSec <= 8.2) {
                cueIdx = 2;
                text = "发现老公现在越来越开窍了";
              }

              if (text) {
                if (hasSystemCjkFont && !forceVector) {
                  ctx.save();
                  ctx.font = "700 22px 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans CJK SC', system-ui, sans-serif";
                  ctx.textAlign = "center";
                  ctx.textBaseline = "middle";
                  ctx.strokeStyle = "#101010";
                  ctx.lineWidth = 4.5;
                  ctx.lineJoin = "round";
                  ctx.fillStyle = "#f7f7f7";
                  ctx.strokeText(text, 320, 318);
                  ctx.fillText(text, 320, 318);
                  ctx.restore();
                } else {
                  drawVectorCjkLine(text, 320, 318);
                }
              }

              // Partial occlusion 1: skin-toned hand/knife partially occluding "睡" during 1.05..1.95s (held > 400ms!), then uncovering 2.0..2.75s!
              if (tSec >= 1.05 && tSec <= 1.95) {
                const prog = Math.min(1, (tSec - 1.05) / 0.2);
                const hx = 344 + (1 - prog) * 6;
                ctx.fillStyle = "rgb(168, 128, 102)";
                ctx.fillRect(hx, 307, 17, 22);
              }
              // Partial distraction 2: bright unoutlined fruit/bowl rim drifting on right side during 3.95..5.15s!
              if (tSec >= 3.95 && tSec <= 5.15) {
                const fx = 468 + Math.sin((tSec - 3.95) * 3.1) * 10;
                ctx.fillStyle = "rgb(232, 224, 198)";
                ctx.fillRect(fx, 309, 26, 18);
              }
              return cueIdx;
            };

            let phasesTested = 0, cpuExactCount = 0, gpuExactCount = 0, parityCount = 0, vecCpuExactCount = 0;
            const failures = [];
            for (const stepMs of [200, 233]) {
              for (const phaseMs of [0, 67, 133]) {
                phasesTested++;
                const cpu = new M.SubtitleChangeDetector();
                if (initialized) gpu.reset();
                const cpuCues = [];
                const gpuCues = [];
                for (let tMs = 200 + phaseMs; tMs <= 8200; tMs += stepMs) {
                  const cueIdx = paintFrame640(tMs / 1000, false);
                  const b = sampler.sampleBands(c);
                  if (cpu.evaluate(b.subtitleLuma, tMs, 64, 16, null, b.fineLuma) === "capture") {
                    cpuCues.push(cueIdx);
                  }
                  if (initialized) {
                    const g = await gpu.evaluateFrame(c, tMs);
                    if (g === "capture") gpuCues.push(cueIdx);
                  }
                }
                const cpuOk = JSON.stringify(cpuCues) === "[0,1,2]";
                const gpuOk = !initialized || JSON.stringify(gpuCues) === "[0,1,2]";
                const parOk = !initialized || JSON.stringify(cpuCues) === JSON.stringify(gpuCues);
                if (cpuOk) cpuExactCount++;
                if (gpuOk) gpuExactCount++;
                if (parOk) parityCount++;
                if (!cpuOk || !gpuOk || !parOk) {
                  failures.push({ mode: "primary", stepMs, phaseMs, cpuCues, gpuCues });
                }

                // Always verify deterministic vector CJK fallback too so macOS proves Linux CI parity!
                const vecCpu = new M.SubtitleChangeDetector();
                const vecCues = [];
                for (let tMs = 200 + phaseMs; tMs <= 8200; tMs += stepMs) {
                  const cueIdx = paintFrame640(tMs / 1000, true);
                  const b = sampler.sampleBands(c);
                  if (vecCpu.evaluate(b.subtitleLuma, tMs, 64, 16, null, b.fineLuma) === "capture") {
                    vecCues.push(cueIdx);
                  }
                }
                if (JSON.stringify(vecCues) === "[0,1,2]") vecCpuExactCount++;
                else failures.push({ mode: "vectorFallback", stepMs, phaseMs, vecCues });
              }
            }

            sampler.dispose();
            gpu.destroy();
            return { initialized, hasSystemCjkFont, phasesTested, cpuExactCount, gpuExactCount, parityCount, vecCpuExactCount, failures };
          })()`)
        }
      )

      if (process.platform === "darwin") {
        expect(out.initialized).toBe(true)
        expect(out.hasSystemCjkFont).toBe(true)
      }
      expect(out.failures).toEqual([])
      expect(out.cpuExactCount).toBe(out.phasesTested)
      expect(out.gpuExactCount).toBe(out.phasesTested)
      expect(out.parityCount).toBe(out.phasesTested)
      expect(out.vecCpuExactCount).toBe(out.phasesTested)
    } finally {
      server.close()
    }
  }, 45_000)

  it("R7-P2-1 & R7-N1: 640x360 production-sampler dual-backend recall on Track 3->8 (18px, motion 0) & ON 3->8 (16px, motion 3) plus exact 27/75 integer temporal-stability boundary parity", async () => {
    // 1) Pure Node R7-N1 integer cross-multiplication boundary & R7-P2-1 symmetric tile witness checks
    expect(isGlyphTemporalStableCounts(27, 75)).toBe(true)
    expect(isGlyphTemporalStableCounts(26, 75)).toBe(false)
    expect(isGlyphTemporalStableCounts(54, 150)).toBe(true)
    expect(isGlyphTemporalStableCounts(63, 175)).toBe(true)
    expect(isGlyphTemporalStableCounts(0, 0)).toBe(false)
    // R7-P2-1 exact 640x360 tile stats: Track 3<->8 (18px, m0) & ON 3<->8 (16px, m3) pass symmetrically;
    // opposite-sign hand occlusion (cA=17>cB=8 while oA=22<oB=25) remains strictly rejected!
    expect(isTileGlyphMutated(1, 6, 10, 4, 18, 14)).toBe(true)
    expect(isTileGlyphMutated(1, 6, 4, 10, 14, 18)).toBe(true)
    expect(isTileGlyphMutated(1, 8, 16, 8, 23, 20)).toBe(true)
    expect(isTileGlyphMutated(1, 8, 8, 16, 20, 23)).toBe(true)
    expect(isTileGlyphMutated(1, 9, 17, 8, 22, 25)).toBe(false)
    expect(isTileGlyphMutated(1, 9, 8, 17, 25, 22)).toBe(false)

    const chromePath = findChromeBinary()
    if (process.env.CI) expect(chromePath).not.toBeNull()
    if (!chromePath) return

    // Exact SHA-pinned r4Corpus 128x32 witness buffers for Track 3->8 (18px, m0) and ON 3->8 (16px, m3)
    const r7WitnessGzB64 =
      "H4sIAAAAAAACE+2Zd5Rc5XmHhe1jcEEgVmj7rFa76g2EQAJpZ3en9957nztzp/fee9nZJjtgAnZiTDBO4tjGx6Y5oZl2EMLEiYkTHJmDMZIRBoNCvTnfd2dXoBUn5rCW/ojuX9qzq/m+ud99f+/zvNfhuHhdvC5en+1CEAT5S3720vVJf4MGAq6P/R+H07lKO3L6g8uX+5OW1x86oEDPrO4MeKxWr381NuC0Htqzd+/efdfs3bt3jwg950ci3i1M9bDdufQj6tzfSxjum/R89uXt/gPEQiId94RTqUxg2OREnE7EgThdKLy9COJ0ORG7t//Jd0ZMaPeEUGsv/+HjL/3w4HbPZ74D9tBO89FHf/4r7MTPH3/63lGb34fYXWjArjd7fYgDcQdselvA5Rm8/3cjZqfH5/GgDsQ/asfu4FleeWsf+bMfgUu1sXfosmvej60h9A4Qhgnjg0MC23jf2MgA3Wv3qjYOjg9sVIb7H3x1xBjg9o3s1qIuxTj2N1+gjx7Evr4x8NkfAdTrCQsmsPSehDs80v42+fhM75Dn1yd+/73NxAh7feW3J4+Xe2QbH3iVgPLX33n3OrbHRzr0q4O0Mjr09vcIq/AIIojdwzqEpXYEbZ6Bxz54oXHjJQWsTLS//3S/ev0D77mJcezu3t6fvbKZv/b+D0n7PAiqGR/epub3ijHTnuBqlADiZYP1Q3bv0A8w6zrK4Ls//JLg0iZ2aG0Ko/VLLg9iyjWPnhy87Pvv7NsaAHfMaXOM3+R+sdFnQR2ruv7gfW8Pm9Gxyau/uufq6ofEz/3ql1e7I5p+P/GSR0988bb3DmyD3xdBvTrCf2LvmtZbV3n9gQdf3WgMHPxy9pkXXjz14cQVb/+A4LOhwuvpG/75pZuxw5sidvjEmMzoztFdt2De8QCy2uuP2DSDz76XpO+7FbvpytM/JHhtTg1TM/Rj7I/vza63uEBN3jgyOOXWsi9/7reDVudqr09w77dg0j59bwI7/MUX/63XHVH3srd/4cF3r49iyStRFHF4er9/X08wkB3+h7c26dFVWv+DJFz//t8RPLuSH9xwrejyh96nXnILRh4SfymDkS95+OUNX7oFs/R4nPbgeA27bkR47YYTj/Wu1vkTsTxc/4nTI07KIewpOuWu32Oi7dt/+5aNWMLmB4eeeHur5Ip7MP1WD+IRDf/3606S9Pk3bjjkX53z5+z9d9tOsH7zewMWN0Hxy1Mv38574DB1csudJ06+4F9nHGn8fZ+L13fnPf0Un913w9bvvHLipTt37fKsUgs2bxsZEbvtbtbQABF1Irv7xwhDWwa26QKMfsJ4/2aDnzk0MOn0sXqHd6pcCOJl9A+NDQ8wfKuFIE7U5gB84fZ63aC7I6D9eL2o3ec16ZEAiuC/AP0H/Bni81n0Fr9vFZHI6UDOYBbefsE/EQRFAegs/dRlHgRBuw364nXxunhdvC5eF6//V/6PXkj/R4Mui83nu1D+77bs7B0Z7Kd4L4j/Iy7tevPTL/3m767Z7b0Q/u/wDlaxO7jml1/fS/FdAP93y7d98KNLqWP7sNsIF8L/PezDWHRP1T9w4mcD3gvg/y4N4fQDl9HGDmD58Qvh/4hvt+SVm9m6Y3cOqFyru/6f5f+I75qxY9jL72PoFTanY1XX/3P8H/HRt5/6l+2jhDbm2nwh/D9AuO3DrYcc4rW/OH4h/B/xDj74h0FvIE24QP4fGF3ADg8L969/+Wjfap3/p/B/u5e5/dXXEbLwKYy5L3Ah/N977Y5vvnTidz+6adOqjD8+tf87vMzBwbHhPqLH6VilDXxa//db9WavfxUh6NP6v/Oi/1+8Ll7/9xVOl1uzc3MztXzMY1YKGKRJ4hSVLdbavNFMsVIt55Mht1WvlIjFUpXe6o6kS9Vmo1bKRFwmJZ9BIk5MkpkitdUXL9RaMzPNSjbqteuVEpFILNdZ0EA8ky8Vc6mwy6wWs6mkaRL4bHsgVW7NLSzMtcrpTKU9f2RxrlVOBRCdlMek0RhsocKA+KLJbC6bjPqdJo1MyOfxxUqjI5AsNjpzc51mKem3acQsyvTkNIUlUpvd4VS+VC7lUmGP3aCSikVSpdbiCqWKtWazUcnFvDa1iEWenCCSGAKl2R3JVhqtVr2SjfmKDfDt68VkwGFQSgR8vkiutaCBWDqXzyYjXrtexmfSKFQGV6pDwLbnF4/MtyuZkNOoELAZdCZXpDQ6fNFkJptJhr2IQSnmcdhcoVyPBJLF5uzCwly7kg469FIujTQNNqsyu0KJXLFYyMSDLquuWK3XyrlEEDVrFRKxRK42OXyxTKlaq5ayUY9VLWJRJomTcNueWL7Wnp0Fmw06TWqpUCCUKHRWdzCRyRdy6agP0cv5TCqJTGODE0kUm7OLi/MztWzEZVaJuSwmmydWmbqbTYQ9dr1CxM3nMomQx6aH312s0Nt9cJW5TrOcCiI6CZs6BZbnK4zOYDJfrlZK2XjAadbKu5v1x7PleqNeySf8dq2ETZmaIE7TeHIjGs6UmzMz7VohGUTNGplYKJIqDTZPOJktFAuZmN9hkPOZlOl0LICa1RIuOHiuRGMD255bPLLQqeeibrNSyKZTaUyeVGt1hxKZXC4dD7qtOoWIz+UJZVqrJ5arzczNz7Wr2TBqlPPopMkpEp0nM4B9FctluJBJo5CIxDK42Rw8+GIq6NDLuNSpiYm4H9FJubTpyUkSnSc3uiLZantufrZVyUbcFq1MyOcLJCoD4g0n8dVRs1rMYVApNLZQaXbH8vXOwpHF2UYh7rVqJFwmncHiy8Bm4+lsNh0LusBncDkcvkRtcUey1Zn5hYVOvQBrjUmZniaHnAYZlzZNJE5ROVId4k/ky/V6tZiOeO0GlUwslip1VlcomS/XapV8Mgj/egr+tUSHBNPlZme206pkox6bTi7i84Xga/oiqVw+n0mEQNVx6GQyhcGXG9AwWH5xcQ5Uj10nE7CZTK7Aa1WL2DQK/D5Ghx8897lU1O80a2QiAV8oVZvRULrU7MzNtmvgROR8DoNKmqKwxWokEM+UqtVaKRWBVSdVavV6izucKlQbjVopHXaZFHw6jAiWCJxsod7uzDRARIDnTSQUyzVmu0Em5HG5AqnG7PRHU9kcKCO7Xi5g02l0tkBhhNteABEBtq1R8/ZvHt/HVcqNqB2NF3LZjNcGi4Er4dywj+xIJEvN2fn5TqOY8MHqmcIjwuKOpAvlcimXDLlteqUUv7OeMKg6sUxtRLzg95VyHmSVUsgkT01OUVhijd2fLDU783PgAwMOvX7/lQd1uoPriIHI9PDmIU8mIRoi7JMwaWTmtvUM/eQGebs1fwRERDrkNMgFHAadyflIRES8iFEl4XM4PJHCACJCBOsC8cXz1Van067l416rSsgkT05MkpgCldkdyZRq9VolnwiiFo1ux85HTj3x+KlHthMXR+54IzmWjW7OPriWOTlBGd/7yxcffecn/a6FDoyIgNOkkgoFArFCZ3UF45k8ONduRJDJdLYYrzUmWyDXO4IgkBcXYbI59DIeg0KmMLig6sLJbD6fBWlhUEpkN46efGisf3DsoROEwJ6fvvbHHaLYppln11Inpiav+q+f9FxFwhq75ssgIj6SZ/5Ytlxr1Cu5uM+uFZ+JCFckW2lSWEKV1RsvNDqgH1QyYZdZJeFzwf3R25bKCEYEj0nnXPHdk1dRIgVFz8m/3bXrkdmjd/UENjafuoJFFeyhYTtZjZ5Hfj5SjoXcNp1CzOfxRXKdzRvL1dogIiqZMF5reKkbHIFErlSBWRVKl+rNZr2cjYLjkYpFEoXWggYT2WKlUszGfHY8Ikg3bny3PJqMZG7ZV3xn15XP5OnYfvKWxtPrpGIte/T6zX75+jfmNqedZrWYy6BS6WyRyuKJ5RuzizAiYh4L+AWdzuJLlyNCqDQ5A/FMoZjH+4FCIhSKZVqLK5wuNWY6M81yOuTUSznUKeIEdc8EJiYm4tmOWISR1xydX/P8vRsIrafWmy2usN2qH7vumz8e0Hn0Mt5SoOgdIRARc7MwIqw6uVggEErh0w7ONRMPgrTA+4HXblCIuEwGiydWg20vJVvMY1EJWTQymSq4jvohnZVLZRtS+oesNcfmP8/D+J9feKLXH0yXj9wt4P4JO9KjtMn59GWK8MWypWqtUkjDiJBJYNW5Q6lCBaZcyBVO5oqlYjYRBA2VSZmeItG5MoMznKm25xfmO/VC3GfXyYVcDlcgMVIPYRJWLZ0qUqXY9Jpjrf6en/7rmoUn+lOZRs0WDI9tUWK39pm7Nx/mGUiUbCrqd4CI4PMEEpXJGUyBip7vwNCuNNrtRhngjIJHn17Oqni+2mg1q4VkyGXBI0JlsAcdo/9T3/X1XKK4qXl67NJnWv3X7Mfo+acHC4X5g/u3CmYjvfOnCSIpj8cXyjRmNBADq0OKkAtYNCqNyZfpHcE0QB4YEUGHfn5xYbZZSvpsGshHZDpXqrV5IqlcsZBLRXyIUS0DEaECEZGbHbv1zT5ROTHd++bt69c/2b5K8JW7js4+NlwuzI/95OmvxPJDrbcGeVIJyDMf5LdKMRPxWGAOEifJTLzW6jNd5HEaVYuQvYIOg0LIZbE4QjkACvBkpmIB1KKR8tlMJkcoNzhAr/mrwMDxo3tGhvceOz54qOdop1d1ePvrr903Wsk0qVzMdXXv1HuzV8slSr3dF8dZpVEEoS2GywOKMKHg7GvVci6BR0S7CSgMtA+AjKAJxNL5UjGfjnhsWgmHRpqC8Y3jzNxfi0Z/9NqxY6/ds2mXfO2D+RGbhxB/4w5CJRn3bYi/+R9HX51ZNyWUamFoA4oA8IMaFQIWQDieVNOliEwCNAEYEcv9QARZKpwq1lvtZq2Q8EHAnJwgTtMhzqRL9VarNqPo3SMQ7F53k0K+jzDEj6S8w5uH6aWo1ynvHePyN689xOYpTO5oHscSSBEaqZAH+NVg94QTyxQh4TJoVAbHhxhVYj6HzRHIdHZfotCYXVicnwE4Y5Dz6ORpEpUFIiIYB9iUTfhDTvaB/dNShUxrNXuypfpsK5+rpIIOnVx009bx62gMUPSBJN6CM1EvglOEQmdxBRO5UhXeeQA/tOlJ4jSNa1AKmFQSXMWMF/3iQqeej3ksGgmPzQLIaOxGBORbuUgo5PN4Yo3VkyjWOwsLRxabUB2ETAaDwWAJFZAiAJCCB0gLEkck05hdIZBns51WNRtxAVKDCcUWSziAwvCsCqZKjfYMwLMQatHIxSKRVAmaAB4R8QAeEVNTJBoP4EwG4MxCp5aP+2y6JcoynYFxu14h5DDoDI5IaXJFcjVIEc0SPFkOHSKPwsBnkKdA5kh1dl8sUyiXADI6zRo5REYj0kXGRjkDAZMGIgLngkS+2mw1a0sRIYIR4YlAEcknQ6gJEN7U5DROaqlyq4slfkQvx/kVPO08FoPB4ks1FhesujRoAlq5kMvmAFh3hTOV9hyIiC7OUKe7EeGNpPPFYj4V9TlMakjXeERUmzMzrWou5rEAmYN6JlRZPFFA6Q1AkHiewYjwRtMFoUAE0yKSyhUK2WTYbdVIOHQyCazSzarliJALOSwWRyDTWl3diAi6LBqpgMNkcYQKgzOY7lIEVAcpl04mUehcidYKqR/6FGivIoGwGxHVVkcK8CQEkBH2X7dZBbdNJDGEKos3lq9Cq8yBiFBKITKaHP4o/t0jHpsGRMT0NJUt0thA0ePClQF3Hxcxmc56hiLAMw3vt0wHIqI1t3hEZcCtcn5+tllK+QGgUKenwAeqLe5QMl8qF7OJkNuqU0pFeEREUqVaq9Ws5mM+m2bZKhVmVyRTBhQBqs6uhxKKVx0uIlGvXQsoYmqKzFiqtbn5We3SRhZg0ZuUQhwZFXrQo8GDDBRYLeFDqwQRUWx0Fhbn21WIMyAipslMGBEJGBHJsMcGbpVILAcKnC7V2zPtegnoNaw1UPSgC6WKtUarVs4UzoPkB50GpYjH4fJACHrDCfDsAMdQS7jnRfIRAx7wGrMzEMsUSqV8Gj8OOum8SL5C0n12wplSY2amXQddEaDw5EQ2dh4kn8Vi86Vamy8O28tCp5aLuIwKPpNCIp8XyZ+mMASwK4L2Mg/bi1UjhV3vvEg+bsuBZLEGezvcLAx4ldFtPQ+ST+eB5h5NF2BqAaiTi2F7cfg/QfK7/ZEj0TnOknyxgC+QQslPni35PJn+HJIPEnspBAHUmUFis1g8kdKEhjPnlHwFf2kOqLF5AcFXKwVc8mUiicpoR93BVKHabteL6TBqVuGST+IqLS5f7FySD6GuWMglw26LWgwSm0SDJ5Iqn0vytVLARjjB+6I4Q/sgwfO4MinpIFGWaddnF6v5aiXus0vZbAqQdSHjwI2CWDG3QvLd4XSx1myBiAAqw8TbC6i1aK5yDsk3KMUC3pk5YC6bWiJ4CoV37bqDWu3BftXN3xAMbxl2Rd2MQcIuNo3JlY4NC/UH+kzl9ArJx9sSyEGQwQBpqXhEJHNFEuNsye96M/jqmSKYA2aW54BExtiuR049/viph7YwvrXx22+kCAHnxvyDV0rFcutW9iu/fuTtO652Jr0rJH9u8QhgShDnIi6LycKhDkYEaM8fl3whX/CxOSBoHVDbiUT6dZtOPrRpcHjs4RME+/Z7X/vjDpJ9aOZoj8HoNoz86Z96+qhYekfSukLyZzog8oKoCZcZCHWgW+XTsZWST2fyJNozc0CQVSYlrk+Sq+46eRUvX5H2nPzO6OhjnaN3f1U70Hpyg8udl1KxCeM/9j7y2KBfv0Lyy8UlqBN/JCKatWIyGIyfJfmTJDpfYXJFYeZ054AamZDHE4g1kk3vlnbOZDIzO0rvbr3sWeD/+wmtJ3tDkZpzN4Zs1/e8djvBrVoh+V2o43HAnMvijuZARIAcjLrPlnxc25FAIl+p1yHBL88BLUHxYUwkmi3mClQxRlrz7Nya5+/r6W8/2ZdIleZ2RH7jZH/34VGOWXaW5CeCeERQyFQmX25EI9kuChcTPvvZkk9bIvhcHhK8WSsX4QSPBitK8oc0w9cq2SydAfx/4RIuxv/c4uMD2UyxMc594/gvsG9czlWKzpZ81NidA3ZrrQgioolHxNmSL1Wb4BxwmeDZDDqDLQQEn5lDDmFixdcLifhhGTa15lirD/r/40PFdIPExJzrNtz43s09Ev4KyVd153mgZXrgnK+UB5ykV0lXSL43ksrD34eW5oDTXZwpdvKbTtd3L8b9keHW6fFLn2lsoezD6Pmnhqvp4vC9z39Vqrx87vQgWbhC8uV8Fp3G6M4B4XeL+BxGlUTA5ayQfEC8nRZ4HWMBKDy5TPCZUnVh7NY3e6ke2/W9b97W3/9kfVthw3eenX1sYyOVHr7/ua8wOF/uvDVIFq+QfFjTch10jNxH54AU+grJ784BcZyhwzngUkRky7rB40d39/cB/2cNPNPae8Sy7fXX7h1vxhO7rZjrynWH3/vWOol8heQvvdfIgpQr5+Jw2gECZZpuXSH53TkgagJeDCJUtxwRvuCBTT8+9dxzp+7ZtNfZ80B6/9du2Rl5446N1ZBb05M99cKxP9y+gWKwrJD8j8wBZ1uA6/TLI3/1SsmvlyEyLs8BA5AyipmYz67VXH/5boFg99oDWtvhkWHz4mKOsHmYknKZ9dwNoyz+zqu5qPtsyadzRGqLB7AXmANCt1aJOAwancWXaWTnkPwuMgohwYM5IOioJYAzUjaLcs3mrQcEKp0j5E82GvVmIeDxI3D6zjxEFPmi8XNIvszgDGUqrdmlOSCoab5QqjIi3nNKfrdLSDTWpZEA3LZZKWRRyDQWX6IwOPyxXDGfS0eDHhsu+WDuEEsXzyH5Eq3dF8+VarXKyvcanyD5EJqW31kswIhYlnzVJ0g+Gs6eU/KX5oBJ/L0GwD2pyoTCiDgvko+/14h032tQaSy+HJ5Ie/7IeZH8ShVMYN0g4rtzQFBrhcbM3JxUdx4kH+hMwo/bMvQchckVTsNXnyrzeZB83K2NMPKo4DXjmYiAD+FfWvJb4MEyg5dUPIEEKnAyk8um4wGnyRf+S0s+mKvE/KDHgDmg1uwMxHPFSqWUiwcQvfx/AcUMRnAAQAAA"
    const r7Raw = gunzipSync(Buffer.from(r7WitnessGzB64, "base64"))
    const r7SamplesJson = JSON.stringify([
      Array.from(r7Raw.subarray(0, 4096)),
      Array.from(r7Raw.subarray(4096, 8192)),
      Array.from(r7Raw.subarray(8192, 12288)),
      Array.from(r7Raw.subarray(12288, 16384))
    ])

    const bundle = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `
          export * from "./src/core/subtitle-change-detector.ts";
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      format: "iife",
      globalName: "R7Mod",
      write: false
    })
    const bundleJs = bundle.outputFiles[0].text

    const server = createServer((req, res) => {
      if ((req.url || "") === "/bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
        res.end(bundleJs)
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end('<!doctype html><html><head><meta charset="utf-8"><script src="/bundle.js"></script></head><body></body></html>')
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    try {
      const out = await withCustomChromePage(
        chromePath,
        ["--enable-unsafe-webgpu"],
        `http://127.0.0.1:${port}/`,
        async (evalInPage) => {
          return await evalInPage<{
            initialized: boolean
            pinned640: Array<{ name: string; cpu: string[]; gpu: string[] }>
            live640: Array<{ name: string; cpu: string[]; gpu: string[] }>
            r27: { counts: { agree: number; total: number }; seqCpu: string[]; seqGpu: Array<string | null> }
            r26: { counts: { agree: number; total: number }; seqCpu: string[]; seqGpu: Array<string | null> }
          }>(`(async () => {
            const M = window.R7Mod;
            const witness = ${r7SamplesJson};
            const sampler = new M.VideoSubtitleSampler();
            const gpu = new M.WebGpuSubtitleDetector();
            const initialized = await gpu.init();

            const c640 = document.createElement("canvas"); c640.width = 640; c640.height = 360;
            const ctx640 = c640.getContext("2d");
            ctx640.fillStyle = "#696969"; ctx640.fillRect(0, 0, 640, 360);
            ctx640.imageSmoothingEnabled = true;
            const b640 = M.computeSubtitleStripBounds(640, 360);
            const r128 = document.createElement("canvas"); r128.width = 128; r128.height = 32;
            const rctx = r128.getContext("2d");
            const im128 = rctx.createImageData(128, 32);

            const evalPair640 = async (s0, s1) => {
              const cpu = new M.SubtitleChangeDetector();
              if (initialized) gpu.reset();
              const cpuSeq = [], gpuSeq = [];
              for (const [vals, t] of [[s0, 1000], [s0, 1300], [s1, 1800], [s1, 2160], [s1, 2500]]) {
                for (let j = 0; j < 4096; j++) {
                  const i = j * 4;
                  im128.data[i] = im128.data[i + 1] = im128.data[i + 2] = vals[j];
                  im128.data[i + 3] = 255;
                }
                rctx.putImageData(im128, 0, 0);
                ctx640.drawImage(r128, b640.sx, b640.sy, b640.sw, b640.sh);
                const sb = sampler.sampleBands(c640);
                cpuSeq.push(cpu.evaluate(sb.subtitleLuma, t, 64, 16, null, sb.fineLuma));
                if (initialized) {
                  const g = await gpu.evaluateFrame(c640, t);
                  gpuSeq.push(g);
                }
              }
              return { cpu: cpuSeq, gpu: gpuSeq };
            };

            const pinned640 = [
              { name: "Track 3->8 (18px,m0)", ...(await evalPair640(witness[0], witness[1])) },
              { name: "Track 8->3 (18px,m0)", ...(await evalPair640(witness[1], witness[0])) },
              { name: "ON 3->8 (16px,m3)", ...(await evalPair640(witness[2], witness[3])) },
              { name: "ON 8->3 (16px,m3)", ...(await evalPair640(witness[3], witness[2])) }
            ];

            // Also verify live font rendering on 640x360 with cross-platform DejaVu Sans / Arial
            const fineC = document.createElement("canvas"); fineC.width = 512; fineC.height = 128;
            const fctx = fineC.getContext("2d", { willReadFrequently: true });
            const lowC = document.createElement("canvas"); lowC.width = 128; lowC.height = 32;
            const lctx = lowC.getContext("2d", { willReadFrequently: true }); lctx.imageSmoothingQuality = "high";
            const makeLive = (txt, size, motion, ph) => {
              const im = lctx.createImageData(128, 32);
              for (let y = 0; y < 32; y++) for (let x = 0; x < 128; x++) {
                const k = x + ph * motion * 9;
                const v = motion ? Math.round(105 + Math.min(motion * 11, 33) * Math.sin(k * 0.27 + y * 0.39) + 11 * Math.cos(k * 0.15 - y * 0.65)) : 105;
                const n = (y * 128 + x) * 4;
                im.data[n] = im.data[n + 1] = im.data[n + 2] = v; im.data[n + 3] = 255;
              }
              lctx.putImageData(im, 0, 0);
              fctx.drawImage(lowC, 0, 0, 512, 128);
              fctx.font = "600 " + (size * 4) + "px DejaVu Sans, Arial, sans-serif";
              fctx.textAlign = "center"; fctx.textBaseline = "middle";
              fctx.strokeStyle = "#0f0f0f"; fctx.lineWidth = 8; fctx.lineJoin = "round";
              fctx.fillStyle = "#f8f8f8";
              fctx.strokeText(txt, 256, 64); fctx.fillText(txt, 256, 64);
              lctx.drawImage(fineC, 0, 0, 128, 32);
              return Array.from(lctx.getImageData(0, 0, 128, 32).data).filter((_, n) => n % 4 === 0);
            };
            const live640 = [
              { name: "live Track 3->8 (18px,m0)", ...(await evalPair640(makeLive("Track 3", 18, 0, 0), makeLive("Track 8", 18, 0, 1))) },
              { name: "live ON 3->8 (16px,m3)", ...(await evalPair640(makeLive("ON 3", 16, 3, 0), makeLive("ON 8", 16, 3, 1))) }
            ];

            // R7-N1 end-to-end CPU === WebGPU rational boundary test: agree=27, total=75 (exact 0.72) vs agree=26, total=75
            const buildRationalCase = (targetAgree) => {
              const numTiles = targetAgree === 27 ? 11 : 12;
              const makeBlank = () => {
                const f = new Uint8Array(4096).fill(105);
                for (let t = 2; t < 2 + numTiles; t++) {
                  const bx = t * 8;
                  for (let y = 12; y <= 19; y++) {
                    for (let dx = 0; dx < 8; dx++) f[y * 128 + bx + dx] = 20;
                    f[y * 128 + bx + 0] = 240;
                  }
                  f[12 * 128 + bx + 4] = 240;
                  f[15 * 128 + bx + 4] = 240;
                  f[19 * 128 + bx + 4] = 240;
                }
                return f;
              };
              const lastF = makeBlank(), pendF = makeBlank(), curF = makeBlank();
              const slotCoords = [[13, 2], [13, 5], [14, 2], [14, 5], [17, 2], [17, 5]];
              let remCurOnly = 38 - targetAgree;
              let remPendOnly = 37 - targetAgree;
              for (let k = 0; k < numTiles; k++) {
                const bx = (2 + k) * 8;
                const sh = k < (targetAgree - 2 * numTiles) ? 3 : 2;
                const co = remCurOnly > 0 ? 1 : 0; remCurOnly -= co;
                const po = remPendOnly > 0 ? 1 : 0; remPendOnly -= po;
                let idx = 0;
                for (let i = 0; i < sh; i++, idx++) {
                  const [ry, rx] = slotCoords[idx];
                  pendF[ry * 128 + bx + rx] = 240;
                  curF[ry * 128 + bx + rx] = 240;
                }
                for (let i = 0; i < co; i++, idx++) {
                  const [ry, rx] = slotCoords[idx];
                  curF[ry * 128 + bx + rx] = 240;
                }
                for (let i = 0; i < po; i++, idx++) {
                  const [ry, rx] = slotCoords[idx];
                  pendF[ry * 128 + bx + rx] = 240;
                }
              }
              return { lastF, pendF, curF };
            };

            const c160 = document.createElement("canvas"); c160.width = 160; c160.height = 160;
            const ctx160 = c160.getContext("2d");
            ctx160.fillStyle = "#696969"; ctx160.fillRect(0, 0, 160, 160);
            const paint160 = (f) => {
              for (let i = 0; i < 4096; i++) {
                im128.data[i * 4] = im128.data[i * 4 + 1] = im128.data[i * 4 + 2] = f[i];
                im128.data[i * 4 + 3] = 255;
              }
              ctx160.putImageData(im128, 16, 125);
              return sampler.sampleBands(c160);
            };
            const evalRational = async (targetAgree) => {
              const { lastF, pendF, curF } = buildRationalCase(targetAgree);
              const bLast = paint160(lastF), bPend = paint160(pendF), bCur = paint160(curF);
              const geom = M.analyzeSubtitleStripGeometry(bCur.subtitleLuma, 64, 16);
              const counts = M.computeGlyphSwapTemporalCounts(
                M.buildSubtitleGlyphMask(bCur.fineLuma, 128, 32),
                M.buildSubtitleGlyphMask(bLast.fineLuma, 128, 32),
                M.buildSubtitleGlyphMask(bPend.fineLuma, 128, 32),
                128,
                32,
                geom.bestBandY
              );
              const cpu = new M.SubtitleChangeDetector();
              if (initialized) gpu.reset();
              const seqCpu = [], seqGpu = [];
              for (const [f, t] of [[lastF, 1000], [lastF, 1300], [pendF, 1800], [curF, 2160]]) {
                const b = paint160(f);
                seqCpu.push(cpu.evaluate(b.subtitleLuma, t, 64, 16, null, b.fineLuma));
                seqGpu.push(initialized ? await gpu.evaluateFrame(c160, t) : null);
              }
              return { counts, seqCpu, seqGpu };
            };

            const r27 = await evalRational(27);
            const r26 = await evalRational(26);
            sampler.dispose();
            gpu.destroy();
            return { initialized, pinned640, live640, r27, r26 };
          })()`)
        }
      )

      if (process.platform === "darwin") {
        expect(out.initialized).toBe(true)
      }
      for (const item of [...out.pinned640, ...out.live640]) {
        expect(item.cpu).toEqual(["pending", "capture", "pending", "capture", "idle"])
        if (out.initialized) {
          expect(item.gpu).toEqual(["pending", "capture", "pending", "capture", "idle"])
        }
      }
      expect(out.r27.counts).toEqual({ agree: 27, total: 75 })
      expect(out.r27.seqCpu).toEqual(["pending", "capture", "pending", "capture"])
      expect(out.r26.counts).toEqual({ agree: 26, total: 75 })
      expect(out.r26.seqCpu).toEqual(["pending", "capture", "pending", "pending"])
      if (out.initialized) {
        expect(out.r27.seqGpu).toEqual(["pending", "capture", "pending", "capture"])
        expect(out.r26.seqGpu).toEqual(["pending", "capture", "pending", "pending"])
      }
    } finally {
      server.close()
    }
  }, 45_000)
})
