/**
 * Pure 7-class upstream error taxonomy for SUB/SWITCH.
 *
 * Maps every upstream failure (HTTP status + response body, or thrown error)
 * deterministically to routing and cooldown decisions without side effects.
 */

export const ERROR_CLASSES = Object.freeze({
  RATE_LIMIT: 'RATE_LIMIT',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  TRANSIENT_UPSTREAM: 'TRANSIENT_UPSTREAM',
  CONTEXT_LENGTH: 'CONTEXT_LENGTH',
  CONTENT_FILTER: 'CONTENT_FILTER',
  INVALID_REQUEST: 'INVALID_REQUEST',
  AUTH_CONFIG: 'AUTH_CONFIG',
});

const QUOTA_EXHAUSTED_RE = /\b(free_quota|plan_limit_reached|insufficient_balance|insufficient_quota|quota_exceeded)\b/i;
const DAILY_QUOTA_RE = /\b(per\s+day|daily\s+(?:free\s+)?(?:limit|quota|cap|allowance|allocation)|requests?\s+per\s+day|tokens?\s+per\s+day|rpd|tpd|day\s+quota|billing_hard_limit_reached|monthly\s+(?:limit|quota))\b|generaterequestsperday/i;
const MINUTE_QUOTA_RE = /\b(per\s+minute|per\s+second|requests?\s+per\s+minute|tokens?\s+per\s+minute|rpm|tpm)\b|generaterequestsperminute/i;
const RATE_LIMIT_RE = /\b(resource_exhausted|rate_limit(?:_exceeded)?|rate limit|quota|too many requests)\b/i;
const CONTEXT_LENGTH_RE = /\b(context_length_exceeded|context length|maximum context|token limit|too many tokens|prompt is too long|reduce the length|context window)\b/i;
const CONTENT_FILTER_RE = /\b(content_filter|content filter|safety|blocked by|moderation|policy violation|prohibited_content)\b/i;

function extractFinishReason(bodyText) {
  if (!bodyText || typeof bodyText !== 'string') return '';
  try {
    const parsed = JSON.parse(bodyText);
    const reason = parsed?.choices?.[0]?.finish_reason;
    return typeof reason === 'string' ? reason.toLowerCase() : '';
  } catch {
    return '';
  }
}

function extractErrorCodeOrType(bodyText) {
  if (!bodyText || typeof bodyText !== 'string') return '';
  try {
    const parsed = JSON.parse(bodyText);
    const err = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
    return [err?.code, err?.type, err?.status]
      .filter((v) => typeof v === 'string' && v.trim())
      .join(' ')
      .toLowerCase();
  } catch {
    return '';
  }
}

function detectQuotaWindow(combinedText, headers = null) {
  if (DAILY_QUOTA_RE.test(combinedText)) return 'daily';
  if (headers && typeof headers.get === 'function') {
    const resetReq = String(headers.get('x-ratelimit-reset-requests') || '').toLowerCase();
    const resetTok = String(headers.get('x-ratelimit-reset-tokens') || '').toLowerCase();
    const resetHint = `${resetReq} ${resetTok}`;
    if (/\b\d+\s*d(?:ay)?\b|\d+h/.test(resetHint)) return 'daily';
  }
  if (MINUTE_QUOTA_RE.test(combinedText)) return 'minute';
  return 'unknown';
}

/**
 * Classify an upstream LLM response or network/timeout error into one of 7 classes.
 *
 * @param {object} input
 * @param {number} [input.status=0] - HTTP status code (0 for network/abort errors).
 * @param {string} [input.bodyText=''] - Raw upstream response body text.
 * @param {Headers|null} [input.headers=null] - Optional response headers for rate-limit window hints.
 * @param {Error|null} [input.error=null] - Thrown error for network/timeout failures.
 * @param {boolean} [input.cooldownOn503=true] - Whether HTTP 503 triggers a short cooldown.
 * @param {number} [input.candidateContextWindow=0] - Context window of the failed target (if known).
 * @param {number} [input.nextMaxContextWindow=0] - Largest context window among remaining candidates (if known).
 * @returns {{
 *   errorClass: string,
 *   shouldCooldown: boolean,
 *   cooldownKind: 'none'|'rate_limit'|'credential'|'short'|'long',
 *   quotaWindow: 'daily'|'minute'|'unknown',
 *   shouldFailover: boolean,
 *   triggerAlert: boolean,
 *   reason: string,
 * }}
 */
