export const SUBTITLE_SAMPLE_WIDTH = 64
export const SUBTITLE_SAMPLE_HEIGHT = 16
export const SUBTITLE_SAMPLE_COUNT = SUBTITLE_SAMPLE_WIDTH * SUBTITLE_SAMPLE_HEIGHT
export const WEBGPU_STATS_BYTE_LENGTH = 32

export interface LumaDiffMetrics {
  /** Mean Absolute Difference across pixels (0..255) */
  mad: number
  /** Mean Squared Error across pixels (0..65025) */
  mse: number
  /** Ratio of pixels whose intensity changed by more than `pixelDeltaThreshold` (0..1) */
  changedRatio: number
}

export interface SubtitleGeometryMetrics {
  edgeEnergy: number
  maxRowEdge: number
  topBorderEdge: number
  bottomBorderEdge: number
  activeStrokeRows: number
  totalPosSharp: number
  totalNegSharp: number
  brightRatio: number
  isSubtitleLike: boolean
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
    out[i] = Math.round(
      0.2126 * rgba[off] + 0.7152 * rgba[off + 1] + 0.0722 * rgba[off + 2]
    )
  }
  return out
}

/**
 * Downsamples a 2x-oversampled `(width*2) x (height*2)` RGBA buffer using the exact same
 * 4-tap box average + Rec.709 luma rounding as the WebGPU compute shader.
 */
