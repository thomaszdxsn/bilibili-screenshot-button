import { isAllowedCdnHttpsUrl, isBilibiliOrigin } from "../core/clipper/bridge-protocol"

export const MAX_SINGLE_RANGE_BYTES = 4 * 1024 * 1024 // 4 MiB per single Range request
export const MAX_JOB_TOTAL_BYTES = 240 * 1024 * 1024 // 240 MiB total budget per clip job
export const MAX_PROBE_END_BYTE = 65535
export const DEFAULT_CDN_NODE_TIMEOUT_MS = 12_000

export type CdnGuardErrorCode =
  | "INVALID_URL"
  | "INVALID_RANGE"
  | "OPAQUE_REDIRECT"
  | "INVALID_STATUS"
  | "HTTP_FORBIDDEN"
  | "HTTP_RATE_LIMITED"
  | "HTTP_SERVER_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "INVALID_CONTENT_RANGE"
  | "BYTE_LIMIT_EXCEEDED"
  | "LENGTH_MISMATCH"

export class CdnGuardError extends Error {
  public readonly code: CdnGuardErrorCode
  constructor(code: CdnGuardErrorCode, message: string) {
    super(message)
    this.name = "CdnGuardError"
    this.code = code
  }
}

export interface RangeValidationResult {
  valid: boolean
  requestedLength: number
  error?: string
}

export function validateRangeRequestParams(
  start: unknown,
  end: unknown,
  maxBytes = MAX_SINGLE_RANGE_BYTES
): RangeValidationResult {
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end)
  ) {
    return { valid: false, requestedLength: 0, error: "Range 参数必须为安全整数" }
  }
  if (start < 0 || end < start) {
    return { valid: false, requestedLength: 0, error: "无效的 Byte-Range 起止区间" }
  }
  const requestedLength = end - start + 1
  if (!Number.isSafeInteger(requestedLength) || requestedLength > maxBytes) {
    return {
      valid: false,
      requestedLength,
      error: `单次 Range 请求超出安全字节上限 (${Math.round(maxBytes / 1048576)} MB)`
    }
  }
  return { valid: true, requestedLength }
}

export interface ContentRangeCheck {
  valid: boolean
  expectedLength: number
  code?: CdnGuardErrorCode
  error?: string
}

/**
 * Enforces strict HTTP 206 Partial Content + Content-Range validation.
 * - Rejects 200 OK and any non-206 response
 * - Validates numeric total length is a safe integer strictly greater than `respEnd`
 * - Requires exact `respStart === requestedStart && respEnd === requestedEnd` for all
 *   media/index ranges; allows EOF shortening ONLY when `allowEofShortening === true`
 *   (initial header probe when indexRange is absent) AND `respEnd + 1 === total`.
 */
export function validatePartialContentResponse(
  status: number,
  contentRangeHeader: string | null,
  requestedStart: number,
  requestedEnd: number,
  options: { allowEofShortening?: boolean } = {}
): ContentRangeCheck {
  if (status !== 206) {
    const code: CdnGuardErrorCode =
      status === 403
        ? "HTTP_FORBIDDEN"
        : status === 429
          ? "HTTP_RATE_LIMITED"
          : status >= 500
            ? "HTTP_SERVER_ERROR"
            : "INVALID_STATUS"
    return {
      valid: false,
      expectedLength: 0,
      code,
      error: `CDN 未按 Range 返回 206 Partial Content (实际 HTTP ${status})`
    }
  }
  if (!contentRangeHeader) {
    return {
      valid: false,
      expectedLength: 0,
      code: "INVALID_CONTENT_RANGE",
      error: "CDN 206 响应缺少 Content-Range 头"
    }
  }

  const match = contentRangeHeader
    .trim()
    .match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
  if (!match) {
    return {
      valid: false,
      expectedLength: 0,
      code: "INVALID_CONTENT_RANGE",
      error: "CDN 返回的 Content-Range 头格式无效"
    }
  }

  const respStart = Number(match[1])
  const respEnd = Number(match[2])
  const total = match[3] === "*" ? null : Number(match[3])

  if (
    !Number.isSafeInteger(respStart) ||
    !Number.isSafeInteger(respEnd) ||
    respEnd < respStart
  ) {
    return {
      valid: false,
      expectedLength: 0,
      code: "INVALID_CONTENT_RANGE",
      error: "Content-Range 字节区间非法"
    }
  }

  if (total !== null) {
    if (!Number.isSafeInteger(total) || total <= respEnd) {
      return {
        valid: false,
        expectedLength: 0,
        code: "INVALID_CONTENT_RANGE",
        error: `Content-Range 总长非法 (${match[3]})`
      }
    }
  }

  if (respStart !== requestedStart) {
    return {
      valid: false,
      expectedLength: 0,
      code: "INVALID_CONTENT_RANGE",
      error: `Content-Range 起点不匹配 (期望 ${requestedStart}，实际 ${respStart})`
    }
  }

  if (respEnd > requestedEnd) {
    return {
      valid: false,
      expectedLength: 0,
      code: "INVALID_CONTENT_RANGE",
      error: `Content-Range 终点超出请求范围 (期望 <= ${requestedEnd}，实际 ${respEnd})`
    }
  }

  if (respEnd < requestedEnd) {
    const eofOk =
      Boolean(options.allowEofShortening) && total !== null && respEnd + 1 === total
    if (!eofOk) {
      return {
        valid: false,
        expectedLength: 0,
        code: "INVALID_CONTENT_RANGE",
        error: `Content-Range 返回区间不完整 (${respStart}-${respEnd}/${match[3]})`
      }
    }
  }

  const expectedLength = respEnd - respStart + 1
  return { valid: true, expectedLength }
}

