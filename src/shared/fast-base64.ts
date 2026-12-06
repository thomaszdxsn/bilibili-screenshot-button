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

// Fast V8 C++ Irregexp SIMD detectors: 0 string allocations on clean canonical Base64 chunks
const NON_CANONICAL_B64_RE = /[^A-Za-z0-9+/=]/
const VALID_LOOSE_B64_RE = /^[\t\n\f\r A-Za-z0-9+/=_-]*$/
const ASCII_WS_RE = /[\t\n\f\r ]+/g
const URL_SAFE_CHAR_RE = /[-_]/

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
  // URL-safe RFC 4648 §5 aliases
  table[45] = 62 // '-'
  table[95] = 63 // '_'
  decLookupTable = table
  return table
}

interface NormalizedBase64Info {
  clean: string
  hasUrlSafeChars: boolean
  byteLength: number
}

/**
 * Validates and normalizes Base64 input with TC39 `proposal-arraybuffer-base64` parity across
 * V8 native SIMD, Node `Buffer`, and pure-JS fallback:
 * - Zero copy on canonical Base64 strings without whitespace;
 * - Strips ASCII whitespace (`\t`, `\n`, `\f`, `\r`, `' '`) consistently;
 * - Rejects malformed padding (`"===="`, `"A==="`, `"AB==="`, `"="`, `"AB=C"`), truncated `mod 4 === 1`
 *   tails (`"A"`, `"AAAAA"`), non-Base64 characters, and high-byte Unicode characters (`> 0xff`).
 */
function normalizeAndMeasureBase64(raw: string): NormalizedBase64Info {
  if (!raw) {
    return { clean: "", hasUrlSafeChars: false, byteLength: 0 }
  }

  let clean = raw
  let hasUrlSafeChars = false

  if (NON_CANONICAL_B64_RE.test(raw)) {
    if (!VALID_LOOSE_B64_RE.test(raw)) {
      throw new SyntaxError("Invalid Base64 character")
    }
    clean = raw.replace(ASCII_WS_RE, "")
    hasUrlSafeChars = URL_SAFE_CHAR_RE.test(clean)
  }

  const len = clean.length
  if (len === 0) {
    return { clean: "", hasUrlSafeChars: false, byteLength: 0 }
  }

  const firstEq = clean.indexOf("=")
  let pad = 0
  if (firstEq !== -1) {
    // '=' padding is ONLY valid at the end of a 4-char quantum, max 2 '=' characters
    if (
      len % 4 !== 0 ||
      firstEq < len - 2 ||
      (firstEq === len - 2 && clean.charCodeAt(len - 1) !== 61)
    ) {
      throw new SyntaxError("Invalid Base64 padding")
    }
    pad = len - firstEq
  }

  const dataLen = len - pad
  const rem = dataLen % 4
  if (rem === 1) {
    throw new SyntaxError("Invalid truncated Base64 string")
  }

  const byteLength =
    Math.floor(dataLen / 4) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0)

  return { clean, hasUrlSafeChars, byteLength }
}