export function rgba2xBoxToGrayscaleLuma(
  rgba2x: Uint8ClampedArray | Uint8Array,
  outWidth: number,
  outHeight: number,
  srcRowOffset = 0
): Uint8Array {
  const srcStride = outWidth * 2
  const out = new Uint8Array(outWidth * outHeight)
  for (let gy = 0; gy < outHeight; gy++) {
    const sy0 = srcRowOffset + gy * 2
    const sy1 = sy0 + 1
    for (let gx = 0; gx < outWidth; gx++) {
      const sx0 = gx * 2
      const sx1 = sx0 + 1
      const o00 = (sy0 * srcStride + sx0) * 4
      const o10 = (sy0 * srcStride + sx1) * 4
      const o01 = (sy1 * srcStride + sx0) * 4
      const o11 = (sy1 * srcStride + sx1) * 4
      const r = (rgba2x[o00] + rgba2x[o10] + rgba2x[o01] + rgba2x[o11]) * 0.25
      const g = (rgba2x[o00 + 1] + rgba2x[o10 + 1] + rgba2x[o01 + 1] + rgba2x[o11 + 1]) * 0.25
      const b = (rgba2x[o00 + 2] + rgba2x[o10 + 2] + rgba2x[o01 + 2] + rgba2x[o11 + 2]) * 0.25
      out[gy * outWidth + gx] = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)
    }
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

/**
 * Evaluates subtitle-specific stroke & horizontal row-band localization metrics on a `64x16`
 * luminance grid (mirrored identically in WGSL):
 * - Requires balanced positive/negative sharp glyph stroke transitions (`|d| >= 26`)
 * - Requires strokes concentrated inside `1..13` horizontal text rows with quieter margin rows
 *   (rejecting hands, knives, cutting boards, vertical scene edges, and full-frame bright flashes).
 */
export function analyzeSubtitleStripGeometry(
  luma: Uint8Array,
  width = SUBTITLE_SAMPLE_WIDTH,
  height = SUBTITLE_SAMPLE_HEIGHT
): SubtitleGeometryMetrics {
  const totalPixels = width * height
  if (width < 16 || height < 8 || luma.length < totalPixels) {
    const e = computeHorizontalEdgeEnergy(luma, width, height)
    return {
      edgeEnergy: e,
      maxRowEdge: e,
      topBorderEdge: 0,
      bottomBorderEdge: 0,
      activeStrokeRows: e > 0 ? 1 : 0,
      totalPosSharp: e > 0 ? 8 : 0,
      totalNegSharp: e > 0 ? 8 : 0,
      brightRatio: 0,
      isSubtitleLike: true
    }
  }

  let totalEdgeSum = 0
  let maxRowEdge = 0
  let activeStrokeRows = 0
  let totalPosSharp = 0
  let totalNegSharp = 0
  let brightCount = 0
  const rowEdges = new Float32Array(height)

  for (let y = 0; y < height; y++) {
    const rowStart = y * width
    let rowAbs = 0
    let rowPos = 0
    let rowNeg = 0
    if (luma[rowStart] >= 200) brightCount++
    for (let x = 1; x < width; x++) {
      const cur = luma[rowStart + x]
      if (cur >= 200) brightCount++
      const d = cur - luma[rowStart + x - 1]
      const ad = d < 0 ? -d : d
      rowAbs += ad
      if (d >= 26) rowPos++
      else if (d <= -26) rowNeg++
    }
    totalEdgeSum += rowAbs
    const re = rowAbs / (width - 1)
    rowEdges[y] = re
    if (re > maxRowEdge) maxRowEdge = re
    if (re >= 8.0 && rowPos >= 2 && rowNeg >= 2) {
      activeStrokeRows++
      totalPosSharp += rowPos
      totalNegSharp += rowNeg
    }
  }

  const edgeEnergy = totalEdgeSum / ((width - 1) * height)
  const topBorderEdge = Math.min(rowEdges[0], rowEdges[1])
  const bottomBorderEdge = Math.min(rowEdges[height - 2], rowEdges[height - 1])
  const minBorderEdge = Math.min(topBorderEdge, bottomBorderEdge)
  const brightRatio = brightCount / totalPixels
  const minSharp = Math.min(totalPosSharp, totalNegSharp)
  const maxSharp = Math.max(totalPosSharp, totalNegSharp)

  const isSubtitleLike =
    activeStrokeRows >= 1 &&
    activeStrokeRows <= 13 &&
    totalPosSharp >= 6 &&
    totalNegSharp >= 6 &&
    minSharp >= maxSharp * 0.45 &&
    maxRowEdge >= 10.0 &&
    minBorderEdge <= maxRowEdge * 0.55 &&
    topBorderEdge <= maxRowEdge * 0.72 &&
    brightRatio <= 0.62

  return {
    edgeEnergy,
    maxRowEdge,
    topBorderEdge,
    bottomBorderEdge,
    activeStrokeRows,
    totalPosSharp,
    totalNegSharp,
    brightRatio,
    isSubtitleLike
  }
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

interface CombinedCaptureBounds {
  /** Combined texture copy region covering upper reference band + bottom subtitle strip */
  texBounds: SubtitleStripBounds
  /** Y offset inside `texBounds` where the bottom subtitle strip starts */
  subYOffset: number
  /** Height of the bottom subtitle strip inside `texBounds` */
  subHeight: number
  /** Height of the upper scene reference band `[0 .. upperHeight]` inside `texBounds` (0 if disabled) */
  upperHeight: number
}

function computeCombinedCaptureBounds(
  sourceWidth: number,
  sourceHeight: number
): CombinedCaptureBounds | null {
  const sub = computeSubtitleStripBounds(sourceWidth, sourceHeight)
  if (!sub) return null
  const h = Math.floor(sourceHeight)
  if (h < 64) {
    return {
      texBounds: sub,
      subYOffset: 0,
      subHeight: sub.sh,
      upperHeight: 0
    }
  }
  const upperSy = Math.min(sub.sy, Math.max(0, Math.round(h * 0.46)))
  const upperSh = Math.max(1, Math.min(sub.sy - upperSy, Math.round(h * 0.22)))
  const totalEnd = sub.sy + sub.sh
  return {
    texBounds: {
      sx: sub.sx,
      sy: upperSy,
      sw: sub.sw,
      sh: Math.max(1, totalEnd - upperSy)
    },
    subYOffset: sub.sy - upperSy,
    subHeight: sub.sh,
    upperHeight: upperSh
  }
}

export interface SampledVideoBands {
  subtitleLuma: Uint8Array
  upperLuma: Uint8Array | null
}

/**
 * Evaluates global scene-cut / active camera-or-hand motion suppression using the upper scene band:
 * - Returns `"motion"` when the upper scene is actively moving during the stability window (`upperMadFromPending` high)
 * - Returns `"scene-cut"` when `hasLast` is true and the whole frame changed globally (`upperMadFromLast >= 9`)
 *   without localized high-contrast subtitle strokes dominating the change
 * - Returns `"ok"` otherwise.
 */
function classifyUpperSceneMotion(params: {
  hasLast: boolean
  hasPending: boolean
  madFromLast: number
  upperMadFromLast: number
  upperMadFromPending: number
  maxRowEdge: number
  settleMadThreshold: number
}): "ok" | "motion" | "scene-cut" {
  const {
    hasLast,
    hasPending,
    madFromLast,
    upperMadFromLast,
    upperMadFromPending,
    maxRowEdge,
    settleMadThreshold
  } = params

  if (hasPending && upperMadFromPending > settleMadThreshold * 1.2) {
    return "motion"
  }

  if (
    hasLast &&
    upperMadFromLast >= 9.0 &&
    madFromLast < upperMadFromLast * 1.35 &&
    maxRowEdge < 28.0
  ) {
    return "scene-cut"
  }

  return "ok"
}

/**
 * Lightweight hard-subtitle change detector & deduplicator:
 * - Evaluates downsampled bottom subtitle strip + optional upper scene reference band
 * - Enforces subtitle stroke pair & horizontal row-band geometry (eliminating false triggers on
 *   hands, fruit-cutting, camera cuts, and subtitle-less intros)
 * - Waits for ~300ms visual stability so fade-in transitions are never captured mid-fade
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
  private lastCapturedUpperLuma: Uint8Array | null = null
  private lastCaptureTimeMs = -Infinity
  private pendingLuma: Uint8Array | null = null
  private pendingUpperLuma: Uint8Array | null = null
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
    this.lastCapturedUpperLuma = null
    this.lastCaptureTimeMs = -Infinity
    this.pendingLuma = null
    this.pendingUpperLuma = null
    this.pendingSinceMs = 0
  }

  public clearPending(): void {
    this.pendingLuma = null
    this.pendingUpperLuma = null
    this.pendingSinceMs = 0
  }

  public seedCapturedFrame(
    luma: Uint8Array,
    nowMs: number,
    upperLuma: Uint8Array | null = null
  ): void {
    this.lastCapturedLuma = new Uint8Array(luma)
    this.lastCapturedUpperLuma = upperLuma ? new Uint8Array(upperLuma) : null
    this.lastCaptureTimeMs = nowMs
    this.pendingLuma = null
    this.pendingUpperLuma = null
    this.pendingSinceMs = 0
  }

  public evaluate(
    currentLuma: Uint8Array,
    nowMs: number,
    width = SUBTITLE_SAMPLE_WIDTH,
    height = SUBTITLE_SAMPLE_HEIGHT,
    currentUpperLuma: Uint8Array | null = null
  ): AutoCaptureDecision {
    const geom = analyzeSubtitleStripGeometry(currentLuma, width, height)
    if (geom.edgeEnergy < this.minTextEdgeEnergy || !geom.isSubtitleLike) {
      this.pendingLuma = null
      this.pendingUpperLuma = null
      this.pendingSinceMs = 0
      return "idle"
    }

    let madFromLast = 0
    if (this.lastCapturedLuma) {
      const diffFromLast = computeLumaDiff(
        currentLuma,
        this.lastCapturedLuma,
        this.pixelDeltaThreshold
      )
      madFromLast = diffFromLast.mad
      const isDistinct =
        diffFromLast.mad >= this.changeMadThreshold &&
        diffFromLast.changedRatio >= this.changeRatioThreshold
      if (!isDistinct) {
        this.pendingLuma = null
        this.pendingUpperLuma = null
        this.pendingSinceMs = 0
        return "idle"
      }
    }

    const upperMadFromLast =
      currentUpperLuma && this.lastCapturedUpperLuma
        ? computeLumaDiff(currentUpperLuma, this.lastCapturedUpperLuma, this.pixelDeltaThreshold).mad
        : 0
    const upperMadFromPending =
      currentUpperLuma && this.pendingUpperLuma
        ? computeLumaDiff(currentUpperLuma, this.pendingUpperLuma, this.pixelDeltaThreshold).mad
        : 0

    const sceneClass = classifyUpperSceneMotion({
      hasLast: Boolean(this.lastCapturedLuma),
      hasPending: Boolean(this.pendingLuma),
      madFromLast,
      upperMadFromLast,
      upperMadFromPending,
      maxRowEdge: geom.maxRowEdge,
      settleMadThreshold: this.settleMadThreshold
    })

    if (sceneClass === "scene-cut") {
      this.pendingLuma = null
      this.pendingUpperLuma = null
      this.pendingSinceMs = 0
      return "idle"
    }

    if (!this.pendingLuma || sceneClass === "motion") {
      this.pendingLuma = new Uint8Array(currentLuma)
      this.pendingUpperLuma = currentUpperLuma ? new Uint8Array(currentUpperLuma) : null
      this.pendingSinceMs = nowMs
      return "pending"
    }

    const diffFromPending = computeLumaDiff(
      currentLuma,
      this.pendingLuma,
      this.pixelDeltaThreshold
    )
    if (diffFromPending.mad > this.settleMadThreshold) {
      this.pendingLuma = new Uint8Array(currentLuma)
      this.pendingUpperLuma = currentUpperLuma ? new Uint8Array(currentUpperLuma) : null
      this.pendingSinceMs = nowMs
      return "pending"
    }

    if (
      nowMs - this.pendingSinceMs >= this.settleDurationMs &&
      nowMs - this.lastCaptureTimeMs >= this.minCaptureIntervalMs
    ) {
      this.lastCapturedLuma = new Uint8Array(currentLuma)
      this.lastCapturedUpperLuma = currentUpperLuma ? new Uint8Array(currentUpperLuma) : null
      this.lastCaptureTimeMs = nowMs
      this.pendingLuma = null
      this.pendingUpperLuma = null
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
  subYOffset: u32,
  subHeight: u32,
  upperHeight: u32,
  pixelDeltaThreshold: f32,
  hasLast: u32,
  hasPending: u32,
};

struct StatsOut {
  edgeEnergy: f32,
  madFromLast: f32,
  changedRatioFromLast: f32,
  madFromPending: f32,
  upperMadFromLast: f32,
  upperMadFromPending: f32,
  nonSubtitlePenalty: f32,
  maxRowEdge: f32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: Params;
@group(0) @binding(2) var<storage, read_write> curPacked: array<u32, 1024>;
@group(0) @binding(3) var<storage, read> lastPacked: array<u32, 1024>;
@group(0) @binding(4) var<storage, read> pendingPacked: array<u32, 1024>;
@group(0) @binding(5) var<storage, read_write> statsOut: StatsOut;

var<workgroup> sharedSub: array<f32, 1024>;
var<workgroup> wgAbsLast: array<f32, 256>;
var<workgroup> wgChgLast: array<f32, 256>;
var<workgroup> wgAbsPend: array<f32, 256>;
var<workgroup> wgUpLast: array<f32, 256>;
var<workgroup> wgUpPend: array<f32, 256>;
var<workgroup> wgBright: array<f32, 256>;
var<workgroup> wgRowEdge: array<f32, 16>;
var<workgroup> wgRowPos: array<u32, 16>;
var<workgroup> wgRowNeg: array<u32, 16>;

fn sampleBoxLuma(tw: u32, th: u32, gx: u32, gy: u32, yBase: u32, bandH: u32) -> f32 {
  let sx0 = min(tw - 1u, ((gx * 2u) * tw + tw / 2u) / 128u);
  let sx1 = min(tw - 1u, ((gx * 2u + 1u) * tw + tw / 2u) / 128u);
  let sy0 = min(th - 1u, yBase + min(bandH - 1u, ((gy * 2u) * bandH + bandH / 2u) / 32u));
  let sy1 = min(th - 1u, yBase + min(bandH - 1u, ((gy * 2u + 1u) * bandH + bandH / 2u) / 32u));

  let c00 = textureLoad(srcTex, vec2<i32>(i32(sx0), i32(sy0)), 0);
  let c10 = textureLoad(srcTex, vec2<i32>(i32(sx1), i32(sy0)), 0);
  let c01 = textureLoad(srcTex, vec2<i32>(i32(sx0), i32(sy1)), 0);
  let c11 = textureLoad(srcTex, vec2<i32>(i32(sx1), i32(sy1)), 0);
  let avg = (c00 + c10 + c01 + c11) * 0.25;
  return clamp(round((0.2126 * avg.r + 0.7152 * avg.g + 0.0722 * avg.b) * 255.0), 0.0, 255.0);
}

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(local_invocation_index) tid: u32) {
  let tw = max(1u, params.texWidth);
  let th = max(1u, params.texHeight);
  let subH = max(1u, params.subHeight);

  var aLast: f32 = 0.0;
  var cLast: f32 = 0.0;
  var aPend: f32 = 0.0;
  var uLast: f32 = 0.0;
  var uPend: f32 = 0.0;
  var bCnt: f32 = 0.0;

  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let idx = tid + k * 256u;
    let gx = idx % 64u;
    let gy = idx / 64u;

    let subLuma = sampleBoxLuma(tw, th, gx, gy, params.subYOffset, subH);
    var upLuma: f32 = 0.0;
    if (params.upperHeight > 0u) {
      upLuma = sampleBoxLuma(tw, th, gx, gy, 0u, params.upperHeight);
    }

    sharedSub[idx] = subLuma;
    curPacked[idx] = (u32(subLuma) & 255u) | ((u32(upLuma) & 255u) << 8u);

    if (subLuma >= 200.0) {
      bCnt = bCnt + 1.0;
    }

    if (params.hasLast != 0u) {
      let lp = lastPacked[idx];
      let lastSub = f32(lp & 255u);
      let lastUp = f32((lp >> 8u) & 255u);
      let dl = abs(subLuma - lastSub);
      aLast = aLast + dl;
      if (dl >= params.pixelDeltaThreshold) {
        cLast = cLast + 1.0;
      }
      if (params.upperHeight > 0u) {
        uLast = uLast + abs(upLuma - lastUp);
      }
    }

    if (params.hasPending != 0u) {
      let pp = pendingPacked[idx];
      let pendSub = f32(pp & 255u);
      let pendUp = f32((pp >> 8u) & 255u);
      aPend = aPend + abs(subLuma - pendSub);
      if (params.upperHeight > 0u) {
        uPend = uPend + abs(upLuma - pendUp);
      }
    }
  }

  wgAbsLast[tid] = aLast;
  wgChgLast[tid] = cLast;
  wgAbsPend[tid] = aPend;
  wgUpLast[tid] = uLast;
  wgUpPend[tid] = uPend;
  wgBright[tid] = bCnt;
  workgroupBarrier();

  if (tid < 16u) {
    let rowBase = tid * 64u;
    var rAbs: f32 = 0.0;
    var rPos: u32 = 0u;
    var rNeg: u32 = 0u;
    for (var x: u32 = 1u; x < 64u; x = x + 1u) {
      let d = sharedSub[rowBase + x] - sharedSub[rowBase + x - 1u];
      rAbs = rAbs + abs(d);
      if (d >= 26.0) {
        rPos = rPos + 1u;
      } else if (d <= -26.0) {
        rNeg = rNeg + 1u;
      }
    }
    wgRowEdge[tid] = rAbs / 63.0;
    wgRowPos[tid] = rPos;
    wgRowNeg[tid] = rNeg;
  }

  var stride: u32 = 128u;
  loop {
    if (tid < stride) {
      wgAbsLast[tid] = wgAbsLast[tid] + wgAbsLast[tid + stride];
      wgChgLast[tid] = wgChgLast[tid] + wgChgLast[tid + stride];
      wgAbsPend[tid] = wgAbsPend[tid] + wgAbsPend[tid + stride];
      wgUpLast[tid] = wgUpLast[tid] + wgUpLast[tid + stride];
      wgUpPend[tid] = wgUpPend[tid] + wgUpPend[tid + stride];
      wgBright[tid] = wgBright[tid] + wgBright[tid + stride];
    }
    workgroupBarrier();
    if (stride == 1u) {
      break;
    }
    stride = stride >> 1u;
  }

  if (tid == 0u) {
    var edgeSum: f32 = 0.0;
    var maxRow: f32 = 0.0;
    var activeRows: u32 = 0u;
    var totPos: u32 = 0u;
    var totNeg: u32 = 0u;
    for (var ry: u32 = 0u; ry < 16u; ry = ry + 1u) {
      let re = wgRowEdge[ry];
      edgeSum = edgeSum + re * 63.0;
      if (re > maxRow) {
        maxRow = re;
      }
      if (re >= 8.0 && wgRowPos[ry] >= 2u && wgRowNeg[ry] >= 2u) {
        activeRows = activeRows + 1u;
        totPos = totPos + wgRowPos[ry];
        totNeg = totNeg + wgRowNeg[ry];
      }
    }
    let edgeEnergy = edgeSum / 1008.0;
    let topBorder = min(wgRowEdge[0], wgRowEdge[1]);
    let botBorder = min(wgRowEdge[14], wgRowEdge[15]);
    let minBorder = min(topBorder, botBorder);
    let brightRatio = wgBright[0] / 1024.0;
    let minSharp = f32(min(totPos, totNeg));
    let maxSharp = f32(max(totPos, totNeg));

    var penalty: f32 = 0.0;
    if (tw >= 16u && subH >= 8u) {
      let validGeom =
        activeRows >= 1u &&
        activeRows <= 13u &&
        totPos >= 6u &&
        totNeg >= 6u &&
        minSharp >= maxSharp * 0.45 &&
        maxRow >= 10.0 &&
        minBorder <= maxRow * 0.55 &&
        topBorder <= maxRow * 0.72 &&
        brightRatio <= 0.62;
      if (!validGeom) {
        penalty = 1.0;
      }
    }

    statsOut.edgeEnergy = edgeEnergy;
    statsOut.madFromLast = wgAbsLast[0] / 1024.0;
    statsOut.changedRatioFromLast = wgChgLast[0] / 1024.0;
    statsOut.madFromPending = wgAbsPend[0] / 1024.0;
    statsOut.upperMadFromLast = wgUpLast[0] / 1024.0;
    statsOut.upperMadFromPending = wgUpPend[0] / 1024.0;
    statsOut.nonSubtitlePenalty = penalty;
    statsOut.maxRowEdge = max(edgeEnergy, maxRow);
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
  upperMadFromLast: number
  upperMadFromPending: number
  nonSubtitlePenalty: number
  maxRowEdge: number
}

/**
 * Hardware-accelerated WebGPU hard-subtitle change detector (Zero Wasm, Zero host CSP conflict):
 * - Lazily initializes a single `GPUDevice` + WGSL Compute Pipeline per player lifecycle.
 * - Uses `queue.copyExternalImageToTexture` to blit the lower scene + subtitle band into VRAM,
 *   computes Rec.709 luma, stroke geometry, scene-cut suppression, MAD, and changed-pixel ratio on GPU,
 *   and reads back ONLY a **32-byte** `GPUBuffer` staging struct (`mapAsync`).
 * - Strictly owns and destroys `GPUDevice` / `GPUTexture` / `GPUBuffer` handles on all failure & mid-init paths.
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

  public clearPending(): void {
    this.hasPending = false
    this.pendingSinceMs = 0
  }

  public init(): Promise<boolean> {
    if (this.destroyed || this.deviceLost) return Promise.resolve(false)
    if (this.isReady()) return Promise.resolve(true)
    if (this.initPromise) return this.initPromise

    this.initPromise = (async () => {
      let localDevice: MinimalGpuDevice | null = null
      let localLost = false
      const localBuffers: MinimalGpuBuffer[] = []
      const cleanupLocalFailure = (destroyDev: boolean) => {
        for (const b of localBuffers) {
          try {
            b.destroy()
          } catch {
            // ignore
          }
        }
        localBuffers.length = 0
        if (destroyDev && localDevice && !localLost) {
          try {
            localDevice.destroy()
          } catch {
            // ignore
          }
        }
        localDevice = null
      }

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
        localDevice = device
        if (this.destroyed) {
          cleanupLocalFailure(true)
          return false
        }

        void device.lost
          .then(() => {
            localLost = true
            this.deviceLost = true
            if (this.device === device) {
              this.releaseResources(false)
            }
          })
          .catch(() => {
            localLost = true
            this.deviceLost = true
            if (this.device === device) {
              this.releaseResources(false)
            }
          })

        const shaderModule = device.createShaderModule({ code: SUBTITLE_DIFF_WGSL })
        if (typeof shaderModule.getCompilationInfo === "function") {
          const info = await shaderModule.getCompilationInfo()
          if (this.destroyed || localLost) {
            cleanupLocalFailure(!localLost)
            return false
          }
          if (info.messages.some((m) => m.type === "error")) {
            cleanupLocalFailure(true)
            this.deviceLost = true
            return false
          }
        }

        const pipeline = await device.createComputePipelineAsync({
          layout: "auto",
          compute: { module: shaderModule, entryPoint: "main" }
        })
        if (this.destroyed || localLost) {
          cleanupLocalFailure(!localLost)
          return false
        }

        const lumaByteSize = SUBTITLE_SAMPLE_COUNT * 4
        const uniformBuf = device.createBuffer({
          size: 32,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST
        })
        localBuffers.push(uniformBuf)
        const curLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC
        })
        localBuffers.push(curLumaBuf)
        const lastLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST
        })
        localBuffers.push(lastLumaBuf)
        const pendingLumaBuf = device.createBuffer({
          size: lumaByteSize,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST
        })
        localBuffers.push(pendingLumaBuf)
        const statsOutBuf = device.createBuffer({
          size: WEBGPU_STATS_BYTE_LENGTH,
          usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC
        })
        localBuffers.push(statsOutBuf)
        const stagingBuf = device.createBuffer({
          size: WEBGPU_STATS_BYTE_LENGTH,
          usage: GPU_BUFFER_USAGE_MAP_READ | GPU_BUFFER_USAGE_COPY_DST
        })
        localBuffers.push(stagingBuf)

        if (this.destroyed || localLost) {
          cleanupLocalFailure(!localLost)
          return false
        }

        this.device = device
        this.pipeline = pipeline
        this.uniformBuf = uniformBuf
        this.curLumaBuf = curLumaBuf
        this.lastLumaBuf = lastLumaBuf
        this.pendingLumaBuf = pendingLumaBuf
        this.statsOutBuf = statsOutBuf
        this.stagingBuf = stagingBuf
        localDevice = null
        localBuffers.length = 0
        return true
      } catch {
        this.deviceLost = true
        cleanupLocalFailure(true)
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
      this.stripTexW = 0
      this.stripTexH = 0
    }

    const tex = this.device.createTexture({
      size: [sw, sh, 1],
      format: "rgba8unorm",
      usage:
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_COPY_DST |
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT
    })
    try {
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
    } catch (err) {
      try {
        tex.destroy()
      } catch {
        // ignore
      }
      throw err
    }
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

  private writeUniformParams(
    combined: CombinedCaptureBounds,
    hasLast: boolean,
    hasPending: boolean
  ): void {
    this.uniformView.setUint32(0, combined.texBounds.sw, true)
    this.uniformView.setUint32(4, combined.texBounds.sh, true)
    this.uniformView.setUint32(8, combined.subYOffset, true)
    this.uniformView.setUint32(12, combined.subHeight, true)
    this.uniformView.setUint32(16, combined.upperHeight, true)
    this.uniformView.setFloat32(20, this.pixelDeltaThreshold, true)
    this.uniformView.setUint32(24, hasLast ? 1 : 0, true)
    this.uniformView.setUint32(28, hasPending ? 1 : 0, true)
    this.device!.queue.writeBuffer(this.uniformBuf!, 0, this.uniformScratch)
  }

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
      const combined = computeCombinedCaptureBounds(dims.width, dims.height)
      if (!combined) return false
      if (!this.ensureStripTexture(combined.texBounds.sw, combined.texBounds.sh)) return false
      if (!this.copyStripToGpuTexture(source, combined.texBounds)) return false

      const device = this.device!
      this.writeUniformParams(combined, false, false)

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
      const combined = computeCombinedCaptureBounds(dims.width, dims.height)
      if (!combined) return null

      if (!this.ensureStripTexture(combined.texBounds.sw, combined.texBounds.sh)) return null
      if (!this.copyStripToGpuTexture(source, combined.texBounds)) return null

      const device = this.device!
      const staging = this.stagingBuf!

      this.writeUniformParams(combined, this.hasLast, this.hasPending)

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
      let upperMadFromLast = 0
      let upperMadFromPending = 0
      let nonSubtitlePenalty = 0
      let maxRowEdge = 0

      try {
        const mapped = staging.getMappedRange(0, WEBGPU_STATS_BYTE_LENGTH)
        const view = new DataView(mapped)
        edgeEnergy = view.getFloat32(0, true)
        madFromLast = view.getFloat32(4, true)
        changedRatioFromLast = view.getFloat32(8, true)
        madFromPending = view.getFloat32(12, true)
        if (mapped.byteLength >= 32) {
          const rawMaxRow = view.getFloat32(28, true)
          if (rawMaxRow > 0 || edgeEnergy === 0) {
            upperMadFromLast = view.getFloat32(16, true)
            upperMadFromPending = view.getFloat32(20, true)
            nonSubtitlePenalty = view.getFloat32(24, true)
            maxRowEdge = rawMaxRow
          } else {
            maxRowEdge = edgeEnergy * 2
          }
        } else {
          maxRowEdge = edgeEnergy * 2
        }
      } finally {
        staging.unmap()
      }

      const stats: WebGpuFrameStats = {
        edgeEnergy,
        madFromLast,
        changedRatioFromLast,
        madFromPending,
        upperMadFromLast,
        upperMadFromPending,
        nonSubtitlePenalty,
        maxRowEdge
      }

      if (edgeEnergy < this.minTextEdgeEnergy || nonSubtitlePenalty > 0) {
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

      const sceneClass = classifyUpperSceneMotion({
        hasLast: this.hasLast,
        hasPending: this.hasPending,
        madFromLast,
        upperMadFromLast,
        upperMadFromPending,
        maxRowEdge,
        settleMadThreshold: this.settleMadThreshold
      })

      if (sceneClass === "scene-cut") {
        this.hasPending = false
        this.pendingSinceMs = 0
        return { decision: "idle", stats }
      }

      const lumaByteSize = SUBTITLE_SAMPLE_COUNT * 4
      if (!this.hasPending || sceneClass === "motion") {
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
 * Reusable 2x-box-filtered offscreen canvas sampler:
 * - Samples at `128x32` per band (`128x64` total when upper scene band is active) and applies
 *   the exact same 4-tap `2x2` box filter + Rec.709 rounding as `SUBTITLE_DIFF_WGSL`, ensuring
 *   decision parity between CPU and WebGPU backends on identical inputs (`P2-3`).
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

  public sampleBands(source: ExternalFrameSource): SampledVideoBands | null {
    const dims = getExternalSourceDimensions(source)
    if (!dims) return null
    const combined = computeCombinedCaptureBounds(dims.width, dims.height)
    if (!combined) return null

    const w2 = SUBTITLE_SAMPLE_WIDTH * 2 // 128
    const hBand2 = SUBTITLE_SAMPLE_HEIGHT * 2 // 32
    const hasUpper = combined.upperHeight > 0
    const totalH2 = hasUpper ? hBand2 * 2 : hBand2

    const drawBands = (
      ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
    ): SampledVideoBands => {
      const imgSrc = source as CanvasImageSource
      if (hasUpper) {
        ctx.drawImage(
          imgSrc,
          combined.texBounds.sx,
          combined.texBounds.sy,
          combined.texBounds.sw,
          combined.upperHeight,
          0,
          0,
          w2,
          hBand2
        )
        ctx.drawImage(
          imgSrc,
          combined.texBounds.sx,
          combined.texBounds.sy + combined.subYOffset,
          combined.texBounds.sw,
          combined.subHeight,
          0,
          hBand2,
          w2,
          hBand2
        )
        const rgba = ctx.getImageData(0, 0, w2, totalH2).data
        return {
          upperLuma: rgba2xBoxToGrayscaleLuma(rgba, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT, 0),
          subtitleLuma: rgba2xBoxToGrayscaleLuma(
            rgba,
            SUBTITLE_SAMPLE_WIDTH,
            SUBTITLE_SAMPLE_HEIGHT,
            hBand2
          )
        }
      }

      ctx.drawImage(
        imgSrc,
        combined.texBounds.sx,
        combined.texBounds.sy + combined.subYOffset,
        combined.texBounds.sw,
        combined.subHeight,
        0,
        0,
        w2,
        hBand2
      )
      const rgba = ctx.getImageData(0, 0, w2, hBand2).data
      return {
        upperLuma: null,
        subtitleLuma: rgba2xBoxToGrayscaleLuma(rgba, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT, 0)
      }
    }

    if (this.canUseOffscreen()) {
      try {
        if (!this.offscreen || !this.offCtx || this.offscreen.height !== totalH2) {
          const oc = new OffscreenCanvas(w2, totalH2)
          const octx = oc.getContext("2d", { willReadFrequently: true })
          if (octx) {
            this.offscreen = oc
            this.offCtx = octx
          }
        }
        if (this.offCtx) {
          return drawBands(this.offCtx)
        }
      } catch {
        // Fall through to HTMLCanvasElement 2D path
      }
    }

    if (!this.canvas || !this.ctx || this.canvas.height !== totalH2) {
      if (typeof document === "undefined") return null
      const c = document.createElement("canvas")
      c.width = w2
      c.height = totalH2
      const ctx = c.getContext("2d", { willReadFrequently: true })
      if (!ctx) return null
      this.canvas = c
      this.ctx = ctx
    }

    return drawBands(this.ctx)
  }

  public sample(video: HTMLVideoElement): Uint8Array | null {
    const bands = this.sampleBands(video)
    return bands ? bands.subtitleLuma : null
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

  const w2 = SUBTITLE_SAMPLE_WIDTH * 2
  const h2 = SUBTITLE_SAMPLE_HEIGHT * 2
  if (scratchCanvas.width !== w2 || scratchCanvas.height !== h2) {
    scratchCanvas.width = w2
    scratchCanvas.height = h2
  }
  const ctx = scratchCanvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) return null

  ctx.drawImage(video, bounds.sx, bounds.sy, bounds.sw, bounds.sh, 0, 0, w2, h2)
  const imgData = ctx.getImageData(0, 0, w2, h2)
  return rgba2xBoxToGrayscaleLuma(imgData.data, SUBTITLE_SAMPLE_WIDTH, SUBTITLE_SAMPLE_HEIGHT, 0)
}

/**
 * Unified WebGPU-first subtitle detector with seamless zero-error CPU fallback
 * (for Chrome 111–112, headless CI without GPU, `requestAdapter() -> null`, or `device.lost`),
 * including automatic CPU baseline seeding on `device.lost` so the currently displayed subtitle
 * is never double-captured (`P2-3`), and strict post-await destroy guards (`P2-2`).
 */
export class AdaptiveSubtitleChangeDetector {
  private readonly gpuDetector: WebGpuSubtitleDetector
  private readonly cpuSampler: VideoSubtitleSampler
  private readonly cpuDetector: SubtitleChangeDetector
  private activeBackend: "uninitialized" | "webgpu" | "cpu" = "uninitialized"
  private gpuHadCapturedBaseline = false
  private lastGpuCaptureAtMs = -Infinity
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
    this.gpuHadCapturedBaseline = false
    this.lastGpuCaptureAtMs = -Infinity
  }

  public clearPending(): void {
    this.gpuDetector.clearPending()
    this.cpuDetector.clearPending()
  }

  public async seedCapturedVideo(
    video: ExpandedFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<void> {
    if (this.destroyed) return
    const bands = this.cpuSampler.sampleBands(video)
    if (bands) {
      this.cpuDetector.seedCapturedFrame(bands.subtitleLuma, nowMs, bands.upperLuma)
    }
    if (!this.gpuDetector.isUnavailableOrLost() && !this.gpuDetector.isBusy()) {
      const seeded = await this.gpuDetector.seedCapturedFrame(video, nowMs)
      if (this.destroyed) return
      if (seeded) {
        this.gpuHadCapturedBaseline = true
        this.lastGpuCaptureAtMs = nowMs
      }
    }
  }

  public async evaluateVideo(
    video: ExpandedFrameSource,
    nowMs: number = typeof performance !== "undefined" ? performance.now() : Date.now()
  ): Promise<AutoCaptureDecision> {
    if (this.destroyed) return "idle"

    const wasOnWebGpu = this.activeBackend === "webgpu"
    if (!this.gpuDetector.isUnavailableOrLost()) {
      if (this.gpuDetector.isBusy()) {
        return "idle"
      }
      const gpuDecision = await this.gpuDetector.evaluateFrame(video, nowMs)
      if (this.destroyed) return "idle"
      if (gpuDecision !== null) {
        this.activeBackend = "webgpu"
        if (gpuDecision === "capture") {
          this.gpuHadCapturedBaseline = true
          this.lastGpuCaptureAtMs = nowMs
        }
        return gpuDecision
      }
      if (!getExternalSourceDimensions(video)) {
        return "idle"
      }
    }

    if (this.destroyed) return "idle"
    const bands = this.cpuSampler.sampleBands(video)
    if (!bands) return "idle"

    // P2-3: When transitioning from active WebGPU to CPU (e.g. device.lost) AFTER WebGPU already
    // captured/seeded the current subtitle, seed CPU baseline from the current frame so we never
    // recapture the already-displayed subtitle line a second time!
    if (
      (wasOnWebGpu || this.gpuDetector.isUnavailableOrLost()) &&
      this.gpuHadCapturedBaseline
    ) {
      this.gpuHadCapturedBaseline = false
      this.activeBackend = "cpu"
      this.cpuDetector.seedCapturedFrame(
        bands.subtitleLuma,
        Number.isFinite(this.lastGpuCaptureAtMs) ? this.lastGpuCaptureAtMs : nowMs,
        bands.upperLuma
      )
      return "idle"
    }

    this.activeBackend = "cpu"
    return this.cpuDetector.evaluate(
      bands.subtitleLuma,
      nowMs,
      SUBTITLE_SAMPLE_WIDTH,
      SUBTITLE_SAMPLE_HEIGHT,
      bands.upperLuma
    )
  }

  public destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.gpuDetector.destroy()
    this.cpuSampler.dispose()
    this.cpuDetector.reset()
  }
}

type ExpandedFrameSource = ExternalFrameSource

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
