const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

interface NativeBase64Uint8Array extends Uint8Array {
  toBase64?: () => string
  setFromBase64?: (b64: string) => { read: number; written: number }
}

interface NativeBase64Uint8ArrayConstructor {
  fromBase64?: (b64: string) => Uint8Array
}

const HAS_NATIVE_TO_BASE64 =
  typeof (Uint8Array.prototype as NativeBase64Uint8Array).toBase64 === "function"
const HAS_NATIVE_FROM_BASE64 =
  typeof (Uint8Array as unknown as NativeBase64Uint8ArrayConstructor).fromBase64 ===
  "function"
const HAS_NATIVE_SET_FROM_BASE64 =
  typeof (Uint8Array.prototype as NativeBase64Uint8Array).setFromBase64 === "function"
const HAS_NODE_BUFFER =
  typeof Buffer !== "undefined" && typeof Buffer.from === "function"

let encPairTable: string[] | null = null
let decLookupTable: Int16Array | null = null

function getEncPairTable(): string[] {
  if (encPairTable) return encPairTable
  const table = new Array<string>(4096)
  for (let i = 0; i < 4096; i++) {
    table[i] = BASE64_ALPHABET[(i >>> 6) & 63] + BASE64_ALPHABET[i & 63]
  }
  encPairTable = table
  return table
}

function getDecLookupTable(): Int16Array {
  if (decLookupTable) return decLookupTable
  const table = new Int16Array(256).fill(-1)
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i
  }
  // URL-safe aliases just in case
  table[45] = 62 // '-'
  table[95] = 63 // '_'
  decLookupTable = table
  return table
}

/**
 * High-throughput pure-JS lookup-table Base64 encoder fallback for Chrome 111–139
 * (avoids `String.fromCharCode(...sub)` argument spreading and `btoa` binary string copies).
 */
export function encodeBase64Fallback(bytes: Uint8Array): string {
  const len = bytes.byteLength
  if (len === 0) return ""
  const pairs = getEncPairTable()
  const mainEnd = len - (len % 3)
  const parts: string[] = []
  const batchTriplets = 8192 * 3

  for (let batchStart = 0; batchStart < mainEnd; batchStart += batchTriplets) {
    const batchEnd = Math.min(mainEnd, batchStart + batchTriplets)
    let chunkStr = ""
    for (let i = batchStart; i < batchEnd; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
      chunkStr += pairs[(n >>> 12) & 0xfff] + pairs[n & 0xfff]
    }
    parts.push(chunkStr)
  }

  const rem = len - mainEnd
  if (rem === 1) {
    const n = bytes[mainEnd]
    parts.push(
      BASE64_ALPHABET[(n >>> 2) & 63] + BASE64_ALPHABET[(n << 4) & 63] + "=="
    )
  } else if (rem === 2) {
    const n = (bytes[mainEnd] << 8) | bytes[mainEnd + 1]
    parts.push(
      pairs[(n >>> 4) & 0xfff] + BASE64_ALPHABET[(n << 2) & 63] + "="
    )
  }

  return parts.length === 1 ? parts[0] : parts.join("")
}

/**
 * Pure-JS lookup-table Base64 in-place decoder fallback for Chrome 111–139.
 * Decodes directly into `target` starting at `targetOffset` with zero intermediate `atob` string.
 */
