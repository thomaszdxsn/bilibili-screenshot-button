export const SUBTITLE_SAMPLE_WIDTH = 64
export const SUBTITLE_SAMPLE_HEIGHT = 16
export const SUBTITLE_SAMPLE_COUNT = SUBTITLE_SAMPLE_WIDTH * SUBTITLE_SAMPLE_HEIGHT
export const WEBGPU_STATS_BYTE_LENGTH = 16

export interface LumaDiffMetrics {
  /** Mean Absolute Difference across pixels (0..255) */
  mad: number
  /** Mean Squared Error across pixels (0..65025) */
  mse: number
  /** Ratio of pixels whose intensity changed by more than `pixelDeltaThreshold` (0..1) */
  changedRatio: number
}

export interface SubtitleChangeDetectorOptions {
  /** Minimum MAD vs last captured frame to treat as a new subtitle line (default 12) */
  changeMadThreshold?: number
  /** Minimum fraction of changed pixels vs last captured frame (default 0.08) */
  changeRatioThreshold?: number
  /** Maximum MAD between consecutive polls while waiting for subtitle to stabilize (default 5.5) */
  settleMadThreshold?: number
  /** Minimum stable duration in ms before auto-capturing (default 300ms) */
  settleDurationMs?: number
  /** Minimum interval in ms between consecutive auto-captures (default 450ms) */
  minCaptureIntervalMs?: number
  /** Minimum horizontal edge energy to consider the region as containing subtitle strokes (default 6) */
  minTextEdgeEnergy?: number
  /** Per-pixel luma delta threshold for changedRatio (default 18) */
  pixelDeltaThreshold?: number
}

/**
 * Converts RGBA pixel buffer into an 8-bit grayscale luminance array (Rec.709).
 */
export function rgbaToGrayscaleLuma(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const count = width * height
  const out = new Uint8Array(count)
  for (let i = 0; i < count; i++) {
    const off = i * 4
    // Fast integer Rec.709 approximation: (54*R + 183*G + 19*B + 128) >> 8 === round(0.2109*R + 0.7148*G + 0.0742*B)
    // Keep exact Math.round(0.2126*R + 0.7152*G + 0.0722*B) for 100% parity with existing tests
    out[i] = Math.round(
      0.2126 * rgba[off] + 0.7152 * rgba[off + 1] + 0.0722 * rgba[off + 2]
    )
  }
  return out
}

/**
 * Computes MAD, MSE, and changed-pixel ratio between two equal-sized grayscale buffers.
 */
export function computeLumaDiff(
  a: Uint8Array,
  b: Uint8Array,
  pixelDeltaThreshold = 18
): LumaDiffMetrics {
  const len = Math.min(a.length, b.length)
  if (len === 0) return { mad: 0, mse: 0, changedRatio: 0 }

  let absSum = 0
  let sqSum = 0
  let changed = 0

  for (let i = 0; i < len; i++) {
    const d = Math.abs(a[i] - b[i])
    absSum += d
    sqSum += d * d
    if (d >= pixelDeltaThreshold) changed++
  }

  return {
    mad: absSum / len,
    mse: sqSum / len,
    changedRatio: changed / len
  }
}

/**
 * Measures average local horizontal contrast energy to distinguish text strokes from
 * blank black bars or flat solid backgrounds without running OCR.
 */
export function computeHorizontalEdgeEnergy(
  luma: Uint8Array,
  width = SUBTITLE_SAMPLE_WIDTH,
  height = SUBTITLE_SAMPLE_HEIGHT
): number {
  if (width < 2 || height < 1 || luma.length < width * height) return 0
  let edgeSum = 0
  let count = 0
  for (let y = 0; y < height; y++) {
    const rowStart = y * width
    for (let x = 1; x < width; x++) {
      edgeSum += Math.abs(luma[rowStart + x] - luma[rowStart + x - 1])
      count++
    }
  }
  return count > 0 ? edgeSum / count : 0
}

export type AutoCaptureDecision = "capture" | "pending" | "idle"

export interface SubtitleStripBounds {
  sx: number
  sy: number
  sw: number
  sh: number
}

export function computeSubtitleStripBounds(
  sourceWidth: number,
  sourceHeight: number
): SubtitleStripBounds | null {
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight)) return null
  const w = Math.floor(sourceWidth)
  const h = Math.floor(sourceHeight)
  if (w <= 0 || h <= 0) return null

  const sx = Math.min(w - 1, Math.max(0, Math.round(w * 0.1)))
  const sw = Math.max(1, Math.min(w - sx, Math.round(w * 0.8)))
  const sy = Math.min(h - 1, Math.max(0, Math.round(h * 0.78)))
  const sh = Math.max(1, Math.min(h - sy, Math.round(h * 0.2)))
  return { sx, sy, sw, sh }
}

/**
 * Lightweight hard-subtitle change detector & deduplicator:
 * - Evaluates downsampled bottom subtitle strip
 * - Detects significant visual changes vs the last captured frame (MAD + changedRatio)
 * - Waits for ~300ms visual stability so fade-in transitions are never captured mid-fade
 * - Ignores blank / uniform frames with insufficient text stroke contrast
 */
export class SubtitleChangeDetector {
  private readonly changeMadThreshold: number
  private readonly changeRatioThreshold: number
  private readonly settleMadThreshold: number
  private readonly settleDurationMs: number
  private readonly minCaptureIntervalMs: number
  private readonly minTextEdgeEnergy: number
  private readonly pixelDeltaThreshold: number

  private lastCapturedLuma: Uint8Array | null = null
  private lastCaptureTimeMs = -Infinity
  private pendingLuma: Uint8Array | null = null
  private pendingSinceMs = 0