export function classifyUpstreamError({
  status = 0,
  bodyText = '',
  headers = null,
  error = null,
  cooldownOn503 = true,
  candidateContextWindow = 0,
  nextMaxContextWindow = 0,
} = {}) {
  const numStatus = Number(status) || 0;
  const text = typeof bodyText === 'string' ? bodyText : String(bodyText ?? '');
  const lower = text.toLowerCase();
  const codeMeta = extractErrorCodeOrType(text);
  const finishReason = extractFinishReason(text);
  const combined = `${codeMeta} ${lower}`;

  // 1. Network / connection / TTFB timeout errors
  if (numStatus === 0 || error) {
    const errMsg = String(error?.message || error?.name || text || 'network_error');
    const errCode = extractErrorCode(error) || '';
    const isTimeout = error?.name === 'AbortError' || /timeout|timed out|etimedout/i.test(errMsg) || /timeout|etimedout/i.test(errCode);
    return {
      errorClass: ERROR_CLASSES.TRANSIENT_UPSTREAM,
      shouldCooldown: false,
      cooldownKind: 'none',
      quotaWindow: 'unknown',
      shouldFailover: true,
      triggerAlert: false,
      reason: isTimeout ? 'timeout' : 'network_error',
    };
  }

  // 2. QUOTA_EXHAUSTED: HTTP 402, explicit quota/balance exhaustion, or daily-quota cap signals (cools credential)
  const quotaWindow = detectQuotaWindow(combined, headers);
  const isDailyQuotaSignal = (numStatus === 429 || numStatus === 403 || numStatus === 503) && quotaWindow === 'daily';
  if (
    numStatus === 402 ||
    QUOTA_EXHAUSTED_RE.test(codeMeta) ||
    ((numStatus === 429 || numStatus === 403 || numStatus === 503 || numStatus === 400) && QUOTA_EXHAUSTED_RE.test(lower)) ||
    isDailyQuotaSignal
  ) {
    return {
      errorClass: ERROR_CLASSES.QUOTA_EXHAUSTED,
      shouldCooldown: true,
      cooldownKind: 'credential',
      quotaWindow,
      shouldFailover: true,
      triggerAlert: false,
      reason: numStatus === 402 ? '402' : (quotaWindow === 'daily' ? 'daily_quota_exhausted' : 'quota_exhausted'),
    };
  }

  // 3. RATE_LIMIT: HTTP 429 or transient rate-limit signals on 403/503/body
  if (
    numStatus === 429 ||
    codeMeta.includes('rate_limit') ||
    codeMeta.includes('resource_exhausted') ||
    ((numStatus === 403 || numStatus === 503 || numStatus === 400) && RATE_LIMIT_RE.test(lower))
  ) {
    return {
      errorClass: ERROR_CLASSES.RATE_LIMIT,
      shouldCooldown: true,
      cooldownKind: 'rate_limit',
      quotaWindow,
      shouldFailover: true,
      triggerAlert: false,
      reason: numStatus === 429 ? '429' : 'rate_limit',
    };
  }

  // 4. CONTENT_FILTER: finish_reason or explicit filter refusal (pass through, do not failover)
  if (
    finishReason === 'content_filter' ||
    codeMeta.includes('content_filter') ||
    ((numStatus === 200 || numStatus === 400 || numStatus === 422) && CONTENT_FILTER_RE.test(lower))
  ) {
    return {
      errorClass: ERROR_CLASSES.CONTENT_FILTER,
      shouldCooldown: false,
      cooldownKind: 'none',
      quotaWindow: 'unknown',
      shouldFailover: false,
      triggerAlert: false,
      reason: 'content_filter',
    };
  }

  // 5. CONTEXT_LENGTH: conditional failover only when a larger-context target is available
  if (
    (numStatus === 400 || numStatus === 413 || numStatus === 422) &&
    (codeMeta.includes('context_length') || CONTEXT_LENGTH_RE.test(lower))
  ) {
    const hasLargerTarget =
      Number(nextMaxContextWindow) > 0 &&
      Number(nextMaxContextWindow) > Number(candidateContextWindow || 0);
    return {
      errorClass: ERROR_CLASSES.CONTEXT_LENGTH,
      shouldCooldown: false,
      cooldownKind: 'none',
      quotaWindow: 'unknown',
      shouldFailover: hasLargerTarget,
      triggerAlert: false,
      reason: 'context_window',
    };
  }

  // 6. AUTH_CONFIG: bad key, forbidden, or missing model ID
  if (numStatus === 401 || numStatus === 403 || numStatus === 404) {
    return {
      errorClass: ERROR_CLASSES.AUTH_CONFIG,
      shouldCooldown: true,
      cooldownKind: 'long',
      quotaWindow: 'unknown',
      shouldFailover: true,
      triggerAlert: true,
      reason: String(numStatus),
    };
  }

  // 7. TRANSIENT_UPSTREAM: 5xx server errors
  if (numStatus >= 500 && numStatus <= 599) {
    const shouldCooldown = numStatus === 503 && Boolean(cooldownOn503);
    return {
      errorClass: ERROR_CLASSES.TRANSIENT_UPSTREAM,
      shouldCooldown,
      cooldownKind: shouldCooldown ? 'short' : 'none',
      quotaWindow: 'unknown',
      shouldFailover: true,
      triggerAlert: false,
      reason: String(numStatus),
    };
  }

  // 8. Fallback: INVALID_REQUEST for remaining 4xx errors (fail fast)
  return {
    errorClass: ERROR_CLASSES.INVALID_REQUEST,
    shouldCooldown: false,
    cooldownKind: 'none',
    quotaWindow: 'unknown',
    shouldFailover: false,
    triggerAlert: false,
    reason: numStatus >= 400 ? String(numStatus) : 'invalid_request',
  };
}

