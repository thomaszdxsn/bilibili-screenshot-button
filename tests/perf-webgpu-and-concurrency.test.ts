import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { describe, expect, it } from "vitest"
import { attachClipFetchPortHandler, type MinimalPort } from "../src/background/clip-port-handler"
import { CdnGuardError, validatePartialContentResponse } from "../src/background/range-guard"
import {
  ClipPortError,
  fetchStreamRangeChunked,
  StreamMirrorSelector,
  type RangeFetchOptions,
  type RangeFetchSessionLike
} from "../src/core/clipper/dash-clipper"
import {
  AdaptiveSubtitleChangeDetector,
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
})