  constructor(options: SubtitleChangeDetectorOptions = {}) {
    this.changeMadThreshold = options.changeMadThreshold ?? 12
    this.changeRatioThreshold = options.changeRatioThreshold ?? 0.08
    this.settleMadThreshold = options.settleMadThreshold ?? 5.5
    this.settleDurationMs = options.settleDurationMs ?? 300
    this.minCaptureIntervalMs = options.minCaptureIntervalMs ?? 450
    this.minTextEdgeEnergy = options.minTextEdgeEnergy ?? 6
    this.pixelDeltaThreshold = options.pixelDeltaThreshold ?? 18
  }

  public reset(): void {
    this.lastCapturedLuma = null
    this.lastCaptureTimeMs = -Infinity
    this.pendingLuma = null
    this.pendingSinceMs = 0
  }

  public seedCapturedFrame(luma: Uint8Array, nowMs: number): void {
    this.lastCapturedLuma = new Uint8Array(luma)
    this.lastCaptureTimeMs = nowMs
    this.pendingLuma = null
    this.pendingSinceMs = 0
  }

  public evaluate(
    currentLuma: Uint8Array,
    nowMs: number,
    width = SUBTITLE_SAMPLE_WIDTH,
    height = SUBTITLE_SAMPLE_HEIGHT
  ): AutoCaptureDecision {
    const edgeEnergy = computeHorizontalEdgeEnergy(currentLuma, width, height)
    if (edgeEnergy < this.minTextEdgeEnergy) {
      this.pendingLuma = null
      this.pendingSinceMs = 0
      return "idle"
    }

    // Deduplicate against the last captured subtitle region
    if (this.lastCapturedLuma) {
      const diffFromLast = computeLumaDiff(
        currentLuma,
        this.lastCapturedLuma,
        this.pixelDeltaThreshold
      )
      const isDistinct =
        diffFromLast.mad >= this.changeMadThreshold &&
        diffFromLast.changedRatio >= this.changeRatioThreshold
      if (!isDistinct) {
        this.pendingLuma = null
        this.pendingSinceMs = 0
        return "idle"
      }
    }

    // Enforce stability window (~300ms) so fade/scroll transitions settle first
    if (!this.pendingLuma) {
      this.pendingLuma = new Uint8Array(currentLuma)
      this.pendingSinceMs = nowMs
      return "pending"
    }

    const diffFromPending = computeLumaDiff(
      currentLuma,
      this.pendingLuma,
      this.pixelDeltaThreshold
    )
    if (diffFromPending.mad > this.settleMadThreshold) {
      // Subtitle region is still changing -> restart stability window
      this.pendingLuma = new Uint8Array(currentLuma)
      this.pendingSinceMs = nowMs
      return "pending"
    }

    if (
      nowMs - this.pendingSinceMs >= this.settleDurationMs &&
      nowMs - this.lastCaptureTimeMs >= this.minCaptureIntervalMs
    ) {
      this.lastCapturedLuma = new Uint8Array(currentLuma)
      this.lastCaptureTimeMs = nowMs
      this.pendingLuma = null
      this.pendingSinceMs = 0
      return "capture"
    }

    return "pending"
  }
}

// ---- Minimal Self-Contained WebGPU Interfaces (no @webgpu/types dependency needed) ----

interface MinimalGpuBuffer {
  getMappedRange(offset?: number, size?: number): ArrayBuffer
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>
  unmap(): void
  destroy(): void
}

interface MinimalGpuTexture {
  createView(): unknown
  destroy(): void
}

interface MinimalGpuComputePass {
  setPipeline(pipeline: unknown): void
  setBindGroup(index: number, bindGroup: unknown): void
  dispatchWorkgroups(x: number, y?: number, z?: number): void
  end(): void
}

interface MinimalGpuCommandEncoder {
  beginComputePass(): MinimalGpuComputePass
  copyBufferToBuffer(
    src: MinimalGpuBuffer,
    srcOffset: number,
    dst: MinimalGpuBuffer,
    dstOffset: number,
    size: number
  ): void
  finish(): unknown
}

interface MinimalGpuShaderModule {
  getCompilationInfo?: () => Promise<{ messages: ReadonlyArray<{ type: string }> }>
}

interface MinimalGpuComputePipeline {
  getBindGroupLayout(index: number): unknown
}

interface MinimalGpuDevice {
  readonly lost: Promise<unknown>
  readonly queue: {
    copyExternalImageToTexture(
      source: { source: unknown; origin?: { x: number; y: number } },
      destination: { texture: MinimalGpuTexture },
      copySize: { width: number; height: number }
    ): void
    writeBuffer(buffer: MinimalGpuBuffer, offset: number, data: BufferSource): void
    submit(commandBuffers: readonly unknown[]): void
  }
  createShaderModule(descriptor: { code: string }): MinimalGpuShaderModule
  createComputePipelineAsync(descriptor: {
    layout: "auto"
    compute: { module: MinimalGpuShaderModule; entryPoint: string }
  }): Promise<MinimalGpuComputePipeline>
  createTexture(descriptor: {
    size: [number, number, number]
    format: string
    usage: number
  }): MinimalGpuTexture
  createBuffer(descriptor: { size: number; usage: number }): MinimalGpuBuffer
  createBindGroup(descriptor: {
    layout: unknown
    entries: ReadonlyArray<{ binding: number; resource: unknown }>
  }): unknown
  createCommandEncoder(): MinimalGpuCommandEncoder
  destroy(): void
}

interface MinimalGpuAdapter {
  requestDevice(): Promise<MinimalGpuDevice>
}

interface MinimalGpuNavigator {
  gpu?: {
    requestAdapter(options?: { powerPreference?: string }): Promise<MinimalGpuAdapter | null>
  }
}

