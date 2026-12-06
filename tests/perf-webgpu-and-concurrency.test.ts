import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { describe, expect, it } from "vitest"
import { attachClipFetchPortHandler, type MinimalPort } from "../src/background/clip-port-handler"
import {
  CdnGuardError,
  fetchValidatedCdnRange,
  readBoundedResponseBody,
  validatePartialContentResponse
} from "../src/background/range-guard"
import {
  ClipPortError,
  FALLBACK_HEADER_PROBE_END,
  fetchInitAndSidx,
  fetchStreamRangeChunked,
  StreamMirrorSelector,
  type RangeFetchOptions,
  type RangeFetchSessionLike
} from "../src/core/clipper/dash-clipper"
import { remuxDashToMp4 } from "../src/core/clipper/mp4-remuxer"
import { parseBoxes, readInt32BE } from "../src/core/clipper/sidx-parser"
import { StitchBitmapCache, type StitchFrame } from "../src/core/stitch-engine"
import {
  AdaptiveSubtitleChangeDetector,
  computeSubtitleStripBounds,
  startVideoFrameCadence,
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
  fn: (evalInPage: <R>(expr: string) => Promise<R>) => Promise<T>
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

    return await fn(evalInPage)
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
  it("executes 16-byte staging readback, VRAM luma state copies, device.lost fallback, and clean destroy()", async () => {
    let nextStats: [number, number, number, number] = [0, 0, 0, 0]
    let destroyedBuffers = 0
    let destroyedTextures = 0
    let deviceDestroyed = false
    let triggerDeviceLost!: () => void
    const lostPromise = new Promise<void>((r) => {
      triggerDeviceLost = r
    })
    const bufferCopies: Array<{ size: number }> = []

    const mockGpu = {
      async requestAdapter() {
        return {
          async requestDevice() {
            return {
              lost: lostPromise,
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

    // Abort mid-120ms backoff on BOTH single-slice and multi-slice!
    for (const rangeEnd of [49, 249]) {
      const abortMidBackoff = new AbortController()
      const timeoutOnceSession: RangeFetchSessionLike = {
        async fetchRange() {
          setTimeout(() => abortMidBackoff.abort(), 15)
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
          { chunkSizeBytes: 100, retryDelayMs: 5000 }
        )
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(Date.now() - tStart).toBeLessThan(500)
    }

    // 3) Port handler GRANT_EXPIRED & Port.onDisconnect mid-flight -> exact job.totalBytes refund and active request abort!
    const msgListeners: Array<(m: unknown) => void> = []
    const discListeners: Array<() => void> = []
    const outbound: Array<Record<string, unknown>> = []
    let fetchAbortedOnDisconnect = false

    const fakePort: MinimalPort = {
      postMessage: (m) => outbound.push(m as Record<string, unknown>),
      disconnect: () => {},
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => discListeners.push(fn) }
    }

    attachClipFetchPortHandler(fakePort, {
      hasClipPermissions: async () => true,
      acquireDnrLease: async () => {},
      releaseDnrLease: async () => {},
      registerActiveAbort: () => {},
      unregisterActiveAbort: () => {},
      resolveGrant: () => ({
        allowedUrls: new Set(["https://upos-sz-mirror.bilivideo.com/v.m4s"])
      }),
      fetchImpl: ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            fetchAbortedOnDisconnect = true
            rej(new DOMException("Aborted", "AbortError"))
          })
        })) as unknown as typeof fetch
    })

    msgListeners[0]({ type: "START_JOB", jobId: "j1", grantId: "g1" })
    msgListeners[0]({
      type: "FETCH_RANGE",
      jobId: "j1",
      requestId: "r1",
      url: "https://upos-sz-mirror.bilivideo.com/v.m4s",
      start: 0,
      end: 999
    })
    await new Promise((r) => setTimeout(r, 15))
    discListeners[0]()
    await new Promise((r) => setTimeout(r, 15))
    expect(fetchAbortedOnDisconnect).toBe(true)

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

    // 5) destroy() called mid-init() -> destroys device immediately upon resolve
    let midInitDestroyed = 0
    const dMidInit = new WebGpuSubtitleDetector({
      gpu: {
        requestAdapter: async () => {
          await new Promise((r) => setTimeout(r, 20))
          return {
            requestDevice: async () => ({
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
            })
          }
        }
      }
    })
    const initP = dMidInit.init()
    dMidInit.destroy()
    expect(await initP).toBe(false)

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
            const wbPx = wbSliceCanvas.getContext("2d").getImageData(
              Math.floor(wbSliceCanvas.width / 2),
              Math.floor(wbSliceCanvas.height / 2),
              1,
              1
            ).data;
            const exPx = cctx.getImageData(
              Math.floor(sliceLayout.destW / 2),
              sliceLayout.destY + Math.floor(sliceLayout.destH / 2),
              1,
              1
            ).data;
            const wysiwygMaxChannelDiff = Math.max(
              Math.abs(wbPx[0] - exPx[0]),
              Math.abs(wbPx[1] - exPx[1]),
              Math.abs(wbPx[2] - exPx[2])
            );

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

  it("verifies real WebGPU WGSL Compute Shader + 16-byte staging readback on GPU-enabled Chromium (gracefully skips only on headless VMs with null GPU adapter)", async () => {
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
            ready: boolean
            seq?: string[]
            textEdgeEnergy?: number
            distinctMad?: number
          }>(`(async () => {
            const { WebGpuSubtitleDetector } = window.__WebGpuTest;
            const det = new WebGpuSubtitleDetector({ settleDurationMs: 250, minCaptureIntervalMs: 350 });
            const ready = await det.init();
            if (!ready) {
              det.destroy();
              return { ready: false };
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
              ready: true,
              seq: [r0.decision, r1.decision, r2.decision, r3.decision, r4.decision, r5.decision],
              textEdgeEnergy: r1.stats.edgeEnergy,
              distinctMad: r4.stats.madFromLast
            };
          })()`)
        }
      )

      if (res.ready) {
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

            // E) Replace <video> element on SAME route -> verify autoFrameDriver/ccVideoDriver rebind when re-armed!
            const v2 = document.createElement("video");
            v2.id = "v2";
            v2.muted = true;
            v2.playsInline = true;
            v2.style.cssText = "width:100%;height:480px";
            v1.replaceWith(v2);
            currentSeed = 5;
            await attachAndPresent(v2, 5);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            // Re-arm on the replaced <video> and verify drivers bind to v2 (not stale v1!)
            if (!stitchCtrl.isAutoCaptureArmed()) {
              stitchCtrl.toggleAutoCapture();
            }
            const reboundDriverMatchesNewVideo =
              stitchCtrl.autoFrameDriver?.video === v2 &&
              stitchCtrl.ccVideoDriver?.video === v2;
            const beforeV2Visual = stitchCtrl.getFrameCount();
            currentSeed = 6;
            await attachAndPresent(v2, 6);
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

      expect(out.reboundDriverMatchesNewVideo).toBe(true)
      expect(out.countAfterReplacedVideoVisual).toBe(1)
    } finally {
      server.close()
    }
  }, 45_000)
})
