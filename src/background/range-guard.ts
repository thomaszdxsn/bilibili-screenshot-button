import { isAllowedCdnHttpsUrl, isBilibiliOrigin } from "../core/clipper/bridge-protocol"

export const MAX_SINGLE_RANGE_BYTES = 4 * 1024 * 1024 // 4 MiB per single Range request
export const MAX_JOB_TOTAL_BYTES = 180 * 1024 * 1024 // 180 MiB total budget per clip job
export const MAX_MANUAL_REDIRECTS = 3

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
  error?: string
}

/**
 * Enforces strict HTTP 206 Partial Content + matching Content-Range so a CDN ignoring Range
 * headers (returning 200 OK full file) can never exhaust browser memory or pull unrequested bytes.
 */
export function validatePartialContentResponse(
  status: number,
  contentRangeHeader: string | null,
  requestedStart: number,
  requestedEnd: number
): ContentRangeCheck {
  if (status !== 206) {
    return {
      valid: false,
      expectedLength: 0,
      error: `CDN 未按 Range 返回 206 Partial Content (实际 HTTP ${status})`
    }
  }
  if (!contentRangeHeader) {
    return {
      valid: false,
      expectedLength: 0,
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
      error: "Content-Range 字节区间非法"
    }
  }

  if (respStart !== requestedStart) {
    return {
      valid: false,
      expectedLength: 0,
      error: `Content-Range 起点不匹配 (期望 ${requestedStart}，实际 ${respStart})`
    }
  }

  // Response end must not exceed requestedEnd; may only be shorter if clamped at exact EOF
  if (respEnd > requestedEnd) {
    return {
      valid: false,
      expectedLength: 0,
      error: `Content-Range 终点超出请求范围 (期望 <= ${requestedEnd}，实际 ${respEnd})`
    }
  }
  if (respEnd < requestedEnd && (total === null || respEnd + 1 !== total)) {
    return {
      valid: false,
      expectedLength: 0,
      error: `Content-Range 返回长度不完整 (${respStart}-${respEnd}/${match[3]})`
    }
  }

  const expectedLength = respEnd - respStart + 1
  return { valid: true, expectedLength }
}

export function isAuthorizedContentSender(sender?: {
  id?: string
  url?: string
  origin?: string
}, expectedExtensionId?: string): boolean {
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

export function resolveAllowedRedirectUrl(
  currentUrl: string,
  locationHeader: string | null
): string | null {
  if (!locationHeader) return null
  try {
    const resolved = new URL(locationHeader, currentUrl).href
    return isAllowedCdnHttpsUrl(resolved) ? resolved : null
  } catch {
    return null
  }
}

/**
 * Streams a fetch Response body incrementally and aborts immediately if received bytes
 * exceed `maxBytes`, preventing OOM from misbehaving or spoofed Content-Length/streaming servers.
 */
export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  abortController: AbortController
): Promise<Uint8Array> {
  if (!response.body) {
    const ab = await response.arrayBuffer()
    if (ab.byteLength > maxBytes) {
      throw new Error("响应体超出允许的字节上限")
    }
    return new Uint8Array(ab)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      received += value.byteLength
      if (received > maxBytes) {
        abortController.abort()
        await reader.cancel().catch(() => {})
        throw new Error(`响应流超出安全字节上限 (${maxBytes} bytes)`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(received)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

export async function fetchValidatedCdnRange(
  initialUrl: string,
  start: number,
  end: number,
  abortController: AbortController,
  fetchImpl: typeof fetch = fetch
): Promise<Uint8Array> {
  if (!isAllowedCdnHttpsUrl(initialUrl)) {
    throw new Error("目标地址不在允许的 B 站视频 CDN 域名白名单内")
  }
  const rangeCheck = validateRangeRequestParams(start, end)
  if (!rangeCheck.valid) {
    throw new Error(rangeCheck.error || "无效的 Range 请求")
  }

  let currentUrl = initialUrl
  for (let hop = 0; hop <= MAX_MANUAL_REDIRECTS; hop++) {
    const response = await fetchImpl(currentUrl, {
      method: "GET",
      headers: {
        Range: `bytes=${start}-${end}`
      },
      credentials: "omit",
      redirect: "manual",
      signal: abortController.signal
    })

    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      if (hop === MAX_MANUAL_REDIRECTS) {
        throw new Error("CDN 重定向次数过多")
      }
      const nextUrl = resolveAllowedRedirectUrl(
        currentUrl,
        response.headers.get("location")
      )
      if (!nextUrl) {
        throw new Error("已拦截指向非白名单域名的 CDN 重定向")
      }
      currentUrl = nextUrl
      continue
    }

    const crCheck = validatePartialContentResponse(
      response.status,
      response.headers.get("content-range"),
      start,
      end
    )
    if (!crCheck.valid) {
      abortController.abort()
      throw new Error(crCheck.error || "CDN Range 响应校验失败")
    }

    const body = await readBoundedResponseBody(
      response,
      crCheck.expectedLength,
      abortController
    )
    if (body.byteLength !== crCheck.expectedLength) {
      throw new Error(
        `分片实际长度 (${body.byteLength}) 与 Content-Range 声明 (${crCheck.expectedLength}) 不一致`
      )
    }
    return body
  }

  throw new Error("CDN 分片拉取失败")
}