// Standard WebGPU bitmask constants (W3C WebGPU spec)
const GPU_BUFFER_USAGE_MAP_READ = 0x0001
const GPU_BUFFER_USAGE_COPY_DST = 0x0008
const GPU_BUFFER_USAGE_COPY_SRC = 0x0004
const GPU_BUFFER_USAGE_UNIFORM = 0x0040
const GPU_BUFFER_USAGE_STORAGE = 0x0080

const GPU_TEXTURE_USAGE_COPY_DST = 0x0002
const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x0004
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x0010

const GPU_MAP_MODE_READ = 0x0001

const SUBTITLE_DIFF_WGSL = /* wgsl */ `
struct Params {
  texWidth: u32,
  texHeight: u32,
  pixelDeltaThreshold: f32,
  hasLast: u32,
  hasPending: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

struct StatsOut {
  edgeEnergy: f32,
  madFromLast: f32,
  changedRatioFromLast: f32,
  madFromPending: f32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: Params;
@group(0) @binding(2) var<storage, read_write> curLuma: array<f32, 1024>;
@group(0) @binding(3) var<storage, read> lastLuma: array<f32, 1024>;
@group(0) @binding(4) var<storage, read> pendingLuma: array<f32, 1024>;
@group(0) @binding(5) var<storage, read_write> statsOut: StatsOut;

var<workgroup> sharedLuma: array<f32, 1024>;
var<workgroup> wgEdge: array<f32, 256>;
var<workgroup> wgAbsLast: array<f32, 256>;
var<workgroup> wgChgLast: array<f32, 256>;
var<workgroup> wgAbsPend: array<f32, 256>;

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(local_invocation_index) tid: u32) {
  let tw = max(1u, params.texWidth);
  let th = max(1u, params.texHeight);

  // Step 1: 4x box-filtered downsample into 64x16 Rec.709 luminance grid
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let idx = tid + k * 256u;
    let gx = idx % 64u;
    let gy = idx / 64u;
    let x0 = (gx * tw) / 64u;
    let x1 = max(x0 + 1u, ((gx + 1u) * tw) / 64u);
    let y0 = (gy * th) / 16u;
    let y1 = max(y0 + 1u, ((gy + 1u) * th) / 16u);
    let sx0 = min(tw - 1u, x0 + (x1 - x0) / 4u);
    let sx1 = min(tw - 1u, x0 + ((x1 - x0) * 3u) / 4u);
    let sy0 = min(th - 1u, y0 + (y1 - y0) / 4u);
    let sy1 = min(th - 1u, y0 + ((y1 - y0) * 3u) / 4u);

    let c00 = textureLoad(srcTex, vec2<i32>(i32(sx0), i32(sy0)), 0);
    let c10 = textureLoad(srcTex, vec2<i32>(i32(sx1), i32(sy0)), 0);
    let c01 = textureLoad(srcTex, vec2<i32>(i32(sx0), i32(sy1)), 0);
    let c11 = textureLoad(srcTex, vec2<i32>(i32(sx1), i32(sy1)), 0);
    let avg = (c00 + c10 + c01 + c11) * 0.25;
    let luma = round((0.2126 * avg.r + 0.7152 * avg.g + 0.0722 * avg.b) * 255.0);
    sharedLuma[idx] = luma;
    curLuma[idx] = luma;
  }
  workgroupBarrier();

  // Step 2: Per-thread horizontal edge energy + MAD / changedRatio accumulators
  var eSum: f32 = 0.0;
  var aLast: f32 = 0.0;
  var cLast: f32 = 0.0;
  var aPend: f32 = 0.0;

  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let idx = tid + k * 256u;
    let gx = idx % 64u;
    let cur = sharedLuma[idx];
    if (gx > 0u) {
      eSum = eSum + abs(cur - sharedLuma[idx - 1u]);
    }
    if (params.hasLast != 0u) {
      let dl = abs(cur - lastLuma[idx]);
      aLast = aLast + dl;
      if (dl >= params.pixelDeltaThreshold) {
        cLast = cLast + 1.0;
      }
    }
    if (params.hasPending != 0u) {
      aPend = aPend + abs(cur - pendingLuma[idx]);
    }
  }

  wgEdge[tid] = eSum;
  wgAbsLast[tid] = aLast;
  wgChgLast[tid] = cLast;
  wgAbsPend[tid] = aPend;
  workgroupBarrier();

  // Step 3: Shared-memory tree reduction down to 16-byte StatsOut
  var stride: u32 = 128u;
  loop {
    if (tid < stride) {
      wgEdge[tid] = wgEdge[tid] + wgEdge[tid + stride];
      wgAbsLast[tid] = wgAbsLast[tid] + wgAbsLast[tid + stride];
      wgChgLast[tid] = wgChgLast[tid] + wgChgLast[tid + stride];
      wgAbsPend[tid] = wgAbsPend[tid] + wgAbsPend[tid + stride];
    }
    workgroupBarrier();
    if (stride == 1u) {
      break;
    }
    stride = stride >> 1u;
  }

  if (tid == 0u) {
    statsOut.edgeEnergy = wgEdge[0] / 1008.0;
    statsOut.madFromLast = wgAbsLast[0] / 1024.0;
    statsOut.changedRatioFromLast = wgChgLast[0] / 1024.0;
    statsOut.madFromPending = wgAbsPend[0] / 1024.0;
  }
}
`

export type ExternalFrameSource =
  | HTMLVideoElement
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap

function getExternalSourceDimensions(
  source: ExternalFrameSource
): { width: number; height: number } | null {
  if (typeof HTMLVideoElement !== "undefined" && source instanceof HTMLVideoElement) {
    if (source.readyState < 2 || source.videoWidth <= 0 || source.videoHeight <= 0) {
      return null
    }
    return { width: source.videoWidth, height: source.videoHeight }
  }
  const anySrc = source as { width?: number; height?: number }
  if (
    typeof anySrc.width === "number" &&
    typeof anySrc.height === "number" &&
    anySrc.width > 0 &&
    anySrc.height > 0
  ) {
    return { width: anySrc.width, height: anySrc.height }
  }
  return null
}