export function isAuthorizedContentSender(
  sender?: {
    id?: string
    url?: string
    origin?: string
  },
  expectedExtensionId?: string
): boolean {
  if (!sender) return false
  if (expectedExtensionId && sender.id !== expectedExtensionId) return false
  const rawUrl = sender.url || sender.origin || ""
  if (!rawUrl) return false
  try {
    const parsed = new URL(rawUrl)
    return isBilibiliOrigin(parsed.origin)
  } catch {
    return false
  }
}

/**
 * Streams a fetch Response body incrementally and aborts `transportCtrl` immediately if
 * received bytes exceed `maxBytes`. Note: `transportCtrl` is strictly internal and separate
 * from the caller's user-cancel signal so callers never mistake a guard abort for user cancel.
 */
export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  transportCtrl: AbortController
): Promise<Uint8Array> {
  if (!response.body) {
    const ab = await response.arrayBuffer()
    if (ab.byteLength > maxBytes) {
      transportCtrl.abort()
      throw new CdnGuardError(
        "BYTE_LIMIT_EXCEEDED",
        `响应体超出允许的字节上限 (${maxBytes} bytes)`
      )
    }
    return new Uint8Array(ab)
  }

  const reader = response.body.getReader()
  const out = new Uint8Array(Math.max(0, maxBytes))
  let received = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const nextReceived = received + value.byteLength
      if (nextReceived > maxBytes) {
        transportCtrl.abort()
        await reader.cancel().catch(() => {})
        throw new CdnGuardError(
          "BYTE_LIMIT_EXCEEDED",
          `响应流超出安全字节上限 (${maxBytes} bytes)`
        )
      }
      out.set(value, received)
      received = nextReceived
    }
  } finally {
    reader.releaseLock()
  }

  return received === out.byteLength ? out : out.subarray(0, received)
}

export interface FetchCdnRangeOptions {
  allowEofShortening?: boolean
  fetchImpl?: typeof fetch
  nodeTimeoutMs?: number
}

export function isRetryableCdnGuardCode(code?: string): boolean {
  return (
    code === "TIMEOUT" ||
    code === "NETWORK_ERROR" ||
    code === "OPAQUE_REDIRECT" ||
    code === "HTTP_FORBIDDEN" ||
    code === "HTTP_RATE_LIMITED" ||
    code === "HTTP_SERVER_ERROR" ||
    code === "INVALID_STATUS" ||
    code === "LENGTH_MISMATCH"
  )
}