export function decodeBase64IntoFallback(
  base64: string,
  target: Uint8Array,
  targetOffset = 0
): number {
  let end = base64.length
  while (end > 0) {
    const ch = base64.charCodeAt(end - 1)
    if (ch === 61 || ch <= 32) end--
    else break
  }
  if (end === 0) return 0

  const lookup = getDecLookupTable()
  let outPos = targetOffset
  const maxOut = target.byteLength
  let i = 0
  const mainEnd = end - (end % 4)

  while (i < mainEnd) {
    const c0 = lookup[base64.charCodeAt(i) & 0xff]
    const c1 = lookup[base64.charCodeAt(i + 1) & 0xff]
    const c2 = lookup[base64.charCodeAt(i + 2) & 0xff]
    const c3 = lookup[base64.charCodeAt(i + 3) & 0xff]
    if ((c0 | c1 | c2 | c3) < 0) {
      throw new Error("Invalid Base64 character")
    }
    if (outPos + 3 > maxOut) {
      throw new RangeError("Target buffer too small for Base64 payload")
    }
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    target[outPos] = (triple >>> 16) & 0xff
    target[outPos + 1] = (triple >>> 8) & 0xff
    target[outPos + 2] = triple & 0xff
    outPos += 3
    i += 4
  }

  const rem = end - mainEnd
  if (rem === 1) {
    throw new Error("Invalid truncated Base64 string")
  }
  if (rem === 2) {
    const c0 = lookup[base64.charCodeAt(i) & 0xff]
    const c1 = lookup[base64.charCodeAt(i + 1) & 0xff]
    if ((c0 | c1) < 0) throw new Error("Invalid Base64 tail")
    if (outPos + 1 > maxOut) {
      throw new RangeError("Target buffer too small for Base64 tail")
    }
    target[outPos++] = ((c0 << 2) | (c1 >>> 4)) & 0xff
  } else if (rem === 3) {
    const c0 = lookup[base64.charCodeAt(i) & 0xff]
    const c1 = lookup[base64.charCodeAt(i + 1) & 0xff]
    const c2 = lookup[base64.charCodeAt(i + 2) & 0xff]
    if ((c0 | c1 | c2) < 0) throw new Error("Invalid Base64 tail")
    if (outPos + 2 > maxOut) {
      throw new RangeError("Target buffer too small for Base64 tail")
    }
    const n = (c0 << 10) | (c1 << 4) | (c2 >>> 2)
    target[outPos++] = (n >>> 8) & 0xff
    target[outPos++] = n & 0xff
  }

  return outPos - targetOffset
}

export function computeBase64DecodedByteLength(base64: string): number {
  let end = base64.length
  while (end > 0 && base64.charCodeAt(end - 1) <= 32) end--
  if (end === 0) return 0
  let pad = 0
  if (base64.charCodeAt(end - 1) === 61) {
    pad++
    if (end >= 2 && base64.charCodeAt(end - 2) === 61) pad++
  }
  return Math.max(0, Math.floor((end * 3) / 4) - pad)
}

/**
 * Encodes `bytes` to Base64 using V8 native SIMD `Uint8Array.prototype.toBase64` when available,
 * Node C++ `Buffer` in test environments, or fast lookup-table fallback on older Chromium.
 */
export function encodeUint8ToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ""
  if (HAS_NATIVE_TO_BASE64) {
    return (bytes as NativeBase64Uint8Array).toBase64!()
  }
  if (HAS_NODE_BUFFER) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
  }
  return encodeBase64Fallback(bytes)
}

/**
 * Decodes `base64` directly into `target` at `targetOffset` with ZERO intermediate buffer
 * allocation when `Uint8Array.prototype.setFromBase64` or Node `Buffer` is available.
 * Returns exact number of bytes written.
 */
export function decodeBase64Into(
  base64: string,
  target: Uint8Array,
  targetOffset = 0
): number {
  if (!base64) return 0
  const expectedLen = computeBase64DecodedByteLength(base64)
  if (expectedLen === 0) return 0
  if (targetOffset < 0 || targetOffset + expectedLen > target.byteLength) {
    throw new RangeError(
      `Decoded Base64 length (${expectedLen}) exceeds target slice capacity (${
        target.byteLength - targetOffset
      })`
    )
  }

  if (HAS_NATIVE_SET_FROM_BASE64) {
    const dest =
      targetOffset === 0 ? target : target.subarray(targetOffset, targetOffset + expectedLen)
    const res = (dest as NativeBase64Uint8Array).setFromBase64!(base64)
    return res.written
  }

  if (HAS_NODE_BUFFER) {
    return Buffer.from(
      target.buffer,
      target.byteOffset + targetOffset,
      target.byteLength - targetOffset
    ).write(base64, 0, "base64")
  }

  return decodeBase64IntoFallback(base64, target, targetOffset)
}

/**
 * Decodes `base64` into a newly allocated exact-length `Uint8Array`.
 */
export function decodeBase64ToUint8(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0)
  if (HAS_NATIVE_FROM_BASE64) {
    return (Uint8Array as unknown as NativeBase64Uint8ArrayConstructor).fromBase64!(base64)
  }
  if (HAS_NODE_BUFFER) {
    const b = Buffer.from(base64, "base64")
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
  }
  const len = computeBase64DecodedByteLength(base64)
  const out = new Uint8Array(len)
  const written = decodeBase64IntoFallback(base64, out, 0)
  return written === len ? out : out.subarray(0, written)
}