export interface WebGpuFrameStats {
  edgeEnergy: number
  madFromLast: number
  changedRatioFromLast: number
  madFromPending: number
}

/**
 * Hardware-accelerated WebGPU hard-subtitle change detector (Zero Wasm, Zero host CSP conflict):
 * - Lazily initializes a single `GPUDevice` + WGSL Compute Pipeline per player lifecycle.
 * - Uses `queue.copyExternalImageToTexture` to blit ONLY the subtitle strip into VRAM,
 *   computes Rec.709 luma, horizontal edge energy, MAD, and changed-pixel ratio on GPU,
 *   and reads back ONLY a **16-byte** `GPUBuffer` staging struct (`mapAsync`) — completely
 *   eliminating synchronous `canvas2d.getImageData` main-thread stalls!
 * - Listens to `device.lost` and provides deterministic `destroy()` cleanup.
 */
export class WebGpuSubtitleDetector {
  private readonly changeMadThreshold: number
  private readonly changeRatioThreshold: number
  private readonly settleMadThreshold: number
  private readonly settleDurationMs: number
  private readonly minCaptureIntervalMs: number
  private readonly minTextEdgeEnergy: number
  private readonly pixelDeltaThreshold: number
  private readonly gpuProvider?: MinimalGpuNavigator["gpu"]

  private device: MinimalGpuDevice | null = null
  private pipeline: MinimalGpuComputePipeline | null = null
  private uniformBuf: MinimalGpuBuffer | null = null
  private curLumaBuf: MinimalGpuBuffer | null = null
  private lastLumaBuf: MinimalGpuBuffer | null = null
  private pendingLumaBuf: MinimalGpuBuffer | null = null
  private statsOutBuf: MinimalGpuBuffer | null = null
  private stagingBuf: MinimalGpuBuffer | null = null
  private stripTex: MinimalGpuTexture | null = null
  private bindGroup: unknown = null
  private stripTexW = 0
  private stripTexH = 0

  private initPromise: Promise<boolean> | null = null
  private deviceLost = false
  private destroyed = false
  private busy = false

  private hasLast = false
  private lastCaptureTimeMs = -Infinity
  private hasPending = false
  private pendingSinceMs = 0

  private readonly uniformScratch = new ArrayBuffer(32)
  private readonly uniformView = new DataView(this.uniformScratch)

  constructor(
    options: SubtitleChangeDetectorOptions & {
      gpu?: MinimalGpuNavigator["gpu"]
    } = {}
  ) {
    this.changeMadThreshold = options.changeMadThreshold ?? 12
    this.changeRatioThreshold = options.changeRatioThreshold ?? 0.08
    this.settleMadThreshold = options.settleMadThreshold ?? 5.5
    this.settleDurationMs = options.settleDurationMs ?? 300
    this.minCaptureIntervalMs = options.minCaptureIntervalMs ?? 450
    this.minTextEdgeEnergy = options.minTextEdgeEnergy ?? 6
    this.pixelDeltaThreshold = options.pixelDeltaThreshold ?? 18
    this.gpuProvider = options.gpu
  }

  public isReady(): boolean {
    return Boolean(this.device && this.pipeline && !this.deviceLost && !this.destroyed)
  }

  public isUnavailableOrLost(): boolean {
    return this.destroyed || this.deviceLost
  }

  public isBusy(): boolean {
    return this.busy
  }

  public reset(): void {
    this.hasLast = false
    this.lastCaptureTimeMs = -Infinity
    this.hasPending = false
    this.pendingSinceMs = 0
  }