/**
 * Extract the underlying transport/runtime error code from a thrown Error,
 * walking nested `.cause` chains and `AggregateError.errors[]` with a bounded
 * depth and visited set to prevent infinite loops on circular references.
 *
 * @param {unknown} err
 * @param {{ maxDepth?: number }} [opts]
 * @returns {string | null}
 */
export function extractErrorCode(err, { maxDepth = 5 } = {}) {
  const visited = new Set();
  const limit = Number.isFinite(Number(maxDepth)) && Number(maxDepth) > 0 ? Math.floor(Number(maxDepth)) : 5;

  function walk(node, depth) {
    if (!node || typeof node !== 'object' || depth > limit || visited.has(node)) return null;
    visited.add(node);

    if (typeof node.code === 'string' && node.code.trim()) {
      return node.code.trim();
    }

    if (Array.isArray(node.errors)) {
      for (const inner of node.errors) {
        const found = walk(inner, depth + 1);
        if (found) return found;
      }
    }

    if (node.cause) {
      const found = walk(node.cause, depth + 1);
      if (found) return found;
    }

    return null;
  }

  return walk(err, 0);
}

/**
 * Format an Error message with its extracted cause code appended as `[CODE]`
 * only when a code is present and not already included in the message.
 * Never exposes stack traces, credentials, or raw socket objects.
 *
 * @param {unknown} err
 * @returns {string}
 */
export function formatErrorDetail(err) {
  const msg = String(err?.message ?? err ?? 'Unknown error').trim() || 'Unknown error';
  const code = extractErrorCode(err);
  if (!code) return msg;
  if (msg.includes(code)) return msg;
  return `${msg} [${code}]`;
}

/**
 * Safely extract a provider's short error code from an HTTP error response body
 * (e.g. Cloudflare `errors[0].code` like `3036`/`3040`, OpenAI/Groq `error.code`,
 * or Gemini `error.status`).
 *
 * Never returns message text, account IDs, or arbitrary free-form strings.
 *
 * @param {unknown} bodyText
 * @returns {string | null}
 */
export function extractUpstreamErrorCode(bodyText) {
  if (!bodyText || typeof bodyText !== 'string') return null;
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const sanitize = (val) => {
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    if (typeof val === 'string') {
      const s = val.trim();
      if (s && s.length <= 64 && /^[A-Za-z0-9._:-]+$/.test(s)) return s;
    }
    return null;
  };
  const cfCode = Array.isArray(parsed?.errors) ? sanitize(parsed.errors[0]?.code) : null;
  if (cfCode) return cfCode;
  const err = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
  if (!err || typeof err !== 'object') return null;
  const code = sanitize(err.code);
  if (code && !/^[1-5]\d\d$/.test(code)) return code;
  const status = sanitize(err.status);
  if (status) return status;
  const type = sanitize(err.type);
  if (type) return type;
  return code;
}
