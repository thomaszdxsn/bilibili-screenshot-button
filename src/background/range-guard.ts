import { isBilibiliOrigin } from "../core/clipper/bridge-protocol"

export {
  CdnGuardError,
  DEFAULT_CDN_NODE_TIMEOUT_MS,
  extractSafeCdnHost,
  fetchValidatedCdnRange,
  isRetryableCdnGuardCode,
  MAX_JOB_TOTAL_BYTES,
  MAX_PROBE_END_BYTE,
  MAX_SINGLE_RANGE_BYTES,
  readBoundedResponseBody,
  validatePartialContentResponse,
  validateRangeRequestParams,
  type CdnGuardErrorCode,
  type ContentRangeCheck,
  type FetchCdnRangeOptions,
  type RangeValidationResult
} from "../core/clipper/cdn-range-fetcher"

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