  public init(): Promise<boolean> {
    if (this.destroyed || this.deviceLost) return Promise.resolve(false)
    if (this.isReady()) return Promise.resolve(true)
    if (this.initPromise) return this.initPromise

    this.initPromise = (async () => {
      try {
        const gpu =
          this.gpuProvider ??
          (typeof navigator !== "undefined"
            ? (navigator as unknown as MinimalGpuNavigator).gpu
            : undefined)
        if (!gpu || typeof gpu.requestAdapter !== "function") {
          this.deviceLost = true
          return false
        }

        const adapter = await gpu.requestAdapter({ powerPreference: "low-power" })
        if (!adapter || this.destroyed) {
          if (!this.destroyed) this.deviceLost = true
          return false
        }

        const device = await adapter.requestDevice()
        if (this.destroyed) {
          device.destroy()
          return false
        }

        void device.lost
          .then(() => {
            this.deviceLost = true
            this.releaseResources(false)
          })
          .catch(() => {
            this.deviceLost = true
            this.releaseResources(false)
          })

        const shaderModule = device.createShaderModule({ code: SUBTITLE_DIFF_WGSL })
        if (typeof shaderModule.getCompilationInfo === "function") {
          const info = await shaderModule.getCompilationInfo()
          if (this.destroyed) {
            device.destroy()
            return false
          }
          if (info.messages.some((m) => m.type === "error")) {
            device.destroy()
            this.deviceLost = true
            return false
          }
        }

        const pipeline = await device.createComputePipelineAsync({
          layout: "auto",
          compute: { module: shaderModule, entryPoint: "main" }
        })
        if (this.destroyed) {
          device.destroy()
          return false
        }

        const lumaByteSize = SUBTITLE_SAMPLE_COUNT * 4
        this.device = device
        this.pipeline = pipeline
        this.uniformBuf = device.createBuffer({
          size: 32,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST
        })
        this.curLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC
        })
        this.lastLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST
        })
        this.pendingLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST
        })
        this.statsOutBuf = device.createBuffer({
          size: WEBGPU_STATS_BYTE_LENGTH,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC
        })
        this.stagingBuf = device.createBuffer({
          size: WEBGPU_STATS_BYTE_LENGTH,
          usage: GPU_BUFFER_USAGE_MAP_READ | GPU_BUFFER_USAGE_COPY_DST
        })
        return true
      } catch {
        this.deviceLost = true
        this.releaseResources(true)
        return false
      } finally {
        this.initPromise = null
      }
    })()

    return this.initPromise
  }

  private ensureStripTexture(sw: number, sh: number): boolean {
    if (!this.device || !this.pipeline) return false
    if (
      this.stripTex &&
      this.bindGroup &&
      this.stripTexW === sw &&
      this.stripTexH === sh
    ) {
      return true
    }
    if (this.stripTex) {
      try {
        this.stripTex.destroy()
      } catch {
        // ignore
      }
      this.stripTex = null
      this.bindGroup = null
    }

    const tex = this.device.createTexture({
      size: [sw, sh, 1],
      format: "rgba8unorm",
      usage:
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_COPY_DST |
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT
    })
    const bg = this.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: tex.createView() },
        { binding: 1, resource: { buffer: this.uniformBuf! } },
        { binding: 2, resource: { buffer: this.curLumaBuf! } },
        { binding: 3, resource: { buffer: this.lastLumaBuf! } },
        { binding: 4, resource: { buffer: this.pendingLumaBuf! } },
        { binding: 5, resource: { buffer: this.statsOutBuf! } }
      ]
    })
    this.stripTex = tex
    this.bindGroup = bg
    this.stripTexW = sw
    this.stripTexH = sh
    return true
  }

  private copyStripToGpuTexture(
    source: ExternalFrameSource,
    bounds: SubtitleStripBounds
  ): boolean {
    if (!this.device || !this.stripTex) return false
    try {
      this.device.queue.copyExternalImageToTexture(
        { source, origin: { x: bounds.sx, y: bounds.sy } },
        { texture: this.stripTex },
        { width: bounds.sw, height: bounds.sh }
      )
      return true
    } catch {
      // Fallback via WebCodecs VideoFrame if older Chrome requires VideoFrame wrapper for <video>
      if (
        typeof VideoFrame === "function" &&
        typeof HTMLVideoElement !== "undefined" &&
        source instanceof HTMLVideoElement
      ) {
        let vf: VideoFrame | null = null
        try {
          vf = new VideoFrame(source)
          this.device.queue.copyExternalImageToTexture(
            { source: vf, origin: { x: bounds.sx, y: bounds.sy } },
            { texture: this.stripTex },
            { width: bounds.sw, height: bounds.sh }
          )
          return true
        } catch {
          return false
        } finally {
          vf?.close()
        }
      }
      return false
    }
  }

  /**
   * Computes the 16-byte GPU statistics (`edgeEnergy`, `madFromLast`, `changedRatioFromLast`,
   * `madFromPending`) and updates the stability/deduplication state machine purely via VRAM copies.
   * Returns `null` if WebGPU is unavailable, busy, or unable to import `source` so callers can
   * seamlessly fall back to CPU without dropping detection.
   */
  public async evaluateFrame(
    source: ExternalFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<AutoCaptureDecision | null> {
    const statsAndDecision = await this.evaluateFrameWithStats(source, nowMs)
    return statsAndDecision ? statsAndDecision.decision : null
  }

  public async seedCapturedFrame(
    source: ExternalFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<boolean> {
    if (this.destroyed || this.deviceLost || this.busy) return false
    this.busy = true
    try {
      if (!this.isReady()) {
        const ok = await this.init()
        if (!ok || !this.isReady()) return false
      }
      const dims = getExternalSourceDimensions(source)
      if (!dims) return false
      const bounds = computeSubtitleStripBounds(dims.width, dims.height)
      if (!bounds) return false
      if (!this.ensureStripTexture(bounds.sw, bounds.sh)) return false
      if (!this.copyStripToGpuTexture(source, bounds)) return false

      const device = this.device!
      this.uniformView.setUint32(0, bounds.sw, true)
      this.uniformView.setUint32(4, bounds.sh, true)
      this.uniformView.setFloat32(8, this.pixelDeltaThreshold, true)
      this.uniformView.setUint32(12, 0, true)
      this.uniformView.setUint32(16, 0, true)
      device.queue.writeBuffer(this.uniformBuf!, 0, this.uniformScratch)

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(this.pipeline!)
      pass.setBindGroup(0, this.bindGroup!)
      pass.dispatchWorkgroups(1, 1, 1)
      pass.end()
      encoder.copyBufferToBuffer(
        this.curLumaBuf!,
        0,
        this.lastLumaBuf!,
        0,
        SUBTITLE_SAMPLE_COUNT * 4
      )
      device.queue.submit([encoder.finish()])

      this.hasLast = true
      this.lastCaptureTimeMs = nowMs
      this.hasPending = false
      this.pendingSinceMs = 0
      return true
    } catch {
      return false
    } finally {
      this.busy = false
    }
  }

  public async evaluateFrameWithStats(
    source: ExternalFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<{ decision: AutoCaptureDecision; stats: WebGpuFrameStats } | null> {
    if (this.destroyed || this.deviceLost) return null
    if (this.busy) return null

    this.busy = true
    try {
      if (!this.isReady()) {
        const ok = await this.init()
        if (!ok || !this.isReady()) return null
      }

      const dims = getExternalSourceDimensions(source)
      if (!dims) return null
      const bounds = computeSubtitleStripBounds(dims.width, dims.height)
      if (!bounds) return null

      if (!this.ensureStripTexture(bounds.sw, bounds.sh)) return null
      if (!this.copyStripToGpuTexture(source, bounds)) return null

      const device = this.device!
      const staging = this.stagingBuf!

      this.uniformView.setUint32(0, bounds.sw, true)
      this.uniformView.setUint32(4, bounds.sh, true)
      this.uniformView.setFloat32(8, this.pixelDeltaThreshold, true)
      this.uniformView.setUint32(12, this.hasLast ? 1 : 0, true)
      this.uniformView.setUint32(16, this.hasPending ? 1 : 0, true)
      device.queue.writeBuffer(this.uniformBuf!, 0, this.uniformScratch)

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(this.pipeline!)
      pass.setBindGroup(0, this.bindGroup!)
      pass.dispatchWorkgroups(1, 1, 1)
      pass.end()
      encoder.copyBufferToBuffer(
        this.statsOutBuf!,
        0,
        staging,
        0,
        WEBGPU_STATS_BYTE_LENGTH
      )
      device.queue.submit([encoder.finish()])

      await staging.mapAsync(GPU_MAP_MODE_READ, 0, WEBGPU_STATS_BYTE_LENGTH)
      if (this.destroyed || this.deviceLost) {
        try {
          staging.unmap()
        } catch {
          // ignore
        }
        return null
      }

      let edgeEnergy = 0
      let madFromLast = 0
      let changedRatioFromLast = 0
      let madFromPending = 0
      try {
        const mapped = staging.getMappedRange(0, WEBGPU_STATS_BYTE_LENGTH)
        const view = new DataView(mapped)
        edgeEnergy = view.getFloat32(0, true)
        madFromLast = view.getFloat32(4, true)
        changedRatioFromLast = view.getFloat32(8, true)
        madFromPending = view.getFloat32(12, true)
      } finally {
        staging.unmap()
      }

      const stats: WebGpuFrameStats = {
        edgeEnergy,
        madFromLast,
        changedRatioFromLast,
        madFromPending
      }

      if (edgeEnergy < this.minTextEdgeEnergy) {
        this.hasPending = false
        this.pendingSinceMs = 0
        return { decision: "idle", stats }
      }

      if (this.hasLast) {
        const isDistinct =
          madFromLast >= this.changeMadThreshold &&
          changedRatioFromLast >= this.changeRatioThreshold
        if (!isDistinct) {
          this.hasPending = false
          this.pendingSinceMs = 0
          return { decision: "idle", stats }
        }
      }

      const lumaByteSize = SUBTITLE_SAMPLE_COUNT * 4
      if (!this.hasPending) {
        this.copyLumaBufferInVram(this.curLumaBuf!, this.pendingLumaBuf!, lumaByteSize)
        this.hasPending = true
        this.pendingSinceMs = nowMs
        return { decision: "pending", stats }
      }

      if (madFromPending > this.settleMadThreshold) {
        this.copyLumaBufferInVram(this.curLumaBuf!, this.pendingLumaBuf!, lumaByteSize)
        this.pendingSinceMs = nowMs
        return { decision: "pending", stats }
      }

      if (
        nowMs - this.pendingSinceMs >= this.settleDurationMs &&
        nowMs - this.lastCaptureTimeMs >= this.minCaptureIntervalMs
      ) {
        this.copyLumaBufferInVram(this.curLumaBuf!, this.lastLumaBuf!, lumaByteSize)
        this.hasLast = true
        this.lastCaptureTimeMs = nowMs
        this.hasPending = false
        this.pendingSinceMs = 0
        return { decision: "capture", stats }
      }

      return { decision: "pending", stats }
    } catch {
      return null
    } finally {
      this.busy = false
    }
  }

  private copyLumaBufferInVram(
    src: MinimalGpuBuffer,
    dst: MinimalGpuBuffer,
    byteSize: number
  ): void {
    if (!this.device || this.destroyed || this.deviceLost) return
    const enc = this.device.createCommandEncoder()
    enc.copyBufferToBuffer(src, 0, dst, 0, byteSize)
    this.device.queue.submit([enc.finish()])
  }

  private releaseResources(destroyDevice: boolean): void {
    const buffers = [
      this.uniformBuf,
      this.curLumaBuf,
      this.lastLumaBuf,
      this.pendingLumaBuf,
      this.statsOutBuf,
      this.stagingBuf
    ]
    this.uniformBuf = null
    this.curLumaBuf = null
    this.lastLumaBuf = null
    this.pendingLumaBuf = null
    this.statsOutBuf = null
    this.stagingBuf = null

    for (const b of buffers) {
      if (b) {
        try {
          b.unmap()
        } catch {
          // ignore if not mapped
        }
        try {
          b.destroy()
        } catch {
          // ignore
        }
      }
    }

    if (this.stripTex) {
      try {
        this.stripTex.destroy()
      } catch {
        // ignore
      }
      this.stripTex = null
    }
    this.bindGroup = null
    this.stripTexW = 0
    this.stripTexH = 0
    this.pipeline = null

    if (destroyDevice && this.device) {
      const dev = this.device
      this.device = null
      try {
        dev.destroy()
      } catch {
        // ignore
      }
    } else if (!destroyDevice) {
      this.device = null
    }
  }

  public destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.reset()
    this.releaseResources(true)
  }
}

/**
 * Reusable 64x16 offscreen canvas sampler (P1-7): allocates the canvas and 2D context ONCE
 * instead of resetting width/height on every tick, preferring `OffscreenCanvas` when native
 * `drawImage` is unpatched, and supporting explicit `dispose()`.
 */
export class VideoSubtitleSampler {
  private offscreen: OffscreenCanvas | null = null
  private offCtx: OffscreenCanvasRenderingContext2D | null = null
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null

  private canUseOffscreen(): boolean {
    if (typeof OffscreenCanvas === "undefined") return false
    if (
      typeof CanvasRenderingContext2D !== "undefined" &&
      !Function.prototype.toString
        .call(CanvasRenderingContext2D.prototype.drawImage)
        .includes("[native code]")
    ) {
      return false
    }
    return true
  }

  public sample(video: HTMLVideoElement): Uint8Array | null {
    if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return null
    }
    const bounds = computeSubtitleStripBounds(video.videoWidth, video.videoHeight)
    if (!bounds) return null

    if (this.canUseOffscreen()) {
      try {
        if (!this.offscreen || !this.offCtx) {
          const oc = new OffscreenCanvas(SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT)
          const octx = oc.getContext("2d", { willReadFrequently: true })
          if (octx) {
            this.offscreen = oc
            this.offCtx = octx
          }
        }
        if (this.offCtx) {
          this.offCtx.drawImage(
            video,
            bounds.sx,
            bounds.sy,
            bounds.sw,
            bounds.sh,
            0,
            0,
            SUBTITLE_SAMPLE_WIDTH,
            SUBTITLE_SAMPLE_HEIGHT
          )
          const imgData = this.offCtx.getImageData(
            0,
            0,
            SUBTITLE_SAMPLE_WIDTH,
            SUBTITLE_SAMPLE_HEIGHT
          )
          return rgbaToGrayscaleLuma(
            imgData.data,
            SUBTITLE_SAMPLE_WIDTH,
            SUBTITLE_SAMPLE_HEIGHT
          )
        }
      } catch {
        // Fall through to HTMLCanvasElement 2D path (e.g. synthetic test video element)
      }
    }

    if (!this.canvas || !this.ctx) {
      if (typeof document === "undefined") return null
      const c = document.createElement("canvas")
      c.width = SUBTITLE_SAMPLE_WIDTH
      c.height = SUBTITLE_SAMPLE_HEIGHT
      const ctx = c.getContext("2d", { willReadFrequently: true })
      if (!ctx) return null
      this.canvas = c
      this.ctx = ctx
    }

    this.ctx.drawImage(
      video,
      bounds.sx,
      bounds.sy,
      bounds.sw,
      bounds.sh,
      0,
      0,
      SUBTITLE_SAMPLE_WIDTH,
      SUBTITLE_SAMPLE_HEIGHT
    )
    const imgData = this.ctx.getImageData(
      0,
      0,
      SUBTITLE_SAMPLE_WIDTH,
      SUBTITLE_SAMPLE_HEIGHT
    )
    return rgbaToGrayscaleLuma(
      imgData.data,
      SUBTITLE_SAMPLE_WIDTH,
      SUBTITLE_SAMPLE_HEIGHT
    )
  }

  public dispose(): void {
    if (this.offscreen) {
      this.offscreen.width = 0
      this.offscreen.height = 0
      this.offscreen = null
    }
    this.offCtx = null
    if (this.canvas) {
      this.canvas.width = 0
      this.canvas.height = 0
      this.canvas = null
    }
    this.ctx = null
  }
}