function toStandardAlphabet(clean: string, hasUrlSafeChars: boolean): string {
  if (!hasUrlSafeChars) return clean
  return clean.replace(/-/g, "+").replace(/_/g, "/")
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
 * Decodes directly into `target` starting at `targetOffset` with zero intermediate `atob` string,
 * validating capacity upfront so out-of-bounds calls throw `RangeError` without touching `target`.
 */
export function decodeBase64IntoFallback(
  base64: string,
  target: Uint8Array,
  targetOffset = 0
): number {
  if (!Number.isInteger(targetOffset) || targetOffset < 0 || targetOffset > target.byteLength) {
    throw new RangeError(`Invalid targetOffset (${targetOffset}) for target length ${target.byteLength}`)
  }

  const { clean, byteLength } = normalizeAndMeasureBase64(base64)
  if (byteLength === 0) return 0
  if (targetOffset + byteLength > target.byteLength) {
    throw new RangeError(
      `Decoded Base64 length (${byteLength}) exceeds target slice capacity (${
        target.byteLength - targetOffset
      })`
    )
  }

  let end = clean.length
  while (end > 0 && clean.charCodeAt(end - 1) === 61) end--

  const lookup = getDecLookupTable()
  let outPos = targetOffset
  let i = 0
  const mainEnd = end - (end % 4)

  while (i < mainEnd) {
    const k0 = clean.charCodeAt(i)
    const k1 = clean.charCodeAt(i + 1)
    const k2 = clean.charCodeAt(i + 2)
    const k3 = clean.charCodeAt(i + 3)
    if ((k0 | k1 | k2 | k3) > 255) {
      throw new SyntaxError("Invalid Base64 character")
    }
    const c0 = lookup[k0]
    const c1 = lookup[k1]
    const c2 = lookup[k2]
    const c3 = lookup[k3]
    if ((c0 | c1 | c2 | c3) < 0) {
      throw new SyntaxError("Invalid Base64 character")
    }
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    target[outPos] = (triple >>> 16) & 0xff
    target[outPos + 1] = (triple >>> 8) & 0xff
    target[outPos + 2] = triple & 0xff
    outPos += 3
    i += 4
  }

  const rem = end - mainEnd
  if (rem === 2) {
    const k0 = clean.charCodeAt(i)
    const k1 = clean.charCodeAt(i + 1)
    if ((k0 | k1) > 255) throw new SyntaxError("Invalid Base64 tail")
    const c0 = lookup[k0]
    const c1 = lookup[k1]
    if ((c0 | c1) < 0) throw new SyntaxError("Invalid Base64 tail")
    target[outPos++] = ((c0 << 2) | (c1 >>> 4)) & 0xff
  } else if (rem === 3) {
    const k0 = clean.charCodeAt(i)
    const k1 = clean.charCodeAt(i + 1)
    const k2 = clean.charCodeAt(i + 2)
    if ((k0 | k1 | k2) > 255) throw new SyntaxError("Invalid Base64 tail")
    const c0 = lookup[k0]
    const c1 = lookup[k1]
    const c2 = lookup[k2]
    if ((c0 | c1 | c2) < 0) throw new SyntaxError("Invalid Base64 tail")
    const n = (c0 << 10) | (c1 << 4) | (c2 >>> 2)
    target[outPos++] = (n >>> 8) & 0xff
    target[outPos++] = n & 0xff
  }

  return outPos - targetOffset
}

export function computeBase64DecodedByteLength(base64: string): number {
  return normalizeAndMeasureBase64(base64).byteLength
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
  if (!Number.isInteger(targetOffset) || targetOffset < 0 || targetOffset > target.byteLength) {
    throw new RangeError(`Invalid targetOffset (${targetOffset}) for target length ${target.byteLength}`)
  }

  const { clean, hasUrlSafeChars, byteLength } = normalizeAndMeasureBase64(base64)
  if (byteLength === 0) return 0
  if (targetOffset + byteLength > target.byteLength) {
    throw new RangeError(
      `Decoded Base64 length (${byteLength}) exceeds target slice capacity (${
        target.byteLength - targetOffset
      })`
    )
  }

  const stdClean = toStandardAlphabet(clean, hasUrlSafeChars)

  if (HAS_NATIVE_SET_FROM_BASE64) {
    const dest = target.subarray(targetOffset, targetOffset + byteLength)
    const res = (dest as NativeBase64Uint8Array).setFromBase64!(stdClean)
    return res.written
  }

  if (HAS_NODE_BUFFER) {
    return Buffer.from(
      target.buffer,
      target.byteOffset + targetOffset,
      byteLength
    ).write(stdClean, 0, byteLength, "base64")
  }

  return decodeBase64IntoFallback(stdClean, target, targetOffset)
}

/**
 * Decodes `base64` into a newly allocated exact-length `Uint8Array`.
 */
export function decodeBase64ToUint8(base64: string): Uint8Array {
  const { clean, hasUrlSafeChars, byteLength } = normalizeAndMeasureBase64(base64)
  if (byteLength === 0) return new Uint8Array(0)
  const stdClean = toStandardAlphabet(clean, hasUrlSafeChars)

  if (HAS_NATIVE_FROM_BASE64) {
    return (Uint8Array as unknown as NativeBase64Uint8ArrayConstructor).fromBase64!(stdClean)
  }
  if (HAS_NODE_BUFFER) {
    const b = Buffer.from(stdClean, "base64")
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
  }
  const out = new Uint8Array(byteLength)
  decodeBase64IntoFallback(stdClean, out, 0)
  return out
}