/**
 * Fetches a single validated Byte-Range slice from an allowlisted CDN URL.
 * - Uses `redirect: "manual"` and explicitly rejects Chrome `opaqueredirect` / 3xx redirects
 *   so we never follow redirects to unvalidated hosts.
 * - Enforces a bounded per-node timeout (`nodeTimeoutMs`, default 12s) so a stalled PCDN edge
 *   fails fast and lets the caller switch to a healthy mirror URL instead of hanging 30s.
 * - Separates `userSignal` from internal `transportCtrl` so guard rejections throw `CdnGuardError`
 *   with `userSignal.aborted === false` and are never silently swallowed as user cancellations.
 */
export async function fetchValidatedCdnRange(
  url: string,
  start: number,
  end: number,
  userSignal: AbortSignal,
  options: FetchCdnRangeOptions = {}
): Promise<Uint8Array> {
  if (!isAllowedCdnHttpsUrl(url)) {
    throw new CdnGuardError("INVALID_URL", "目标地址不在允许的 B 站视频 CDN 域名白名单内")
  }

  const rangeCheck = validateRangeRequestParams(start, end)
  if (!rangeCheck.valid) {
    throw new CdnGuardError("INVALID_RANGE", rangeCheck.error || "无效的 Range 请求")
  }

  const allowEofShortening =
    Boolean(options.allowEofShortening) && start === 0 && end <= MAX_PROBE_END_BYTE

  const fetchImpl = options.fetchImpl ?? fetch
  const nodeTimeoutMs =
    typeof options.nodeTimeoutMs === "number" && options.nodeTimeoutMs > 0
      ? options.nodeTimeoutMs
      : DEFAULT_CDN_NODE_TIMEOUT_MS
  const transportCtrl = new AbortController()
  let timedOut = false
  const onUserAbort = () => transportCtrl.abort()

  if (userSignal.aborted) {
    throw new DOMException("已取消片段截取", "AbortError")
  }
  userSignal.addEventListener("abort", onUserAbort, { once: true })
  const timeoutTimer = setTimeout(() => {
    timedOut = true
    transportCtrl.abort()
  }, nodeTimeoutMs)

  try {
    let response: Response
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: {
          Range: `bytes=${start}-${end}`
        },
        cache: "no-store",
        credentials: "omit",
        redirect: "manual",
        signal: transportCtrl.signal
      })
    } catch (err) {
      if (userSignal.aborted) {
        throw new DOMException("已取消片段截取", "AbortError")
      }
      if (timedOut) {
        throw new CdnGuardError("TIMEOUT", "视频节点响应超时，请重试或改用边播边录")
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new CdnGuardError("NETWORK_ERROR", `拉取视频分片网络异常: ${msg}`)
    }

    // In Chrome MV3, fetch(..., { redirect: "manual" }) yields type === "opaqueredirect" (status 0)
    // on real HTTP redirects without exposing Location; fail closed and allow backup mirror failover.
    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      transportCtrl.abort()
      throw new CdnGuardError(
        "OPAQUE_REDIRECT",
        "CDN 返回了重定向响应（为保障安全扩展不自动跟随），请切换本地录制模式"
      )
    }

    const crCheck = validatePartialContentResponse(
      response.status,
      response.headers.get("content-range"),
      start,
      end,
      { allowEofShortening }
    )
    if (!crCheck.valid) {
      transportCtrl.abort()
      throw new CdnGuardError(
        crCheck.code ?? "INVALID_CONTENT_RANGE",
        crCheck.error || "CDN Range 响应校验失败"
      )
    }

    let body: Uint8Array
    try {
      body = await readBoundedResponseBody(
        response,
        crCheck.expectedLength,
        transportCtrl
      )
    } catch (err) {
      if (err instanceof CdnGuardError) throw err
      if (userSignal.aborted) {
        throw new DOMException("已取消片段截取", "AbortError")
      }
      if (timedOut) {
        throw new CdnGuardError("TIMEOUT", "视频节点传输超时，请重试或改用边播边录")
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new CdnGuardError("NETWORK_ERROR", `读取视频分片流异常: ${msg}`)
    }

    if (body.byteLength !== crCheck.expectedLength) {
      throw new CdnGuardError(
        "LENGTH_MISMATCH",
        `分片实际长度 (${body.byteLength}) 与 Content-Range 声明 (${crCheck.expectedLength}) 不一致`
      )
    }
    return body
  } finally {
    clearTimeout(timeoutTimer)
    userSignal.removeEventListener("abort", onUserAbort)
  }
}