export function sampleVideoSubtitleRegion(
  video: HTMLVideoElement,
  scratchCanvas: HTMLCanvasElement
): Uint8Array | null {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return null
  }
  const bounds = computeSubtitleStripBounds(video.videoWidth, video.videoHeight)
  if (!bounds) return null

  if (
    scratchCanvas.width !== SUBTITLE_SAMPLE_WIDTH ||
    scratchCanvas.height !== SUBTITLE_SAMPLE_HEIGHT
  ) {
    scratchCanvas.width = SUBTITLE_SAMPLE_WIDTH
    scratchCanvas.height = SUBTITLE_SAMPLE_HEIGHT
  }
  const ctx = scratchCanvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) return null

  ctx.drawImage(
    video,
    bounds.sx,
    bounds.sy,
    bounds.sw,
    bounds.sh,
    0,
    0,
    SUBTITLE_SAMPLE_WIDTH,
    SUBTITLE_SAMPLE_HEIGHT
  )
  const imgData = ctx.getImageData(0, 0, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT)
  return rgbaToGrayscaleLuma(imgData.data, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT)
}

/**
 * Unified WebGPU-first subtitle detector with seamless zero-error CPU fallback
 * (for Chrome 111–112, headless CI without GPU, `requestAdapter() -> null`, or `device.lost`).
 */
export class AdaptiveSubtitleChangeDetector {
  private readonly gpuDetector: WebGpuSubtitleDetector
  private readonly cpuSampler: VideoSubtitleSampler
  private readonly cpuDetector: SubtitleChangeDetector
  private activeBackend: "uninitialized" | "webgpu" | "cpu" = "uninitialized"
  private destroyed = false

  constructor(
    options: SubtitleChangeDetectorOptions & {
      gpu?: MinimalGpuNavigator["gpu"]
    } = {}
  ) {
    this.gpuDetector = new WebGpuSubtitleDetector(options)
    this.cpuSampler = new VideoSubtitleSampler()
    this.cpuDetector = new SubtitleChangeDetector(options)
  }

  public getActiveBackend(): "uninitialized" | "webgpu" | "cpu" {
    return this.activeBackend
  }

  public reset(): void {
    this.gpuDetector.reset()
    this.cpuDetector.reset()
  }

  public async seedCapturedVideo(
    video: HTMLVideoElement,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<void> {
    if (this.destroyed) return
    const luma = this.cpuSampler.sample(video)
    if (luma) {
      this.cpuDetector.seedCapturedFrame(luma, nowMs)
    }
    if (!this.gpuDetector.isUnavailableOrLost() && !this.gpuDetector.isBusy()) {
      await this.gpuDetector.seedCapturedFrame(video, nowMs)
    }
  }

  public async evaluateVideo(
    video: HTMLVideoElement,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<AutoCaptureDecision> {
    if (this.destroyed) return "idle"

    if (!this.gpuDetector.isUnavailableOrLost()) {
      if (this.gpuDetector.isBusy()) {
        return "idle"
      }
      const gpuDecision = await this.gpuDetector.evaluateFrame(video, nowMs)
      if (gpuDecision !== null) {
        this.activeBackend = "webgpu"
        return gpuDecision
      }
      // If source simply isn't ready yet (`readyState < 2` / `0x0`), stay idle without downgrading backend
      if (!getExternalSourceDimensions(video)) {
        return "idle"
      }
    }

    const luma = this.cpuSampler.sample(video)
    if (!luma) return "idle"
    this.activeBackend = "cpu"
    return this.cpuDetector.evaluate(luma, nowMs)
  }

  public destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.gpuDetector.destroy()
    this.cpuSampler.dispose()
    this.cpuDetector.reset()
  }
}

export interface VideoFrameDriverHandle {
  readonly video: HTMLVideoElement
  stop: () => void
  isActive: () => boolean
}

export interface VideoFrameDriverOptions {
  /** Minimum interval between callback invocations in ms (default 200ms) */
  minIntervalMs?: number
}

interface RvfcCapableVideo {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: { mediaTime?: number; presentedFrames?: number }) => void
  ) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

/**
 * Drives subtitle / frame checks strictly when video frames actually advance:
 * - Uses `video.requestVideoFrameCallback` (`rVFC`) when available -> **0 wakeups/sec** when
 *   video is paused or stalled, and calls `cancelVideoFrameCallback` cleanly on pause/stop!
 * - Falls back to a `play`/`pause`-gated `setInterval` ONLY when `rVFC` is unavailable
 *   (still 0 wakeups/sec while paused!).
 */
export function startVideoFrameCadence(
  video: HTMLVideoElement,
  onTick: (nowMs: number) => void,
  options: VideoFrameDriverOptions = {}
): VideoFrameDriverHandle {
  const minIntervalMs = Math.max(16, options.minIntervalMs ?? 200)
  const rvfcVideo = video as unknown as RvfcCapableVideo
  const hasRvfc =
    typeof rvfcVideo.requestVideoFrameCallback === "function" &&
    typeof rvfcVideo.cancelVideoFrameCallback === "function"

  let active = true
  let rvfcHandle: number | null = null
  let fallbackTimer: ReturnType<typeof setInterval> | null = null
  let lastTickNow = -Infinity
  let lastMediaTime = -1

  const clearScheduled = () => {
    if (rvfcHandle !== null && hasRvfc) {
      try {
        rvfcVideo.cancelVideoFrameCallback!(rvfcHandle)
      } catch {
        // ignore
      }
      rvfcHandle = null
    }
    if (fallbackTimer !== null) {
      globalThis.clearInterval(fallbackTimer)
      fallbackTimer = null
    }
  }

  const onRvfc = (
    now: number,
    metadata: { mediaTime?: number; presentedFrames?: number }
  ) => {
    rvfcHandle = null
    if (!active || video.paused || video.ended) return

    const mediaTime =
      typeof metadata?.mediaTime === "number" ? metadata.mediaTime : video.currentTime
    const advanced = Math.abs(mediaTime - lastMediaTime) > 1e-4
    if (advanced && now - lastTickNow >= minIntervalMs) {
      lastMediaTime = mediaTime
      lastTickNow = now
      onTick(now)
    }

    if (active && !video.paused && !video.ended) {
      rvfcHandle = rvfcVideo.requestVideoFrameCallback!(onRvfc)
    }
  }

  const armForPlayback = () => {
    if (!active) return
    if (video.paused || video.ended || video.playbackRate === 0) {
      clearScheduled()
      return
    }
    if (hasRvfc) {
      if (rvfcHandle === null) {
        rvfcHandle = rvfcVideo.requestVideoFrameCallback!(onRvfc)
      }
    } else if (fallbackTimer === null) {
      fallbackTimer = globalThis.setInterval(() => {
        if (!active || video.paused || video.ended || video.playbackRate === 0) {
          clearScheduled()
          return
        }
        const cur = video.currentTime
        if (Math.abs(cur - lastMediaTime) <= 1e-4) return
        lastMediaTime = cur
        const now = typeof performance !== "undefined" ? performance.now() : Date.now()
        lastTickNow = now
        onTick(now)
      }, minIntervalMs)
    }
  }

  const onPlay = () => armForPlayback()
  const onPauseOrEnd = () => clearScheduled()
  const onSeeking = () => {
    lastMediaTime = -1
  }
  const onSeeked = () => {
    lastMediaTime = -1
    lastTickNow = -Infinity
    armForPlayback()
  }
  const onRateChange = () => {
    armForPlayback()
  }

  video.addEventListener("play", onPlay)
  video.addEventListener("playing", onPlay)
  video.addEventListener("pause", onPauseOrEnd)
  video.addEventListener("ended", onPauseOrEnd)
  video.addEventListener("emptied", onPauseOrEnd)
  video.addEventListener("seeking", onSeeking)
  video.addEventListener("seeked", onSeeked)
  video.addEventListener("ratechange", onRateChange)

  armForPlayback()

  return {
    video,
    stop() {
      if (!active) return
      active = false
      clearScheduled()
      video.removeEventListener("play", onPlay)
      video.removeEventListener("playing", onPlay)
      video.removeEventListener("pause", onPauseOrEnd)
      video.removeEventListener("ended", onPauseOrEnd)
      video.removeEventListener("emptied", onPauseOrEnd)
      video.removeEventListener("seeking", onSeeking)
      video.removeEventListener("seeked", onSeeked)
      video.removeEventListener("ratechange", onRateChange)
    },
    isActive() {
      return active
    }
  }
}
