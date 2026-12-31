import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { fromAnotherSite, loginCookie, neededRole, readCookie, roleAtLeast } from './accounts.mjs';
import { LOGIN_PAGE, SETUP_PAGE } from './login_page.mjs';
import {
  sendSmtpEmail,
  renderCriticalEmail,
  renderDailyDigestEmail,
  renderTestEmail,
} from './alerts.mjs';
import {
  BUILTIN_PROVIDERS,
  normalizeConfig,
  normalizeLane,
  normalizeProvider,
  normalizeSlug,
  normalizeOllamaBaseUrl,
  normalizeTestPreset,
  deriveCredentialId,
  safeCredentialId,
  sanitizeAffinityKey,
} from './config.mjs';
export { deriveCredentialId, safeCredentialId, sanitizeAffinityKey };
import { LANE_TEMPLATES } from './templates.mjs';
import { classifyUpstreamError, ERROR_CLASSES, extractErrorCode, extractUpstreamErrorCode, formatErrorDetail } from './errors.mjs';
import { resolveRoute, inspectRequestCapabilities, MATCHED_BY } from './router.mjs';
import { validateConfig } from './validate.mjs';
import { createIdempotencyLedger, deriveAuthIdentity } from './idempotency.mjs';
import { scanCallerRequest, stripForbiddenCallerKeys, createAuditLog, verifyAuditLogFile } from './security.mjs';
import { createAdmissionController } from './admission.mjs';
import { createToolCallAccumulator } from './tool_calls.mjs';
import { createToolLedger, deriveLineage, deriveLineageWithMeta, dedupeToolResults } from './tool_ledger.mjs';
import { createSessionAffinityStore, orderCandidatesForAffinity, computeCacheEconomics } from './affinity.mjs';
import { validateJsonAgainstSchema } from './schema.mjs';
import { V3_STYLES, V3_TOP_BAR, V3_MARKUP, V3_SCRIPT, toCsv } from './ui_v3.mjs';
import { createOtlpExporter } from './otlp.mjs';
import { formatPrometheusMetrics, PROMETHEUS_CONTENT_TYPE, DEFAULT_RING_BUFFER_MAX } from './metrics.mjs';
import { createCapacityTracker, orderTargetsByHeadroom, nextUtcResetIso } from './capacity.mjs';
import { auditChainDiversity } from './diversity.mjs';
import { createStatusMonitor } from './status_monitor.mjs';
import { evaluateCascadeResponse } from './cascade.mjs';
import { evaluatePolicy } from './policy.mjs';
import { computeHistogram, computeCacheEconomics as computeRollingCacheEconomics, buildExploreTable, DEFAULT_LATENCY_BUCKETS_MS } from './explore.mjs';
import { searchDocs } from './docs_search.mjs';
import {
  buildAskMessages,
  buildSuggestConfigMessages,
  shapeAskResponse,
  applyScopedConfigPatch,
  buildCheckMessages,
  readVerdict,
  precheckSuggestRequest,
  renderJsonDiff,
} from './assistant.mjs';
import {
  getRecentErrors,
  getErrorSummary,
  formatCompactErrorRow,
  getCooldowns,
  getConfigSummary,
  getAdmissionStats,
  searchDocsTool,
  classifyOperatorQuery,
  CHANGE_REQUEST_RE,
} from './assistant_state.mjs';
import { buildLiveAnswer } from './assistant_live.mjs';
import { closestFaq, faqText, matchFaq, rankFaq, relatedFaq } from './faq_match.mjs';
import { diagnoseWithRules } from './explain_rules.mjs';
import {
  anthropicRequestToOpenAI,
  openAIResponseToAnthropic,
  createOpenAIToAnthropicStreamTranslator,
  validateToolArgsAgainstSchema,
  isAnthropicProvider,
  hasCacheControl,
  formatAnthropicSse,
} from './anthropic.mjs';
import {
  isOpenAIProvider,
  hasResponsesInput,
  responsesRequestToChat,
  chatResponseToResponses,
  createChatToResponsesStreamTranslator,
} from './responses_ir.mjs';

const APP_VERSION = '4.3.0';

const ALLOWED_OPENAI_CHAT_FIELDS = new Set([
  'model',
  'messages',
  'temperature',
  'top_p',
  'n',
  'stream',
  'stream_options',
  'stop',
  'max_tokens',
  'max_completion_tokens',
  'presence_penalty',
  'frequency_penalty',
  'logit_bias',
  'user',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'response_format',
  'reasoning_effort',
  'prompt_cache_key',
]);

const BUILTIN_TEST_PRESETS = {
  __simple: {
    id: '__simple',
    label: 'Simple Chat',
    payload: {
      messages: [{ role: 'user', content: 'Reply with OK and your model name.' }],
    },
  },
  __json: {
    id: '__json',
    label: 'JSON Mode',
    payload: {
      messages: [
        { role: 'system', content: 'Return ONLY a valid JSON object with keys "status" (string) and "ok" (boolean).' },
        { role: 'user', content: 'Confirm JSON output works.' },
      ],
      response_format: { type: 'json_object' },
    },
  },
  __tools: {
    id: '__tools',
    label: 'Tool Calling',
    payload: {
      messages: [
        { role: 'system', content: 'Call getStatus with target="switch" when asked to check status.' },
        { role: 'user', content: 'Check the status of switch.' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'getStatus',
            description: 'Return current system status for a target name.',
            parameters: {
              type: 'object',
              properties: { target: { type: 'string' } },
              required: ['target'],
            },
          },
        },
      ],
      tool_choice: 'auto',
    },
  },
};

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function maskSecret(val) {
  const s = String(val || '');
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function formatDurationSeconds(totalSecs) {
  const s = Math.max(0, Math.round(totalSecs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function truncateText(str, maxLen = 1800) {
  if (typeof str !== 'string') return '';
  return str.length > maxLen ? `${str.slice(0, maxLen)}\n… [truncated]` : str;
}

function buildRequestPreview(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const parts = [];
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    let contentStr = '';
    if (typeof m.content === 'string') contentStr = m.content;
    else if (Array.isArray(m.content)) {
      contentStr = m.content.map((part) => {
        if (!part || typeof part !== 'object') return String(part ?? '');
        if (part.type === 'text') return String(part.text || '');
        if (part.type === 'image_url') {
          const rawUrl = String(part.image_url?.url || part.image_url || '');
          const dataMatch = rawUrl.match(/^data:([^;,]+);base64,([\s\S]*)$/);
          if (dataMatch) {
            const kb = Math.max(1, Math.round((dataMatch[2].length * 3) / 4 / 1024));
            return `[image_url: ${dataMatch[1]} (~${kb} KB)]`;
          }
          return `[image_url: ${rawUrl.slice(0, 80)}]`;
        }
        return JSON.stringify(part);
      }).join('\n');
    } else if (m.content != null) contentStr = JSON.stringify(m.content);
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      contentStr += `${contentStr ? '\n' : ''}[tool_calls: ${m.tool_calls.map((tc) => tc?.function?.name || tc?.id || 'call').join(', ')}]`;
    }
    parts.push(`[${m.role || 'msg'}] ${contentStr}`);
  }
  if (Array.isArray(payload.tools) && payload.tools.length) {
    parts.push(`[tools] ${payload.tools.map((t) => t?.function?.name || t?.name || 'tool').join(', ')}`);
  }
  return truncateText(parts.join('\n\n'), 1800);
}

function buildResponsePreview(rawText) {
  if (typeof rawText !== 'string' || !rawText) return '';
  try {
    const parsed = JSON.parse(rawText);
    const msg = parsed?.choices?.[0]?.message;
    if (msg) {
      const out = [];
      if (typeof msg.content === 'string' && msg.content) out.push(msg.content);
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        out.push(`[tool_calls] ${JSON.stringify(msg.tool_calls, null, 2)}`);
      }
      if (out.length) return truncateText(out.join('\n\n'), 1800);
    }
  } catch {}
  return truncateText(rawText, 1800);
}

function extractTokens(obj) {
  if (!obj || !obj.usage) return 0;
  if (Number.isFinite(obj.usage.total_tokens)) return obj.usage.total_tokens;
  return (Number(obj.usage.prompt_tokens) || 0) + (Number(obj.usage.completion_tokens) || 0);
}

function stripThoughtTags(text) {
  if (typeof text !== 'string' || !text.includes('<thought>')) return text;
  return text.replace(/<thought>[\s\S]*?<\/thought>\s*/g, '');
}

function cleanSpokenText(text) {
  if (typeof text !== 'string') return text;
  let out = stripThoughtTags(text).trim();
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1');
  out = out.replace(/^\*[^*\n]{1,40}\*\s*/g, '');
  if ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith('“') && out.endsWith('”'))) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function sanitizeJsonResponse(rawText, { doStripThought = true, doSpokenCleanup = false } = {}) {
  if (typeof rawText !== 'string') return rawText;
  if ((!doStripThought || !rawText.includes('<thought>')) && !doSpokenCleanup) return rawText;
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || !Array.isArray(parsed.choices)) return rawText;
    let changed = false;
    for (const choice of parsed.choices) {
      const msg = choice?.message;
      if (!msg || typeof msg.content !== 'string') continue;
      const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      let next = msg.content;
      if (doStripThought && next.includes('<thought>')) next = stripThoughtTags(next);
      if (doSpokenCleanup && !hasToolCalls) next = cleanSpokenText(next);
      if (next !== msg.content) {
        msg.content = next;
        changed = true;
      }
    }
    return changed ? JSON.stringify(parsed) : rawText;
  } catch {
    return rawText;
  }
}

export const MAX_COOLDOWN_TTL_MS = 3_600_000;
export const MAX_QUOTA_COOLDOWN_TTL_MS = 86_400_000;
export const PROBE_LEASE_MS = 30_000;
export const MAX_REASONING_BUFFER_BYTES = 16_384;

/**
 * Derive a lightweight, non-sensitive caller attribution label for shared-lane logs.
 * Prefers `x-switch-client` header; falls back to the first safe token of `User-Agent`.
 * Never reads request bodies or raw IP addresses.
 */
export function extractClientLabel(req) {
  const headers = req?.headers || {};
  const explicit = String(headers['x-switch-client'] || '').trim();
  const raw = explicit || String(headers['user-agent'] || '').trim().split(/[\s/(;]/)[0] || '';
  if (!raw) return '';
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._ -]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  if (!cleaned || /^(mozilla|curl|python|node|undici)$/i.test(cleaned) && !explicit) {
    return explicit ? cleaned : '';
  }
  return cleaned;
}

/**
 * Buffer an SSE stream until first disqualifying content (non-empty answer content
 * or tool_calls delta), or until reasoning buffer cap is hit.
 * Allows clean failover on keepalive-only, reasoning-only, zero-content terminal,
 * or pre-commit error streams.
 */
const ANTHROPIC_SSE_EVENTS = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
  'ping',
  'error',
]);

export async function probeSseBeforeCommit(upstreamRes, { doStripThought = true, maxReasoningBytes = MAX_REASONING_BUFFER_BYTES, dialect = 'openai-chat' } = {}) {
  const normalizedDialect = dialect === 'anthropic' || dialect === 'anthropic-messages'
    ? 'anthropic-messages'
    : (dialect === 'openai-responses' ? 'openai-responses' : 'openai-chat');
  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let inThought = false;
  let reasoningBytes = 0;
  let sawContentOrTool = false;
  let sawTerminal = false;
  let currentEvent = '';
  let detectedAnthropic = normalizedDialect === 'anthropic-messages';
  const isResponsesDialect = normalizedDialect === 'openai-responses';
  const pendingLines = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() || '';
      for (let li = 0; li < lines.length; li += 1) {
        const line = lines[li];
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
          if (ANTHROPIC_SSE_EVENTS.has(currentEvent)) detectedAnthropic = true;
          pendingLines.push(`${line}\n`);
          continue;
        }
        if (line.trim() === '') {
          currentEvent = '';
          pendingLines.push(`${line}\n`);
          continue;
        }
        if (line.startsWith('data: ') && line !== 'data: [DONE]') {
          let chunkObj = null;
          try {
            chunkObj = JSON.parse(line.slice(6));
          } catch {
            pendingLines.push(`${line}\n`);
            continue;
          }
          const evType = currentEvent || String(chunkObj?.type || '');
          if (ANTHROPIC_SSE_EVENTS.has(evType)) detectedAnthropic = true;

          if (evType === 'error' || chunkObj?.error) {
            return {
              committed: false,
              reason: 'stream_error_pre_chunk',
              errorMessage: chunkObj?.error?.message || JSON.stringify(chunkObj?.error || chunkObj),
              reasoningDropped: reasoningBytes > 0,
              reader,
            };
          }

          if (isResponsesDialect) {
            pendingLines.push(`${line}\n`);
            if (evType === 'response.reasoning_summary_text.delta') {
              const rt = String(chunkObj?.delta || '');
              if (rt.length > 0) {
                reasoningBytes += Buffer.byteLength(rt, 'utf8');
                if (reasoningBytes >= maxReasoningBytes) {
                  const rem = lines.slice(li + 1);
                  const tailBuffer = rem.length > 0 ? `${rem.join('\n')}\n${sseBuffer}` : sseBuffer;
                  return {
                    committed: true,
                    reader,
                    decoder,
                    pendingLines,
                    sseBuffer: tailBuffer,
                    inThought,
                    initialChunkObj: chunkObj,
                    dialect: 'openai-responses',
                  };
                }
              }
              continue;
            }
            if (evType === 'response.output_text.delta'
              || (evType === 'response.output_item.added' && chunkObj?.item?.type === 'function_call')) {
              sawContentOrTool = true;
              const rem = lines.slice(li + 1);
              const tailBuffer = rem.length > 0 ? `${rem.join('\n')}\n${sseBuffer}` : sseBuffer;
              return {
                committed: true,
                reader,
                decoder,
                pendingLines,
                sseBuffer: tailBuffer,
                inThought,
                initialChunkObj: chunkObj,
                dialect: 'openai-responses',
              };
            }
            if (evType === 'response.completed' || evType === 'response.failed') {
              sawTerminal = true;
            }
            continue;
          }

          if (detectedAnthropic) {
            pendingLines.push(`${line}\n`);
            if (evType === 'content_block_start' && chunkObj?.content_block?.type === 'tool_use') {
              sawContentOrTool = true;
              const rem = lines.slice(li + 1);
              const tailBuffer = rem.length > 0 ? `${rem.join('\n')}\n${sseBuffer}` : sseBuffer;
              return {
                committed: true,
                reader,
                decoder,
                pendingLines,
                sseBuffer: tailBuffer,
                inThought,
                initialChunkObj: chunkObj,
                dialect: 'anthropic-messages',
              };
            }
            if (evType === 'ping' || evType === 'message_start' || evType === 'content_block_start' || evType === 'content_block_stop' || evType === 'message_delta') {
              continue;
            }
            if (evType === 'content_block_delta') {
              const dt = chunkObj?.delta?.type;
              if (dt === 'thinking_delta' || dt === 'signature_delta') {
                const rt = String(chunkObj?.delta?.thinking || chunkObj?.delta?.signature || '');
                if (rt.length > 0) {
                  reasoningBytes += Buffer.byteLength(rt, 'utf8');
                  if (reasoningBytes >= maxReasoningBytes) {
                    const rem = lines.slice(li + 1);
                    const tailBuffer = rem.length > 0 ? `${rem.join('\n')}\n${sseBuffer}` : sseBuffer;
                    return {
                      committed: true,
                      reader,
                      decoder,
                      pendingLines,
                      sseBuffer: tailBuffer,
                      inThought,
                      initialChunkObj: chunkObj,
                      dialect: 'anthropic-messages',
                    };
                  }
                }
                continue;
              }
              if (dt === 'text_delta' || dt === 'input_json_delta') {
                sawContentOrTool = true;
                const rem = lines.slice(li + 1);
                const tailBuffer = rem.length > 0 ? `${rem.join('\n')}\n${sseBuffer}` : sseBuffer;
                return {
                  committed: true,
                  reader,
                  decoder,
                  pendingLines,
                  sseBuffer: tailBuffer,
                  inThought,
                  initialChunkObj: chunkObj,
                  dialect: 'anthropic-messages',
                };
              }
              continue;
            }
            if (evType === 'message_stop') {
              sawTerminal = true;
            }
            continue;
          }

          const choice = chunkObj?.choices?.[0];
          const delta = choice?.delta;
          const finishReason = choice?.finish_reason;
          const hasToolDelta = delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
          const reasoningText = (typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : '')
            + (typeof delta?.reasoning === 'string' ? delta.reasoning : '');

          let c = typeof delta?.content === 'string' ? delta.content : '';
          if (typeof delta?.content === 'string' && doStripThought && c.includes('<thought>')) {
            inThought = true;
            c = c.split('<thought>')[0];
          }
          if (typeof delta?.content === 'string' && inThought) {
            if (c.includes('</thought>')) {
              inThought = false;
              c = c.split('</thought>').slice(1).join('</thought>').replace(/^\s+/, '');
            } else {
              c = '';
            }
          }
          if (typeof delta?.content === 'string') delta.content = c;

          pendingLines.push(`data: ${JSON.stringify(chunkObj)}\n`);

          if (c.length > 0 || hasToolDelta) {
            sawContentOrTool = true;
            const rem = lines.slice(li + 1);
            const tailBuffer = rem.length > 0 ? `${rem.join('\n')}\n${sseBuffer}` : sseBuffer;
            return {
              committed: true,
              reader,
              decoder,
              pendingLines,
              sseBuffer: tailBuffer,
              inThought,
              initialChunkObj: chunkObj,
            };
          }
          if (reasoningText.length > 0) {
            reasoningBytes += Buffer.byteLength(reasoningText, 'utf8');
            if (reasoningBytes >= maxReasoningBytes) {
              const rem = lines.slice(li + 1);
              const tailBuffer = rem.length > 0 ? `${rem.join('\n')}\n${sseBuffer}` : sseBuffer;
              return {
                committed: true,
                reader,
                decoder,
                pendingLines,
                sseBuffer: tailBuffer,
                inThought,
                initialChunkObj: chunkObj,
              };
            }
          }
          if (finishReason === 'stop') {
            sawTerminal = true;
          }
        } else if (line === 'data: [DONE]') {
          sawTerminal = true;
          pendingLines.push(`${line}\n`);
          break;
        } else {
          pendingLines.push(`${line}\n`);
        }
      }
      if (sawTerminal && !sawContentOrTool) break;
    }
  } catch (err) {
    return {
      committed: false,
      reason: 'stream_error_pre_chunk',
      errorMessage: err?.message || 'Upstream stream interrupted before commit',
      reader,
    };
  }

  return {
    committed: false,
    reason: 'zero_content_stream',
    errorMessage: 'Upstream stream ended with empty content and no tool_calls',
    reader,
  };
}

/**
 * Derive a non-secret credential identifier from an explicit label or short sha256 prefix.
 * Raw API keys are never returned, logged, or persisted.
 */
export function credentialCooldownKey(target, credId) {
  const cid = safeCredentialId(credId || target?.credentialId || 'default');
  return `${target?.baseUrl || ''}|${target?.model || ''}|${cid}`;
}

export function sanitizeCooldownKey(rawKey) {
  const s = String(rawKey || '');
  const idx = s.lastIndexOf('|');
  if (idx === -1) return s;
  return `${s.slice(0, idx)}|${safeCredentialId(s.slice(idx + 1))}`;
}

/**
 * Redact secret-bearing keys and normalize legacy unsafe credentialId / cooldown key segments.
 */
export function redactSecrets(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redactSecrets);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const lower = k.toLowerCase();
    if (lower === 'authorization' || lower === 'api_key' || lower === 'apikey' || lower.includes('secret') || lower.includes('password') || lower === 'x-api-key') {
      out[k] = '[REDACTED]';
    } else if (lower === 'credentialid' && typeof v === 'string') {
      out[k] = safeCredentialId(v);
    } else if (lower === 'cooldowns' && Array.isArray(v)) {
      out[k] = v.map((item) => (
        item && typeof item === 'object' && typeof item.key === 'string'
          ? { ...redactSecrets(item), key: sanitizeCooldownKey(item.key) }
          : redactSecrets(item)
      ));
    } else {
      out[k] = redactSecrets(v);
    }
  }
  return out;
}

/**
 * Apply symmetric jitter (±pct, default ±25%) to a non-header cooldown duration.
 */
export function applyCooldownJitter(ms, { jitterPct = 0.25, rand = Math.random, maxMs = MAX_COOLDOWN_TTL_MS } = {}) {
  const base = Math.max(1000, Number(ms) || 1000);
  const spread = (Number(rand()) * 2 - 1) * jitterPct;
  return Math.min(maxMs, Math.max(1000, Math.round(base * (1 + spread))));
}

/**
 * Parse upstream Retry-After header (delta-seconds or IMF-fixdate) or JSON retryDelay.
 * Treats future header values as a floor, adds positive jitter (never retries earlier),
 * and clamps to maxCooldownMs.
 */
export function parseResetHeaderMs(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const parseOne = (raw) => {
    if (!raw) return null;
    const s = String(raw).trim().toLowerCase();
    const plainSec = Number(s);
    if (Number.isFinite(plainSec) && plainSec > 0) return Math.ceil(plainSec * 1000);
    let totalMs = 0;
    let matched = false;
    const re = /(\d+(?:\.\d+)?)\s*(ms|d|h|m|s)/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      matched = true;
      const n = Number(m[1]);
      const u = m[2];
      if (u === 'ms') totalMs += n;
      else if (u === 's') totalMs += n * 1000;
      else if (u === 'm') totalMs += n * 60_000;
      else if (u === 'h') totalMs += n * 3_600_000;
      else if (u === 'd') totalMs += n * 86_400_000;
    }
    return matched && totalMs > 0 ? Math.ceil(totalMs) : null;
  };
  const reqMs = parseOne(headers.get('x-ratelimit-reset-requests'));
  const tokMs = parseOne(headers.get('x-ratelimit-reset-tokens'));
  if (reqMs === null && tokMs === null) return null;
  return Math.max(reqMs ?? 0, tokMs ?? 0);
}

export function parseRetryAfterMs(
  retryAfterHeader,
  fallbackMs,
  bodyText = '',
  { positiveJitterPct = 0.15, rand = Math.random, maxCooldownMs = MAX_COOLDOWN_TTL_MS, nowMs = Date.now() } = {}
) {
  let parsedMs = null;
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds >= 0) {
      parsedMs = Math.max(1000, Math.ceil(seconds * 1000));
    } else {
      const dateMs = Date.parse(retryAfterHeader);
      if (Number.isFinite(dateMs)) {
        const delta = dateMs - nowMs;
        if (delta > 0) parsedMs = delta;
      }
    }
  }
  if (parsedMs === null && bodyText) {
    try {
      const parsed = JSON.parse(bodyText);
      const errObj = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
      const details = Array.isArray(errObj?.details) ? errObj.details : [];
      for (const d of details) {
        if (typeof d?.retryDelay === 'string') {
          const m = d.retryDelay.match(/^(\d+(?:\.\d+)?)s$/);
          if (m) {
            parsedMs = Math.max(1000, Math.ceil(Number(m[1]) * 1000));
            break;
          }
        }
      }
    } catch {}
  }
  if (parsedMs !== null) {
    const extra = Math.max(0, Number(rand())) * positiveJitterPct;
    return Math.min(maxCooldownMs, Math.max(1000, Math.ceil(parsedMs * (1 + extra))));
  }
  return applyCooldownJitter(fallbackMs, { jitterPct: 0.25, rand, maxMs: maxCooldownMs });
}

/** Return true when an upstream HTTP status/body indicates rate limiting or quota exhaustion. */
export function isRateLimitResponse(status, bodyText = '') {
  if (status === 429) return true;
  if (status === 403 || status === 503) {
    const lower = bodyText.toLowerCase();
    return (
      lower.includes('resource_exhausted') ||
      lower.includes('rate_limit') ||
      lower.includes('rate limit') ||
      lower.includes('quota') ||
      lower.includes('too many requests')
    );
  }
  return false;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Create the OpenAI-compatible failover proxy HTTP server and embedded dashboard. */
export function extractSalientTokens(text) {
  const snippet = String(text || '').slice(0, 500);
  const tokens = new Set();
  if (!snippet) return tokens;

  const quotedRe = /"([^"\\]{2,})"|'([^'\\]{2,})'/g;
  for (const m of snippet.matchAll(quotedRe)) {
    const inner = (m[1] ?? m[2] ?? '').trim().toLowerCase();
    if (inner.length >= 2) tokens.add(inner);
  }
  const capRe = /\b[A-Z][A-Za-z]{1,}\b/g;
  for (const m of snippet.matchAll(capRe)) {
    tokens.add(m[0].toLowerCase());
  }
  const codeIdRe = /[A-Za-z_][A-Za-z0-9_]{3,}/g;
  for (const m of snippet.matchAll(codeIdRe)) {
    tokens.add(m[0].toLowerCase());
  }
  const numRe = /\b\d{4,}\b/g;
  for (const m of snippet.matchAll(numRe)) {
    tokens.add(m[0]);
  }
  return tokens;
}

export function computeStructuralCpr(priorText, answerText, threshold = 0.5) {
  const thresh = Number.isFinite(Number(threshold)) ? Math.max(0, Math.min(1, Number(threshold))) : 0.5;
  const setA = extractSalientTokens(priorText);
  const setB = extractSalientTokens(answerText);
  if (setA.size === 0 || setB.size === 0) {
    return {
      cpr_score: 0,
      cpr_outcome: 0 >= thresh ? 'preserved' : 'degraded',
      cpr_threshold: thresh,
    };
  }
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  const score = union > 0 ? Number((inter / union).toFixed(4)) : 0;
  return {
    cpr_score: score,
    cpr_outcome: score >= thresh ? 'preserved' : 'degraded',
    cpr_threshold: thresh,
  };
}

export function computeContinuityLatencyOverheadMs(attempts) {
  if (!Array.isArray(attempts) || attempts.length === 0) return 0;
  let total = 0;
  for (const a of attempts) {
    if (!a || typeof a !== 'object') continue;
    if (a.ok === true) break;
    const ms = Number(a.latencyMs ?? a.ms ?? 0);
    if (Number.isFinite(ms) && ms > 0) total += ms;
  }
  return Math.round(total);
}

function extractPriorTurnsText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const chunks = [];
  const pushContent = (c) => {
    if (typeof c === 'string') {
      chunks.push(c);
    } else if (Array.isArray(c)) {
      for (const part of c) {
        if (typeof part === 'string') chunks.push(part);
        else if (part && typeof part.text === 'string') chunks.push(part.text);
      }
    }
  };
  if (Array.isArray(payload.messages)) {
    for (const m of payload.messages) {
      if (m && typeof m === 'object') pushContent(m.content);
    }
  } else if (typeof payload.input === 'string') {
    chunks.push(payload.input);
  } else if (Array.isArray(payload.input)) {
    for (const item of payload.input) {
      if (typeof item === 'string') chunks.push(item);
      else if (item && typeof item === 'object') pushContent(item.content);
    }
  }
  return chunks.join(' ').slice(0, 500);
}

export function createSwitchProxy({
  initialConfig,
  initialSecrets = {},
  initialEvents = [],
  initialCooldowns = {},
  initialCapacity = null,
  initialCanaryState = null,
  proxyApiKey = '',
  adminPassword = '',
  // Accounts with roles. Without it, one shared password (or none) opens everything, as before 4.3.
  createAccountsFor = null,
  port = 8787,
  updateChecker = null,
  onSaveConfig = null,
  onSaveSecrets = null,
  onEventsChange = null,
  onCooldownsChange = null,
  onCapacityChange = null,
  fetchImpl = fetch,
  now = () => Date.now(),
  assistantCheckTimeoutMs = 20_000,
  // Beta: suggestions are shown, but the Apply button works only if the operator turns it on.
  assistantApplyEnabled = false,
  idempotencyFilePath = '',
  idempotencyMaxEntries = 2000,
  idempotencyTtlMs = 3_600_000,
  otlpEndpoint = '',
  otlpFetchImpl = globalThis.fetch,
  auditFilePath = '',
  toolLedgerFilePath = '',
  toolLedgerMaxEntries = 2000,
  toolLedgerTtlMs = 3_600_000,
  toolLedgerOrphanThresholdMs = 120_000,
  admissionLimits = null,
  logger = console,
}) {
  let config = normalizeConfig(initialConfig);
  const secrets = { ...initialSecrets };
  const docsIndexPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'index.json');
  let docsIndexCache = { mtimeMs: -1, index: null };
  function loadDocsIndex() {
    try {
      const st = fs.statSync(docsIndexPath);
      if (docsIndexCache.index && docsIndexCache.mtimeMs === st.mtimeMs) {
        return docsIndexCache.index;
      }
      const parsed = JSON.parse(fs.readFileSync(docsIndexPath, 'utf8'));
      docsIndexCache = { mtimeMs: st.mtimeMs, index: parsed };
      return parsed;
    } catch {
      return null;
    }
  }
  let activeProxyKey = String(proxyApiKey || secrets.PROXY_API_KEY || '').trim();
  let activeAdminPass = String(adminPassword || secrets.ADMIN_PASSWORD || '').trim();

  const startedAt = now();
  const cooldownUntil = new Map();
  const probeInFlight = new Map();
  const credentialLastFailed = new Map();
  const durabilityLatch = {
    latched: false,
    source: null,
    code: null,
    message: null,
    latchedAt: null,
  };
  function tripDurabilityLatch(source, err, fallbackCode = 'EIO') {
    const isPersistent = source === 'idempotency' ? Boolean(idempotencyFilePath) : Boolean(toolLedgerFilePath);
    if (!isPersistent) return;
    const code = String(err?.causeCode || err?.code || fallbackCode || 'EIO');
    const message = String(err?.message || err || 'ledger persistence failed');
    if (!durabilityLatch.latched) {
      durabilityLatch.latched = true;
      durabilityLatch.source = source;
      durabilityLatch.code = code;
      durabilityLatch.message = message;
      durabilityLatch.latchedAt = new Date(now()).toISOString();
      recordEvent('error', `Durability latched (${source}): ${code} — ${message}`, { errorClass: 'ledger_persist_failed' });
    }
  }
  const idempotencyLedger = createIdempotencyLedger({
    filePath: idempotencyFilePath,
    maxEntries: idempotencyMaxEntries,
    ttlMs: idempotencyTtlMs,
    now,
    onPersistError: (err, code) => tripDurabilityLatch('idempotency', err, code),
  });
  const activeOtlpEndpoint = String(otlpEndpoint || secrets.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim();
  const otlpExporter = createOtlpExporter({ endpoint: activeOtlpEndpoint, fetchImpl: otlpFetchImpl });
  const auditLog = createAuditLog({ filePath: auditFilePath, now });
  const toolLedger = createToolLedger({
    filePath: toolLedgerFilePath,
    maxEntries: toolLedgerMaxEntries,
    ttlMs: toolLedgerTtlMs,
    orphanThresholdMs: toolLedgerOrphanThresholdMs,
    now,
    onPersistError: (err, code) => tripDurabilityLatch('tool', err, code),
  });
  function getDurabilitySnapshot() {
    return {
      latched: durabilityLatch.latched,
      source: durabilityLatch.source,
      code: durabilityLatch.code,
      message: durabilityLatch.message,
      latchedAt: durabilityLatch.latchedAt,
      reason: durabilityLatch.latched ? 'ledger_persist_failed' : null,
      toolLedger: toolLedger.getStatus(),
      idempotencyLedger: idempotencyLedger.getStatus(),
    };
  }
  function isToolCallBearingPayload(body) {
    if (!body || typeof body !== 'object') return false;
    if (Array.isArray(body.tools) && body.tools.length > 0) return true;
    if (Array.isArray(body.messages)) {
      for (const m of body.messages) {
        if (!m) continue;
        if (m.role === 'tool') return true;
        if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) return true;
      }
    }
    return false;
  }
  function sendDurabilityLatchedError(res, { requestId = '', message = 'Ledger durability is latched after a persistence failure; restart after fixing disk.' } = {}) {
    res.writeHead(503, {
      'Content-Type': 'application/json',
      ...(requestId ? { 'x-switch-request-id': requestId } : {}),
      'x-switch-degraded': 'true',
      'x-switch-degraded-reason': 'ledger_persist_failed',
      'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
    });
    res.end(JSON.stringify({
      error: {
        message,
        type: 'ledger_persist_failed',
        code: durabilityLatch.code || 'EIO',
        source: durabilityLatch.source || null,
      },
    }));
  }
  const affinityStore = createSessionAffinityStore({ now });
  const traceIndex = new Map();
  const MAX_TRACE_INDEX = 500;
  function recordTraceEntry(entry) {
    if (!entry || !entry.traceId) return;
    traceIndex.delete(entry.traceId);
    traceIndex.set(entry.traceId, entry);
    while (traceIndex.size > MAX_TRACE_INDEX) {
      traceIndex.delete(traceIndex.keys().next().value);
    }
  }
  const admissionCfg = { ...(config.admission || {}), ...(admissionLimits || {}) };
  const admission = createAdmissionController(admissionCfg);
  const bypassedModels = new Set();
  const toolCallExtraContentCache = new Map();
  const toolCallModelCache = new Map();
  const judgePenalties = new Map();
  const cooldownHistory = new Map();
  const stressRoundRobinLanes = new Set();
  const dailyQuotaCooldownKeys = new Set();
  const rrCursors = new Map();
  const laneStats = new Map();
  const laneModelStats = new Map();
  const FASTEST_HEALTHY_MIN_SAMPLES = 10;
  const laneLatencySamples = new Map();
  const targetLatencySamples = new Map();
  const statefulOriginMap = new Map();
  const promRequests = new Map();
  const promFailovers = new Map();
  const promCostUsd = new Map();
  const promAttemptCost = new Map();
  function recordPromAttemptCost(route, provider, model, outcome, usd) {
    const val = Number(usd);
    if (!Number.isFinite(val) || val < 0) return;
    const key = JSON.stringify([route || 'unknown', provider || 'unknown', model || 'unknown', outcome || 'failed']);
    const cur = promAttemptCost.get(key) || { route: route || 'unknown', provider: provider || 'unknown', model: model || 'unknown', outcome: outcome || 'failed', usd: 0 };
    cur.usd += val;
    promAttemptCost.set(key, cur);
  }
  const ttftSamplesSec = [];
  const tpotSamplesSec = [];
  const cloSamplesSec = [];
  const sseEventClients = new Set();
  const tokenEconomics = {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
  };
  function broadcastSseEvent(eventName, payload) {
    if (sseEventClients.size === 0) return;
    for (const clientRes of Array.from(sseEventClients)) {
      try {
        const user = userOf(clientRes.switchRequest);
        if (!user) { clientRes.end(); sseEventClients.delete(clientRes); continue; }
        const frame = `event: ${eventName}\ndata: ${JSON.stringify(eventFor(user, payload))}\n\n`;
        if (clientRes.writableEnded || clientRes.destroyed) {
          sseEventClients.delete(clientRes);
        } else {
          clientRes.write(frame);
        }
      } catch {
        sseEventClients.delete(clientRes);
      }
    }
  }
  function recordPromRequest(route, provider, model, status, errorClass = 'none') {
    const key = JSON.stringify([route || 'unknown', provider || 'unknown', model || 'unknown', String(status ?? 0), errorClass || 'none']);
    const cur = promRequests.get(key) || { route: route || 'unknown', provider: provider || 'unknown', model: model || 'unknown', status: String(status ?? 0), errorClass: errorClass || 'none', count: 0 };
    cur.count += 1;
    promRequests.set(key, cur);
  }
  function recordPromFailover(fromTarget, toTarget) {
    const key = JSON.stringify([fromTarget || 'unknown', toTarget || 'unknown']);
    const cur = promFailovers.get(key) || { from: fromTarget || 'unknown', to: toTarget || 'unknown', count: 0 };
    cur.count += 1;
    promFailovers.set(key, cur);
  }
  function recordPromCost(route, provider, usd) {
    const val = Number(usd);
    if (!Number.isFinite(val) || val <= 0) return;
    const key = JSON.stringify([route || 'unknown', provider || 'unknown']);
    const cur = promCostUsd.get(key) || { route: route || 'unknown', provider: provider || 'unknown', usd: 0 };
    cur.usd += val;
    promCostUsd.set(key, cur);
  }
  function adjustPromCostDelta(route, provider, delta) {
    const val = Number(delta);
    if (!Number.isFinite(val) || val === 0) return;
    const key = JSON.stringify([route || 'unknown', provider || 'unknown']);
    const cur = promCostUsd.get(key) || { route: route || 'unknown', provider: provider || 'unknown', usd: 0 };
    cur.usd = Math.max(0, cur.usd + val);
    promCostUsd.set(key, cur);
  }
  function adjustPromAttemptCostDelta(route, provider, model, outcome, delta) {
    const val = Number(delta);
    if (!Number.isFinite(val) || val === 0) return;
    const key = JSON.stringify([route || 'unknown', provider || 'unknown', model || 'unknown', outcome || 'success']);
    const cur = promAttemptCost.get(key) || { route: route || 'unknown', provider: provider || 'unknown', model: model || 'unknown', outcome: outcome || 'success', usd: 0 };
    cur.usd = Math.max(0, cur.usd + val);
    promAttemptCost.set(key, cur);
  }
  /** Collects the token counts of one answer, streamed or not, and books the real cost once. */
  function usageMeter(lane, result) {
    let input = 0;
    let output = 0;
    return {
      see(obj) {
        const u = obj?.usage || obj?.message?.usage || obj?.response?.usage;
        if (!u) return;
        input = Math.max(input, Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0);
        output = Math.max(output, Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0);
      },
      book() {
        if (input > 0 || output > 0) reconcileActualCost(lane, result.target, input, output, result.costInfo, result.ev);
      },
    };
  }
  function reconcileActualCost(lane, target, promptTokens, completionTokens, costInfo, ev) {
    if (!target || !lane) return;
    const actual = estimateTargetCost(target, lane, promptTokens, completionTokens);
    if (!actual || !actual.known) return;
    const actualWinCost = Number(actual.estimatedCost) || 0;
    const prevWinCost = Number(costInfo?.winCost) || 0;
    const delta = actualWinCost - prevWinCost;
    if (delta !== 0) {
      adjustPromCostDelta(lane.id, target.provider, delta);
      adjustPromAttemptCostDelta(lane.id, target.provider, target.model, 'success', delta);
      const ls = getLaneStats(lane.id);
      ls.attemptCostUsdTotal = Math.max(0, ls.attemptCostUsdTotal + delta);
      ls.costPerSuccessUsd = ls.successfulRequests > 0 ? ls.attemptCostUsdTotal / ls.successfulRequests : 0;
    }
    if (costInfo) costInfo.winCost = actualWinCost;
    if (ev) {
      const abandonedCost = Number(costInfo?.abandonedCost) || 0;
      const chainTotalCost = actualWinCost + abandonedCost;
      ev.costBreakdown = {
        attemptCostUsd: Number(actualWinCost.toFixed(6)),
        chainTotalCostUsd: Number(chainTotalCost.toFixed(6)),
        abandonedCostUsd: Number(abandonedCost.toFixed(6)),
        basis: 'actual',
      };
    }
  }
  function pushRingSample(arr, valueSec) {
    const v = Number(valueSec);
    if (!Number.isFinite(v) || v < 0) return;
    arr.push(v);
    if (arr.length > DEFAULT_RING_BUFFER_MAX) arr.splice(0, arr.length - DEFAULT_RING_BUFFER_MAX);
  }
  const SPARKLINE_WINDOW_MS = 15 * 60 * 1000;
  const recentEvents = Array.isArray(initialEvents) ? initialEvents.slice(0, config.maxEvents) : [];

  const initNow = now();
  const capacityTracker = createCapacityTracker({ clock: now });
  if (initialCapacity && typeof initialCapacity === 'object') {
    capacityTracker.loadJSON(initialCapacity, now());
  }
  function capacityKey(provider, model, credId) {
    return `${provider || 'unknown'}|${model || 'unknown'}|${safeCredentialId(credId || 'default')}`;
  }
  function recordCapacityUsage(provider, model, credId, { requests = 1, tokens = 0 } = {}) {
    const key = capacityKey(provider, model, credId);
    capacityTracker.recordUsage({ key, requests, tokens, nowMs: now() });
    if (typeof onCapacityChange === 'function') {
      try { onCapacityChange(capacityTracker.toJSON(now())); } catch {}
    }
  }
  const statusMonitor = createStatusMonitor({
    enabled: Boolean(config.statusMonitor?.enabled),
    endpoints: config.statusMonitor?.endpoints || {},
    intervalMs: config.statusMonitor?.intervalMs || 300_000,
    fetchImpl,
    clock: now,
  });
  if (config.statusMonitor?.enabled) statusMonitor.start();
  const promCascadeAttempts = new Map();
  const promCascadeAcceptance = new Map();
  const promHedgeFired = new Map();
  const promHedgeWon = new Map();
  const canaryState = (initialCanaryState && typeof initialCanaryState === 'object' && initialCanaryState.targets) ? initialCanaryState : { targets: {} };
  function recordPromCascadeAttempt(route, tier, reason, accepted) {
    const r = route || 'unknown';
    const t = String(tier ?? 0);
    const re = reason || (accepted ? 'accepted' : 'rejected');
    const aKey = JSON.stringify([r, t, re]);
    const aCur = promCascadeAttempts.get(aKey) || { route: r, tier: t, reason: re, count: 0 };
    aCur.count += 1;
    promCascadeAttempts.set(aKey, aCur);
    const accKey = JSON.stringify([r, t]);
    const accCur = promCascadeAcceptance.get(accKey) || { route: r, tier: t, total: 0, accepted: 0 };
    accCur.total += 1;
    if (accepted) accCur.accepted += 1;
    promCascadeAcceptance.set(accKey, accCur);
  }
  function recordPromHedge(route, won) {
    const r = route || 'unknown';
    const fCur = promHedgeFired.get(r) || { route: r, count: 0 };
    fCur.count += 1;
    promHedgeFired.set(r, fCur);
    if (won) {
      const wCur = promHedgeWon.get(r) || { route: r, count: 0 };
      wCur.count += 1;
      promHedgeWon.set(r, wCur);
    }
  }
  if (initialCooldowns && typeof initialCooldowns === 'object' && !Array.isArray(initialCooldowns)) {
    for (const [key, until] of Object.entries(initialCooldowns)) {
      if (typeof key === 'string' && Number.isFinite(until) && until > initNow) {
        cooldownUntil.set(key, until);
      }
    }
  }

  const logFormat = String(secrets.LOG_FORMAT || process.env.LOG_FORMAT || '').trim().toLowerCase();
  const logBodies = String(secrets.LOG_BODIES || process.env.LOG_BODIES || 'false').trim().toLowerCase() === 'true';



  function emitJsonlLog(entry) {
    if (logFormat !== 'jsonl') return;
    try {
      const line = JSON.stringify(redactSecrets({ ts: new Date(now()).toISOString(), ...entry }));
      if (logger && typeof logger.log === 'function') logger.log(line);
      else console.log(line);
    } catch {}
  }

  function getTargetCapabilities(target, lane) {
    const globalCaps = (config.modelCapabilities && typeof config.modelCapabilities === 'object') ? config.modelCapabilities : {};
    const laneCaps = (lane?.modelCapabilities && typeof lane.modelCapabilities === 'object') ? lane.modelCapabilities : {};
    return {
      ...(globalCaps[target.model] || {}),
      ...(globalCaps[target.upstreamModel] || {}),
      ...(laneCaps[target.model] || {}),
      ...(laneCaps[target.upstreamModel] || {}),
    };
  }

  function computeLaneContextFloor(lane) {
    if (Number.isFinite(Number(lane?.contextFloor)) && Number(lane.contextFloor) > 0) {
      return Math.round(Number(lane.contextFloor));
    }
    const targets = resolveLaneTargets(lane);
    if (targets.length === 0) return null;
    let floor = Infinity;
    for (const t of targets) {
      const caps = getTargetCapabilities(t, lane);
      const win = Number(caps?.contextWindow);
      if (!Number.isFinite(win) || win <= 0) return null; // omit over guessing
      if (win < floor) floor = win;
    }
    return Number.isFinite(floor) ? Math.round(floor) : null;
  }

  function extractCachedTokens(obj) {
    const v = obj?.usage?.prompt_tokens_details?.cached_tokens;
    return Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0;
  }

  function checkCapabilityCompatibility(caps, reqCaps) {
    const reasons = [];
    if (!caps || typeof caps !== 'object' || !reqCaps) return { compatible: true, reasons };
    if (reqCaps.requiresTools && caps.supportsTools === false) reasons.push('missing_tool_support');
    if (reqCaps.requiresJson && caps.supportsJson === false) reasons.push('missing_json_support');
    if (Number.isFinite(caps.contextWindow) && caps.contextWindow > 0 && reqCaps.estimatedTokens > caps.contextWindow) {
      reasons.push('context_window');
    }
    return { compatible: reasons.length === 0, reasons };
  }

  let lastJudgeAt = 0;
  let judgeInFlight = false;
  let lastJudgeModel = null;
  let lastJudgeSummary = null;
  let lastActiveModel = '';
  let lastRequestAt = null;
  let lastSwapAt = null;

  const alertDebounce = new Map();
  let lastAlertSentAt = null;
  let lastAlertError = null;
  let lastDigestDate = '';
  let lastDigestSentAt = null;
  let alertsSentCount = 0;
  let digestState = {
    requests: 0,
    successes: 0,
    failures: 0,
    rateLimits: 0,
    failovers: 0,
    tokens: 0,
    warnings: [],
    modelErrors: new Map(),
  };

  function getLaneStats(laneId) {
    let s = laneStats.get(laneId);
    if (!s) {
      s = { totalRequests: 0, successfulRequests: 0, failedRequests: 0, failovers: 0, rateLimitsHit: 0, totalTokens: 0, lastActiveModel: '', attemptCostUsdTotal: 0, abandonedAttemptCostUsd: 0, failedRequestCostUsd: 0, costPerSuccessUsd: 0, cprPreservedCount: 0, cprTotalCount: 0, cprScores: [], cloMsTotal: 0 };
      laneStats.set(laneId, s);
    }
    return s;
  }

  function getLaneModelStats(laneId) {
    let m = laneModelStats.get(laneId);
    if (!m) {
      m = new Map();
      laneModelStats.set(laneId, m);
    }
    return m;
  }

  function getDefaultLane() {
    return config.lanes.find((l) => l.isDefault) || config.lanes[0];
  }

  function getProvider(providerId) {
    return config.providers.find((p) => p.id === providerId) || null;
  }


  const EXPOSE_SWITCH_HEADERS = 'x-switch-request-id, x-switch-matched-by, x-switch-provider, x-switch-model-used, x-switch-fallback, x-switch-chain-index, x-switch-degraded, x-switch-degraded-reason, x-switch-continuity, x-switch-continuity-reason, x-switch-lineage, x-switch-lineage-source, x-switch-idempotency-token, x-switch-deduped-tool-results, x-switch-affinity, x-switch-trace-id, x-switch-ttft-ms, x-switch-shed, x-switch-inbound-dialect, x-switch-translated, x-switch-policy-warning, x-switch-policy-violation, x-switch-handoff-note';

  function validateToolCallArgs(lane, toolName, rawArgs) {
    const policies = Array.isArray(lane?.toolPolicy) ? lane.toolPolicy : [];
    const policy = policies.find((tp) => tp && tp.name === toolName && tp.argsSchema);
    if (!policy) return { ok: true };
    let parsedArgs = rawArgs;
    if (typeof rawArgs === 'string') {
      try { parsedArgs = JSON.parse(rawArgs || '{}'); } catch {
        return { ok: false, errors: [`Tool "${toolName}" arguments are not valid JSON`] };
      }
    }
    return validateJsonAgainstSchema(parsedArgs, policy.argsSchema);
  }

  function getProviderBaseUrl(prov) {
    if (!prov) return '';
    if (prov.type === 'cloudflare') {
      const cfId = String(secrets[prov.accountIdEnv || 'CLOUDFLARE_ACCOUNT_ID'] || '').trim();
      return cfId ? `https://api.cloudflare.com/client/v4/accounts/${cfId}/ai/v1` : '';
    }
    return String(prov.baseUrl || '').replace(/\/+$/, '');
  }

  function getProviderApiKey(prov) {
    if (!prov) return '';
    return String(secrets[prov.apiKeyEnv] || '').trim();
  }

  function getProviderCredentials(prov) {
    if (!prov) return [{ id: 'default', key: '' }];
    if (Array.isArray(prov.apiKeys) && prov.apiKeys.length > 0) {
      const out = [];
      for (let i = 0; i < prov.apiKeys.length; i += 1) {
        const entry = prov.apiKeys[i];
        const key = String(entry.key || (entry.env ? secrets[entry.env] : '') || '').trim();
        if (!key) continue;
        out.push({ id: deriveCredentialId(key, entry.id), key });
      }
      if (out.length > 0) return out;
    }
    const single = getProviderApiKey(prov);
    return [{ id: deriveCredentialId(single, ''), key: single }];
  }

  function resolveModelSpec(rawModel) {
    const spec = String(rawModel || '').trim();
    for (const prov of config.providers) {
      const prefix = `${prov.id}:`;
      if (spec.toLowerCase().startsWith(prefix)) {
        const upstreamModel = spec.slice(prefix.length).trim();
        const creds = getProviderCredentials(prov);
        return {
          provider: prov.id,
          providerType: prov.type,
          providerLabel: prov.label,
          model: prov.id === 'gemini' ? upstreamModel : `${prov.id}:${upstreamModel}`,
          upstreamModel,
          baseUrl: getProviderBaseUrl(prov),
          apiKey: creds[0]?.key || '',
          credentialId: creds[0]?.id || 'default',
          credentials: creds,
          maxCredentialAttempts: prov.maxCredentialAttempts || 0,
          quirks: prov.quirks || {},
          cooldownMs: config.defaultCooldownMs,
        };
      }
    }
    const defaultProv = getProvider('gemini') || config.providers[0];
    // A prefix that matches no provider must never fall through to Gemini: that would send the
    // prompt, and the Gemini key, to a service the operator did not choose.
    const colon = spec.indexOf(':');
    if (colon > 0 && (!defaultProv || defaultProv.id === 'gemini')) {
      const unknownProvider = spec.slice(0, colon).toLowerCase();
      return {
        provider: unknownProvider,
        providerType: 'openai',
        providerLabel: unknownProvider,
        model: spec,
        upstreamModel: spec.slice(colon + 1).trim(),
        baseUrl: '',
        apiKey: '',
        credentialId: 'none',
        credentials: [],
        maxCredentialAttempts: 0,
        quirks: {},
        cooldownMs: config.defaultCooldownMs,
        unknownProvider,
      };
    }
    const defaultCreds = getProviderCredentials(defaultProv);
    return {
      provider: defaultProv ? defaultProv.id : 'gemini',
      providerType: defaultProv ? defaultProv.type : 'gemini',
      providerLabel: defaultProv ? defaultProv.label : 'Gemini',
      model: spec,
      upstreamModel: spec,
      baseUrl: getProviderBaseUrl(defaultProv),
      apiKey: defaultCreds[0]?.key || '',
      credentialId: defaultCreds[0]?.id || 'default',
      credentials: defaultCreds,
      maxCredentialAttempts: defaultProv?.maxCredentialAttempts || 0,
      quirks: defaultProv?.quirks || {},
      cooldownMs: config.defaultCooldownMs,
    };
  }

  function resolveLaneTargets(lane) {
    return (lane.models || []).map((m, idx) => ({
      id: `${lane.id}:${m}#${idx}`,
      ...resolveModelSpec(m),
    }));
  }

  function getLocalFallbackTarget() {
    const lf = config.localFallback;
    if (!lf || !lf.enabled || !lf.baseUrl || !lf.model) return null;
    return {
      id: `ollama:${lf.model}`,
      provider: 'ollama',
      providerType: 'openai',
      providerLabel: 'Ollama',
      model: lf.model,
      upstreamModel: lf.model,
      baseUrl: normalizeOllamaBaseUrl(lf.baseUrl),
      apiKey: 'ollama',
      quirks: {},
      cooldownMs: config.defaultCooldownMs,
      isLocalFallback: true,
    };
  }

  function cooldownKey(target) {
    return `${target.baseUrl}|${target.model}`;
  }



  function maybePromoteAggregateCooldown(target, currentTime) {
    const creds = Array.isArray(target.credentials) && target.credentials.length > 0
      ? target.credentials
      : [{ id: target.credentialId || 'default', key: target.apiKey || '' }];
    let minExpiry = Infinity;
    for (const c of creds) {
      const ck = credentialCooldownKey(target, c.id);
      const until = cooldownUntil.get(ck) || 0;
      if (until <= currentTime) return false;
      if (until < minExpiry) minExpiry = until;
    }
    if (Number.isFinite(minExpiry)) {
      cooldownUntil.set(cooldownKey(target), minExpiry);
      return true;
    }
    return false;
  }

  function selectCredentialsForTarget(target, currentTime) {
    const creds = Array.isArray(target.credentials) && target.credentials.length > 0
      ? target.credentials
      : [{ id: target.credentialId || 'default', key: target.apiKey || '' }];
    const usable = [];
    let coolingCount = 0;
    let earliestExpiry = Infinity;
    let probeBlocked = false;

    for (const c of creds) {
      const ck = credentialCooldownKey(target, c.id);
      const until = cooldownUntil.get(ck) || 0;
      if (until > currentTime) {
        coolingCount += 1;
        if (until < earliestExpiry) earliestExpiry = until;
        continue;
      }
      if (until > 0 && until <= currentTime) {
        const lease = probeInFlight.get(ck) || 0;
        if (lease > currentTime) {
          probeBlocked = true;
          continue;
        }
        usable.push({ ...c, isProbe: true, lastFailed: credentialLastFailed.get(ck) || 0 });
      } else {
        usable.push({ ...c, isProbe: false, lastFailed: credentialLastFailed.get(ck) || 0 });
      }
    }

    if (usable.length === 0) {
      if (coolingCount === creds.length && Number.isFinite(earliestExpiry)) {
        cooldownUntil.set(cooldownKey(target), earliestExpiry);
        return { usable: [], aggregatePromoted: true, earliestExpiry, probeBlocked };
      }
      return { usable: [], aggregatePromoted: false, earliestExpiry, probeBlocked };
    }

    // Prefer healthy (never/least-recently-failed) credentials first
    usable.sort((a, b) => a.lastFailed - b.lastFailed);
    const cap = target.maxCredentialAttempts > 0
      ? Math.min(usable.length, target.maxCredentialAttempts)
      : Math.min(usable.length, 3);
    return { usable: usable.slice(0, cap), aggregatePromoted: false, earliestExpiry, probeBlocked };
  }

  function persistCooldowns() {
    if (!onCooldownsChange) return;
    const cur = now();
    const active = {};
    for (const [key, until] of cooldownUntil.entries()) {
      if (Number.isFinite(until) && until > cur) active[key] = until;
    }
    try { onCooldownsChange(active); } catch {}
  }

  function recordEvent(type, message, details = {}) {
    const ev = {
      id: `${now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date(now()).toISOString(),
      type,
      message,
      ...details,
    };
    recentEvents.unshift(ev);
    if (recentEvents.length > config.maxEvents) recentEvents.length = config.maxEvents;
    if (onEventsChange) {
      try { onEventsChange(recentEvents.slice(0, config.maxEvents)); } catch {}
    }
    broadcastSseEvent('log', { event: ev, stats: aggregateStats() });
    return ev;
  }

  function recordModelHit(laneId, model, ms) {
    const map = getLaneModelStats(laneId);
    const cur = map.get(model) || { hits: 0, errors: 0, totalMs: 0, tokens: 0 };
    cur.hits += 1;
    cur.totalMs += ms;
    map.set(model, cur);
    let samples = laneLatencySamples.get(laneId);
    if (!samples) {
      samples = [];
      laneLatencySamples.set(laneId, samples);
    }
    const ts = now();
    samples.push({ ts, ms: Math.max(0, Math.round(ms)) });
    const cutoff = ts - SPARKLINE_WINDOW_MS;
    while (samples.length > 0 && samples[0].ts < cutoff) samples.shift();
    if (samples.length > 60) samples.splice(0, samples.length - 60);
    const tKey = `${laneId}|${model}`;
    let tSamples = targetLatencySamples.get(tKey);
    if (!tSamples) {
      tSamples = [];
      targetLatencySamples.set(tKey, tSamples);
    }
    tSamples.push({ ts, ms: Math.max(0, Math.round(ms)) });
    while (tSamples.length > 0 && tSamples[0].ts < cutoff) tSamples.shift();
    if (tSamples.length > 60) tSamples.splice(0, tSamples.length - 60);
  }

  function computeMedianMs(samples) {
    if (!Array.isArray(samples) || samples.length === 0) return Infinity;
    const sorted = samples.map((s) => Number(s.ms ?? s)).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
    if (sorted.length === 0) return Infinity;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function getLaneStrategyMeta(lane, currentTime) {
    const chain = resolveLaneTargets(lane).filter((t) => !bypassedModels.has(t.model));
    const samples = {};
    let minSamples = chain.length > 0 ? Infinity : 0;
    for (const t of chain) {
      const cnt = (targetLatencySamples.get(`${lane.id}|${t.model}`) || []).length;
      samples[t.model] = `${cnt}/${FASTEST_HEALTHY_MIN_SAMPLES}`;
      if (cnt < minSamples) minSamples = cnt;
    }
    const coldStart = lane.strategy === 'fastest_healthy' && minSamples < FASTEST_HEALTHY_MIN_SAMPLES;
    return {
      strategy: lane.strategy || 'auto',
      coldStart,
      samples,
      effectiveStrategy: getEffectiveStrategy(lane, currentTime),
    };
  }

  function recordModelError(laneId, model) {
    const map = getLaneModelStats(laneId);
    const cur = map.get(model) || { hits: 0, errors: 0, totalMs: 0, tokens: 0 };
    cur.errors += 1;
    map.set(model, cur);
    digestState.modelErrors.set(model, (digestState.modelErrors.get(model) || 0) + 1);
  }

  function recordModelTokens(laneId, model, tokens) {
    const t = Number(tokens || 0);
    if (!Number.isFinite(t) || t <= 0) return;
    getLaneStats(laneId).totalTokens += t;
    digestState.tokens += t;
    const map = getLaneModelStats(laneId);
    const cur = map.get(model) || { hits: 0, errors: 0, totalMs: 0, tokens: 0 };
    cur.tokens += t;
    map.set(model, cur);
  }

  function aggregateStats() {
    const out = { totalRequests: 0, successfulRequests: 0, failedRequests: 0, failovers: 0, rateLimitsHit: 0, totalTokens: 0 };
    for (const s of laneStats.values()) {
      out.totalRequests += s.totalRequests;
      out.successfulRequests += s.successfulRequests;
      out.failedRequests += s.failedRequests;
      out.failovers += s.failovers;
      out.rateLimitsHit += s.rateLimitsHit;
      out.totalTokens += s.totalTokens;
    }
    out.successRate = out.totalRequests > 0
      ? Math.round((out.successfulRequests / out.totalRequests) * 1000) / 10
      : 100;
    return out;
  }

  function isSmtpConfigured() {
    return Boolean(
      config.alerts.enabled &&
      config.alerts.smtpHost &&
      config.alerts.smtpUser &&
      secrets.SMTP_PASS &&
      config.alerts.to
    );
  }

  function formatDigestTokens(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
  }

  function recordDigestWarning(kind, message) {
    digestState.warnings.unshift({
      time: new Date(now()).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
      kind,
      message: String(message || '').slice(0, 220),
    });
    if (digestState.warnings.length > 50) digestState.warnings.length = 50;
  }

  function buildAlertSnapshot(currentTime = now()) {
    const defLane = getDefaultLane();
    const targets = resolveLaneTargets(defLane);
    const readyDefault = targets.filter((t) => !bypassedModels.has(t.model) && (cooldownUntil.get(cooldownKey(t)) || 0) <= currentTime).length;
    const eff = getEffectiveStrategy(defLane, currentTime);
    const agg = aggregateStats();
    return {
      readyDefault,
      isRoundRobin: eff === 'round_robin',
      routingLabel: eff === 'round_robin'
        ? (defLane.strategy === 'auto' ? 'Round-Robin (Auto · Stressed)' : 'Round-Robin')
        : (defLane.strategy === 'auto' ? 'Priority (Auto)' : 'Priority'),
      successRate: agg.successRate,
      activeModel: lastActiveModel || targets[0]?.model || '-',
      uptimeLabel: formatDurationSeconds((currentTime - startedAt) / 1000),
    };
  }

  function maybeSendCriticalAlert(key, title, summary, details = []) {
    if (!isSmtpConfigured()) return;
    const currentTime = now();
    const debounceMs = Math.max(1, config.alerts.criticalDebounceMin || 30) * 60_000;
    const prev = alertDebounce.get(key) || 0;
    if (currentTime - prev < debounceMs) return;
    alertDebounce.set(key, currentTime);
    const rendered = renderCriticalEmail({ title, summary, details, snapshot: buildAlertSnapshot(currentTime), version: APP_VERSION });
    void sendSmtpEmail({
      host: config.alerts.smtpHost,
      port: config.alerts.smtpPort,
      user: config.alerts.smtpUser,
      pass: secrets.SMTP_PASS,
      from: config.alerts.from || config.alerts.smtpUser,
      to: config.alerts.to,
      ...rendered,
    }).then(() => {
      lastAlertSentAt = new Date(now()).toISOString();
      lastAlertError = null;
      alertsSentCount += 1;
      recordEvent('config', `Critical alert emailed to ${config.alerts.to}: ${title}`);
    }).catch((err) => {
      lastAlertError = err.message;
      logger.warn(`[subswitch] Critical email alert failed: ${err.message}`);
    });
  }

  function maybeSendDailyDigest() {
    if (!isSmtpConfigured()) return;
    const currentTime = now();
    const d = new Date(currentTime);
    const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (d.getHours() < (config.alerts.dailyHour ?? 8) || lastDigestDate === todayKey) return;
    lastDigestDate = todayKey;
    const topErrors = Array.from(digestState.modelErrors.entries())
      .map(([model, count]) => ({ model, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);
    const rendered = renderDailyDigestEmail({
      dateLabel: todayKey,
      digest: {
        requests: digestState.requests,
        successes: digestState.successes,
        failures: digestState.failures,
        rateLimits: digestState.rateLimits,
        failovers: digestState.failovers,
        tokensLabel: formatDigestTokens(digestState.tokens),
        warnings: digestState.warnings.slice(),
        topErrors,
      },
      snapshot: buildAlertSnapshot(currentTime),
      version: APP_VERSION,
    });
    digestState = { requests: 0, successes: 0, failures: 0, rateLimits: 0, failovers: 0, tokens: 0, warnings: [], modelErrors: new Map() };
    void sendSmtpEmail({
      host: config.alerts.smtpHost,
      port: config.alerts.smtpPort,
      user: config.alerts.smtpUser,
      pass: secrets.SMTP_PASS,
      from: config.alerts.from || config.alerts.smtpUser,
      to: config.alerts.to,
      ...rendered,
    }).then(() => {
      lastDigestSentAt = new Date(now()).toISOString();
      lastAlertSentAt = lastDigestSentAt;
      lastAlertError = null;
      alertsSentCount += 1;
      recordEvent('config', `Daily summary email sent to ${config.alerts.to}`);
    }).catch((err) => {
      lastAlertError = err.message;
      logger.warn(`[subswitch] Daily digest email failed: ${err.message}`);
    });
  }

  const digestTimer = setInterval(maybeSendDailyDigest, 60_000);
  if (typeof digestTimer.unref === 'function') digestTimer.unref();

  function rememberToolCallMetadata(obj, modelName) {
    if (!obj || !Array.isArray(obj.choices)) return;
    for (const choice of obj.choices) {
      const calls = choice?.message?.tool_calls || choice?.delta?.tool_calls;
      if (!Array.isArray(calls)) continue;
      for (const tc of calls) {
        if (!tc || !tc.id) continue;
        if (modelName) {
          toolCallModelCache.set(tc.id, modelName);
          if (toolCallModelCache.size > 500) toolCallModelCache.delete(toolCallModelCache.keys().next().value);
        }
        if (tc.extra_content) {
          toolCallExtraContentCache.set(tc.id, tc.extra_content);
          if (toolCallExtraContentCache.size > 500) toolCallExtraContentCache.delete(toolCallExtraContentCache.keys().next().value);
        }
      }
    }
  }

  function findPinnedModel(payload) {
    const messages = Array.isArray(payload?.messages) ? payload.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || typeof m !== 'object') continue;
      if (m.tool_call_id && toolCallModelCache.has(m.tool_call_id)) return toolCallModelCache.get(m.tool_call_id);
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (tc?.id && toolCallModelCache.has(tc.id)) return toolCallModelCache.get(tc.id);
        }
      }
    }
    return null;
  }

  function sanitizePayloadForTarget(payload, target, lane, { placeholderSignatures = false } = {}) {
    const copy = { ...payload, model: target.upstreamModel || target.model };
    const isGemini = target.providerType === 'gemini' || (target.baseUrl || '').includes('generativelanguage.googleapis.com');
    const isCloudflare = target.providerType === 'cloudflare' || (target.baseUrl || '').includes('api.cloudflare.com');
    const cleaned = {};
    for (const [k, v] of Object.entries(copy)) {
      if (ALLOWED_OPENAI_CHAT_FIELDS.has(k)) cleaned[k] = v;
    }
    if (Array.isArray(cleaned.messages)) {
      cleaned.messages = cleaned.messages.map((m) => {
        if (!m || typeof m !== 'object') return m;
        let updated = m.role === 'developer' ? { ...m, role: 'system' } : m;
        if (isCloudflare && Array.isArray(updated.content)) {
          const hasImage = updated.content.some(
            (p) => p && typeof p === 'object' && (p.type === 'image_url' || p.type === 'input_image' || Boolean(p.image_url))
          );
          if (!hasImage) {
            updated = {
              ...updated,
              content: updated.content
                .map((p) => {
                  if (typeof p === 'string') return p;
                  if (p && typeof p === 'object') {
                    if (typeof p.text === 'string') return p.text;
                    if (typeof p.content === 'string') return p.content;
                    try { return JSON.stringify(p); } catch { return ''; }
                  }
                  return '';
                })
                .filter(Boolean)
                .join('\n'),
            };
          }
        }
        if (isGemini && Array.isArray(updated.tool_calls)) {
          let changed = false;
          const patchedCalls = updated.tool_calls.map((tc) => {
            if (tc && tc.id && !tc.extra_content && toolCallExtraContentCache.has(tc.id)) {
              changed = true;
              return { ...tc, extra_content: toolCallExtraContentCache.get(tc.id) };
            }
            return tc;
          });
          // Gemini wants a signature on the first call of each step. Calls that another model made have none,
          // and Google documents this placeholder for them.
          if (placeholderSignatures && patchedCalls[0] && !patchedCalls.some((tc) => tc?.extra_content?.google?.thought_signature)) {
            changed = true;
            const extra = patchedCalls[0].extra_content || {};
            patchedCalls[0] = { ...patchedCalls[0], extra_content: { ...extra, google: { ...extra.google, thought_signature: 'skip_thought_signature_validator' } } };
          }
          if (changed) updated = { ...updated, tool_calls: patchedCalls };
        }
        return updated;
      });
    }
    if (target.quirks?.dropResponseFormatWithTools && Array.isArray(cleaned.tools) && cleaned.tools.length > 0 && cleaned.response_format) {
      delete cleaned.response_format;
    }
    if (lane?.features?.stripCloudflareResponseFormat && target.providerType === 'cloudflare' && cleaned.response_format) {
      delete cleaned.response_format;
    }
    return cleaned;
  }

  function checkAndClearJudgePenalties(lane, currentTime) {
    let changed = false;
    for (const [m, info] of judgePenalties.entries()) {
      if (info && Number.isFinite(info.assessedAtMs) && currentTime - info.assessedAtMs >= 900_000) {
        judgePenalties.delete(m);
        changed = true;
      }
    }
    const targets = resolveLaneTargets(lane).filter((t) => !bypassedModels.has(t.model));
    const anyCooling = targets.some((t) => {
      const k = cooldownKey(t);
      if ((cooldownUntil.get(k) || 0) <= currentTime) return false;
      if (!config.countDailyQuotaAsStress && dailyQuotaCooldownKeys.has(k)) return false;
      return true;
    });
    if (targets.length > 0 && !anyCooling && (stressRoundRobinLanes.has(lane.id) || judgePenalties.size > 0)) {
      stressRoundRobinLanes.delete(lane.id);
      rrCursors.delete(lane.id);
      judgePenalties.clear();
      recordEvent('recovery', `[${lane.label}] All models Ready; restored Priority routing`, { lane: lane.id });
      recordDigestWarning('RECOVERY', `[${lane.label}] All models Ready; restored Priority routing`);
      changed = true;
    }
    return changed;
  }

  function getEffectiveStrategy(lane, currentTime) {
    if (lane.strategy === 'priority') return 'priority';
    if (lane.strategy === 'round_robin') return 'round_robin';
    if (lane.strategy === 'cheapest_healthy') return 'cheapest_healthy';
    if (lane.strategy === 'quota_headroom') return 'quota_headroom';
    if (lane.strategy === 'cascade') return 'cascade';
    if (lane.strategy === 'fastest_healthy') {
      const activeTargets = resolveLaneTargets(lane).filter((t) => !bypassedModels.has(t.model));
      const allWarm = activeTargets.length > 0 && activeTargets.every(
        (t) => (targetLatencySamples.get(`${lane.id}|${t.model}`) || []).length >= FASTEST_HEALTHY_MIN_SAMPLES
      );
      if (allWarm) return 'fastest_healthy';
    }
    checkAndClearJudgePenalties(lane, currentTime);
    if (stressRoundRobinLanes.has(lane.id)) return 'round_robin';
    const active = resolveLaneTargets(lane).filter((t) => !bypassedModels.has(t.model));
    let coolingCount = 0;
    let hasLong = false;
    for (const t of active) {
      const k = cooldownKey(t);
      const until = cooldownUntil.get(k) || 0;
      if (until > currentTime) {
        if (!config.countDailyQuotaAsStress && dailyQuotaCooldownKeys.has(k)) continue;
        coolingCount += 1;
        if (until - currentTime >= 300_000) hasLong = true;
      }
    }
    if (coolingCount >= 2 || hasLong) {
      stressRoundRobinLanes.add(lane.id);
      return 'round_robin';
    }
    return 'priority';
  }

  function matchTaskRule(payload) {
    const rules = Array.isArray(config.taskRules) ? config.taskRules : [];
    if (!rules.length || !payload || typeof payload !== 'object') return null;
    let systemText = null;
    let msgText = null;
    let toolText = null;
    const extractText = (m) => {
      if (typeof m?.content === 'string') return m.content;
      if (Array.isArray(m?.content)) {
        return m.content.map((p) => (typeof p === 'string' ? p : (typeof p?.text === 'string' ? p.text : ''))).join('\n');
      }
      return '';
    };
    const getSystemText = () => {
      if (systemText !== null) return systemText;
      const msgs = Array.isArray(payload.messages) ? payload.messages : [];
      systemText = msgs
        .filter((m) => {
          const role = String(m?.role || '').toLowerCase();
          return role === 'system' || role === 'developer';
        })
        .map(extractText)
        .join('\n')
        .toLowerCase();
      return systemText;
    };
    const getMsgText = () => {
      if (msgText !== null) return msgText;
      const msgs = Array.isArray(payload.messages) ? payload.messages : [];
      msgText = msgs.map(extractText).join('\n').toLowerCase();
      return msgText;
    };
    const getToolText = () => {
      if (toolText !== null) return toolText;
      const tools = Array.isArray(payload.tools) ? payload.tools : [];
      toolText = tools.map((t) => String(t?.function?.name || t?.name || '')).join('\n').toLowerCase();
      return toolText;
    };
    for (const r of rules) {
      if (!r || r.enabled === false || !r.pattern) continue;
      const needle = r.pattern.toLowerCase();
      const field = r.matchField || 'messages';
      const hitSys = field === 'system' && getSystemText().includes(needle);
      const hitMsg = (field === 'messages' || field === 'any') && getMsgText().includes(needle);
      const hitTool = (field === 'tools' || field === 'any') && getToolText().includes(needle);
      if (hitSys || hitMsg || hitTool) return r;
    }
    return null;
  }

  function selectLaneAndTask(req, pathLaneId, bodyModel = '', payload = null) {
    const rawHeader = String(req?.headers?.['x-switch-lane'] || '').trim();
    const rawModel = String(bodyModel || '').trim();
    const candidates = [pathLaneId, rawHeader, rawModel].map((s) => String(s || '').trim()).filter(Boolean);
    for (const candidate of candidates) {
      const lower = candidate.toLowerCase();
      const byId = config.lanes.find((l) => l.id.toLowerCase() === lower);
      if (byId) return { lane: byId, taskHint: candidate };
      const byAlias = config.lanes.find((l) => (l.aliases || []).some((a) => a.toLowerCase() === lower));
      if (byAlias) return { lane: byAlias, taskHint: candidate };
    }
    const matched = matchTaskRule(payload);
    if (matched) {
      let lane = getDefaultLane();
      if (matched.lane) {
        const lower = matched.lane.toLowerCase();
        lane = config.lanes.find((l) => l.id.toLowerCase() === lower)
          || config.lanes.find((l) => (l.aliases || []).some((a) => a.toLowerCase() === lower))
          || lane;
      }
      return { lane, taskHint: matched.label || matched.pattern };
    }
    return { lane: getDefaultLane(), taskHint: rawHeader || '' };
  }

  function orderCandidates(lane, taskHint, pinnedModel, currentTime) {
    let chain = resolveLaneTargets(lane);
    const localFallback = lane.onExhausted === 'fallback_local' ? getLocalFallbackTarget() : null;

    const eff = getEffectiveStrategy(lane, currentTime);
    const preferred = eff === 'priority'
      ? (pinnedModel || (taskHint && lane.taskOverrides?.[taskHint]) || '')
      : '';
    if (preferred) {
      const existing = chain.find((t) => t.model === preferred);
      const first = existing || { id: `override:${preferred}`, ...resolveModelSpec(preferred) };
      chain = [first, ...chain.filter((t) => t.model !== preferred)];
    }

    const available = [];
    const cooling = [];
    let expiredAny = false;
    for (const t of chain) {
      if (bypassedModels.has(t.model)) continue;
      const key = cooldownKey(t);
      const until = cooldownUntil.get(key) || 0;
      if (until <= currentTime) {
        if (until > 0) {
          cooldownUntil.delete(key);
          dailyQuotaCooldownKeys.delete(key);
          expiredAny = true;
          recordEvent('recovery', `[${lane.label}] Cooldown expired for ${t.model}; restored to queue`, { model: t.model, lane: lane.id });
        }
        available.push(t);
      } else {
        cooling.push({ target: t, until });
      }
    }
    cooling.sort((a, b) => a.until - b.until);
    if (expiredAny) persistCooldowns();

    const isWeak = (t) => (lane.weakModels || []).includes(t.model);
    let ordered = available;
    if (eff === 'round_robin' && available.length > 0) {
      let pinned = null;
      const pool = [];
      for (const t of available) {
        if (pinnedModel && !pinned && t.model === pinnedModel) pinned = t;
        else pool.push(t);
      }
      // Weaker models get no turn while a normal model is ready.
      const normal = pool.filter((t) => !isWeak(t));
      const turnPool = normal.length > 0 ? normal : pool;
      const healthy = turnPool.filter((t) => !judgePenalties.has(t.model));
      const demoted = turnPool.filter((t) => judgePenalties.has(t.model));
      const rotatePool = healthy.length >= 2 ? healthy : turnPool;
      const tailPool = [...(healthy.length >= 2 ? demoted : []), ...(normal.length > 0 ? pool.filter(isWeak) : [])];
      let rotated = rotatePool;
      if (!pinned && rotatePool.length > 1) {
        const cursor = rrCursors.get(lane.id) || 0;
        const start = cursor % rotatePool.length;
        rotated = [...rotatePool.slice(start), ...rotatePool.slice(0, start)];
        rrCursors.set(lane.id, (start + 1) % rotatePool.length);
      }
      ordered = pinned ? [pinned, ...rotated, ...tailPool] : [...rotated, ...tailPool];
    } else if (eff === 'cheapest_healthy' && available.length > 0) {
      const estIn = 1000;
      const estOut = 256;
      const scored = available.map((t, idx) => {
        const c = estimateTargetCost(t, lane, estIn, estOut);
        return { t, idx, known: c.known, cost: c.known ? c.estimatedCost : Infinity };
      });
      const baseEntry = scored.find((s) => s.known);
      const maxMult = Number.isFinite(lane.maxFallbackCostMultiple) && lane.maxFallbackCostMultiple > 0
        ? lane.maxFallbackCostMultiple
        : null;
      const filtered = (baseEntry && maxMult && baseEntry.cost > 0)
        ? scored.filter((s) => !s.known || s.cost <= baseEntry.cost * maxMult)
        : scored;
      filtered.sort((a, b) => (a.cost - b.cost) || (a.idx - b.idx));
      ordered = filtered.map((s) => s.t);
    } else if (eff === 'fastest_healthy' && available.length > 0) {
      const mStats = getLaneModelStats(lane.id);
      const scored = available.map((t, idx) => {
        const tSamples = targetLatencySamples.get(`${lane.id}|${t.model}`) || [];
        const p50 = computeMedianMs(tSamples);
        const st = mStats.get(t.model) || { hits: 0, errors: 0 };
        const total = Math.max(1, (st.hits || 0) + (st.errors || 0));
        const errRate = (st.errors || 0) / total;
        const score = Number.isFinite(p50) ? p50 * (1 + errRate) : Infinity;
        return { t, idx, score };
      });
      scored.sort((a, b) => (a.score - b.score) || (a.idx - b.idx));
      ordered = scored.map((s) => s.t);
    } else if (eff === 'quota_headroom' && available.length > 0) {
      const provById = new Map((Array.isArray(config.providers) ? config.providers : []).map((pr) => [pr.id, pr]));
      ordered = orderTargetsByHeadroom(available, (t) => {
        const prov = provById.get(t.provider);
        const limits = prov?.quotaLimits || {};
        const creds = Array.isArray(t.credentials) && t.credentials.length > 0 ? t.credentials : [{ id: 'default' }];
        let best = null;
        for (const c of creds) {
          if ((cooldownUntil.get(credentialCooldownKey(t, c.id)) || 0) > currentTime) continue;
          const snap = capacityTracker.getSnapshot(capacityKey(t.provider, t.model, c.id), { limits, nowMs: currentTime });
          if (snap.headroom === null) continue;
          if (best === null || snap.headroom > best) best = snap.headroom;
        }
        return best;
      });
    }
    if (eff !== 'round_robin' && eff !== 'cascade') {
      // A tool conversation stays with the model that started it, also when that model is a weaker one.
      const late = (t) => isWeak(t) && t.model !== preferred;
      ordered = [...ordered.filter((t) => !late(t)), ...ordered.filter(late)];
    }

    if (lane.onExhausted === 'return_503') {
      return {
        candidates: ordered,
        earliestUntil: cooling.length > 0 ? cooling[0].until : Infinity,
      };
    }

    const localReady = [];
    const localCooling = [];
    if (localFallback && !bypassedModels.has(localFallback.model)) {
      const lUntil = cooldownUntil.get(cooldownKey(localFallback)) || 0;
      if (lUntil <= currentTime) localReady.push(localFallback);
      else localCooling.push(localFallback);
    }

    const finalList = [...ordered, ...localReady, ...cooling.map((c) => c.target), ...localCooling];
    return {
      candidates: finalList.length > 0 ? finalList : resolveLaneTargets(lane),
      earliestUntil: cooling.length > 0 ? cooling[0].until : Infinity,
    };
  }

  async function maybeTriggerAsyncJudge(lane, cooledTarget, retryMs, currentTime, parentRequestId = '') {
    if (!lane.features?.enableAsyncJudge) return;
    try {
      const windowStart = currentTime - 900_000;
      const hits = (cooldownHistory.get(cooledTarget.model) || []).filter((ts) => ts >= windowStart);
      hits.push(currentTime);
      cooldownHistory.set(cooledTarget.model, hits);

      const laneTargets = resolveLaneTargets(lane);
      const coolingCount = laneTargets.filter((t) => {
        if (bypassedModels.has(t.model)) return false;
        const k = cooldownKey(t);
        if ((cooldownUntil.get(k) || 0) <= currentTime) return false;
        if (!config.countDailyQuotaAsStress && dailyQuotaCooldownKeys.has(k)) return false;
        return true;
      }).length;
      const cooledIsDaily = dailyQuotaCooldownKeys.has(cooldownKey(cooledTarget));
      const effectiveRetryMs = (!config.countDailyQuotaAsStress && cooledIsDaily) ? 0 : retryMs;
      if (effectiveRetryMs < 300_000 && coolingCount < 2 && hits.length < 2) return;

      if (lane.strategy === 'auto' && !stressRoundRobinLanes.has(lane.id)) {
        stressRoundRobinLanes.add(lane.id);
        recordEvent('config', `[${lane.label}] Sustained cooldown detected; switching Auto routing to Round-Robin`, { model: cooledTarget.model, lane: lane.id, ...(parentRequestId ? { parentRequestId } : {}) });
        recordDigestWarning('ROUTING', `[${lane.label}] Auto routing switched to Round-Robin`);
      }

      if (judgeInFlight || (lastJudgeAt > 0 && currentTime - lastJudgeAt < 300_000)) return;

      let judgeTarget = null;
      if (lane.judgeModel) {
        const candidate = { id: `judge:${lane.judgeModel}`, ...resolveModelSpec(lane.judgeModel) };
        if (!bypassedModels.has(candidate.model) && (cooldownUntil.get(cooldownKey(candidate)) || 0) <= currentTime) {
          judgeTarget = candidate;
        }
      }
      if (!judgeTarget) {
        const ready = laneTargets.filter((t) => !bypassedModels.has(t.model) && t.model !== cooledTarget.model && (cooldownUntil.get(cooldownKey(t)) || 0) <= currentTime);
        judgeTarget = ready.find((t) => t.provider !== cooledTarget.provider) || ready[0] || null;
      }
      if (!judgeTarget) return;

      const laneSet = new Set(laneTargets.map((t) => t.model));
      const samples = [];
      for (const ev of recentEvents) {
        const ins = ev?.inspect;
        if (!ins || !ins.response || !laneSet.has(ins.model) || ins.model === judgeTarget.model) continue;
        if (ins.response === '[streamed response]' || ins.response.includes('[tool_calls]')) continue;
        samples.push({
          model: ins.model,
          request: truncateText(ins.request || '', 400),
          response: truncateText(ins.response || '', 500),
        });
        if (samples.length >= 6) break;
      }
      if (samples.length === 0) return;

      judgeInFlight = true;
      lastJudgeAt = currentTime;
      lastJudgeModel = judgeTarget.model;

      const prompt = [
        'You are an automated LLM output quality judge.',
        'Score each model sample from 0 to 100 based on instruction following, coherence, and clean formatting.',
        'Only score below 50 for clearly broken output (empty/refusal, <thought> leaks, gibberish, or invalid JSON when JSON was requested).',
        'Return ONLY valid JSON: {"scores":[{"model":"...","score":85,"reason":"..."}]}',
        '',
        'Samples:',
        JSON.stringify(samples),
      ].join('\n');

      const judgePayload = sanitizePayloadForTarget({ messages: [{ role: 'user', content: prompt }], temperature: 0.1, response_format: { type: 'json_object' } }, judgeTarget, lane);
      const headers = { 'Content-Type': 'application/json' };
      if (judgeTarget.apiKey) headers.Authorization = `Bearer ${judgeTarget.apiKey}`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30_000);
      let res;
      try {
        res = await fetchImpl(`${judgeTarget.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(judgePayload), signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res || !res.ok) {
        lastJudgeSummary = `Judge (${judgeTarget.model}) HTTP ${res ? res.status : 'error'}`;
        return;
      }
      const raw = await res.text();
      let content = raw;
      try { content = JSON.parse(raw)?.choices?.[0]?.message?.content || raw; } catch {}
      content = stripThoughtTags(content).trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      const scores = Array.isArray(JSON.parse(content)?.scores) ? JSON.parse(content).scores : [];
      const demoted = [];
      for (const entry of scores) {
        const m = String(entry?.model || '').trim();
        const score = Number(entry?.score);
        if (!m || !laneSet.has(m) || !Number.isFinite(score)) continue;
        if (score < 50) {
          judgePenalties.set(m, { score, reason: String(entry?.reason || 'Quality below threshold').slice(0, 140), judgeModel: judgeTarget.model, assessedAt: new Date(now()).toISOString(), assessedAtMs: now() });
          demoted.push(`${m} (${score})`);
        } else {
          judgePenalties.delete(m);
        }
      }
      lastJudgeSummary = demoted.length ? `Demoted: ${demoted.join(', ')}` : `All ${scores.length} sample(s) healthy`;
      recordEvent('config', `[${lane.label}] Async Judge (${judgeTarget.model}): ${lastJudgeSummary}`, { model: judgeTarget.model, lane: lane.id, ...(parentRequestId ? { parentRequestId } : {}) });
    } catch (err) {
      lastJudgeSummary = `Judge error: ${err.message}`;
    } finally {
      judgeInFlight = false;
    }
  }

  function buildTargetStates(lane, currentTime) {
    const map = getLaneModelStats(lane.id);
    return resolveLaneTargets(lane).map((t, idx) => {
      const until = cooldownUntil.get(cooldownKey(t)) || 0;
      const remainingMs = Math.max(0, until - currentTime);
      const bypassed = bypassedModels.has(t.model);
      const s = map.get(t.model) || { hits: 0, errors: 0, totalMs: 0, tokens: 0 };
      const poolSize = Array.isArray(t.credentials) ? t.credentials.length : 1;
      const activeCredsCount = Array.isArray(t.credentials)
        ? t.credentials.filter((c) => (cooldownUntil.get(credentialCooldownKey(t, c.id)) || 0) <= currentTime).length
        : (remainingMs > 0 ? 0 : 1);
      return {
        priority: idx + 1,
        provider: t.provider,
        model: t.model,
        baseUrl: t.baseUrl,
        poolSize,
        readyCredentials: activeCredsCount,
        status: bypassed ? 'bypassed' : remainingMs > 0 ? 'cooldown' : 'ready',
        bypassed,
        judgePenalty: judgePenalties.get(t.model) || null,
        cooldownRemainingSeconds: Math.ceil(remainingMs / 1000),
        hits: s.hits,
        errors: s.errors,
        avgMs: s.hits > 0 ? Math.round(s.totalMs / s.hits) : null,
        tokens: s.tokens || 0,
      };
    });
  }

  function buildHealthPayload() {
    const currentTime = now();
    const mem = process.memoryUsage();
    const defLane = getDefaultLane();
    const agg = aggregateStats();
    const lanesOut = config.lanes.map((lane) => {
      const cutoff = currentTime - SPARKLINE_WINDOW_MS;
      const recentLatencies = (laneLatencySamples.get(lane.id) || [])
        .filter((s) => s.ts >= cutoff)
        .map((s) => s.ms);
      const stratMeta = getLaneStrategyMeta(lane, currentTime);
      return {
        ...lane,
        strategy: stratMeta.strategy,
        coldStart: stratMeta.coldStart,
        samples: stratMeta.samples,
        effectiveStrategy: stratMeta.effectiveStrategy,
        targets: buildTargetStates(lane, currentTime),
        stats: { ...getLaneStats(lane.id) },
        recentLatencies,
      };
    });
    const defState = lanesOut.find((l) => l.id === defLane.id) || lanesOut[0];
    const lfTarget = getLocalFallbackTarget();
    const localFallbackState = lfTarget ? {
      model: lfTarget.model,
      provider: 'ollama',
      baseUrl: lfTarget.baseUrl,
      status: bypassedModels.has(lfTarget.model) ? 'bypassed' : (cooldownUntil.get(cooldownKey(lfTarget)) || 0) > currentTime ? 'cooldown' : 'ready',
      cooldownRemainingSeconds: Math.ceil(Math.max(0, (cooldownUntil.get(cooldownKey(lfTarget)) || 0) - currentTime) / 1000),
    } : null;

    const nextReady = defState?.targets?.find((t) => t.status === 'ready' && !t.judgePenalty)
      || defState?.targets?.find((t) => t.status === 'ready')
      || (localFallbackState?.status === 'ready' ? localFallbackState : null)
      || defState?.targets?.[0];

    const providersOut = config.providers.map((p) => ({
      ...p,
      hasApiKey: Boolean(getProviderApiKey(p)),
      maskedApiKey: maskSecret(getProviderApiKey(p)),
      accountId: p.accountIdEnv ? String(secrets[p.accountIdEnv] || '') : '',
    }));

    return {
      ok: true,
      system: {
        name: 'SUB/SWITCH',
        version: APP_VERSION,
        uptimeSeconds: Math.floor((currentTime - startedAt) / 1000),
        nodeVersion: process.version,
        memoryRssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        loadAvg1m: Math.round(os.loadavg()[0] * 100) / 100,
        configWritable: Boolean(onSaveConfig),
        auth: {
          proxyApiKeySet: Boolean(activeProxyKey),
          adminPasswordSet: Boolean(activeAdminPass),
        },
      },
      activeModel: nextReady ? nextReady.model : (lastActiveModel || '-'),
      lastActiveModel: lastActiveModel || (nextReady ? nextReady.model : '-'),
      stats: agg,
      lanes: lanesOut,
      localFallbackState,
      providers: providersOut,
      config: {
        ...config,
        baseRevision: configRevision(),
        alerts: {
          ...config.alerts,
          hasSmtpPass: Boolean(secrets.SMTP_PASS),
          maskedSmtpPass: maskSecret(secrets.SMTP_PASS),
        },
      },
      admission: admission.getSnapshot(),
      admissionStats: admission.stats(),
      orphaned_tool_calls: toolLedger.getOrphanCount(),
      inFlight: admission.getSnapshot().inFlightGlobal,
      queueDepth: admission.getSnapshot().queueDepth,
      shedCount: admission.getSnapshot().shedCount,
      judgeStatus: {
        inFlight: judgeInFlight,
        lastJudgeAt: lastJudgeAt ? new Date(lastJudgeAt).toISOString() : null,
        lastJudgeModel,
        lastSummary: lastJudgeSummary,
      },
      alertStatus: {
        enabled: config.alerts.enabled,
        configured: isSmtpConfigured(),
        sentCount: alertsSentCount,
        lastAlertSentAt,
        lastDigestSentAt,
        lastError: lastAlertError,
      },
      update: updateChecker ? updateChecker.getStatus() : { enabled: false, currentVersion: APP_VERSION, latestVersion: null, updateAvailable: false, releaseUrl: null, checkedAt: null },
      templates: LANE_TEMPLATES,
      builtinTestPresets: Object.values(BUILTIN_TEST_PRESETS).map((p) => ({ id: p.id, label: p.label })),
      durability: getDurabilitySnapshot(),
      metricsSummary: (() => {
        const spentByRoute = {};
        for (const row of promCostUsd.values()) {
          spentByRoute[row.route] = Number(((spentByRoute[row.route] || 0) + row.usd).toFixed(6));
        }
        const totalSpendUsd = Number(Object.values(spentByRoute).reduce((a, b) => a + b, 0).toFixed(6));
        const allLatenciesMs = [];
        for (const samples of laneLatencySamples.values()) {
          for (const s of samples) {
            if (Number.isFinite(Number(s?.ms))) allLatenciesMs.push(Number(s.ms));
          }
        }
        const latHist = computeHistogram(allLatenciesMs, DEFAULT_LATENCY_BUCKETS_MS);
        const cacheEcon = computeRollingCacheEconomics(tokenEconomics);
        let totalAttemptCost = 0;
        let totalAbandonedCost = 0;
        let totalFailedReqCost = 0;
        let totalOk = 0;
        let totalCprPreserved = 0;
        let totalCprCount = 0;
        const cprSparkline = [];
        for (const s of laneStats.values()) {
          totalAttemptCost += Number(s.attemptCostUsdTotal || 0);
          totalAbandonedCost += Number(s.abandonedAttemptCostUsd || 0);
          totalFailedReqCost += Number(s.failedRequestCostUsd || 0);
          totalOk += Number(s.successfulRequests || 0);
          totalCprPreserved += Number(s.cprPreservedCount || 0);
          totalCprCount += Number(s.cprTotalCount || 0);
          if (Array.isArray(s.cprScores)) {
            for (const sc of s.cprScores) cprSparkline.push(sc);
          }
        }
        let cloMedianMs = 0;
        if (cloSamplesSec.length > 0) {
          const sortedClo = [...cloSamplesSec].sort((a, b) => a - b);
          const mid = Math.floor(sortedClo.length / 2);
          const medSec = sortedClo.length % 2 === 1 ? sortedClo[mid] : (sortedClo[mid - 1] + sortedClo[mid]) / 2;
          cloMedianMs = Math.round(medSec * 1000);
        }
        return {
          totalSpendUsd,
          costPerSuccessUsd: totalOk > 0 ? Number((totalAttemptCost / totalOk).toFixed(6)) : 0,
          abandonedAttemptCostUsd: Number(totalAbandonedCost.toFixed(6)),
          failedRequestCostUsd: Number(totalFailedReqCost.toFixed(6)),
          spendByRoute: spentByRoute,
          p95TtftMs: latHist.p95,
          latencyHistogram: latHist,
          cacheEconomics: cacheEcon,
          cprPreservedCount: totalCprPreserved,
          cprTotalCount: totalCprCount,
          cprRate: totalCprCount > 0 ? Number((totalCprPreserved / totalCprCount).toFixed(4)) : null,
          cprSparkline: cprSparkline.slice(-20),
          cloMedianMs,
        };
      })(),
      capacity: (() => {
        const seen = new Map();
        const provById = new Map((Array.isArray(config.providers) ? config.providers : []).map((pr) => [pr.id, pr]));
        for (const lane of (Array.isArray(config.lanes) ? config.lanes : [])) {
          for (const t of resolveLaneTargets(lane)) {
            const prov = provById.get(t.provider);
            const creds = Array.isArray(t.credentials) && t.credentials.length > 0 ? t.credentials : [{ id: 'default' }];
            for (const c of creds) {
              const key = capacityKey(t.provider, t.model, c.id);
              if (seen.has(key)) continue;
              const cdKey = credentialCooldownKey(t, c.id);
              seen.set(key, {
                key,
                cooling: (cooldownUntil.get(cdKey) || 0) > currentTime || bypassedModels.has(t.model),
                limits: prov?.quotaLimits || {},
              });
            }
          }
        }
        return capacityTracker.getSummary({ targets: Array.from(seen.values()), nowMs: currentTime });
      })(),
      diversity: (() => {
        const out = {};
        for (const lane of (Array.isArray(config.lanes) ? config.lanes : [])) {
          out[lane.id] = auditChainDiversity(resolveLaneTargets(lane), { laneId: lane.id });
        }
        return out;
      })(),
      providerStatus: statusMonitor.getSnapshot(),
      catalogProvenance: config.catalogProvenance || null,
      canaryStatus: canaryState.targets || {},
      assistant: (() => {
        const lanesArr = Array.isArray(config.lanes) ? config.lanes : [];
        const providersArr = Array.isArray(config.providers) ? config.providers : [];
        const firstActiveModel = (() => {
          for (const lane of lanesArr) {
            if (Array.isArray(lane?.models)) {
              const found = lane.models.find((m) => typeof m === 'string' && m.trim().length > 0);
              if (found) return found.trim();
            }
          }
          return '';
        })();
        const configuredModels = lanesArr.reduce((acc, l) => acc + (Array.isArray(l?.models) ? l.models.filter((m) => typeof m === 'string' && m.trim().length > 0).length : 0), 0);
        const validationOk = (() => {
          try { return validateConfig(config, { env: secrets }).ok; } catch { return false; }
        })();
        return {
          configured: lanesArr.some((l) => String(l?.id || '').toLowerCase() === 'assistant'),
          docsIndexAvailable: Boolean(loadDocsIndex()),
          validationOk,
          configuredProviders: providersArr.length,
          configuredModels,
          firstActiveModel,
        };
      })(),
      recentEvents,
    };
  }

  function checkProxyAuth(req, res) {
    if (!activeProxyKey) return true;
    const auth = String(req.headers.authorization || '');
    const xApiKey = String(req.headers['x-api-key'] || '').trim();
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : xApiKey;
    if (token && safeEqual(token, activeProxyKey)) return true;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid or missing PROXY_API_KEY', type: 'authentication_error' } }));
    return false;
  }

  function isAdmin(req) {
    if (!activeAdminPass) return true;
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ') && safeEqual(auth.slice(7).trim(), activeAdminPass)) return true;
    if (auth.startsWith('Basic ')) {
      try {
        const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx !== -1 && safeEqual(decoded.slice(idx + 1), activeAdminPass)) return true;
      } catch {}
    }
    return false;
  }

  const accounts = createAccountsFor ? createAccountsFor(() => activeAdminPass) : null;
  let toldSetupCode = '';
  /** Also when the last admin login disappears while subswitch runs, for example when ADMIN_PASSWORD is removed. */
  function tellSetupCode() {
    if (!accounts?.needsSetup() || toldSetupCode === accounts.setupCode()) return;
    toldSetupCode = accounts.setupCode();
    logger.log?.(`[subswitch] There is no admin yet. Open the dashboard and use this setup code: ${toldSetupCode}`);
  }
  tellSetupCode();

  /** Who sends this request, or null. */
  function userOf(req) {
    if (!accounts) return isAdmin(req) ? { id: 'legacy', name: 'admin', role: 'admin' } : null;
    const user = accounts.userOf(readCookie(req));
    if (user) return user;
    // Scripts keep using the admin password from .env.
    if (!activeAdminPass || !req.headers.authorization) return null;
    // A browser keeps sending the password that it learned before 4.3, so nobody could log out. Browsers use the login page.
    if (/^Basic /i.test(req.headers.authorization) && /^Mozilla\//.test(String(req.headers['user-agent'] || ''))) return null;
    return accounts.script(() => isAdmin(req), String(req.socket?.remoteAddress || '')) ? { id: 'env:admin', name: 'admin', role: 'admin' } : null;
  }

  function sendJson(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }

  /** Everything behind this check needs a login, the right role, and must not come from another website. */
  function checkAccess(req, res, urlPath) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && fromAnotherSite(req)) {
      sendJson(res, 403, { ok: false, code: 'other_website', error: 'This request came from another website, so subswitch refused it.' });
      return false;
    }
    const user = userOf(req);
    if (!user) {
      if (accounts && method === 'GET' && String(req.headers.accept || '').includes('text/html')) {
        res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
        res.end();
      } else if (accounts) sendJson(res, 401, { ok: false, code: 'login_needed', error: 'Log in first.' });
      else {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="SUB/SWITCH"', 'Content-Type': 'text/plain' });
        res.end('Authentication required');
      }
      return false;
    }
    req.switchUser = user;
    const role = neededRole(method, urlPath);
    if (!roleAtLeast(user.role, role)) {
      sendJson(res, 403, { ok: false, code: 'role', error: `This needs the role ${role[0].toUpperCase()}${role.slice(1)}. Your role is ${user.role[0].toUpperCase()}${user.role.slice(1)}.` });
      return false;
    }
    return true;
  }

  /** Keys, mail settings and the text of requests go only to those who may see them. */
  function eventFor(user, ev) {
    if (user?.role !== 'viewer' || !ev?.inspect) return ev;
    const { request: _q, response: _a, rawPayload: _p, ...inspect } = ev.inspect;
    return { ...ev, inspect };
  }
  function healthFor(user) {
    const health = buildHealthPayload();
    if (user?.role === 'admin') return health;
    const bare = (l) => ({ ...l, testPresets: [] });
    return {
      ...health,
      providers: health.providers.map(({ maskedApiKey: _k, accountId: _i, ...p }) => p),
      lanes: health.lanes.map(user?.role === 'viewer' ? bare : (l) => l),
      config: { ...health.config, alerts: {}, ...(user?.role === 'viewer' ? { lanes: health.config.lanes.map(bare) } : {}) },
      recentEvents: health.recentEvents.map((ev) => eventFor(user, ev)),
    };
  }

  async function readSmallJson(req) {
    let size = 0;
    const parts = [];
    for await (const part of req) {
      size += part.length;
      if (size > 4096) throw Object.assign(new Error('Too much text.'), { status: 413 });
      parts.push(part);
    }
    try { return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}') || {}; } catch { throw Object.assign(new Error('Invalid JSON.'), { status: 400 }); }
  }

  function dropClosedStreams() {
    for (const c of Array.from(sseEventClients)) if (!userOf(c.switchRequest)) { c.end(); sseEventClients.delete(c); }
  }

  /** The pages and calls around logging in. Returns true when it has answered. */
  async function handleAccounts(req, res, urlPath) {
    if (!accounts) return false;
    if (req.method === 'GET' && urlPath === '/login') {
      const setup = accounts.needsSetup();
      tellSetupCode();
      if (!setup && userOf(req)) { res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }); res.end(); return true; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      res.end(setup ? SETUP_PAGE : LOGIN_PAGE);
      return true;
    }
    const own = ['/api/login', '/api/setup', '/api/logout', '/api/me/password', '/api/users'];
    if (!own.includes(urlPath)) return false;
    const address = String(req.socket?.remoteAddress || '');
    const audit = (actor, action, target = '', details) => auditLog.record({ actor, action, target, ...(details ? { details } : {}) });
    try {
      if (req.method === 'GET' && urlPath === '/api/users') {
        if (checkAccess(req, res, urlPath)) sendJson(res, 200, { ok: true, users: accounts.list(), sharedPassword: Boolean(activeAdminPass) });
        return true;
      }
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'Use POST.' }); return true; }
      if (fromAnotherSite(req)) { sendJson(res, 403, { ok: false, code: 'other_website', error: 'This request came from another website, so subswitch refused it.' }); return true; }
      if (urlPath === '/api/login' || urlPath === '/api/setup') {
        const input = await readSmallJson(req);
        const first = urlPath === '/api/setup';
        try {
          const { user, token } = await (first ? accounts.setup(input, address) : accounts.login(input, address));
          audit(user.name, first ? 'first_admin' : 'login', user.name);
          sendJson(res, 200, { ok: true, user }, { 'Set-Cookie': loginCookie(req, token) });
        } catch (err) {
          if (err.status === 401) audit('unknown', first ? 'setup_failed' : 'login_failed', first ? '' : accounts.knownName(input.name));
          throw err;
        }
        return true;
      }
      const token = readCookie(req);
      if (urlPath === '/api/logout') {
        if (token) accounts.logout(token);
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': loginCookie(req, '') });
        return true;
      }
      const user = userOf(req);
      if (!user) { sendJson(res, 401, { ok: false, code: 'login_needed', error: 'Log in first.' }); return true; }
      if (urlPath === '/api/me/password') {
        await accounts.changeOwnPassword(user, await readSmallJson(req), token, address);
        audit(user.name, 'password_changed', user.name);
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (!checkAccess(req, res, urlPath)) return true;
      const input = await readSmallJson(req);
      const id = String(input.id || '');
      const actions = {
        create: () => accounts.create(input),
        role: () => accounts.setRole(id, input.role),
        password: () => accounts.setPassword(id, input.password),
        close: () => accounts.close(id),
        reopen: () => accounts.reopen(id),
      };
      if (!Object.hasOwn(actions, input.action)) { sendJson(res, 400, { ok: false, error: 'Unknown action.' }); return true; }
      const changed = await actions[input.action]();
      audit(user.name, `account_${input.action}`, changed.name, { role: changed.role });
      dropClosedStreams();
      sendJson(res, 200, { ok: true, users: accounts.list() });
    } catch (err) {
      if (!err.status) logger.error?.(`[subswitch] accounts: ${err.message}`);
      sendJson(res, err.status || 500, { ok: false, error: err.status ? err.message : 'The accounts file could not be read or saved. See the log of subswitch.' });
    }
    return true;
  }


  function detectStatefulRequest(payloadObj, { dialect = 'chat' } = {}) {
    if (!payloadObj || typeof payloadObj !== 'object') return { stateful: false, reason: '' };
    if (payloadObj.previous_response_id !== undefined && payloadObj.previous_response_id !== null && String(payloadObj.previous_response_id).trim() !== '') {
      return { stateful: true, reason: 'previous_response_id' };
    }
    if (payloadObj.conversation !== undefined && payloadObj.conversation !== null && String(payloadObj.conversation).trim() !== '') {
      return { stateful: true, reason: 'conversation' };
    }
    if (dialect === 'responses') {
      if (payloadObj.store !== false) return { stateful: true, reason: 'store' };
      return { stateful: false, reason: '' };
    }
    if (payloadObj.store === true) {
      return { stateful: true, reason: 'store' };
    }
    return { stateful: false, reason: '' };
  }

  function estimateTargetCost(target, lane, inputTokens, outputTokens) {
    const map = lane?.modelPricing;
    if (!map || typeof map !== 'object') return { known: false, estimatedCost: null };
    const rawModel = String(target.model || '');
    const colonBare = rawModel.includes(':') ? rawModel.slice(rawModel.indexOf(':') + 1) : '';
    const slashBare = rawModel.includes('/') ? rawModel.split('/').pop() : '';
    const qualified = target.provider && !rawModel.includes(':') ? `${target.provider}:${rawModel}` : '';
    const entry = map[rawModel] || (qualified ? map[qualified] : null) || (colonBare ? map[colonBare] : null) || (slashBare ? map[slashBare] : null);
    if (!entry || typeof entry !== 'object') return { known: false, estimatedCost: null };
    const inRate = Number.isFinite(Number(entry.inputPer1M)) && Number(entry.inputPer1M) >= 0 ? Number(entry.inputPer1M) : 0;
    const outRate = Number.isFinite(Number(entry.outputPer1M)) && Number(entry.outputPer1M) >= 0 ? Number(entry.outputPer1M) : 0;
    const est = (Math.max(0, Number(inputTokens) || 0) * inRate + Math.max(0, Number(outputTokens) || 0) * outRate) / 1_000_000;
    return { known: true, inputPer1M: inRate, outputPer1M: outRate, estimatedCost: est };
  }

  async function executeLaneRequest(lane, taskHint, payload, authHeaderFallback = '', meta = {}) {
    const requestId = meta.requestId || crypto.randomUUID();
    const matchedBy = meta.matchedBy || MATCHED_BY.DEFAULT;
    const ls = getLaneStats(lane.id);
    ls.totalRequests += 1;
    digestState.requests += 1;
    lastRequestAt = new Date(now()).toISOString();

    const clientLabel = String(meta.client || '').trim();
    const laneBase = lane.bus ? `${lane.bus} / ${lane.label}` : lane.label;
    const laneTagBase = taskHint && taskHint.toLowerCase() !== lane.id.toLowerCase()
      ? `${laneBase} · ${taskHint}`
      : laneBase;
    const laneTag = clientLabel ? `${laneTagBase} · ${clientLabel}` : laneTagBase;
    const pinnedModel = lane.features?.pinToolCallModel ? findPinnedModel(payload) : null;
    const reqTime = now();
    const traceStartedMs = reqTime;
    const { candidates, earliestUntil } = orderCandidates(lane, taskHint, pinnedModel, reqTime);

    if (candidates.length === 0) {
      ls.failedRequests += 1;
      digestState.failures += 1;
      const retryAfterSec = Number.isFinite(earliestUntil) ? Math.max(1, Math.ceil((earliestUntil - reqTime) / 1000)) : 60;
      recordEvent('error', `[${laneTag}] All models in cooldown or bypassed; returning 503 (Retry-After: ${retryAfterSec}s)`, { status: 503, lane: lane.id, requestId });
      if (!meta.quiet) maybeSendCriticalAlert(`lane_503:${lane.id}`, `Lane unavailable: ${lane.label}`, `All models in "${lane.label}" are cooling down or bypassed.`, [`Retry-After: ${retryAfterSec}s`]);
      return {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(retryAfterSec),
          'X-Proxy-Lane': lane.id,
          'x-switch-request-id': requestId,
          'x-switch-matched-by': matchedBy,
          'x-switch-fallback': 'false',
          'x-switch-degraded': 'true',
          'x-switch-degraded-reason': 'all_cooling_down',
        },
        body: JSON.stringify({ error: { message: `All models in lane "${lane.id}" are currently in cooldown or bypassed`, type: 'service_unavailable', retry_after_seconds: retryAfterSec } }),
        sse: false,
      };
    }

    const reqCaps = inspectRequestCapabilities(payload);
    const capabilityPolicy = lane.capabilityPolicy === 'strict' ? 'strict' : 'best-effort';
    const attempts = [];
    const chainAttemptCosts = [];
    const skippedReasons = [];
    let skipGeminiForThoughtSig = false;
    let placeholderSignatures = false;
    let lastDegradedReason = '';
    let attemptedCount = 0;
    const maxAttemptsCap = Number.isFinite(Number(lane.maxAttempts)) && Number(lane.maxAttempts) >= 1
      ? Math.floor(Number(lane.maxAttempts))
      : Infinity;
    const outputMarginForCost = Math.max(0, Number(payload.max_completion_tokens ?? payload.max_tokens ?? 0) || 0);
    const inputTokensForCost = reqCaps?.estimatedTokens || 0;
    const primaryCostInfo = candidates.length > 0
      ? estimateTargetCost(candidates[0], lane, inputTokensForCost, outputMarginForCost)
      : { known: false, estimatedCost: null };
    const baselineCost = primaryCostInfo.known ? primaryCostInfo.estimatedCost : null;
    let cumulativeEstimatedSpend = 0;
    let costBlocked = false;
    let policyBlock = null;
    const reqDialect = meta.dialect || 'chat';
    const stateInfo = meta.stateInfo || detectStatefulRequest(payload, { dialect: reqDialect });
    const rawContPolicy = String(meta.continuityPolicy || lane.continuityPolicy || 'best-effort').toLowerCase();
    const continuityPolicy = ['preserve', 'best-effort', 'stateless-only'].includes(rawContPolicy) ? rawContPolicy : 'best-effort';
    const primaryProvider = candidates[0]?.provider || '';
    const originPin = meta.originPin || null;
    let continuityUnportable = false;
    let reasoningStateDropped = false;
    const sessionAffinityKey = String(meta.sessionAffinityKey || '').trim();
    const affinityPin = sessionAffinityKey ? affinityStore.get(sessionAffinityKey) : null;
    const orderedCandidates = affinityPin ? orderCandidatesForAffinity(candidates, affinityPin) : candidates;
    const attemptedTargets = new Set();
    let lastErrorStatus = 502;
    let lastErrorBody = JSON.stringify({ error: { message: `All upstream targets failed for lane "${lane.id}"` } });
    let lastContentType = 'application/json';
    const requestPreview = buildRequestPreview(payload);
    const isCascadeLane = lane.strategy === 'cascade' || lane.cascade?.enabled === true;
    const cascadeMaxEscalations = isCascadeLane && Number.isFinite(Number(lane.cascade?.maxEscalations))
      ? Math.max(0, Math.floor(Number(lane.cascade.maxEscalations)))
      : 2;
    let cascadeEscalations = 0;
    let lastCascadeEvidence = null;
    let hedgeEvidence = null;
    const hedgeAfterMs = Number.isFinite(Number(lane.hedgeAfterMs)) && Number(lane.hedgeAfterMs) > 0
      ? Number(lane.hedgeAfterMs)
      : 0;

    for (let i = 0; i < orderedCandidates.length; i += 1) {
      if (attemptedCount >= maxAttemptsCap) {
        skippedReasons.push(`maxAttempts (${maxAttemptsCap}) reached`);
        lastDegradedReason = lastDegradedReason || 'max_attempts_reached';
        break;
      }
      const target = orderedCandidates[i];
      const targetDedupKey = `${target.baseUrl}|${target.model}`;
      if (attemptedTargets.has(targetDedupKey)) continue;
      if (stateInfo.stateful && continuityPolicy === 'preserve' && primaryProvider && target.provider !== primaryProvider) {
        continuityUnportable = true;
        lastDegradedReason = 'continuity_unportable';
        skippedReasons.push(`${target.model}: skipped (continuity_unportable: ${stateInfo.reason})`);
        attempts.push({ provider: target.provider, model: target.model, status: null, errorClass: 'CONTINUITY_UNPORTABLE', latencyMs: 0, cooldownTriggered: false, skipped: true, reason: 'continuity_unportable' });
        recordEvent('config', `[${laneTag}] Skipped cross-provider ${target.model} (continuityPolicy=preserve for ${stateInfo.reason})`, { model: target.model, lane: lane.id, requestId });
        continue;
      }
      if (skipGeminiForThoughtSig && target.providerType === 'gemini') {
        skippedReasons.push(`${target.model}: skipped (non-Gemini tool history)`);
        continue;
      }
      if (target.unknownProvider) {
        lastDegradedReason = 'unknown_provider';
        skippedReasons.push(`${target.model}: skipped (unknown_provider "${target.unknownProvider}")`);
        attempts.push({ provider: target.unknownProvider, model: target.model, status: null, errorClass: ERROR_CLASSES.AUTH_CONFIG, latencyMs: 0, cooldownTriggered: false, skipped: true, reason: 'unknown_provider' });
        recordEvent('error', `[${laneTag}] Skipped ${target.model}: there is no provider "${target.unknownProvider}" in the config. Nothing was sent.`, { model: target.model, lane: lane.id, requestId, errorClass: ERROR_CLASSES.AUTH_CONFIG });
        continue;
      }
      if (!target.baseUrl) {
        skippedReasons.push(`${target.model}: missing base URL / account ID`);
        continue;
      }
      // Provider rules are checked before the call: a denied provider must never see the prompt.
      if (config.policy?.mode === 'enforce') {
        const { allowedProviders, deniedProviders } = config.policy.rules || {};
        const pre = evaluatePolicy({ ...config.policy, rules: { allowedProviders, deniedProviders } }, { provider: target.provider });
        if (!pre.ok) {
          policyBlock ||= pre;
          lastDegradedReason = 'policy_violation';
          const rule = pre.violations.map((v) => v.id || v).join(', ');
          skippedReasons.push(`${target.model}: skipped (policy: ${rule})`);
          attempts.push({ provider: target.provider, model: target.model, status: null, errorClass: 'POLICY_VIOLATION', latencyMs: 0, cooldownTriggered: false, skipped: true, reason: 'policy_violation' });
          recordEvent('config', `[${laneTag}] Skipped ${target.model} (policy: ${rule}). Nothing was sent.`, { model: target.model, lane: lane.id, requestId });
          continue;
        }
      }

      const targetCaps = getTargetCapabilities(target, lane);
      const outputMargin = Math.max(0, Number(payload.max_completion_tokens ?? payload.max_tokens ?? 0) || 0);
      const totalEstimated = (reqCaps?.estimatedTokens || 0) + outputMargin;
      if (Number.isFinite(targetCaps.contextWindow) && targetCaps.contextWindow > 0 && totalEstimated > targetCaps.contextWindow) {
        lastDegradedReason = 'context_window';
        skippedReasons.push(`${target.model}: skipped (context_window ${totalEstimated} > ${targetCaps.contextWindow})`);
        attempts.push({ provider: target.provider, model: target.model, status: null, errorClass: ERROR_CLASSES.CONTEXT_LENGTH, latencyMs: 0, cooldownTriggered: false, skipped: true, reason: 'context_window' });
        recordEvent('config', `[${laneTag}] Skipped ${target.model} (estimated ${totalEstimated} tokens > window ${targetCaps.contextWindow})`, { model: target.model, lane: lane.id, requestId });
        continue;
      }
      const compat = checkCapabilityCompatibility(targetCaps, reqCaps);
      let capDegradedReason = '';
      if (!compat.compatible) {
        if (capabilityPolicy === 'strict') {
          const reason = compat.reasons[0] || 'capability_mismatch';
          lastDegradedReason = reason;
          skippedReasons.push(`${target.model}: skipped (${reason})`);
          attempts.push({ provider: target.provider, model: target.model, status: null, errorClass: 'CAPABILITY_MISMATCH', latencyMs: 0, cooldownTriggered: false, skipped: true, reason });
          recordEvent('config', `[${laneTag}] Skipped ${target.model} (${reason}; strict policy)`, { model: target.model, lane: lane.id, requestId });
          continue;
        }
        capDegradedReason = compat.reasons[0] || 'capability_mismatch';
      }

      const targetCost = estimateTargetCost(target, lane, inputTokensForCost, outputMarginForCost);
      if (targetCost.known) {
        const exceedsMultiple = i > 0
          && Number.isFinite(lane.maxFallbackCostMultiple)
          && baselineCost !== null
          && baselineCost > 0
          && targetCost.estimatedCost > baselineCost * lane.maxFallbackCostMultiple;
        const exceedsSpend = Number.isFinite(lane.maxChainSpend)
          && (cumulativeEstimatedSpend + targetCost.estimatedCost) > lane.maxChainSpend;
        if (exceedsMultiple || exceedsSpend) {
          costBlocked = true;
          lastDegradedReason = 'fallback_cost_limit_exceeded';
          const detail = exceedsMultiple
            ? `est $${targetCost.estimatedCost.toFixed(6)} > ${lane.maxFallbackCostMultiple}x baseline $${baselineCost.toFixed(6)}`
            : `chain spend $${(cumulativeEstimatedSpend + targetCost.estimatedCost).toFixed(6)} > maxChainSpend $${lane.maxChainSpend.toFixed(6)}`;
          skippedReasons.push(`${target.model}: skipped (fallback_cost_limit_exceeded: ${detail})`);
          attempts.push({ provider: target.provider, model: target.model, status: null, errorClass: 'COST_LIMIT', latencyMs: 0, cooldownTriggered: false, skipped: true, reason: 'fallback_cost_limit_exceeded', estimatedCost: targetCost.estimatedCost });
          recordEvent('config', `[${laneTag}] Skipped ${target.model} (fallback_cost_limit_exceeded: ${detail})`, { model: target.model, lane: lane.id, requestId });
          continue;
        }
      }

      const activeCreds = selectCredentialsForTarget(target, now());
      if (activeCreds.usable.length === 0) {
        if (activeCreds.aggregatePromoted) {
          const aggDur = formatDurationSeconds(Math.max(0, activeCreds.earliestExpiry - now()) / 1000);
          skippedReasons.push(`${target.model}: all credentials cooling (${aggDur})`);
          attempts.push({ provider: target.provider, model: target.model, credentialId: null, status: null, errorClass: ERROR_CLASSES.QUOTA_EXHAUSTED, latencyMs: 0, cooldownTriggered: false, skipped: true, reason: 'all_credentials_cooling' });
          recordEvent('rate_limit', `[${laneTag}] All credentials cooling for ${target.model}; promoted aggregate cooldown (${aggDur})`, { model: target.model, lane: lane.id, requestId });
        } else {
          skippedReasons.push(`${target.model}: probe in flight`);
          attempts.push({ provider: target.provider, model: target.model, credentialId: null, status: null, errorClass: ERROR_CLASSES.RATE_LIMIT, latencyMs: 0, cooldownTriggered: false, skipped: true, reason: 'probe_in_flight' });
        }
        continue;
      }

      for (let cIdx = 0; cIdx < activeCreds.usable.length; cIdx += 1) {
        if (attemptedCount >= maxAttemptsCap) {
          skippedReasons.push(`maxAttempts (${maxAttemptsCap}) reached`);
          lastDegradedReason = lastDegradedReason || 'max_attempts_reached';
          break;
        }
        let cred = activeCreds.usable[cIdx];
        let credTarget = { ...target, apiKey: cred.key, credentialId: cred.id };
        let credKey = credentialCooldownKey(credTarget, cred.id);
        let hedgeWinnerCost = null;
        if (stateInfo.stateful && originPin && continuityPolicy === 'preserve') {
          const sameProv = credTarget.provider === originPin.provider;
          const sameCred = credKey === originPin.credentialKey;
          if (!sameProv || !sameCred) {
            continuityUnportable = true;
            lastDegradedReason = 'continuity_unportable';
            skippedReasons.push(`${credTarget.model}[${cred.id}]: skipped (cross_credential_continuity_unportable)`);
            attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: null, errorClass: 'CONTINUITY_UNPORTABLE', latencyMs: 0, cooldownTriggered: false, skipped: true, reason: 'cross_credential_continuity_unportable' });
            continue;
          }
        }
        const isHalfOpenProbe = Boolean(cred.isProbe);
        if (isHalfOpenProbe) probeInFlight.set(credKey, now() + PROBE_LEASE_MS);

        attemptedCount += 1;
        attemptedTargets.add(targetDedupKey);
        if (targetCost.known) cumulativeEstimatedSpend += targetCost.estimatedCost;
        const useAnthropicNative = Boolean(meta.anthropicPassthroughPayload && isAnthropicProvider(credTarget));
        const originCredAvailable = !originPin || (originPin.provider === credTarget.provider && originPin.credentialKey === credKey);
        const useOpenAINativeResponses = Boolean(
          meta.responsesPassthroughPayload
          && isOpenAIProvider(credTarget)
          && originCredAvailable
          && !bypassedModels.has(credTarget.model)
          && (cooldownUntil.get(credKey) || 0) <= now()
        );
        const outgoingBody = useAnthropicNative
          ? JSON.stringify({ ...meta.anthropicPassthroughPayload, model: credTarget.upstreamModel || credTarget.model })
          : useOpenAINativeResponses
            ? JSON.stringify({ ...meta.responsesPassthroughPayload, model: credTarget.upstreamModel || credTarget.model })
            : JSON.stringify(sanitizePayloadForTarget(payload, credTarget, lane, { placeholderSignatures }));
        const headers = { 'Content-Type': 'application/json' };
        if (useAnthropicNative) {
          headers['anthropic-version'] = '2023-06-01';
          if (credTarget.apiKey) headers['x-api-key'] = credTarget.apiKey;
        } else {
          if (credTarget.apiKey) headers.Authorization = `Bearer ${credTarget.apiKey}`;
          else if (authHeaderFallback) headers.Authorization = authHeaderFallback;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), lane.timeoutMs || 120_000);
        const attemptStarted = now();

        if (meta.idempotencyKey) {
          idempotencyLedger.update(meta.idempotencyKey, { transportState: 'sent', inferenceState: 'generating' });
        }
        let upstreamRes;
        try {
          const upstreamUrl = useAnthropicNative
            ? `${String(credTarget.baseUrl || '').replace(/\/+$/, '')}/messages`
            : useOpenAINativeResponses
              ? `${String(credTarget.baseUrl || '').replace(/\/+$/, '')}/responses`
              : `${credTarget.baseUrl}/chat/completions`;
          const canHedge = hedgeAfterMs > 0
            && !payload.stream
            && !stateInfo.stateful
            && !meta.idempotencyKey
            && i === 0
            && cIdx === 0
            && orderedCandidates.length > 1;
          if (!canHedge) {
            upstreamRes = await fetchImpl(upstreamUrl, { method: 'POST', headers, body: outgoingBody, signal: controller.signal });
          } else {
            const hedgeCandidate = orderedCandidates[1];
            const hedgeCreds = selectCredentialsForTarget(hedgeCandidate, now());
            const hedgeCred = hedgeCreds.usable[0] || null;
            const hedgeCostInfo = hedgeCred ? estimateTargetCost(hedgeCandidate, lane, inputTokensForCost, outputMarginForCost) : { known: false, estimatedCost: null };
            const maxSpendCap = Number.isFinite(Number(lane.maxChainSpend)) && Number(lane.maxChainSpend) > 0 ? Number(lane.maxChainSpend) : Infinity;
            const hedgeAllowedByCost = Boolean(hedgeCred) && (
              !hedgeCostInfo.known || (cumulativeEstimatedSpend + (Number(hedgeCostInfo.estimatedCost) || 0)) <= maxSpendCap
            );
            const hedgeAllowedByPolicy = !config.policy || evaluatePolicy(config.policy, {
              provider: hedgeCandidate.provider,
              requestCostUsd: hedgeCostInfo.known ? hedgeCostInfo.estimatedCost : undefined,
              baselineCostUsd: baselineCost,
            }).ok;
            if (!hedgeAllowedByCost || !hedgeAllowedByPolicy) {
              upstreamRes = await fetchImpl(upstreamUrl, { method: 'POST', headers, body: outgoingBody, signal: controller.signal });
            } else {
              const hedgeTarget = { ...hedgeCandidate, apiKey: hedgeCred.key, credentialId: hedgeCred.id };
              const hedgeController = new AbortController();
              const hedgeHeaders = { 'Content-Type': 'application/json' };
              if (hedgeTarget.apiKey) hedgeHeaders.Authorization = `Bearer ${hedgeTarget.apiKey}`;
              else if (authHeaderFallback) hedgeHeaders.Authorization = authHeaderFallback;
              const hedgeUrl = `${hedgeTarget.baseUrl}/chat/completions`;
              const hedgeBody = JSON.stringify(sanitizePayloadForTarget(payload, hedgeTarget, lane, { placeholderSignatures }));
              let hedgeTimer = null;
              let hedgeFired = false;
              let hedgeLossRecorded = false;
              const recordHedgeLoss = () => {
                if (!hedgeFired || hedgeLossRecorded) return;
                hedgeLossRecorded = true;
                const hc = hedgeCostInfo.known ? Number(hedgeCostInfo.estimatedCost) || 0 : 0;
                chainAttemptCosts.push({ provider: hedgeTarget.provider, model: hedgeTarget.model, usd: hc });
                recordPromHedge(lane.id, false);
              };
              const primaryPromise = fetchImpl(upstreamUrl, { method: 'POST', headers, body: outgoingBody, signal: controller.signal })
                .then((res) => ({ kind: 'primary', res }));
              const raced = await new Promise((resolve, reject) => {
                let settled = false;
                let primaryErr = null;
                let hedgeErr = null;
                let hedgeDone = true;
                primaryPromise.then(
                  (val) => {
                    if (hedgeTimer) clearTimeout(hedgeTimer);
                    if (!settled) {
                      settled = true;
                      if (hedgeFired) {
                        try { hedgeController.abort(); } catch {}
                        recordHedgeLoss();
                        hedgeEvidence = { fired: true, hedgeAfterMs, winner: 'primary', primaryModel: credTarget.model, hedgeModel: hedgeTarget.model };
                      }
                      resolve(val);
                    }
                  },
                  (err) => {
                    primaryErr = err;
                    if (hedgeTimer && !hedgeFired) {
                      clearTimeout(hedgeTimer);
                      if (!settled) { settled = true; reject(err); }
                    } else if (hedgeDone && !settled) {
                      settled = true;
                      recordHedgeLoss();
                      reject(primaryErr || hedgeErr);
                    }
                  }
                );
                hedgeTimer = setTimeout(() => {
                  if (settled) return;
                  hedgeFired = true;
                  hedgeDone = false;
                  if (hedgeCostInfo.known) cumulativeEstimatedSpend += hedgeCostInfo.estimatedCost;
                  fetchImpl(hedgeUrl, { method: 'POST', headers: hedgeHeaders, body: hedgeBody, signal: hedgeController.signal })
                    .then((res) => {
                      hedgeDone = true;
                      if (!settled) {
                        settled = true;
                        try { controller.abort(); } catch {}
                        const pc = targetCost && targetCost.known ? Number(targetCost.estimatedCost) || 0 : 0;
                        chainAttemptCosts.push({ provider: credTarget.provider, model: credTarget.model, usd: pc });
                        recordPromHedge(lane.id, true);
                        hedgeEvidence = { fired: true, hedgeAfterMs, winner: 'hedge', primaryModel: credTarget.model, hedgeModel: hedgeTarget.model };
                        resolve({ kind: 'hedge', res });
                      }
                    })
                    .catch((err) => {
                      hedgeDone = true;
                      hedgeErr = err;
                      if (primaryErr && !settled) {
                        settled = true;
                        recordHedgeLoss();
                        reject(primaryErr);
                      }
                    });
                }, hedgeAfterMs);
              });
              upstreamRes = raced.res;
              if (raced.kind === 'hedge') {
                credTarget = hedgeTarget;
                cred = hedgeCred;
                credKey = credentialCooldownKey(hedgeTarget, hedgeCred.id);
                hedgeWinnerCost = hedgeCostInfo;
              }
            }
          }
        } catch (err) {
          clearTimeout(timer);
          if (isHalfOpenProbe) probeInFlight.delete(credKey);
          if (meta.idempotencyKey) {
            idempotencyLedger.update(meta.idempotencyKey, { transportState: 'sent', inferenceState: 'unknown' });
            const ms = now() - attemptStarted;
            const cls = classifyUpstreamError({ status: 0, error: err });
            const errCode = extractErrorCode(err);
            const errDetail = formatErrorDetail(err);
            recordModelError(lane.id, credTarget.model);
            recordEvent('error', `[${laneTag}] ${cls.errorClass} on ${credTarget.model} (${ms}ms) with Idempotency-Key -> state UNKNOWN, not retrying: ${errDetail}`, { model: credTarget.model, credentialId: cred.id, ms, lane: lane.id, requestId, errorClass: cls.errorClass, ...(errCode ? { errorCode: errCode } : {}) });
            return {
              status: 502,
              headers: {
                'Content-Type': 'application/json',
                'X-Proxy-Lane': lane.id,
                'x-switch-request-id': requestId,
            'x-switch-trace-id': /^[0-9a-f]{32}$/.test(meta.traceId || '') ? meta.traceId : '',
                'x-switch-matched-by': matchedBy,
                'x-switch-degraded': 'true',
                'x-switch-degraded-reason': 'idempotency_state_unknown',
              },
              body: JSON.stringify({ error: { message: `Upstream connection failed after send; inferenceState is unknown (${errDetail})`, type: 'upstream_state_unknown', request_id: requestId, transportState: 'sent', inferenceState: 'unknown' } }),
              sse: false,
            };
          }
          const cls = classifyUpstreamError({ status: 0, error: err });
          const errCode = extractErrorCode(err);
          const errDetail = formatErrorDetail(err);
          lastDegradedReason = cls.reason;
          const ms = now() - attemptStarted;
          const netFailCost = targetCost && targetCost.known ? Number(targetCost.estimatedCost) || 0 : 0;
          chainAttemptCosts.push({ provider: credTarget.provider, model: credTarget.model, usd: netFailCost });
          attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: 0, errorClass: cls.errorClass, ...(errCode ? { errorCode: errCode } : {}), latencyMs: ms, cooldownTriggered: false, estimatedCost: netFailCost });
          recordModelError(lane.id, credTarget.model);
          skippedReasons.push(`${credTarget.model}: ${cls.reason}`);
          recordEvent('error', `[${laneTag}] ${cls.errorClass} on ${credTarget.model} (${ms}ms): ${errDetail}`, { model: credTarget.model, credentialId: cred.id, ms, lane: lane.id, requestId, errorClass: cls.errorClass, ...(errCode ? { errorCode: errCode } : {}) });
          lastErrorStatus = 502;
          lastErrorBody = JSON.stringify({ error: { message: `Upstream error (${credTarget.model}): ${errDetail}` } });
          break;
        }
        clearTimeout(timer);
        if (isHalfOpenProbe) probeInFlight.delete(credKey);

        if (upstreamRes.ok) {
          const activeTargetCost = hedgeWinnerCost || targetCost;
          if (isCascadeLane) {
            const respCt = String(upstreamRes.headers.get('content-type') || '');
            if (!respCt.includes('text/event-stream')) {
              const rawText = await upstreamRes.text();
              let parsedResp = null;
              try { parsedResp = JSON.parse(rawText); } catch {}
              const normResp = (() => {
                if (!parsedResp || typeof parsedResp !== 'object') {
                  return { text: rawText, toolCalls: [], finishReason: '', stopReason: '', status: '', incompleteReason: '', output: [] };
                }
                if (Array.isArray(parsedResp.choices) && parsedResp.choices[0]) {
                  const ch = parsedResp.choices[0];
                  const msg = ch.message || {};
                  const txt = typeof msg.content === 'string'
                    ? msg.content
                    : (Array.isArray(msg.content) ? msg.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('') : '');
                  return {
                    text: txt,
                    toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
                    finishReason: ch.finish_reason || '',
                    stopReason: '',
                    status: '',
                    incompleteReason: '',
                    output: [],
                  };
                }
                if (Array.isArray(parsedResp.content)) {
                  const textParts = parsedResp.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('');
                  const toolCalls = parsedResp.content.filter((b) => b && b.type === 'tool_use').map((b) => ({ name: b.name, arguments: b.input }));
                  return {
                    text: textParts,
                    toolCalls,
                    finishReason: '',
                    stopReason: parsedResp.stop_reason || '',
                    status: '',
                    incompleteReason: '',
                    output: [],
                  };
                }
                if (Array.isArray(parsedResp.output)) {
                  const textParts = [];
                  for (const item of parsedResp.output) {
                    if (item?.type === 'message' && Array.isArray(item.content)) {
                      for (const c of item.content) {
                        if (c?.type === 'output_text' || typeof c?.text === 'string') textParts.push(c.text || '');
                      }
                    }
                  }
                  return {
                    text: textParts.join(''),
                    toolCalls: parsedResp.output.filter((o) => o && o.type === 'function_call'),
                    finishReason: '',
                    stopReason: '',
                    status: parsedResp.status || '',
                    incompleteReason: parsedResp.incomplete_details?.reason || '',
                    output: parsedResp.output,
                  };
                }
                return { text: '', toolCalls: [], finishReason: '', stopReason: '', status: '', incompleteReason: '', output: [] };
              })();
              const evalRes = evaluateCascadeResponse(normResp, {
                cascadeConfig: lane.cascade || {},
                responseSchema: lane.responseSchema || payload?.response_format?.json_schema?.schema || null,
                responseFormat: payload?.response_format || null,
                toolPolicy: lane.toolPolicy || [],
                tier: i,
                committed: false,
              });
              recordPromCascadeAttempt(lane.id, i, evalRes.triggeredReason || 'accepted', evalRes.accepted);
              const maxSpendCap = Number.isFinite(Number(lane.maxChainSpend)) && Number(lane.maxChainSpend) > 0 ? Number(lane.maxChainSpend) : Infinity;
              let nextIdx = -1;
              let nextCandidate = null;
              let nextCostInfo = { known: false, estimatedCost: null };
              for (let j = i + 1; j < orderedCandidates.length; j += 1) {
                const cand = orderedCandidates[j];
                const cCost = estimateTargetCost(cand, lane, inputTokensForCost, outputMarginForCost);
                const polOk = !config.policy || evaluatePolicy(config.policy, {
                  provider: cand.provider,
                  requestCostUsd: cCost.known ? cCost.estimatedCost : undefined,
                  baselineCostUsd: baselineCost,
                }).ok;
                if (!polOk) {
                  skippedReasons.push(`${cand.model}: skipped (policy)`);
                  continue;
                }
                nextIdx = j;
                nextCandidate = cand;
                nextCostInfo = cCost;
                break;
              }
              const nextAllowedByCost = !nextCostInfo.known || (cumulativeEstimatedSpend + (Number(nextCostInfo.estimatedCost) || 0)) <= maxSpendCap;
              if (!evalRes.accepted && evalRes.escalated && cascadeEscalations < cascadeMaxEscalations && nextCandidate && nextAllowedByCost) {
                cascadeEscalations += 1;
                evalRes.escalatedTo = nextCandidate.model;
                lastCascadeEvidence = evalRes;
                const rejCost = activeTargetCost && activeTargetCost.known ? Number(activeTargetCost.estimatedCost) || 0 : 0;
                chainAttemptCosts.push({ provider: credTarget.provider, model: credTarget.model, usd: rejCost });
                const rejMs = now() - attemptStarted;
                attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, errorClass: `CASCADE_${String(evalRes.triggeredReason || 'REJECTED').toUpperCase()}`, latencyMs: rejMs, cooldownTriggered: false, estimatedCost: rejCost });
                skippedReasons.push(`${credTarget.model}: cascade ${evalRes.triggeredReason}`);
                recordEvent('error', `[${laneTag}] Cascade rejected ${credTarget.model} (${evalRes.triggeredReason}) → escalating to ${nextCandidate.model}`, { model: credTarget.model, lane: lane.id, requestId, cascade: evalRes });
                lastErrorStatus = 502;
                lastErrorBody = JSON.stringify({ error: { message: `Cascade rejected (${evalRes.triggeredReason})` } });
                i = nextIdx - 1;
                break;
              }
              lastCascadeEvidence = { ...evalRes, escalated: false, escalatedTo: null };
              upstreamRes = {
                ok: true,
                status: upstreamRes.status,
                headers: upstreamRes.headers,
                text: async () => rawText,
                json: async () => JSON.parse(rawText),
              };
            }
          }
          dailyQuotaCooldownKeys.delete(credKey);
          dailyQuotaCooldownKeys.delete(cooldownKey(credTarget));
          if (cooldownUntil.delete(credKey) || cooldownUntil.delete(cooldownKey(credTarget))) {
            persistCooldowns();
          }
          const ms = now() - attemptStarted;
          attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, errorClass: null, latencyMs: ms, cooldownTriggered: false });
          recordModelHit(lane.id, credTarget.model, ms);
          recordPromRequest(lane.id, credTarget.provider, credTarget.model, upstreamRes.status, 'none');
          if (activeTargetCost && activeTargetCost.known && activeTargetCost.estimatedCost > 0) {
            recordPromCost(lane.id, credTarget.provider, activeTargetCost.estimatedCost);
          }
          const winCost = activeTargetCost && activeTargetCost.known ? Number(activeTargetCost.estimatedCost) || 0 : 0;
          const abandonedCost = chainAttemptCosts.reduce((acc, c) => acc + (Number(c.usd) || 0), 0);
          const chainTotalCost = winCost + abandonedCost;
          ls.successfulRequests += 1;
          ls.attemptCostUsdTotal += chainTotalCost;
          ls.abandonedAttemptCostUsd += abandonedCost;
          ls.costPerSuccessUsd = ls.successfulRequests > 0 ? ls.attemptCostUsdTotal / ls.successfulRequests : 0;
          for (const fc of chainAttemptCosts) {
            recordPromAttemptCost(lane.id, fc.provider, fc.model, 'failover', fc.usd);
          }
          recordPromAttemptCost(lane.id, credTarget.provider, credTarget.model, 'success', winCost);
          const costBreakdown = {
            attemptCostUsd: Number(winCost.toFixed(6)),
            chainTotalCostUsd: Number(chainTotalCost.toFixed(6)),
            abandonedCostUsd: Number(abandonedCost.toFixed(6)),
            basis: 'estimated',
          };
          const costInfo = { winCost, abandonedCost };
          digestState.successes += 1;
          ls.lastActiveModel = credTarget.model;
          lastActiveModel = credTarget.model;

          const transport = [
            payload.stream ? 'stream' : payload.response_format ? 'json' : 'chat',
            Array.isArray(payload.tools) && payload.tools.length ? 'tools' : '',
          ].filter(Boolean).join('+');

          if (credTarget.isLocalFallback) {
            maybeSendCriticalAlert(`ollama_fallback:${lane.id}`, `Local fallback used (${lane.label})`, `Cloud targets were unavailable for "${lane.label}"; served by local Ollama (${credTarget.model}).`, skippedReasons);
          }

          const inboundDialect = meta.anthropicPassthroughPayload
            ? 'anthropic-messages'
            : (reqDialect === 'responses' ? 'openai-responses' : 'openai-chat');
          const isTranslated = inboundDialect === 'anthropic-messages'
            ? !useAnthropicNative
            : (inboundDialect === 'openai-responses' ? !useOpenAINativeResponses : false);
          const isFallback = i > 0 || cIdx > 0;
          const isDegraded = isFallback || Boolean(credTarget.isLocalFallback) || Boolean(capDegradedReason);
          const degradedReason = isDegraded ? (capDegradedReason || lastDegradedReason || (credTarget.isLocalFallback ? 'local_fallback' : 'fallback')) : '';

          let affinityOutcome = 'none';
          if (sessionAffinityKey) {
            if (affinityPin && credTarget.model === affinityPin.model && credTarget.baseUrl === affinityPin.baseUrl) {
              affinityOutcome = 'hit';
            } else if (affinityPin) {
              affinityOutcome = 'broken';
            } else {
              affinityOutcome = 'miss';
            }
            affinityStore.set(sessionAffinityKey, {
              baseUrl: credTarget.baseUrl,
              model: credTarget.model,
              credentialId: safeCredentialId(cred.id),
              provider: credTarget.provider,
            });
          }
          const decNow = now();
          const stratMeta = getLaneStrategyMeta(lane, decNow);
          const targetStates = buildTargetStates(lane, decNow);
          const mStatsForDec = getLaneModelStats(lane.id);
          const decisionCooldowns = [];
          for (const [cdKeyRaw, cdUntil] of cooldownUntil.entries()) {
            if (cdUntil > decNow) {
              decisionCooldowns.push({
                key: sanitizeCooldownKey(cdKeyRaw),
                remainingSeconds: Math.max(1, Math.ceil((cdUntil - decNow) / 1000)),
              });
            }
          }
          const decision = {
            selected: {
              provider: credTarget.provider,
              model: credTarget.model,
              credentialId: safeCredentialId(cred.id),
            },
            strategy: stratMeta.strategy,
            inputs: {
              router: {
                matchedBy,
                matchedRule: meta.matchedRule || null,
                taskHint: taskHint || null,
              },
              candidates: targetStates.slice(0, 50).map((ts) => ({
                provider: ts.provider,
                model: ts.model,
                status: ts.status === 'ready' ? 'eligible' : ts.status,
                skipReason: ts.status === 'bypassed' ? 'bypassed' : (ts.status === 'cooldown' ? 'cooldown' : null),
              })),
              capability: {
                policy: capabilityPolicy,
                reasonsPerTarget: {},
              },
              contextFloor: {
                floor: computeLaneContextFloor(lane) || 0,
                requestEstimate: (reqCaps?.estimatedTokens || 0) + outputMarginForCost,
                skippedTargets: [],
              },
              catalogSha256: config.catalogProvenance?.sha256 || null,
              ...(config.statusMonitor?.enabled ? { providerStatus: statusMonitor.getSnapshot() } : {}),
              ...(lastCascadeEvidence ? { cascade: lastCascadeEvidence } : {}),
              ...(hedgeEvidence ? { hedge: hedgeEvidence } : {}),
              ...(config.policy ? {
                policy: evaluatePolicy(config.policy, {
                  provider: credTarget.provider,
                  requestCostUsd: costBreakdown.chainTotalCostUsd,
                  costBreakdown,
                  baselineCostUsd: baselineCost,
                  abandonedAttemptCostUsd: ls.abandonedAttemptCostUsd,
                  attemptCostUsdTotal: ls.attemptCostUsdTotal,
                  diversity: auditChainDiversity(resolveLaneTargets(lane), { laneId: lane.id }),
                  cascadeConfig: lane.cascade || {},
                }),
              } : {}),
              affinity: {
                state: affinityOutcome,
                key: sanitizeAffinityKey(sessionAffinityKey),
              },
              cooldowns: decisionCooldowns.slice(0, 50),
              strategy: {
                name: stratMeta.strategy,
                coldStart: stratMeta.coldStart,
                effectiveStrategy: stratMeta.effectiveStrategy,
                samples: targetStates.map((ts) => {
                  const tS = targetLatencySamples.get(`${lane.id}|${ts.model}`) || [];
                  const msRec = mStatsForDec.get(ts.model) || { hits: 0, errors: 0 };
                  const tot = Math.max(1, (msRec.hits || 0) + (msRec.errors || 0));
                  const p50 = computeMedianMs(tS);
                  return {
                    model: ts.model,
                    sampleCount: tS.length,
                    p50Ms: Number.isFinite(p50) ? Math.round(p50) : null,
                    errorRate: Number(((msRec.errors || 0) / tot).toFixed(4)),
                  };
                }),
              },
            },
          };

          if (Buffer.byteLength(JSON.stringify(decision.inputs), 'utf8') > 16_384) {
            if (Array.isArray(decision.inputs.candidates)) decision.inputs.candidates = decision.inputs.candidates.slice(0, 10);
            if (Array.isArray(decision.inputs.cooldowns)) decision.inputs.cooldowns = decision.inputs.cooldowns.slice(0, 10);
            decision.inputs.truncated = true;
          }

          emitJsonlLog({
            requestId,
            channel: lane.id,
            matchedBy,
            provider: credTarget.provider,
            modelUsed: credTarget.model,
            credentialId: safeCredentialId(cred.id),
            fallback: isFallback,
            chainIndex: i,
            degraded: isDegraded,
            degradedReason,
            attempts,
            decision,
            ...(logBodies ? { requestBody: payload } : {}),
          });
          const reqTraceId = /^[0-9a-f]{32}$/.test(meta.traceId || '') ? meta.traceId : crypto.randomBytes(16).toString('hex');
          otlpExporter.recordRequestTrace({
            traceId: reqTraceId,
            requestId,
            channel: lane.id,
            matchedBy,
            startTimeMs: traceStartedMs,
            endTimeMs: now(),
            status: upstreamRes.status,
            degraded: isDegraded,
            degradedReason,
            clientName: clientLabel,
            attempts,
            decision,
          });
          recordTraceEntry({
            traceId: reqTraceId,
            requestId,
            channel: lane.id,
            matchedBy,
            status: upstreamRes.status,
            degraded: isDegraded,
            degradedReason,
            attempts,
            decision,
            createdAt: new Date(now()).toISOString(),
          });

          let ev;
          if (isFallback) {
            if (attempts.length > 1) {
              const prevAtt = attempts[attempts.length - 2];
              recordPromFailover(`${prevAtt?.provider || 'unknown'}/${prevAtt?.model || 'unknown'}`, `${credTarget.provider}/${credTarget.model}`);
            }
            const cloMs = computeContinuityLatencyOverheadMs(attempts);
            const cprThreshold = Number.isFinite(Number(lane.cprThreshold)) ? Math.max(0, Math.min(1, Number(lane.cprThreshold))) : 0.5;
            ls.failovers += 1;
            ls.cloMsTotal = Number(ls.cloMsTotal || 0) + cloMs;
            cloSamplesSec.push(Math.max(0, cloMs / 1000));
            if (cloSamplesSec.length > DEFAULT_RING_BUFFER_MAX) cloSamplesSec.shift();
            digestState.failovers += 1;
            lastSwapAt = new Date(now()).toISOString();
            const handoffNote = skippedReasons.length > 0
              ? `Handed off to ${credTarget.model} after ${skippedReasons[0]}`
              : `Handed off to ${credTarget.model}`;
            ev = recordEvent('failover', `[${laneTag}] failover to ${credTarget.model} (${ms}ms, ${transport}) [after ${skippedReasons.join(', ')}]`, { model: credTarget.model, credentialId: safeCredentialId(cred.id), ms, lane: lane.id, taskHint, ...(clientLabel ? { client: clientLabel } : {}), requestId, matchedBy, degraded: isDegraded, degradedReason, attempts, decision, costBreakdown, cpr_score: null, cpr_outcome: null, cpr_threshold: cprThreshold, cloMs, handoffNote });
          } else {
            ev = recordEvent('success', `[${laneTag}] → ${credTarget.model} (${ms}ms, ${transport})`, { model: credTarget.model, credentialId: safeCredentialId(cred.id), ms, lane: lane.id, taskHint, ...(clientLabel ? { client: clientLabel } : {}), requestId, matchedBy, degraded: isDegraded, degradedReason, attempts, decision, costBreakdown, cpr_score: null, cloMs: 0 });
          }
          recordCapacityUsage(credTarget.provider, credTarget.model, cred.id, { requests: 1, tokens: 0 });

          const resHeaders = {
            'Content-Type': upstreamRes.headers.get('content-type') || 'application/json',
            'X-Proxy-Model': credTarget.model,
            'X-Proxy-Lane': lane.id,
            'x-switch-request-id': requestId,
            'x-switch-trace-id': /^[0-9a-f]{32}$/.test(meta.traceId || '') ? meta.traceId : '',
            'x-switch-matched-by': matchedBy,
            'x-switch-provider': credTarget.provider,
            'x-switch-model-used': credTarget.model,
            'x-switch-credential-id': cred.id,
            'x-switch-fallback': String(isFallback),
            'x-switch-chain-index': String(i),
            'x-switch-degraded': String(isDegraded),
            'x-switch-inbound-dialect': inboundDialect,
            'x-switch-translated': String(isTranslated),
          };
          let continuity = 'preserved';
          let continuityReason = '';
          if (reasoningStateDropped && isFallback) {
            continuity = 'degraded';
            continuityReason = 'reasoning_state_dropped';
          } else if (stateInfo.stateful && continuityPolicy === 'best-effort' && primaryProvider && credTarget.provider !== primaryProvider) {
            continuity = 'degraded';
            continuityReason = stateInfo.reason;
          }

          resHeaders['x-switch-affinity'] = affinityOutcome;
          resHeaders['x-switch-continuity'] = continuity;
          if (ev) ev.affinity = affinityOutcome;
          if (continuityReason) resHeaders['x-switch-continuity-reason'] = continuityReason;
          if (ev) {
            ev.continuity = continuity;
            if (continuityReason) ev.continuityReason = continuityReason;
          }
          if (degradedReason) resHeaders['x-switch-degraded-reason'] = degradedReason;
          if (ev && ev.handoffNote) resHeaders['x-switch-handoff-note'] = String(ev.handoffNote).replace(/[\r\n]+/g, ' ').slice(0, 200);
          if (upstreamRes.headers.get('cache-control')) resHeaders['Cache-Control'] = upstreamRes.headers.get('cache-control');

          if (decision.inputs.policy) {
            const pol = decision.inputs.policy;
            if (Array.isArray(pol.warnings) && pol.warnings.length > 0) {
              resHeaders['x-switch-policy-warning'] = pol.warnings.map((w) => w.id).join(',');
            }
            if (!pol.ok) {
              const violIds = (pol.violations || []).map((v) => v.id).join(',');
              recordEvent('error', `[${laneTag}] Request blocked by policy (${violIds})`, { lane: lane.id, requestId, status: 403, errorClass: 'POLICY_VIOLATION', policyViolations: (pol.violations || []).map((v) => v.id || v) });
              return {
                status: 403,
                headers: {
                  'Content-Type': 'application/json',
                  'X-Proxy-Lane': lane.id,
                  'x-switch-request-id': requestId,
                  'x-switch-policy-violation': violIds,
                  'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
                },
                body: JSON.stringify({
                  error: {
                    message: `Request blocked by policy (${violIds})`,
                    type: 'policy_violation',
                    policyHash: pol.policyHash,
                    violations: pol.violations,
                  },
                }),
                sse: false,
              };
            }
          }
          const isSse = resHeaders['Content-Type'].includes('text/event-stream');
          let sseState = null;
          if (isSse && upstreamRes.body && typeof upstreamRes.body.getReader === 'function') {
            const doStripThought = lane.features?.stripThoughtTags !== false;
            const probeDialect = useAnthropicNative
              ? 'anthropic-messages'
              : (useOpenAINativeResponses ? 'openai-responses' : 'openai-chat');
            sseState = await probeSseBeforeCommit(upstreamRes, { doStripThought, dialect: probeDialect });
            if (isCascadeLane && sseState.committed) {
              const committedCascade = { tier: i, evaluatedRules: [], triggeredReason: null, schemaErrors: [], accepted: true, escalated: false, escalatedTo: null, committed: true };
              lastCascadeEvidence = committedCascade;
              decision.inputs.cascade = committedCascade;
              recordPromCascadeAttempt(lane.id, i, 'accepted', true);
            }
            if (!sseState.committed) {
              try { Promise.resolve(sseState.reader?.cancel?.()).catch(() => {}); } catch {}
              if (sseState.reasoningDropped) reasoningStateDropped = true;
              lastDegradedReason = sseState.reason;
              if (isCascadeLane) {
                const emptyEv = {
                  tier: i,
                  evaluatedRules: ['empty_output'],
                  triggeredReason: 'empty_output',
                  schemaErrors: [],
                  accepted: false,
                  escalated: i < orderedCandidates.length - 1,
                  escalatedTo: i < orderedCandidates.length - 1 ? orderedCandidates[i + 1]?.model || null : null,
                  committed: false,
                };
                lastCascadeEvidence = emptyEv;
                decision.inputs.cascade = emptyEv;
                recordPromCascadeAttempt(lane.id, i, 'empty_output', false);
              }
              const failMs = now() - attemptStarted;
              recordModelError(lane.id, credTarget.model);
              if (!(isCascadeLane && sseState.reason === 'empty_stream')) {
                cooldownUntil.set(cooldownKey(credTarget), now() + applyCooldownJitter(Math.max(5000, Math.min(30_000, Number(config.cooldown503Ms) || 30_000))));
                persistCooldowns();
              }
              const sseFailCost = targetCost && targetCost.known ? Number(targetCost.estimatedCost) || 0 : 0;
              chainAttemptCosts.push({ provider: credTarget.provider, model: credTarget.model, usd: sseFailCost });
              attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: 502, errorClass: ERROR_CLASSES.TRANSIENT_UPSTREAM, latencyMs: failMs, cooldownTriggered: true, reason: sseState.reason, estimatedCost: sseFailCost });
              skippedReasons.push(`${credTarget.model}: ${sseState.reason}`);
              recordEvent('error', `[${laneTag}] Stream failed before commit on ${credTarget.model} (${sseState.reason}): ${sseState.errorMessage}`, { model: credTarget.model, credentialId: cred.id, ms: failMs, lane: lane.id, requestId, errorClass: ERROR_CLASSES.TRANSIENT_UPSTREAM });
              lastErrorStatus = 502;
              lastErrorBody = JSON.stringify({ error: { message: `Stream failed before commit (${credTarget.model}): ${sseState.errorMessage}`, type: sseState.reason } });
              break;
            }
          }
          return {
            status: upstreamRes.status,
            headers: resHeaders,
            sse: isSse,
            sseState,
            upstreamRes,
            target: credTarget,
            ev,
            ms,
            requestPreview,
            rawPayload: payload,
            requestId,
            matchedBy,
            attempts,
            costInfo,
          };
        }

        const attemptMs = now() - attemptStarted;
        const errorText = await upstreamRes.text();
        lastErrorStatus = upstreamRes.status;
        lastErrorBody = errorText;
        lastContentType = upstreamRes.headers.get('content-type') || 'application/json';

        if (upstreamRes.status === 400 && errorText.includes('thought_signature') && credTarget.providerType === 'gemini' && !placeholderSignatures) {
          // Same model once more, with the placeholder. A second refusal skips Gemini, below.
          placeholderSignatures = true;
          attemptedCount -= 1;
          recordEvent('config', `[${laneTag}] ${credTarget.model} needs a thought_signature that another model did not give → retrying with the placeholder from Google`, { model: credTarget.model, lane: lane.id, requestId });
          cIdx -= 1;
          continue;
        }

        if (upstreamRes.status === 400 && errorText.includes('thought_signature') && i < candidates.length - 1) {
          skipGeminiForThoughtSig = true;
          lastDegradedReason = 'missing_thought_signature';
          attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: 400, errorClass: ERROR_CLASSES.INVALID_REQUEST, latencyMs: attemptMs, cooldownTriggered: false });
          skippedReasons.push(`${credTarget.model}: missing thought_signature`);
          recordEvent('error', `[${laneTag}] ${credTarget.model} missing thought_signature → skipping Gemini targets`, { model: credTarget.model, status: 400, lane: lane.id, requestId });
          break;
        }

        const cls = classifyUpstreamError({
          status: upstreamRes.status,
          bodyText: errorText,
          headers: upstreamRes.headers,
          cooldownOn503: config.cooldownOn503 !== false,
        });
        lastDegradedReason = cls.reason;

        if (cls.errorClass === ERROR_CLASSES.QUOTA_EXHAUSTED || cls.errorClass === ERROR_CLASSES.RATE_LIMIT) {
          ls.rateLimitsHit += 1;
          digestState.rateLimits += 1;
          recordModelError(lane.id, credTarget.model);
          const isQuota = cls.errorClass === ERROR_CLASSES.QUOTA_EXHAUSTED;
          const maxQuotaCd = Math.max(MAX_COOLDOWN_TTL_MS, Number(config.maxQuotaCooldownMs) || MAX_QUOTA_COOLDOWN_TTL_MS);
          const fallbackQuotaCd = Math.max(1000, Number(config.quotaCooldownMs) || MAX_COOLDOWN_TTL_MS);
          const rawRetryMs = isQuota
            ? parseRetryAfterMs(upstreamRes.headers.get('retry-after'), fallbackQuotaCd, errorText, { maxCooldownMs: maxQuotaCd })
            : parseRetryAfterMs(upstreamRes.headers.get('retry-after'), credTarget.cooldownMs, errorText);
          const dailyFloorMs = Math.min(fallbackQuotaCd, 900_000);
          const resetHintMs = (isQuota && cls.quotaWindow === 'daily' && config.alignDailyQuotaToUtcReset)
            ? parseResetHeaderMs(upstreamRes.headers)
            : null;
          const rawUtcResetMs = (isQuota && cls.quotaWindow === 'daily' && config.alignDailyQuotaToUtcReset)
            ? Math.min(maxQuotaCd, Math.max(0, Date.parse(nextUtcResetIso(now())) - now()))
            : 0;
          const utcResetMs = rawUtcResetMs > 20 * 3_600_000
            ? Math.min(rawUtcResetMs, dailyFloorMs * 2)
            : rawUtcResetMs;
          const hasRetryAfterHeader = Boolean(upstreamRes.headers.get('retry-after'));
          const retryMs = (isQuota && cls.quotaWindow === 'daily')
            ? (resetHintMs !== null
                ? Math.min(maxQuotaCd, Math.max(120_000, resetHintMs, hasRetryAfterHeader ? rawRetryMs : 0))
                : (!hasRetryAfterHeader && rawUtcResetMs > 20 * 3_600_000
                    ? Math.max(dailyFloorMs, utcResetMs)
                    : Math.max(rawRetryMs, dailyFloorMs, utcResetMs)))
            : rawRetryMs;
          const hitAt = now();
          cooldownUntil.set(credKey, hitAt + retryMs);
          credentialLastFailed.set(credKey, hitAt);
          const promoted = maybePromoteAggregateCooldown(credTarget, hitAt);
          if (isQuota && cls.quotaWindow === 'daily') {
            dailyQuotaCooldownKeys.add(credKey);
            if (promoted) dailyQuotaCooldownKeys.add(cooldownKey(credTarget));
          }
          persistCooldowns();
          const providerErrorCode = extractUpstreamErrorCode(errorText);
          const rlFailCost = targetCost && targetCost.known ? Number(targetCost.estimatedCost) || 0 : 0;
          chainAttemptCosts.push({ provider: credTarget.provider, model: credTarget.model, usd: rlFailCost });
          attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, errorClass: cls.errorClass, ...(providerErrorCode ? { errorCode: providerErrorCode } : {}), quotaWindow: cls.quotaWindow, latencyMs: attemptMs, cooldownTriggered: true, estimatedCost: rlFailCost });
          const durLabel = formatDurationSeconds(retryMs / 1000);
          const windowNote = isQuota
            ? (cls.quotaWindow === 'daily' ? 'daily quota reset' : 'quota exhausted')
            : (cls.quotaWindow === 'minute' ? 'per-minute rate limit' : 'rate limit');
          const codeNote = providerErrorCode ? `, code=${providerErrorCode}` : '';
          const label = isQuota ? 'Quota exhausted' : 'Rate limit';
          skippedReasons.push(`${credTarget.model}[${cred.id}]: ${upstreamRes.status} (${durLabel}, ${windowNote}${codeNote})`);
          recordEvent('rate_limit', `[${laneTag}] ${label} (${upstreamRes.status}, ${windowNote}${codeNote}) on ${credTarget.model} [${cred.id}] → cooldown ${durLabel}${promoted ? ' (all creds cooling)' : ''}`, { model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, lane: lane.id, ...(clientLabel ? { client: clientLabel } : {}), requestId, errorClass: cls.errorClass, ...(providerErrorCode ? { errorCode: providerErrorCode } : {}), quotaWindow: cls.quotaWindow });
          void maybeTriggerAsyncJudge(lane, credTarget, retryMs, hitAt, requestId);
          if (cIdx < activeCreds.usable.length - 1) continue;
          break;
        }

        if (cls.errorClass === ERROR_CLASSES.AUTH_CONFIG && (i < candidates.length - 1 || cIdx < activeCreds.usable.length - 1)) {
          recordModelError(lane.id, credTarget.model);
          const authCd = applyCooldownJitter(3_600_000);
          const isKeyScoped = upstreamRes.status === 401 || upstreamRes.status === 403;
          const cdKey = isKeyScoped && (credTarget.credentials?.length || 0) > 1 ? credKey : cooldownKey(credTarget);
          const hitAt = now();
          cooldownUntil.set(cdKey, hitAt + authCd);
          if (isKeyScoped) {
            credentialLastFailed.set(credKey, hitAt);
            maybePromoteAggregateCooldown(credTarget, hitAt);
          }
          persistCooldowns();
          attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, errorClass: cls.errorClass, latencyMs: attemptMs, cooldownTriggered: true });
          skippedReasons.push(`${credTarget.model}[${cred.id}]: HTTP ${upstreamRes.status} (1h cooldown)`);
          recordEvent('error', `[${laneTag}] HTTP ${upstreamRes.status} on ${credTarget.model} [${cred.id}] → cooldown 1h, failing over`, { model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, lane: lane.id, requestId, errorClass: cls.errorClass });
          maybeSendCriticalAlert(`err_${upstreamRes.status}:${credTarget.model}:${cred.id}`, `HTTP ${upstreamRes.status} on ${credTarget.model}`, `Placed ${credTarget.model} (${cred.id}) in 1h cooldown.`, [`Lane: ${lane.label}`, errorText.replace(/\s+/g, ' ').slice(0, 220)]);
          if (isKeyScoped && cIdx < activeCreds.usable.length - 1) continue;
          break;
        }

        // A backup model can refuse what the first model accepts, so its refusal does not end the request.
        // The first model of the lane still fails fast: there the request itself is the likely problem.
        const isBackupModel = i > 0 || (Array.isArray(lane.models) && lane.models.length > 0 && lane.models[0] !== credTarget.model);
        if (cls.errorClass === ERROR_CLASSES.INVALID_REQUEST && isBackupModel && i < candidates.length - 1) {
          recordModelError(lane.id, credTarget.model);
          attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, errorClass: cls.errorClass, latencyMs: attemptMs, cooldownTriggered: false });
          skippedReasons.push(`${credTarget.model}: HTTP ${upstreamRes.status} (request refused)`);
          recordEvent('error', `[${laneTag}] INVALID_REQUEST (${upstreamRes.status}) from ${credTarget.model}: ${errorText.replace(/\s+/g, ' ').slice(0, 240)} → trying next`, { model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, lane: lane.id, requestId, errorClass: cls.errorClass });
          break;
        }

        if (!cls.shouldFailover) {
          ls.failedRequests += 1;
          digestState.failures += 1;
          recordModelError(lane.id, credTarget.model);
          attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, errorClass: cls.errorClass, latencyMs: attemptMs, cooldownTriggered: false });
          emitJsonlLog({ requestId, channel: lane.id, matchedBy, provider: credTarget.provider, modelUsed: credTarget.model, credentialId: cred.id, fallback: i > 0 || cIdx > 0, chainIndex: i, degraded: false, degradedReason: '', attempts, ...(logBodies ? { requestBody: payload } : {}) });
          recordEvent('error', `[${laneTag}] ${cls.errorClass} (${upstreamRes.status}) from ${credTarget.model}: ${errorText.replace(/\s+/g, ' ').slice(0, 240)}`, { model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, lane: lane.id, requestId, errorClass: cls.errorClass, attempts });
          return {
            status: upstreamRes.status,
            headers: {
              'Content-Type': lastContentType,
              'X-Proxy-Model': credTarget.model,
              'X-Proxy-Lane': lane.id,
              'x-switch-request-id': requestId,
            'x-switch-trace-id': /^[0-9a-f]{32}$/.test(meta.traceId || '') ? meta.traceId : '',
              'x-switch-matched-by': matchedBy,
              'x-switch-provider': credTarget.provider,
              'x-switch-model-used': credTarget.model,
              'x-switch-credential-id': cred.id,
              'x-switch-fallback': String(i > 0 || cIdx > 0),
              'x-switch-chain-index': String(i),
              'x-switch-degraded': 'false',
            },
            body: errorText,
            sse: false,
          };
        }

        recordModelError(lane.id, credTarget.model);
        const shortCooldown = Boolean(cls.shouldCooldown && cls.cooldownKind === 'short');
        const genFailCost = targetCost && targetCost.known ? Number(targetCost.estimatedCost) || 0 : 0;
        chainAttemptCosts.push({ provider: credTarget.provider, model: credTarget.model, usd: genFailCost });
        attempts.push({ provider: credTarget.provider, model: credTarget.model, credentialId: cred.id, status: upstreamRes.status, errorClass: cls.errorClass, latencyMs: attemptMs, cooldownTriggered: shortCooldown, estimatedCost: genFailCost });
        if (shortCooldown) {
          const cdMs = applyCooldownJitter(Math.max(1000, Number(config.cooldown503Ms) || 30_000));
          const durLabel = formatDurationSeconds(cdMs / 1000);
          // A failed second check of an Assistant answer must not pause the model for the next question.
          if (!meta.quiet) cooldownUntil.set(cooldownKey(credTarget), now() + cdMs);
          persistCooldowns();
          skippedReasons.push(`${credTarget.model}: HTTP ${upstreamRes.status} (${durLabel})`);
          recordEvent('error', `[${laneTag}] Upstream ${upstreamRes.status} on ${credTarget.model} → cooldown ${durLabel}, trying next`, { model: credTarget.model, status: upstreamRes.status, lane: lane.id, taskHint, requestId, errorClass: cls.errorClass });
        } else {
          skippedReasons.push(`${credTarget.model}: HTTP ${upstreamRes.status}`);
          recordEvent('error', `[${laneTag}] Upstream ${upstreamRes.status} on ${credTarget.model}, trying next`, { model: credTarget.model, status: upstreamRes.status, lane: lane.id, taskHint, requestId, errorClass: cls.errorClass });
        }
        break;
      }
    }

    const failedTotalUsd = chainAttemptCosts.reduce((acc, c) => acc + (Number(c.usd) || 0), 0);
    ls.failedRequests += 1;
    ls.attemptCostUsdTotal += failedTotalUsd;
    ls.failedRequestCostUsd += failedTotalUsd;
    ls.costPerSuccessUsd = ls.successfulRequests > 0 ? ls.attemptCostUsdTotal / ls.successfulRequests : 0;
    for (const fc of chainAttemptCosts) {
      recordPromAttemptCost(lane.id, fc.provider, fc.model, 'failed', fc.usd);
    }
    digestState.failures += 1;
    const exhTraceId = /^[0-9a-f]{32}$/.test(meta.traceId || '') ? meta.traceId : crypto.randomBytes(16).toString('hex');
    const exhStatus = (lane.onExhausted === 'return_503' || (capabilityPolicy === 'strict' && attemptedCount === 0)) ? 503 : lastErrorStatus;
    recordPromRequest(lane.id, attempts[attempts.length - 1]?.provider || 'none', attempts[attempts.length - 1]?.model || 'none', exhStatus, lastDegradedReason || attempts[attempts.length - 1]?.errorClass || 'unknown');
    otlpExporter.recordRequestTrace({ traceId: exhTraceId, requestId, channel: lane.id, matchedBy, startTimeMs: traceStartedMs, endTimeMs: now(), status: exhStatus, degraded: true, degradedReason: lastDegradedReason || 'exhausted', clientName: clientLabel, attempts });
    recordTraceEntry({ traceId: exhTraceId, requestId, channel: lane.id, matchedBy, status: exhStatus, degraded: true, degradedReason: lastDegradedReason || 'exhausted', attempts, createdAt: new Date(now()).toISOString() });
    emitJsonlLog({ requestId, traceId: exhTraceId, channel: lane.id, matchedBy, provider: null, modelUsed: null, fallback: false, degraded: true, degradedReason: lastDegradedReason || 'exhausted', attempts, ...(logBodies ? { requestBody: payload } : {}) });
    if (continuityUnportable && stateInfo.stateful && continuityPolicy === 'preserve') {
      return {
        status: 409,
        headers: {
          'Content-Type': 'application/json',
          'X-Proxy-Lane': lane.id,
          'x-switch-request-id': requestId,
          'x-switch-matched-by': matchedBy,
          'x-switch-fallback': 'false',
          'x-switch-degraded': 'true',
          'x-switch-degraded-reason': 'continuity_unportable',
          'x-switch-continuity': 'lost',
          'x-switch-continuity-reason': stateInfo.reason,
        },
        body: JSON.stringify({ error: { message: `Cross-provider failover blocked for stateful request (${stateInfo.reason}) under continuityPolicy=preserve`, type: 'continuity_unportable', request_id: requestId, reason: stateInfo.reason } }),
        sse: false,
      };
    }
    if (policyBlock && attemptedCount === 0) {
      const violIds = policyBlock.violations.map((v) => v.id || v).join(', ');
      recordEvent('error', `[${laneTag}] Request blocked by policy (${violIds})`, { lane: lane.id, requestId, status: 403, errorClass: 'POLICY_VIOLATION', policyViolations: policyBlock.violations.map((v) => v.id || v) });
      return {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          'X-Proxy-Lane': lane.id,
          'x-switch-request-id': requestId,
          'x-switch-matched-by': matchedBy,
          'x-switch-fallback': 'false',
          'x-switch-policy-violation': policyBlock.violations.map((v) => v.id || v).join(','),
          'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
        },
        body: JSON.stringify({ error: { message: `Request blocked by policy (${policyBlock.violations.map((v) => v.id || v).join(', ')})`, type: 'policy_violation', policyHash: policyBlock.policyHash, violations: policyBlock.violations, request_id: requestId } }),
        sse: false,
      };
    }
    if (costBlocked && (attemptedCount === 0 || lastDegradedReason === 'fallback_cost_limit_exceeded')) {
      return {
        status: 502,
        headers: {
          'Content-Type': 'application/json',
          'X-Proxy-Lane': lane.id,
          'x-switch-request-id': requestId,
          'x-switch-matched-by': matchedBy,
          'x-switch-fallback': 'false',
          'x-switch-degraded': 'true',
          'x-switch-degraded-reason': 'fallback_cost_limit_exceeded',
        },
        body: JSON.stringify({ error: { message: `Fallback cost limit exceeded for lane "${lane.id}"`, type: 'fallback_cost_limit_exceeded', request_id: requestId, estimatedSpend: cumulativeEstimatedSpend } }),
        sse: false,
      };
    }
    if (lane.onExhausted === 'return_503' || (capabilityPolicy === 'strict' && attemptedCount === 0)) {
      const retryAfterSec = 60;
      const reason = lastDegradedReason || (attemptedCount === 0 ? 'capability_mismatch' : 'exhausted');
      if (capabilityPolicy === 'strict' && attemptedCount === 0) {
        recordEvent('error', `[${laneTag}] No compatible models satisfy request capabilities (${reason})`, { lane: lane.id, requestId, status: 503, errorClass: 'CAPABILITY_MISMATCH', degradedReason: reason });
      }
      return {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(retryAfterSec),
          'X-Proxy-Lane': lane.id,
          'x-switch-request-id': requestId,
          'x-switch-matched-by': matchedBy,
          'x-switch-fallback': 'false',
          'x-switch-degraded': 'true',
          'x-switch-degraded-reason': reason,
        },
        body: JSON.stringify({ error: { message: attemptedCount === 0 ? `No compatible models in lane "${lane.id}" satisfy request capabilities (${reason})` : `All models in lane "${lane.id}" failed or are in cooldown`, type: 'service_unavailable', retry_after_seconds: retryAfterSec } }),
        sse: false,
      };
    }
    if (!meta.quiet) maybeSendCriticalAlert(`all_down:${lane.id}`, `All targets failed (${lane.label})`, `SUB/SWITCH exhausted all candidates for "${lane.label}" (HTTP ${lastErrorStatus}).`, skippedReasons);
    return {
      status: lastErrorStatus,
      headers: {
        'Content-Type': lastContentType,
        'X-Proxy-Lane': lane.id,
        'x-switch-request-id': requestId,
        'x-switch-matched-by': matchedBy,
        'x-switch-fallback': 'false',
        'x-switch-degraded': 'true',
        'x-switch-degraded-reason': lastDegradedReason || 'exhausted',
      },
      body: lastErrorBody,
      sse: false,
    };
  }

  function isAnthropicToolBearing(body) {
    if (!body || typeof body !== 'object') return false;
    if (Array.isArray(body.tools) && body.tools.length > 0) return true;
    if (Array.isArray(body.messages)) {
      for (const m of body.messages) {
        if (!m || !Array.isArray(m.content)) continue;
        for (const b of m.content) {
          if (b && (b.type === 'tool_use' || b.type === 'tool_result')) return true;
        }
      }
    }
    return false;
  }

  async function handleResponses(req, res, pathLaneId = '') {
    if (durabilityLatch.latched) {
      sendDurabilityLatchedError(res, { message: 'Proxy durability latch active' });
      return;
    }

    const rawBody = await readRequestBody(req);
    let respBody;
    try {
      respBody = JSON.parse(rawBody || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid JSON body', type: 'invalid_request_error' } }));
      return;
    }

    const requestId = req.headers['x-switch-request-id'] || `req_${crypto.randomUUID()}`;
    const stateInfo = detectStatefulRequest(respBody, { dialect: 'responses' });
    const hasPrevId = Boolean(
      (respBody.previous_response_id && String(respBody.previous_response_id).trim())
      || (respBody.conversation && String(respBody.conversation).trim())
    );
    const hasInput = hasResponsesInput(respBody);

    const routeProbe = resolveRoute(config, { pathLaneId, headers: req.headers, body: respBody });
    const lane = routeProbe.selectedChannel || getDefaultLane();
    const rawContPolicy = String(req.headers['x-switch-continuity-policy'] || lane.continuityPolicy || 'best-effort').toLowerCase();
    const continuityPolicy = ['preserve', 'best-effort', 'stateless-only'].includes(rawContPolicy) ? rawContPolicy : 'best-effort';

    const prevKey = respBody.previous_response_id
      ? `resp:${String(respBody.previous_response_id).trim()}`
      : (respBody.conversation ? `conv:${String(respBody.conversation).trim()}` : '');
    const sessionAffinityKey = String(req.headers['x-switch-session-id'] || '').trim();
    const originPin = (prevKey && statefulOriginMap.get(prevKey))
      || (sessionAffinityKey && statefulOriginMap.get(`sess:${sessionAffinityKey}`))
      || null;

    const originCooling = originPin
      ? ((cooldownUntil.get(originPin.credentialKey) || 0) > now() || bypassedModels.has(originPin.model))
      : false;

    if (continuityPolicy === 'preserve' && originPin && originCooling) {
      res.writeHead(409, {
        'Content-Type': 'application/json',
        'x-switch-request-id': requestId,
        'x-switch-continuity': 'broken',
        'x-switch-degraded-reason': 'origin_credential_cooling',
        'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
      });
      res.end(JSON.stringify({
        error: {
          message: 'Originating credential is currently cooling down; continuityPolicy=preserve forbids cross-credential failover',
          type: 'continuity_unportable',
        },
      }));
      return;
    }

    let degradedContinuity = false;
    let degradedReason = '';
    let stripStatefulIds = false;

    if (continuityPolicy === 'best-effort') {
      if (hasPrevId && !hasInput) {
        res.writeHead(409, {
          'Content-Type': 'application/json',
          'x-switch-request-id': requestId,
          'x-switch-continuity': 'broken',
          'x-switch-degraded-reason': 'previous_response_id_unresolvable',
          'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
        });
        res.end(JSON.stringify({
          error: {
            message: 'previous_response_id or conversation cannot be resolved without input',
            type: 'previous_response_id_unresolvable',
          },
        }));
        return;
      }
      if (hasPrevId && hasInput) {
        stripStatefulIds = true;
        degradedContinuity = true;
        degradedReason = 'response_not_stored';
      } else if (originCooling) {
        if (!hasInput) {
          res.writeHead(409, {
            'Content-Type': 'application/json',
            'x-switch-request-id': requestId,
            'x-switch-continuity': 'broken',
            'x-switch-degraded-reason': 'response_not_stored',
            'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
          });
          res.end(JSON.stringify({
            error: {
              message: 'Originating credential is unavailable and no input was provided',
              type: 'previous_response_id_unresolvable',
            },
          }));
          return;
        }
        stripStatefulIds = true;
        degradedContinuity = true;
        degradedReason = 'response_not_stored';
      } else if (respBody.store === true && !originPin) {
        degradedContinuity = true;
        degradedReason = 'response_not_stored';
      }
    }

    if (!hasInput && !hasPrevId) {
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'x-switch-request-id': requestId,
        'x-switch-inbound-dialect': 'openai-responses',
        'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
      });
      res.end(JSON.stringify({
        error: {
          message: 'Missing required non-empty input field for /v1/responses',
          type: 'invalid_request_error',
        },
      }));
      return;
    }

    const { payload: translatedPayload } = responsesRequestToChat(respBody, { stripStatefulIds });
    const { lineage: reqLineage, source: reqLineageSource } = deriveLineageWithMeta({ headers: req.headers, body: translatedPayload });
    const rawTrace = String(req.headers.traceparent || '');
    const traceMatch = rawTrace.match(/^00-([0-9a-f]{32})-/);
    const traceId = traceMatch ? traceMatch[1] : crypto.randomBytes(16).toString('hex');

    const result = await executeLaneRequest(lane, routeProbe.taskHint, translatedPayload, req.headers.authorization || '', {
      requestId,
      matchedBy: routeProbe.matchedBy,
      reqLineage,
      reqLineageSource,
      continuityPolicy,
      sessionAffinityKey,
      traceId,
      client: extractClientLabel(req),
      dialect: 'responses',
      stateInfo,
      originPin,
      responsesPassthroughPayload: stripStatefulIds ? null : respBody,
    });

    if (!result.upstreamRes) {
      res.writeHead(result.status || 502, {
        'Content-Type': 'application/json',
        'x-switch-request-id': requestId,
        'x-switch-lineage': reqLineage,
        'x-switch-lineage-source': reqLineageSource,
        ...(result.headers || {}),
        'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
      });
      res.end(result.body || JSON.stringify({ error: { message: 'All upstream models failed', type: 'api_error' } }));
      return;
    }

    const winnerTarget = result.target || null;
    const responseId = requestId.replace(/^req_/, 'resp_');
    if (stateInfo.stateful && winnerTarget) {
      const winnerCredKey = credentialCooldownKey(winnerTarget, winnerTarget.credentialId || 'default');
      const stamp = { provider: winnerTarget.provider, credentialKey: winnerCredKey, model: winnerTarget.model, ts: now() };
      statefulOriginMap.set(`resp:${responseId}`, stamp);
      if (respBody.conversation) statefulOriginMap.set(`conv:${String(respBody.conversation).trim()}`, stamp);
      if (sessionAffinityKey) statefulOriginMap.set(`sess:${sessionAffinityKey}`, stamp);
      if (statefulOriginMap.size > 500) {
        const oldestKey = statefulOriginMap.keys().next().value;
        if (oldestKey) statefulOriginMap.delete(oldestKey);
      }
    }

    const resHeaders = {
      ...(result.headers || {}),
      'x-switch-request-id': requestId,
      'x-switch-lineage': reqLineage,
      'x-switch-lineage-source': reqLineageSource,
      ...(degradedContinuity ? { 'x-switch-continuity': 'degraded' } : {}),
      ...(degradedReason ? { 'x-switch-degraded-reason': degradedReason } : {}),
      'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
    };

    const meter = usageMeter(lane, result);
    if (result.sse && result.upstreamRes.body && result.sseState) {
      resHeaders['Content-Type'] = 'text/event-stream; charset=utf-8';
      resHeaders['Cache-Control'] = 'no-cache';
      resHeaders.Connection = 'keep-alive';
      res.writeHead(result.upstreamRes.status, resHeaders);
      const translator = createChatToResponsesStreamTranslator({
        responseId,
        model: winnerTarget?.model || respBody.model || '',
      });
      const writeFrames = (frames) => {
        for (const f of frames) {
          if (!res.writableEnded && !res.destroyed) res.write(f);
        }
      };
      const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') return;
        try {
          const obj = JSON.parse(dataStr);
          meter.see(obj);
          writeFrames(translator.pushChunk(obj));
        } catch {}
      };
      try {
        for (const pl of (result.sseState.pendingLines || [])) {
          for (const l of String(pl).split(/\r?\n/)) processLine(l);
        }
        const reader = result.sseState.reader;
        const decoder = result.sseState.decoder || new TextDecoder();
        let buf = result.sseState.sseBuffer || '';
        const drainBuf = () => {
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || '';
          for (const pt of parts) processLine(pt);
        };
        if (buf) drainBuf();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          drainBuf();
        }
        if (buf.trim()) processLine(buf);
        for (const tu of translator.getAssembledToolUses()) {
          if (tu.id) {
            toolLedger.recordEmitted({
              lineage: reqLineage,
              lineage_source: reqLineageSource,
              tool_call_id: tu.id,
              name: tu.name,
              args: tu.rawArgs,
              strict: Boolean(toolLedgerFilePath),
            });
          }
        }
        writeFrames(translator.finish());
      } catch {} finally {
        meter.book();
        if (!res.writableEnded) res.end();
      }
      return;
    }

    const upstreamText = await result.upstreamRes.text();
    let parsed;
    try {
      parsed = JSON.parse(upstreamText || '{}');
    } catch {
      res.writeHead(502, { ...resHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid JSON from upstream', type: 'api_error' } }));
      return;
    }
    meter.see(parsed);
    meter.book();
    if (parsed && parsed.object === 'response' && Array.isArray(parsed.output)) {
      res.writeHead(result.upstreamRes.status, { ...resHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...parsed, id: parsed.id || responseId }));
      return;
    }
    const respObj = chatResponseToResponses(parsed, { model: winnerTarget?.model || respBody.model || '', responseId });
    for (const item of respObj.output) {
      if (item.type === 'function_call' && item.call_id) {
        toolLedger.recordEmitted({
          lineage: reqLineage,
          lineage_source: reqLineageSource,
          tool_call_id: item.call_id,
          name: item.name,
          args: item.arguments,
          strict: Boolean(toolLedgerFilePath),
        });
      }
    }
    res.writeHead(result.upstreamRes.status, { ...resHeaders, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(respObj));
  }

  async function handleAnthropicMessages(req, res, pathLaneId = '') {
    const rawBody = await readRequestBody(req);
    let anthropicBody;
    try {
      anthropicBody = JSON.parse(rawBody || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON request body' } }));
      return;
    }
    const requestId = `req_${crypto.randomBytes(6).toString('hex')}`;
    const rawIdempKey = String(req.headers['idempotency-key'] || '').trim();
    if (durabilityLatch.latched && (rawIdempKey || isAnthropicToolBearing(anthropicBody))) {
      sendDurabilityLatchedError(res, { requestId });
      return;
    }

    const { payload: translatedPayload, cacheControlDropped } = anthropicRequestToOpenAI(anthropicBody);
    const bodyHasCacheControl = hasCacheControl(anthropicBody);
    const route = resolveRoute(config, { pathLaneId, headers: req.headers, body: translatedPayload });
    const lane = route.selectedChannel || getDefaultLane();
    const taskHint = route.taskHint;
    const { lineage: reqLineage, source: reqLineageSource } = deriveLineageWithMeta({ headers: req.headers, body: translatedPayload });
    const rawTrace = String(req.headers.traceparent || '');
    const traceMatch = rawTrace.match(/^00-([0-9a-f]{32})-/);
    const traceId = traceMatch ? traceMatch[1] : crypto.randomBytes(16).toString('hex');
    const sessionAffinityKey = String(req.headers['x-switch-session-id'] || (lane.sessionAffinity && anthropicBody.metadata?.user_id ? anthropicBody.metadata.user_id : '') || '').trim();

    const result = await executeLaneRequest(lane, taskHint, translatedPayload, req.headers.authorization || '', {
      requestId,
      matchedBy: route.matchedBy,
      reqLineage,
      reqLineageSource,
      continuityPolicy: req.headers['x-switch-continuity-policy'] || '',
      sessionAffinityKey,
      traceId,
      client: extractClientLabel(req),
      anthropicPassthroughPayload: anthropicBody,
    });

    const winnerTarget = result.target || null;
    if (bodyHasCacheControl && cacheControlDropped && winnerTarget && !isAnthropicProvider(winnerTarget)) {
      const attList = result.attempts || [];
      if (attList.length > 0) attList[attList.length - 1].cache_control = 'dropped';
    }

    if (!result.upstreamRes) {
      res.writeHead(result.status || 502, {
        'Content-Type': 'application/json',
        'x-switch-request-id': requestId,
        'x-switch-lineage': reqLineage,
        'x-switch-lineage-source': reqLineageSource,
        ...(result.headers || {}),
        'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
      });
      res.end(result.body || JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'All upstream models failed' } }));
      return;
    }

    const resHeaders = {
      ...(result.headers || {}),
      'x-switch-request-id': requestId,
      'x-switch-lineage': reqLineage,
      'x-switch-lineage-source': reqLineageSource,
      ...(bodyHasCacheControl && winnerTarget && !isAnthropicProvider(winnerTarget) ? { 'x-switch-cache-control': 'dropped' } : {}),
      'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
    };
    const argsSchema = Object.fromEntries((Array.isArray(lane.toolPolicy) ? lane.toolPolicy : []).filter((t) => t?.name && t.argsSchema).map((t) => [t.name, t.argsSchema]));

    const meter = usageMeter(lane, result);
    if (result.sse && result.upstreamRes.body && result.sseState) {
      resHeaders['Content-Type'] = 'text/event-stream; charset=utf-8';
      resHeaders['Cache-Control'] = 'no-cache';
      resHeaders.Connection = 'keep-alive';
      res.writeHead(result.upstreamRes.status, resHeaders);

      if (winnerTarget && isAnthropicProvider(winnerTarget)) {
        try {
          for (const pl of (result.sseState.pendingLines || [])) {
            if (!res.writableEnded && !res.destroyed) res.write(pl);
          }
          const reader = result.sseState.reader;
          const decoder = result.sseState.decoder || new TextDecoder();
          let buf = result.sseState.sseBuffer || '';
          let sawPostCommitError = false;
          const writeAndCheck = (chunkText) => {
            if (!chunkText) return;
            if (/^event:\s*error\b/m.test(chunkText) || /"type"\s*:\s*"error"/.test(chunkText)) {
              sawPostCommitError = true;
            }
            if (!res.writableEnded && !res.destroyed) res.write(chunkText);
          };
          if (buf) {
            writeAndCheck(buf);
            buf = '';
          }
          if (!sawPostCommitError) {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              const decoded = decoder.decode(value, { stream: true });
              writeAndCheck(decoded);
              if (sawPostCommitError) {
                try { Promise.resolve(reader.cancel?.()).catch(() => {}); } catch {}
                break;
              }
            }
          }
        } catch {} finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      const translator = createOpenAIToAnthropicStreamTranslator({
        messageId: requestId.replace(/^req_/, 'msg_'),
        model: winnerTarget?.model || anthropicBody.model || '',
      });
      const writeFrames = (frames) => {
        for (const f of frames) {
          if (!res.writableEnded && !res.destroyed) res.write(f);
        }
      };
      const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') return;
        try {
          const obj = JSON.parse(dataStr);
          meter.see(obj);
          writeFrames(translator.pushChunk(obj));
        } catch {}
      };
      try {
        for (const pl of (result.sseState.pendingLines || [])) {
          for (const l of String(pl).split(/\r?\n/)) processLine(l);
        }
        const reader = result.sseState.reader;
        const decoder = result.sseState.decoder || new TextDecoder();
        let buf = result.sseState.sseBuffer || '';
        const drainBuf = () => {
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || '';
          for (const p of parts) processLine(p);
        };
        if (buf) drainBuf();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          drainBuf();
        }
        if (buf.trim()) processLine(buf);

        const toolUses = translator.getAssembledToolUses();
        for (const tu of toolUses) {
          const check = validateToolArgsAgainstSchema(tu.name, tu.rawArgs, argsSchema);
          if (!check.ok) {
            res.write(formatAnthropicSse('error', {
              type: 'error',
              error: { type: 'MALFORMED_TOOL_ARGS', message: check.reason },
            }));
            return;
          }
          if (tu.id) {
            toolLedger.recordEmitted({
              lineage: reqLineage,
              lineage_source: reqLineageSource,
              tool_call_id: tu.id,
              name: tu.name,
              args: tu.rawArgs,
              strict: Boolean(toolLedgerFilePath),
            });
          }
        }
        writeFrames(translator.finish());
      } catch (writeErr) {
        if (writeErr?.code === 'tool_ledger_write_failed') {
          tripDurabilityLatch('tool', writeErr, 'tool_ledger_write_failed');
          res.write(formatAnthropicSse('error', {
            type: 'error',
            error: { type: 'tool_ledger_write_failed', message: 'Failed to persist tool-call ledger entry' },
          }));
        }
      } finally {
        meter.book();
        if (!res.writableEnded) res.end();
      }
      return;
    }

    const upstreamText = await result.upstreamRes.text();
    if (winnerTarget && isAnthropicProvider(winnerTarget)) {
      try { meter.see(JSON.parse(upstreamText)); meter.book(); } catch {}
      res.writeHead(result.upstreamRes.status, { ...resHeaders, 'Content-Type': 'application/json' });
      res.end(upstreamText);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(upstreamText || '{}');
    } catch {
      res.writeHead(502, { ...resHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Invalid JSON from upstream' } }));
      return;
    }
    meter.see(parsed);
    meter.book();

    // Validate tool_calls before committing to ledger
    const choiceToolCalls = parsed?.choices?.[0]?.message?.tool_calls;
    if (Array.isArray(choiceToolCalls) && choiceToolCalls.length > 0) {
      for (const tc of choiceToolCalls) {
        const fn = tc?.function || {};
        const check = validateToolArgsAgainstSchema(fn.name || '', fn.arguments ?? '{}', argsSchema);
        if (!check.ok) {
          res.writeHead(502, { ...resHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'MALFORMED_TOOL_ARGS', message: check.reason } }));
          return;
        }
      }
      try {
        for (const tc of choiceToolCalls) {
          if (!tc?.id) continue;
          toolLedger.recordEmitted({
            lineage: reqLineage,
            lineage_source: reqLineageSource,
            tool_call_id: tc.id,
            name: tc.function?.name || '',
            args: tc.function?.arguments ?? '{}',
            strict: Boolean(toolLedgerFilePath),
          });
        }
      } catch (writeErr) {
        tripDurabilityLatch('tool', writeErr, 'tool_ledger_write_failed');
        sendDurabilityLatchedError(res, { requestId, message: 'Failed to persist tool-call ledger entry' });
        return;
      }
    }

    const anthropicRes = openAIResponseToAnthropic(parsed, { model: winnerTarget?.model || anthropicBody.model || '' });
    res.writeHead(result.upstreamRes.status, { ...resHeaders, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(anthropicRes));
  }

  async function handleChatCompletions(req, res, pathLaneId = '') {
    const globalSlot = await admission.acquireGlobal(req);
    if (!globalSlot.ok) {
      if (globalSlot.reason === 'client_disconnected') return;
      res.writeHead(globalSlot.status, {
        'Content-Type': 'application/json',
        'Retry-After': String(globalSlot.retryAfterSec),
        'x-switch-shed': 'true',
      });
      res.end(JSON.stringify({
        error: {
          message: globalSlot.reason === 'shutting_down'
            ? 'Server is shutting down'
            : `Overloaded (${globalSlot.reason})`,
          type: globalSlot.reason === 'shutting_down' ? 'shutting_down' : 'overloaded',
          retry_after_seconds: globalSlot.retryAfterSec,
        },
      }));
      return;
    }
    let detailSlot = null;
    const releaseAllSlots = () => {
      try { detailSlot?.release?.(); } catch {}
      try { globalSlot.release(); } catch {}
    };
    res.once('finish', releaseAllSlots);
    res.once('close', releaseAllSlots);
    res.once('error', releaseAllSlots);
    try {
      await handleChatCompletionsInner(req, res, pathLaneId, (meta) => {
        detailSlot = admission.acquireDetail(meta);
        if (!detailSlot.ok) {
          res.writeHead(detailSlot.status, {
            'Content-Type': 'application/json',
            'Retry-After': String(detailSlot.retryAfterSec),
            'x-switch-shed': 'true',
          });
          res.end(JSON.stringify({
            error: {
              message: `Overloaded (${detailSlot.reason})`,
              type: 'overloaded',
              retry_after_seconds: detailSlot.retryAfterSec,
            },
          }));
          return false;
        }
        return true;
      });
    } finally {
      if (!res.headersSent || res.writableEnded) releaseAllSlots();
    }
  }

  async function handleChatCompletionsInner(req, res, pathLaneId = '', acquireDetailFn = () => true) {
    const rawBody = await readRequestBody(req);
    let payload;
    try {
      payload = JSON.parse(rawBody || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid JSON request body' } }));
      return;
    }

    const reqUrlObj = new URL(req.url || '/v1/chat/completions', 'http://localhost');
    const secScan = scanCallerRequest({
      body: payload,
      query: reqUrlObj.searchParams,
      pathSegments: reqUrlObj.pathname.split('/').filter(Boolean),
      headers: req.headers,
    });
    if (!secScan.ok) {
      const hasUrlModel = secScan.violations.some((v) => v.key === 'model_url_scheme');
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          message: hasUrlModel
            ? 'URL-valued model identifiers are not allowed'
            : `Forbidden caller parameter(s): ${secScan.violations.map((v) => `${v.surface}:${v.path}`).join(', ')}`,
          type: hasUrlModel ? 'invalid_request_error' : 'forbidden_parameter',
          violations: secScan.violations,
        },
      }));
      return;
    }
    payload = stripForbiddenCallerKeys(payload);
    const { lineage: reqLineage, source: reqLineageSource } = deriveLineageWithMeta({ headers: req.headers, body: payload });
    let dedupedToolResults = 0;
    if (Array.isArray(payload.messages) && payload.messages.length > 0) {
      const dedupeRes = dedupeToolResults(payload.messages);
      if (!dedupeRes.ok) {
        for (const c of dedupeRes.conflicts) {
          toolLedger.markAmbiguous({ lineage: reqLineage, lineage_source: reqLineageSource, tool_call_id: c.tool_call_id, reason: 'conflicting_duplicate_tool_result' });
        }
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            message: 'Conflicting duplicate role:"tool" messages for the same tool_call_id',
            type: 'ambiguous_tool_result',
            conflicts: dedupeRes.conflicts,
          },
        }));
        return;
      }
      payload = { ...payload, messages: dedupeRes.messages };
      dedupedToolResults = dedupeRes.dedupedCount;
      for (const m of payload.messages) {
        if (m && m.role === 'tool' && m.tool_call_id) {
          toolLedger.recordResultObserved({ lineage: reqLineage, lineage_source: reqLineageSource, tool_call_id: m.tool_call_id, content: m.content ?? '' });
        }
      }
    }

    const route = resolveRoute(config, { pathLaneId, headers: req.headers, body: payload });
    const lane = route.selectedChannel || getDefaultLane();
    const taskHint = route.taskHint;
    if (!acquireDetailFn({ isStream: Boolean(payload.stream), channelId: lane.id })) return;
    const requestId = crypto.randomUUID();
    const traceId = crypto.randomBytes(16).toString('hex');
    const laneBase = lane.bus ? `${lane.bus} / ${lane.label}` : lane.label;

    const rawIdempKey = String(req.headers['idempotency-key'] || '').trim();
    if (durabilityLatch.latched && (rawIdempKey || isToolCallBearingPayload(payload))) {
      sendDurabilityLatchedError(res, { requestId });
      return;
    }
    let idempotencyScopedKey = '';
    if (rawIdempKey) {
      const authIdentity = deriveAuthIdentity(req.headers.authorization || '');
      const endpoint = (req.url || '/v1/chat/completions').split('?')[0];
      const sideEffectHint = req.headers['x-switch-side-effect-state'] || null;
      const check = idempotencyLedger.begin({
        authIdentity,
        channelId: lane.id,
        endpoint,
        idempotencyKey: rawIdempKey,
        payload,
        requestId,
        sideEffectState: sideEffectHint,
      });
      if (check.writeOk === false || durabilityLatch.latched) {
        sendDurabilityLatchedError(res, {
          requestId,
          message: 'Failed to persist Idempotency-Key ledger entry; durability is latched until restart.',
        });
        return;
      }
      if (check.action === 'conflict_payload') {
        res.writeHead(422, {
          'Content-Type': 'application/json',
          'x-switch-request-id': check.record.requestId,
        });
        res.end(JSON.stringify({
          error: {
            message: 'Idempotency-Key was already used with a different request payload',
            type: 'idempotency_key_reused_with_different_payload',
            original_request_id: check.record.requestId,
          },
        }));
        return;
      }
      if (check.action === 'duplicate') {
        res.writeHead(409, {
          'Content-Type': 'application/json',
          'x-switch-request-id': check.record.requestId,
        });
        res.end(JSON.stringify({
          error: {
            message: 'Duplicate request for Idempotency-Key',
            type: 'duplicate_request',
            original_request_id: check.record.requestId,
            transportState: check.record.transportState,
            inferenceState: check.record.inferenceState,
          },
        }));
        return;
      }
      idempotencyScopedKey = check.scopedKey;
    }

    const result = await executeLaneRequest(lane, taskHint, payload, req.headers.authorization || '', {
      requestId,
      matchedBy: route.matchedBy,
      idempotencyKey: idempotencyScopedKey,
      rawIdempKey,
      reqLineage,
      reqLineageSource,
      continuityPolicy: req.headers['x-switch-continuity-policy'] || '',
      sessionAffinityKey: String(req.headers['x-switch-session-id'] || (lane.sessionAffinity && payload.prompt_cache_key ? payload.prompt_cache_key : '') || '').trim(),
      traceId,
      client: extractClientLabel(req),
    });
    if (idempotencyScopedKey) {
      if (result.upstreamRes) {
        idempotencyLedger.update(idempotencyScopedKey, { transportState: 'complete', inferenceState: 'complete' });
      } else if (result.status !== 502) {
        idempotencyLedger.update(idempotencyScopedKey, { transportState: 'complete', inferenceState: 'failed' });
      }
    }

    if (!result.upstreamRes) {
      res.writeHead(result.status, result.headers);
      res.end(result.body);
      return;
    }

    const { upstreamRes, target, ev, ms, requestPreview, rawPayload, matchedBy, costInfo } = result;
    const doStripThought = lane.features?.stripThoughtTags !== false;
    const doSpokenCleanup = Boolean(lane.features?.spokenCleanup);

    if (result.sse && upstreamRes.body && typeof upstreamRes.body.getReader === 'function') {
      const pre = result.sseState;
      const reader = pre ? pre.reader : upstreamRes.body.getReader();
      const decoder = pre ? pre.decoder : new TextDecoder();
      let sseBuffer = pre ? pre.sseBuffer : '';
      let inThought = pre ? pre.inThought : false;
      let sseAcc = '';
      let sseTokens = 0;
      let ssePromptTokens = 0;
      let sseCompletionTokens = 0;
      let sseUsageSeen = false;
      const toolCallAcc = createToolCallAccumulator();
      let toolCallWindowExceeded = false;
      let headersFlushed = false;
      const streamStartMs = now();
      let sseTtftMs = null;
      let streamError = null;
      let sawDone = false;
      const pendingLines = pre ? pre.pendingLines.slice() : [];

      const recordToolCallArgDeltas = (chunkObj) => {
        const choices = Array.isArray(chunkObj?.choices) ? chunkObj.choices : [];
        let modified = false;
        for (const ch of choices) {
          const choiceIdx = Number.isInteger(ch?.index) ? ch.index : 0;
          const tcs = ch?.delta?.tool_calls;
          if (!Array.isArray(tcs)) continue;
          for (const tc of tcs) {
            const resAcc = toolCallAcc.pushDelta(choiceIdx, tc);
            if (!resAcc.ok) {
              toolCallWindowExceeded = true;
              streamError = resAcc.error || 'tool_call_window_exceeded';
              recordEvent('error', `[${laneBase}] MALFORMED_TOOL_CALL on ${target.model} (${streamError})`, { model: target.model, lane: lane.id, requestId, errorClass: 'MALFORMED_TOOL_CALL' });
              const err = new Error(streamError);
              err.code = 'TOOL_CALL_WINDOW_EXCEEDED';
              throw err;
            }
            if (resAcc.rewritten && tc && typeof tc === 'object') {
              tc.index = resAcc.canonicalIndex;
              modified = true;
            }
          }
        }
        return modified;
      };

      if (pre?.initialChunkObj) {
        rememberToolCallMetadata(pre.initialChunkObj, target.model);
        recordToolCallArgDeltas(pre.initialChunkObj);
        if (pre.initialChunkObj?.usage) {
          const tok = extractTokens(pre.initialChunkObj);
          sseTokens += tok;
          ssePromptTokens = Math.max(ssePromptTokens, Number(pre.initialChunkObj.usage.prompt_tokens ?? pre.initialChunkObj.usage.input_tokens ?? 0) || 0);
          sseCompletionTokens = Math.max(sseCompletionTokens, Number(pre.initialChunkObj.usage.completion_tokens ?? pre.initialChunkObj.usage.output_tokens ?? 0) || 0);
          sseUsageSeen = true;
          recordModelTokens(lane.id, target.model, tok);
        }
        const initContent = pre.initialChunkObj?.choices?.[0]?.delta?.content;
        if (typeof initContent === 'string' && sseAcc.length < 1800) sseAcc += initContent;
      }

      const flushHeadersAndPending = () => {
        if (headersFlushed) return;
        headersFlushed = true;
        if (dedupedToolResults > 0) result.headers['x-switch-deduped-tool-results'] = String(dedupedToolResults);
        if (reqLineage) {
          result.headers['x-switch-lineage'] = reqLineage;
          result.headers['x-switch-lineage-source'] = reqLineageSource;
        }
        if (rawIdempKey) result.headers['x-switch-idempotency-token'] = rawIdempKey;
        result.headers['Access-Control-Expose-Headers'] = EXPOSE_SWITCH_HEADERS;
        if (sseTtftMs === null) sseTtftMs = Math.max(0, now() - streamStartMs);
        result.headers['x-switch-ttft-ms'] = String(sseTtftMs);
        res.writeHead(result.status, result.headers);
        for (const pLine of pendingLines) res.write(pLine);
        pendingLines.length = 0;
      };

      const emitLine = (text) => {
        if (headersFlushed) res.write(text);
        else pendingLines.push(text);
      };

      if (pre?.committed) flushHeadersAndPending();

      let drainInitialBuffer = Boolean(sseBuffer && sseBuffer.includes('\n'));
      try {
        while (true) {
          if (drainInitialBuffer) {
            drainInitialBuffer = false;
          } else {
            const { done, value } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
          }
          const lines = sseBuffer.split(/\r?\n/);
          sseBuffer = lines.pop() || '';
          for (const line of lines) {
            if (line.startsWith('data: ') && line !== 'data: [DONE]') {
              try {
                const chunkObj = JSON.parse(line.slice(6));
                if (chunkObj?.error) {
                  streamError = chunkObj.error.message || JSON.stringify(chunkObj.error);
                  throw new Error(streamError);
                }
                rememberToolCallMetadata(chunkObj, target.model);
                const tcRewritten = recordToolCallArgDeltas(chunkObj);
                if (chunkObj?.usage) {
                  const tok = extractTokens(chunkObj);
                  sseTokens += tok;
                  ssePromptTokens = Math.max(ssePromptTokens, Number(chunkObj.usage.prompt_tokens ?? chunkObj.usage.input_tokens ?? 0) || 0);
                  sseCompletionTokens = Math.max(sseCompletionTokens, Number(chunkObj.usage.completion_tokens ?? chunkObj.usage.output_tokens ?? 0) || 0);
                  sseUsageSeen = true;
                  recordModelTokens(lane.id, target.model, tok);
                }
                const delta = chunkObj?.choices?.[0]?.delta;
                const hasContentDelta = delta && typeof delta.content === 'string' && delta.content.length > 0;
                const hasToolDelta = delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
                if (delta && typeof delta.content === 'string') {
                  let c = delta.content;
                  if (doStripThought && c.includes('<thought>')) {
                    inThought = true;
                    c = c.split('<thought>')[0];
                  }
                  if (inThought) {
                    if (c.includes('</thought>')) {
                      inThought = false;
                      c = c.split('</thought>').slice(1).join('</thought>').replace(/^\s+/, '');
                    } else c = '';
                  }
                  if (sseAcc.length < 1800) sseAcc += c;
                  delta.content = c;
                  emitLine(`data: ${JSON.stringify(chunkObj)}\n`);
                  if (!headersFlushed && (c.length > 0 || hasToolDelta)) flushHeadersAndPending();
                  continue;
                }
                if (tcRewritten) {
                  emitLine(`data: ${JSON.stringify(chunkObj)}\n`);
                  if (!headersFlushed && (hasContentDelta || hasToolDelta)) flushHeadersAndPending();
                  continue;
                }
                if (!headersFlushed && (hasContentDelta || hasToolDelta)) flushHeadersAndPending();
              } catch (parseOrStreamErr) {
                if (streamError) throw parseOrStreamErr;
              }
            } else if (line === 'data: [DONE]') {
              sawDone = true;
              flushHeadersAndPending();
              continue;
            }
            emitLine(`${line}\n`);
          }
        }
        if (sseBuffer) emitLine(sseBuffer);
        flushHeadersAndPending();
      } catch (err) {
        const errCode = extractErrorCode(err);
        const errMsg = err?.message ? formatErrorDetail(err) : (errCode ? `Upstream stream interrupted [${errCode}]` : 'Upstream stream interrupted');
        recordModelError(lane.id, target.model);
        cooldownUntil.set(cooldownKey(target), now() + applyCooldownJitter(Math.max(5000, Math.min(30_000, Number(config.cooldown503Ms) || 30_000))));
        persistCooldowns();
        recordEvent('error', `[${laneBase}] Stream error on ${target.model} (${headersFlushed ? 'mid-stream, terminated without [DONE]' : 'pre-commit'}): ${errMsg}`, { model: target.model, lane: lane.id, requestId, matchedBy, ...(errCode ? { errorCode: errCode } : {}) });
        if (!headersFlushed) {
          res.writeHead(502, {
            'Content-Type': 'application/json',
            'x-switch-request-id': requestId,
            'x-switch-trace-id': /^[0-9a-f]{32}$/.test(meta.traceId || '') ? meta.traceId : '',
            'x-switch-matched-by': matchedBy,
            'x-switch-provider': target.provider,
            'x-switch-model-used': target.model,
            'x-switch-degraded': 'true',
            'x-switch-degraded-reason': 'stream_error_pre_chunk',
          });
          res.end(JSON.stringify({ error: { message: `Stream failed before first chunk (${target.model}): ${errMsg}`, type: 'upstream_stream_error', retryable: false } }));
          return;
        }
        const errType = toolCallWindowExceeded ? 'tool_call_window_exceeded' : 'upstream_failed_mid_stream';
        res.write(`event: error\ndata: ${JSON.stringify({ error: { message: `Stream interrupted on ${target.model}: ${errMsg}`, type: errType, retryable: false } })}\n\n`);
      } finally {
        let malformedToolCall = toolCallWindowExceeded;
        let streamSyntheticToken = '';
        const tcSummary = toolCallAcc.finalize();
        if (!streamError && tcSummary.calls.length > 0) {
          for (const c of tcSummary.calls) {
            const argCheck = validateToolCallArgs(lane, c.name, c.arguments);
            if (!argCheck.ok) {
              malformedToolCall = true;
              streamError = true;
              recordEvent('error', `[${laneBase}] MALFORMED_TOOL_ARGS on ${target.model} for tool "${c.name}"`, { model: target.model, lane: lane.id, requestId, errorClass: 'MALFORMED_TOOL_ARGS' });
              res.write(`event: error\ndata: ${JSON.stringify({ error: { message: `MALFORMED_TOOL_ARGS for tool "${c.name}": ${(argCheck.errors || []).join('; ')}`, type: 'MALFORMED_TOOL_ARGS', retryable: false } })}\n\n`);
              continue;
            }
            if (c.id) {
              try {
                const rec = toolLedger.recordEmitted({ lineage: reqLineage, lineage_source: reqLineageSource, tool_call_id: c.id, name: c.name, args: c.arguments, strict: true });
                if (!rawIdempKey && rec && !streamSyntheticToken) {
                  streamSyntheticToken = idempotencyLedger.deriveSyntheticToken({
                    lineage: reqLineage,
                    tool_call_id: c.id,
                    args_hash: rec.args_hash,
                  });
                  idempotencyLedger.begin({
                    authIdentity: deriveAuthIdentity(req.headers.authorization),
                    channelId: lane.id,
                    endpoint: '/v1/chat/completions',
                    idempotencyKey: streamSyntheticToken,
                    payload: rawPayload || {},
                    requestId,
                    clientDeclared: false,
                    source: 'tool_ledger',
                  });
                }
              } catch (writeErr) {
                streamError = true;
                tripDurabilityLatch('tool', writeErr, 'tool_ledger_write_failed');
                recordEvent('error', `[${laneBase}] tool_ledger_write_failed on ${target.model}: ${writeErr?.message || writeErr}`, { model: target.model, lane: lane.id, requestId, errorClass: 'tool_ledger_write_failed' });
                res.write(`event: error\ndata: ${JSON.stringify({ error: { message: 'Failed to persist tool-call ledger entry', type: 'tool_ledger_write_failed', degraded_reason: 'ledger_persist_failed', retryable: false } })}\n\n`);
                break;
              }
            }
          }
        }
        if (!res.writableEnded && !res.destroyed) {
          if (!streamError && streamSyntheticToken) {
            res.write(`event: idempotency_token\ndata: ${JSON.stringify({ token: streamSyntheticToken })}\n\n`);
          }
          if (sawDone && !streamError) {
            res.write('data: [DONE]\n\n');
          }
        }
        if (!streamError && tcSummary.malformed.length > 0) {
          malformedToolCall = true;
          for (const bad of tcSummary.malformed) {
            recordEvent('error', `[${laneBase}] MALFORMED_TOOL_CALL on ${target.model} (tool_calls[${bad.canonicalIndex}] invalid JSON arguments)`, { model: target.model, lane: lane.id, requestId, errorClass: 'MALFORMED_TOOL_CALL' });
          }
        }
        if (ev) {
          if (sseUsageSeen && (ssePromptTokens > 0 || sseCompletionTokens > 0)) {
            reconcileActualCost(lane, target, ssePromptTokens, sseCompletionTokens, costInfo, ev);
          }
          ev.toolCallConformance = tcSummary.conformance;
          if (malformedToolCall) ev.malformedToolCall = true;
          if (ev.type === 'failover') {
            const cpr = computeStructuralCpr(extractPriorTurnsText(payload), sseAcc || '', ev.cpr_threshold ?? lane.cprThreshold ?? 0.5);
            ev.cpr_score = cpr.cpr_score;
            ev.cpr_outcome = cpr.cpr_outcome;
            ev.cpr_threshold = cpr.cpr_threshold;
            const cprLs = getLaneStats(lane.id);
            cprLs.cprTotalCount = Number(cprLs.cprTotalCount || 0) + 1;
            if (cpr.cpr_outcome === 'preserved') cprLs.cprPreservedCount = Number(cprLs.cprPreservedCount || 0) + 1;
            if (!Array.isArray(cprLs.cprScores)) cprLs.cprScores = [];
            cprLs.cprScores.push(cpr.cpr_score);
            if (cprLs.cprScores.length > 50) cprLs.cprScores.shift();
          }
          ev.inspect = { laneId: lane.id, laneLabel: laneBase, taskHint: taskHint || '', model: target.model, status: streamError ? 502 : upstreamRes.status, ms, tokens: sseTokens, request: requestPreview, response: truncateText(sseAcc || '[streamed response]', 1800), rawPayload, ...(ev.type === 'failover' ? { cpr_score: ev.cpr_score, cpr_outcome: ev.cpr_outcome, cpr_threshold: ev.cpr_threshold, cloMs: ev.cloMs || 0 } : {}) };
          if (onEventsChange) try { onEventsChange(recentEvents.slice(0, config.maxEvents)); } catch {}
        }
        res.end();
      }
      return;
    }

    let syntheticIdempToken = '';
    const rawText = await upstreamRes.text();
    let msgTokens = 0;
    let normalizedText = rawText;
    let parsedObj = null;
    try {
      parsedObj = JSON.parse(rawText);
      rememberToolCallMetadata(parsedObj, target.model);
      const emittedCalls = parsedObj?.choices?.[0]?.message?.tool_calls;
      if (Array.isArray(emittedCalls) && emittedCalls.length > 0) {
        const validCalls = [];
        for (const tc of emittedCalls) {
          const tName = tc?.function?.name || '';
          const tArgs = tc?.function?.arguments || '';
          const argCheck = validateToolCallArgs(lane, tName, tArgs);
          if (!argCheck.ok) {
            recordEvent('error', `[${laneBase}] MALFORMED_TOOL_ARGS on ${target.model} for tool "${tName}"`, { model: target.model, lane: lane.id, requestId, errorClass: 'MALFORMED_TOOL_ARGS' });
            res.writeHead(502, {
              'Content-Type': 'application/json',
              'x-switch-request-id': requestId,
              'x-switch-lineage': reqLineage,
              'x-switch-lineage-source': reqLineageSource,
              'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
            });
            res.end(JSON.stringify({
              error: {
                message: `MALFORMED_TOOL_ARGS for tool "${tName}": ${(argCheck.errors || []).join('; ')}`,
                type: 'MALFORMED_TOOL_ARGS',
                details: argCheck.errors || [],
              },
            }));
            return;
          }
          validCalls.push(tc);
        }
        for (const tc of validCalls) {
          if (tc?.id) {
            try {
              const rec = toolLedger.recordEmitted({
                lineage: reqLineage,
                lineage_source: reqLineageSource,
                tool_call_id: tc.id,
                name: tc.function?.name || '',
                args: tc.function?.arguments || '',
                strict: true,
              });
              if (!rawIdempKey && rec && !syntheticIdempToken) {
                syntheticIdempToken = idempotencyLedger.deriveSyntheticToken({
                  lineage: reqLineage,
                  tool_call_id: tc.id,
                  args_hash: rec.args_hash,
                });
                idempotencyLedger.begin({
                  authIdentity: deriveAuthIdentity(req.headers['authorization']),
                  channelId: lane.id,
                  endpoint: '/v1/chat/completions',
                  idempotencyKey: syntheticIdempToken,
                  payload: rawPayload || {},
                  requestId,
                  clientDeclared: false,
                  source: 'tool_ledger',
                });
              }
            } catch (writeErr) {
              tripDurabilityLatch('tool', writeErr, 'tool_ledger_write_failed');
              recordEvent('error', `[${laneBase}] tool_ledger_write_failed on ${target.model}: ${writeErr?.message || writeErr}`, { model: target.model, lane: lane.id, requestId, errorClass: 'tool_ledger_write_failed' });
              res.writeHead(503, {
                'Content-Type': 'application/json',
                'x-switch-request-id': requestId,
                'x-switch-lineage': reqLineage,
                'x-switch-lineage-source': reqLineageSource,
                'x-switch-degraded': 'true',
                'x-switch-degraded-reason': 'ledger_persist_failed',
                'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
              });
              res.end(JSON.stringify({
                error: {
                  message: 'Failed to persist tool-call ledger entry',
                  type: 'tool_ledger_write_failed',
                },
              }));
              return;
            }
          }
        }
      }
      if (parsedObj?.usage) {
        msgTokens = extractTokens(parsedObj);
        recordModelTokens(lane.id, target.model, msgTokens);
        const promptTok = Math.max(0, Number(parsedObj.usage.prompt_tokens ?? parsedObj.usage.input_tokens ?? 0) || 0);
        const completionTok = Math.max(0, Number(parsedObj.usage.completion_tokens ?? parsedObj.usage.output_tokens ?? 0) || 0);
        if (promptTok > 0 || completionTok > 0) {
          reconcileActualCost(lane, target, promptTok, completionTok, costInfo, ev);
        }
        const cachedTok = extractCachedTokens(parsedObj);
        if (cachedTok > 0 && ev) ev.cachedTokens = cachedTok;
      }
      if (lane.features?.normalizeResponseModel && parsedObj && typeof parsedObj === 'object' && parsedObj.model !== target.model) {
        parsedObj.model = target.model;
        normalizedText = JSON.stringify(parsedObj);
      }
    } catch {}

    const finalText = sanitizeJsonResponse(normalizedText, { doStripThought, doSpokenCleanup });
    const outHeaders = { ...result.headers };
    if (dedupedToolResults > 0) outHeaders['x-switch-deduped-tool-results'] = String(dedupedToolResults);
    if (reqLineage) {
      outHeaders['x-switch-lineage'] = reqLineage;
      outHeaders['x-switch-lineage-source'] = reqLineageSource;
    }
    if (rawIdempKey || syntheticIdempToken) {
      outHeaders['x-switch-idempotency-token'] = rawIdempKey || syntheticIdempToken;
    }
    outHeaders['Access-Control-Expose-Headers'] = EXPOSE_SWITCH_HEADERS;
    const finishReason = String(parsedObj?.choices?.[0]?.finish_reason || '').toLowerCase();
    const msgContent = parsedObj?.choices?.[0]?.message?.content;

    if (finishReason === 'length') {
      outHeaders['x-switch-degraded'] = 'true';
      outHeaders['x-switch-degraded-reason'] = 'length';
      if (ev) {
        ev.degraded = true;
        ev.degradedReason = 'length';
      }
      recordEvent('error', `[${laneBase}] Response truncated at token limit (finish_reason=length) on ${target.model}`, { model: target.model, lane: lane.id, requestId, status: upstreamRes.status, errorClass: 'OUTPUT_TRUNCATED', degradedReason: 'length' });
    } else if (
      lane.responseSchema &&
      finishReason !== 'tool_calls' &&
      finishReason !== 'content_filter' &&
      typeof msgContent === 'string'
    ) {
      let jsonVal;
      try {
        jsonVal = JSON.parse(stripThoughtTags(msgContent).trim());
      } catch {
        const errHeaders = {
          ...outHeaders,
          'Content-Type': 'application/json',
          'x-switch-degraded': 'true',
          'x-switch-degraded-reason': 'response_invalid_json',
        };
        recordEvent('error', `[${laneBase}] response_invalid_json from ${target.model}`, { model: target.model, lane: lane.id, requestId, errorClass: 'INVALID_JSON' });
        res.writeHead(502, errHeaders);
        res.end(JSON.stringify({ error: { message: `Model returned invalid JSON for schema-validated lane "${lane.id}"`, type: 'response_invalid_json', request_id: requestId } }));
        return;
      }
      const schemaRes = validateJsonAgainstSchema(jsonVal, lane.responseSchema);
      if (!schemaRes.ok) {
        const reason = schemaRes.reason || 'response_schema_mismatch';
        const errHeaders = {
          ...outHeaders,
          'Content-Type': 'application/json',
          'x-switch-degraded': 'true',
          'x-switch-degraded-reason': reason,
        };
        recordEvent('error', `[${laneBase}] ${reason} from ${target.model}: ${schemaRes.errors.slice(0, 3).join('; ')}`, { model: target.model, lane: lane.id, requestId, errorClass: 'SCHEMA_MISMATCH' });
        res.writeHead(502, errHeaders);
        res.end(JSON.stringify({ error: { message: `Response failed local JSON Schema validation (${reason})`, type: reason, request_id: requestId, details: schemaRes.errors } }));
        return;
      }
    }

    res.writeHead(result.status, outHeaders);
    if (ev) {
      const respPreview = buildResponsePreview(finalText);
      if (ev.type === 'failover') {
        const answerText = parsedObj?.choices?.[0]?.message?.content || (typeof respPreview === 'string' ? respPreview : '');
        const cpr = computeStructuralCpr(extractPriorTurnsText(payload), answerText, ev.cpr_threshold ?? lane.cprThreshold ?? 0.5);
        ev.cpr_score = cpr.cpr_score;
        ev.cpr_outcome = cpr.cpr_outcome;
        ev.cpr_threshold = cpr.cpr_threshold;
        const cprLs = getLaneStats(lane.id);
        cprLs.cprTotalCount = Number(cprLs.cprTotalCount || 0) + 1;
        if (cpr.cpr_outcome === 'preserved') cprLs.cprPreservedCount = Number(cprLs.cprPreservedCount || 0) + 1;
        if (!Array.isArray(cprLs.cprScores)) cprLs.cprScores = [];
        cprLs.cprScores.push(cpr.cpr_score);
        if (cprLs.cprScores.length > 50) cprLs.cprScores.shift();
      }
      ev.inspect = { laneId: lane.id, laneLabel: laneBase, taskHint: taskHint || '', model: target.model, status: upstreamRes.status, ms, tokens: msgTokens, request: requestPreview, response: respPreview, rawPayload, ...(ev.type === 'failover' ? { cpr_score: ev.cpr_score, cpr_outcome: ev.cpr_outcome, cpr_threshold: ev.cpr_threshold, cloMs: ev.cloMs || 0 } : {}) };
      if (onEventsChange) try { onEventsChange(recentEvents.slice(0, config.maxEvents)); } catch {}
    }
    res.end(finalText);
  }

  // Every copy of the settings that leaves the server carries this mark. A save that brings back an old mark
  // comes from a window that has not seen the newest settings.
  function configRevision() {
    return crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16);
  }

  async function handleSaveConfig(req, res) {
    const rawBody = await readRequestBody(req);
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
      return;
    }

    const wrapped = (body && typeof body.config === 'object' && body.config && !Array.isArray(body.config)) ? body.config : {};
    const baseRevision = body.baseRevision ?? wrapped.baseRevision;
    if (baseRevision && baseRevision !== configRevision()) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'config_changed', error: 'The settings were changed in another window. Nothing was saved, so that those changes are not lost. Reload the page and make your change again.' }));
      return;
    }
    const bodyLanes = Array.isArray(body.lanes)
      ? body.lanes
      : Array.isArray(wrapped.lanes)
        ? wrapped.lanes
        : config.lanes;
    // Settings without a field in the dashboard. Left out of a request, they stay as they are; null removes them.
    const kept = Object.fromEntries(['alignDailyQuotaToUtcReset', 'toolLedgerMaxEntries', 'toolLedgerTtlMs', 'toolLedgerOrphanThresholdMs', 'modelCapabilities', 'catalogProvenance', 'statusMonitor', 'policy', 'features']
      .map((k) => [k, body[k] !== undefined ? body[k] : (wrapped[k] !== undefined ? wrapped[k] : config[k])])
      .filter(([, v]) => v !== undefined && v !== null));
    const rawCandidate = {
      ...kept,
      schemaVersion: 2,
      defaultCooldownMs: body.defaultCooldownMs ?? wrapped.defaultCooldownMs ?? config.defaultCooldownMs,
      quotaCooldownMs: body.quotaCooldownMs ?? wrapped.quotaCooldownMs ?? config.quotaCooldownMs,
      maxQuotaCooldownMs: body.maxQuotaCooldownMs ?? wrapped.maxQuotaCooldownMs ?? config.maxQuotaCooldownMs,
      countDailyQuotaAsStress: body.countDailyQuotaAsStress ?? wrapped.countDailyQuotaAsStress ?? config.countDailyQuotaAsStress,
      cooldownOn503: body.cooldownOn503 ?? wrapped.cooldownOn503 ?? config.cooldownOn503,
      cooldown503Ms: body.cooldown503Ms ?? wrapped.cooldown503Ms ?? config.cooldown503Ms,
      maxEvents: body.maxEvents ?? wrapped.maxEvents ?? config.maxEvents,
      providers: Array.isArray(body.providers) ? body.providers : (Array.isArray(wrapped.providers) ? wrapped.providers : config.providers),
      localFallback: body.localFallback ?? wrapped.localFallback ?? config.localFallback,
      alerts: body.alerts ?? wrapped.alerts ?? config.alerts,
      admission: body.admission ?? wrapped.admission ?? config.admission,
      lanes: bodyLanes,
      taskRules: Array.isArray(body.taskRules) ? body.taskRules : (Array.isArray(wrapped.taskRules) ? wrapped.taskRules : config.taskRules),
    };

    const nextSecretsPreview = { ...secrets };
    const secretUpdates = {};
    if (body.providerSecrets && typeof body.providerSecrets === 'object') {
      for (const [envKey, val] of Object.entries(body.providerSecrets)) {
        const cleanEnv = String(envKey || '').trim().toUpperCase();
        if (!cleanEnv) continue;
        const s = String(val ?? '').trim();
        if (s && !s.includes('••••')) {
          nextSecretsPreview[cleanEnv] = s;
          secretUpdates[cleanEnv] = s;
        }
      }
    }
    if (body.providerAccounts && typeof body.providerAccounts === 'object') {
      for (const [envKey, val] of Object.entries(body.providerAccounts)) {
        const cleanEnv = String(envKey || '').trim().toUpperCase();
        if (!cleanEnv) continue;
        const s = String(val ?? '').trim();
        nextSecretsPreview[cleanEnv] = s;
        secretUpdates[cleanEnv] = s;
      }
    }
    if (typeof body.smtpPass === 'string' && body.smtpPass.trim() && !body.smtpPass.includes('••••')) {
      nextSecretsPreview.SMTP_PASS = body.smtpPass.trim();
      secretUpdates.SMTP_PASS = nextSecretsPreview.SMTP_PASS;
    }
    let nextProxyKey = activeProxyKey;
    if (typeof body.proxyApiKey === 'string') {
      const s = body.proxyApiKey.trim();
      if (!s.includes('••••')) {
        nextProxyKey = s;
        nextSecretsPreview.PROXY_API_KEY = s;
        secretUpdates.PROXY_API_KEY = s;
      }
    }
    let nextAdminPass = activeAdminPass;
    if (typeof body.adminPassword === 'string') {
      const s = body.adminPassword.trim();
      if (!s.includes('••••')) {
        nextAdminPass = s;
        nextSecretsPreview.ADMIN_PASSWORD = s;
        secretUpdates.ADMIN_PASSWORD = s;
      }
    }

    const validation = validateConfig(rawCandidate, { env: nextSecretsPreview });
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        error: validation.errors[0],
        errors: validation.errors,
        warnings: validation.warnings,
      }));
      return;
    }

    const nextConfig = normalizeConfig(rawCandidate);
    Object.assign(secrets, secretUpdates);
    activeProxyKey = nextProxyKey;
    activeAdminPass = nextAdminPass;
    config = nextConfig;
    persistCooldowns();

    let note = 'Applied live';
    try {
      if (onSaveConfig) await onSaveConfig(config);
      auditLog.record({ actor: req.switchUser?.name || 'admin', action: 'config_reload', target: 'config.json' });
      if (onSaveSecrets && Object.keys(secretUpdates).length > 0) {
        await onSaveSecrets(secretUpdates);
        auditLog.record({ actor: req.switchUser?.name || 'admin', action: 'secrets_update', target: '.env', details: { keys: Object.keys(secretUpdates) } });
      }
      note = Object.keys(secretUpdates).length > 0
        ? 'Saved config.json and updated .env secrets'
        : 'Saved config.json and applied live';
    } catch (err) {
      note = `Applied live, save warning: ${err.message}`;
    }

    recordEvent('config', `${note} (${config.lanes.length} lane(s), ${config.providers.length} provider(s))${validation.warnings.length ? ` · ${validation.warnings.length} warning(s)` : ''}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message: note, warnings: validation.warnings, health: healthFor(req.switchUser) }));
  }

  async function handleSavePreset(req, res) {
    const rawBody = await readRequestBody(req);
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
      return;
    }
    const lane = config.lanes.find((l) => l.id === body.laneId);
    if (!lane) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Lane not found' }));
      return;
    }
    const preset = normalizeTestPreset({ id: body.id || body.label, label: body.label, payload: body.payload }, lane.testPresets.length);
    if (!preset) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid preset payload' }));
      return;
    }
    const existingIdx = lane.testPresets.findIndex((p) => p.id === preset.id);
    if (existingIdx >= 0) lane.testPresets[existingIdx] = preset;
    else lane.testPresets.push(preset);
    if (onSaveConfig) await onSaveConfig(config);
    recordEvent('config', `[${lane.label}] Saved test preset "${preset.label}"`, { lane: lane.id });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, preset, health: healthFor(req.switchUser) }));
  }

  async function handleDeletePreset(req, res) {
    const rawBody = await readRequestBody(req);
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
      return;
    }
    const lane = config.lanes.find((l) => l.id === body.laneId);
    if (!lane) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Lane not found' }));
      return;
    }
    const presetId = String(body.id || '').trim();
    const idx = (lane.testPresets || []).findIndex((p) => p.id === presetId);
    if (idx < 0) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Preset not found' }));
      return;
    }
    const [removed] = lane.testPresets.splice(idx, 1);
    if (onSaveConfig) await onSaveConfig(config);
    recordEvent('config', `[${lane.label}] Deleted test preset "${removed.label}"`, { lane: lane.id });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, deletedId: removed.id, health: healthFor(req.switchUser) }));
  }

  async function handleTestModel(req, res) {
    const rawBody = await readRequestBody(req);
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
      return;
    }

    const lane = config.lanes.find((l) => l.id === body.laneId) || getDefaultLane();
    const presetId = body.presetId || '__simple';
    const preset = BUILTIN_TEST_PRESETS[presetId] || (lane.testPresets || []).find((p) => p.id === presetId) || BUILTIN_TEST_PRESETS.__simple;
    const targetKey = body.target || 'LANE';

    if (targetKey === 'LANE') {
      const started = now();
      const result = await executeLaneRequest(lane, '', preset.payload);
      let bodyText = result.body || '';
      if (result.upstreamRes) bodyText = await result.upstreamRes.text();
      const ms = now() - started;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        results: [{ model: `lane:${lane.id} (${result.headers['X-Proxy-Model'] || '-'})`, status: result.status, ok: result.status >= 200 && result.status < 300, ms, body: truncateText(bodyText, 4000) }],
        health: healthFor(req.switchUser),
      }));
      return;
    }

    const targets = targetKey === 'ALL'
      ? resolveLaneTargets(lane)
      : [resolveModelSpec(targetKey)];

    const results = [];
    for (const target of targets) {
      const started = now();
      const outgoing = JSON.stringify(sanitizePayloadForTarget(preset.payload, target, lane));
      const headers = { 'Content-Type': 'application/json' };
      if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
      try {
        const up = await fetchImpl(`${target.baseUrl}/chat/completions`, { method: 'POST', headers, body: outgoing });
        const raw = await up.text();
        const ms = now() - started;
        results.push({ model: target.model, status: up.status, ok: up.ok, ms, body: truncateText(up.ok ? sanitizeJsonResponse(raw, { doStripThought: true }) : raw, 4000) });
        recordEvent(up.ok ? 'request' : 'error', `[${lane.label}] Diagnostic (${preset.label}) on ${target.model}: HTTP ${up.status} in ${ms}ms`, { model: target.model, status: up.status, lane: lane.id });
      } catch (err) {
        results.push({ model: target.model, status: 0, ok: false, ms: now() - started, body: formatErrorDetail(err) });
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, results, health: healthFor(req.switchUser) }));
  }

  async function handleDiscoverModels(req, res) {
    const queryStr = (req.url || '').split('?')[1] || '';
    const params = new URLSearchParams(queryStr);
    const providerId = String(params.get('provider') || 'gemini').toLowerCase();
    const prov = getProvider(providerId);
    if (!prov) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `Unknown provider: ${providerId}` }));
      return;
    }
    const apiKey = getProviderApiKey(prov);
    if (!apiKey) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `No ${prov.apiKeyEnv} configured` }));
      return;
    }
    const baseUrl = getProviderBaseUrl(prov);
    if (prov.type !== 'gemini' && !baseUrl) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `Missing base URL or account ID for ${prov.label}` }));
      return;
    }

    if (prov.type === 'gemini') {
      const excluded = ['-tts', '-image', 'nano-banana', 'lyria', 'transcribe', 'robotics', 'computer-use', 'antigravity', 'deep-research', 'embedding', 'aqa', 'imagen', 'veo'];
      try {
        const up = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`);
        const data = await up.json();
        if (!up.ok) {
          res.writeHead(up.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: data?.error?.message || `HTTP ${up.status}` }));
          return;
        }
        const candidates = [];
        for (const m of (data.models || [])) {
          const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
          if (methods.length > 0 && !methods.includes('generateContent')) continue;
          const id = String(m.name || '').replace(/^models\//, '');
          if (!id || excluded.some((p) => id.includes(p))) continue;
          const group = id.startsWith('gemini-4-') ? 'Gemini 4' : id.startsWith('gemma-') ? 'Gemma' : id.includes('flash') ? 'Fast Flash' : 'Pro & Other';
          candidates.push({ id, displayName: m.displayName || id, group });
        }
        const groups = {};
        for (const c of candidates) (groups[c.group] ||= []).push(c);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, provider: prov.id, total: candidates.length, groups, models: candidates }));
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (prov.type === 'cloudflare') {
      const cfId = String(secrets[prov.accountIdEnv || 'CLOUDFLARE_ACCOUNT_ID'] || '').trim();
      try {
        const up = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${cfId}/ai/models/search?task=Text%20Generation&per_page=100`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        const data = await up.json();
        if (!up.ok || data.success === false) {
          res.writeHead(up.ok ? 502 : up.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: data?.errors?.[0]?.message || data?.error?.message || `HTTP ${up.status}` }));
          return;
        }
        const candidates = (data.result || []).map((m) => String(m.name || '').trim()).filter(Boolean).map((rawId) => ({
          id: `${prov.id}:${rawId}`, displayName: rawId, group: 'Cloudflare Text Generation',
        })).sort((a, b) => a.id.localeCompare(b.id));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, provider: prov.id, total: candidates.length, groups: { 'Cloudflare Text Generation': candidates }, models: candidates }));
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    try {
      const up = await fetchImpl(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
      const data = await up.json();
      if (!up.ok) {
        res.writeHead(up.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: data?.error?.message || `HTTP ${up.status}` }));
        return;
      }
      const nonChatRe = /(whisper|guard|tts|orpheus|embedding|dall-e|sora|moderation|audio|realtime|transcribe|image)/i;
      const candidates = [];
      for (const m of (data.data || [])) {
        const rawId = String(m.id || '').trim();
        if (!rawId || nonChatRe.test(rawId)) continue;
        if (prov.id === 'openai' && !/^(gpt-|o[134]-|o[134]$|chatgpt-)/i.test(rawId)) continue;
        const group = prov.id === 'openrouter' ? (rawId.endsWith(':free') ? 'OpenRouter Free' : 'OpenRouter Paid') : `${prov.label} Models`;
        candidates.push({ id: `${prov.id}:${rawId}`, displayName: m.name || rawId, group });
      }
      if (prov.id === 'ollama' || baseUrl.includes(':11434')) {
        const ollamaRoot = baseUrl.replace(/\/v1\/?$/, '');
        const capLimit = Math.min(candidates.length, 25);
        await Promise.all(candidates.slice(0, capLimit).map(async (c) => {
          const rawName = c.id.startsWith(`${prov.id}:`) ? c.id.slice(prov.id.length + 1) : c.id;
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 2500);
          try {
            const showRes = await fetchImpl(`${ollamaRoot}/api/show`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: rawName }),
              signal: ctrl.signal,
            });
            if (!showRes || !showRes.ok) return;
            const showData = await showRes.json();
            const capsArr = Array.isArray(showData?.capabilities) ? showData.capabilities : [];
            const supportsTools = capsArr.includes('tools');
            let contextWindow = null;
            const info = showData?.model_info && typeof showData.model_info === 'object' ? showData.model_info : {};
            for (const [k, v] of Object.entries(info)) {
              if (k.endsWith('.context_length') && Number.isFinite(Number(v)) && Number(v) > 0) {
                contextWindow = Number(v);
                break;
              }
            }
            c.capabilities = { supportsTools, ...(contextWindow ? { contextWindow } : {}) };
          } catch {} finally {
            clearTimeout(t);
          }
        }));
      }
      candidates.sort((a, b) => a.id.localeCompare(b.id));
      const groups = {};
      for (const c of candidates) (groups[c.group] ||= []).push(c);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, provider: prov.id, total: candidates.length, groups, models: candidates }));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  function handleModels(res, laneId = '') {
    const lane = laneId ? (config.lanes.find((l) => l.id === laneId) || getDefaultLane()) : getDefaultLane();
    const seen = new Set();
    const data = [];
    for (const l of (laneId ? [lane] : config.lanes)) {
      const floor = computeLaneContextFloor(l);
      for (const alias of [l.id, ...(Array.isArray(l.aliases) ? l.aliases : [])]) {
        const clean = String(alias || '').trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        data.push({
          id: clean,
          object: 'model',
          created: 0,
          owned_by: l.id,
          ...(floor !== null ? { context_length: floor } : {}),
        });
      }
      for (const t of resolveLaneTargets(l)) {
        if (seen.has(t.model)) continue;
        seen.add(t.model);
        const caps = getTargetCapabilities(t, l);
        const win = Number(caps?.contextWindow);
        data.push({
          id: t.model,
          object: 'model',
          created: 0,
          owned_by: l.id,
          ...(Number.isFinite(win) && win > 0 ? { context_length: Math.round(win) } : {}),
        });
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data }));
  }

  const server = http.createServer(async (req, res) => {
    try {
    const [urlPath, queryString = ''] = (req.url || '/').split('?');
    const wantsJson = queryString.includes('format=json');
    const acceptsHtml = (req.headers.accept || '').includes('text/html');

    if (req.method === 'GET' && (urlPath === '/health/liveness' || urlPath === '/health/live')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/health/ready') {
      if (admission.isShuttingDown()) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'shutting_down' }));
        return;
      }
      if (durabilityLatch.latched) {
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'x-switch-degraded': 'true',
          'x-switch-degraded-reason': 'ledger_persist_failed',
          'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
        });
        res.end(JSON.stringify({
          status: 'durability_latched',
          reason: 'ledger_persist_failed',
          code: durabilityLatch.code || 'EIO',
          source: durabilityLatch.source || null,
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ready' }));
      return;
    }

    if (req.method === 'GET' && (urlPath === '/favicon.ico' || urlPath === '/favicon.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      res.end(FAVICON_PNG);
      return;
    }

    const laneChatMatch = urlPath.match(/^\/(?:v1\/)?lanes\/([^/]+)\/chat\/completions$/);
    if (req.method === 'POST' && laneChatMatch) {
      if (!checkProxyAuth(req, res)) return;
      await handleChatCompletions(req, res, decodeURIComponent(laneChatMatch[1]));
      return;
    }
    if (req.method === 'POST' && (urlPath === '/v1/images/generations' || urlPath === '/v1/images/edits' || urlPath === '/images/generations' || urlPath === '/images/edits')) {
      if (!checkProxyAuth(req, res)) return;
      if (config.features?.imagesPassthrough !== true) {
        res.writeHead(501, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            message: 'Images passthrough is disabled; set features.imagesPassthrough=true to enable',
            type: 'not_implemented',
          },
        }));
        return;
      }
      const rawBody = await readRequestBody(req);
      let parsedImg = {};
      try { parsedImg = JSON.parse(rawBody || '{}'); } catch {}
      const lane = Array.isArray(config.lanes) ? (config.lanes.find((l) => l.isDefault) || config.lanes[0] || null) : null;
      const targets = lane ? resolveLaneTargets(lane) : [];
      const readyTarget = targets.find((t) => {
        const ac = selectCredentialsForTarget(t, now());
        return ac.usable.length > 0 && t.baseUrl;
      });
      if (!readyTarget) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'No ready target available for images passthrough', type: 'service_unavailable' } }));
        return;
      }
      const ac = selectCredentialsForTarget(readyTarget, now());
      const cred = ac.usable[0];
      const suffix = urlPath.endsWith('/edits') ? '/images/edits' : '/images/generations';
      const upUrl = `${String(readyTarget.baseUrl).replace(/\/+$/, '')}${suffix}`;
      const upHeaders = { 'Content-Type': req.headers['content-type'] || 'application/json' };
      if (cred.key) upHeaders.Authorization = `Bearer ${cred.key}`;
      const started = now();
      try {
        const upRes = await fetchImpl(upUrl, { method: 'POST', headers: upHeaders, body: rawBody });
        const upText = await upRes.text();
        emitJsonlLog({
          requestId: crypto.randomUUID(),
          channel: lane?.id || 'images',
          provider: readyTarget.provider,
          modelUsed: readyTarget.model,
          credentialId: safeCredentialId(cred.id),
          status: upRes.status,
          ms: now() - started,
          passthrough: suffix,
        });
        res.writeHead(upRes.status, {
          'Content-Type': upRes.headers.get('content-type') || 'application/json',
          'x-switch-provider': readyTarget.provider,
          'x-switch-model-used': readyTarget.model,
          'x-switch-credential-id': safeCredentialId(cred.id),
        });
        res.end(upText);
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Images passthrough failed: ${formatErrorDetail(err)}` } }));
      }
      return;
    }
    if (req.method === 'POST' && (urlPath === '/v1/chat/completions' || urlPath === '/chat/completions')) {
      if (!checkProxyAuth(req, res)) return;
      await handleChatCompletions(req, res, '');
      return;
    }
    const laneMessagesMatch = urlPath.match(/^\/(?:v1\/)?lanes\/([^/]+)\/messages$/);
    if (req.method === 'POST' && laneMessagesMatch) {
      if (!checkProxyAuth(req, res)) return;
      await handleAnthropicMessages(req, res, decodeURIComponent(laneMessagesMatch[1]));
      return;
    }
    if (req.method === 'POST' && urlPath === '/v1/messages') {
      if (!checkProxyAuth(req, res)) return;
      await handleAnthropicMessages(req, res, '');
      return;
    }
    if (req.method === 'POST' && urlPath === '/v1/responses') {
      if (!checkProxyAuth(req, res)) return;
      await handleResponses(req, res, '');
      return;
    }
    const laneModelsMatch = urlPath.match(/^\/(?:v1\/)?lanes\/([^/]+)\/models$/);
    if (req.method === 'GET' && laneModelsMatch) {
      if (!checkProxyAuth(req, res)) return;
      handleModels(res, decodeURIComponent(laneModelsMatch[1]));
      return;
    }
    if (req.method === 'GET' && (urlPath === '/v1/models' || urlPath === '/models')) {
      if (!checkProxyAuth(req, res)) return;
      handleModels(res);
      return;
    }

    if (req.method === 'GET' && urlPath === '/health' && wantsJson) {
      // Health checks need no login, but lanes, models and errors do.
      const user = userOf(req);
      if (!user) {
        const { ok, system } = buildHealthPayload();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok, system: { name: system.name, version: system.version } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(healthFor(user)));
      return;
    }

    if (await handleAccounts(req, res, urlPath)) return;
    if (!checkAccess(req, res, urlPath)) return;

    if (req.method === 'GET' && (urlPath === '/' || (urlPath === '/health' && acceptsHtml))) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...(accounts ? { 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN' } : {}) });
      const me = accounts ? req.switchUser : { name: '', role: 'admin' };
      res.end(DASHBOARD_HTML.replace('<body class="v3-respect-scheme">', () => `<body class="v3-respect-scheme" data-role="${me.role}" data-user="${me.name.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}">`));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/explain') {
      const explainUrl = new URL(req.url || '/api/explain', 'http://localhost');
      const reqId = String(explainUrl.searchParams.get('requestId') || '').trim();
      const evId = String(explainUrl.searchParams.get('eventId') || '').trim();
      if (!reqId && !evId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing_request_or_event_id' }));
        return;
      }
      const matched = recentEvents.filter((e) => (reqId && e.requestId === reqId) || (evId && e.id === evId));
      if (matched.length === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'event_not_found' }));
        return;
      }
      const evLane = matched.find((e) => e.lane)?.lane || '';
      const laneObj = evLane ? (config.lanes || []).find((l) => l.id === evLane) : null;
      const payloadObj = {
        status: matched.find((e) => e.status)?.status || null,
        lane: laneObj ? {
          id: laneObj.id,
          strategy: laneObj.strategy,
          timeoutMs: laneObj.timeoutMs,
          models: Array.isArray(laneObj.models) ? laneObj.models : [],
          modelCapabilities: laneObj.modelCapabilities || {},
        } : null,
        degradedReason: matched.find((e) => e.degradedReason)?.degradedReason || null,
        attempts: matched.flatMap((e) => (Array.isArray(e.attempts) ? e.attempts : [])),
      };
      const logLines = matched.map((e) => String(e.message || '')).join('\n');
      let diagnosis;
      try {
        diagnosis = JSON.parse(diagnoseWithRules(`${logLines}\nIncident:\n${JSON.stringify(payloadObj)}`));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'explain_failed' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, requestId: reqId || matched[0].requestId || null, eventId: evId || matched[0].id, source: 'rules', ...diagnosis }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/explore') {
      const exploreUrl = new URL(req.url || '/api/explore', 'http://localhost');
      const groupBy = String(exploreUrl.searchParams.get('groupBy') || 'route').trim().toLowerCase();
      const format = String(exploreUrl.searchParams.get('format') || 'json').trim().toLowerCase();
      const rows = buildExploreTable(recentEvents, groupBy);
      if (format === 'csv') {
        const csv = toCsv(rows, ['group', 'key', 'requests', 'ok', 'rescued', 'errors', 'rateLimits', 'avgLatencyMs', 'totalTokens', 'estimatedCostUsd']);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="subswitch-explore-${groupBy.replace(/[^a-z_]/g, '')}.csv"`,
        });
        res.end(csv);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, groupBy, rows }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/events/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(healthFor(req.switchUser))}\n\n`);
      res.switchRequest = req;
      sseEventClients.add(res);
      const keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(keepAlive);
          sseEventClients.delete(res);
          return;
        }
        try { res.write(': keepalive\n\n'); } catch { clearInterval(keepAlive); sseEventClients.delete(res); }
      }, 15_000);
      if (typeof keepAlive.unref === 'function') keepAlive.unref();
      req.on('close', () => {
        clearInterval(keepAlive);
        sseEventClients.delete(res);
      });
      return;
    }
    if (req.method === 'GET' && urlPath === '/metrics') {
      const currentTime = now();
      const cooldownRows = [];
      for (const [key, until] of cooldownUntil.entries()) {
        cooldownRows.push({ target: key, active: until > currentTime });
      }
      const admStats = admission.stats();
      const body = formatPrometheusMetrics({
        requests: Array.from(promRequests.values()),
        ttftSeconds: ttftSamplesSec,
        tpotSeconds: tpotSamplesSec,
        failovers: Array.from(promFailovers.values()),
        cooldowns: cooldownRows,
        shedTotal: admStats.shedCount || 0,
        ledgerOrphans: toolLedger.getOrphanCount(),
        estimatedCosts: Array.from(promCostUsd.values()),
        costPerSuccess: Array.from(laneStats.entries()).map(([route, s]) => ({ route, usd: s.costPerSuccessUsd || 0 })),
        attemptCosts: Array.from(promAttemptCost.values()),
        abandonedAttemptCosts: Array.from(laneStats.entries()).map(([route, s]) => ({ route, usd: s.abandonedAttemptCostUsd || 0 })),
        failedRequestCosts: Array.from(laneStats.entries()).map(([route, s]) => ({ route, usd: s.failedRequestCostUsd || 0 })),
        continuityCpr: Array.from(laneStats.entries()).filter(([, s]) => Number(s.cprTotalCount || 0) > 0).map(([route, s]) => ({ route, rate: Number(s.cprPreservedCount || 0) / Number(s.cprTotalCount || 1) })),
        continuityThresholds: (Array.isArray(config.lanes) ? config.lanes : []).map((l) => ({ route: l.id, threshold: Number.isFinite(Number(l.cprThreshold)) ? Number(l.cprThreshold) : 0.5 })),
        continuityOverheadSecondsTotal: Array.from(laneStats.entries()).map(([route, s]) => ({ route, seconds: Number(s.cloMsTotal || 0) / 1000 })),
        continuityOverheadSeconds: cloSamplesSec,
        cascadeAttempts: Array.from(promCascadeAttempts.values()),
        cascadeAcceptance: Array.from(promCascadeAcceptance.values()).map((row) => ({
          route: row.route,
          tier: row.tier,
          rate: row.total > 0 ? row.accepted / row.total : 0,
        })),
        hedgeFired: Array.from(promHedgeFired.values()),
        hedgeWon: Array.from(promHedgeWon.values()),
        canaryPass: Object.values(canaryState.targets || {}).map((t) => ({
          provider: t.provider || 'unknown',
          model: t.model || 'unknown',
          pass: Boolean(t.pass),
        })),
      });
      res.writeHead(200, { 'Content-Type': PROMETHEUS_CONTENT_TYPE });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && (urlPath === '/api/health' || urlPath === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(healthFor(req.switchUser)));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        config: {
          ...config,
          baseRevision: configRevision(),
          alerts: {
            ...config.alerts,
            hasSmtpPass: Boolean(secrets.SMTP_PASS),
            maskedSmtpPass: maskSecret(secrets.SMTP_PASS),
          },
        },
      }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/config') {
      await handleSaveConfig(req, res);
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/config/validate') {
      const raw = await readRequestBody(req);
      let input = {};
      try { input = JSON.parse(raw || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }
      const { baseRevision: _mark, ...candidate } = (input && typeof input === 'object' && input.config && typeof input.config === 'object')
        ? input.config
        : (input || {});
      const validation = validateConfig(candidate, { env: secrets });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: validation.ok,
        validation,
        diff: renderJsonDiff(config, candidate),
      }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/save-preset') {
      await handleSavePreset(req, res);
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/delete-preset') {
      await handleDeletePreset(req, res);
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/reset-cooldowns') {
      cooldownUntil.clear();
      probeInFlight.clear();
      credentialLastFailed.clear();
      judgePenalties.clear();
      cooldownHistory.clear();
      rrCursors.clear();
      stressRoundRobinLanes.clear();
      dailyQuotaCooldownKeys.clear();
      persistCooldowns();
      auditLog.record({ actor: req.switchUser?.name || 'admin', action: 'cooldown_clear', target: 'all' });
      recordEvent('config', 'Manually cleared all model cooldowns and Judge penalties');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, health: healthFor(req.switchUser) }));
      return;
    }
    const traceDebugMatch = urlPath.match(/^\/api\/debug\/trace\/([0-9a-f]{32})$/i);
    if (req.method === 'GET' && traceDebugMatch) {
      const tid = traceDebugMatch[1].toLowerCase();
      const rec = traceIndex.get(tid);
      if (!rec) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'traceId not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, trace: rec }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/audit/verify') {
      const chain = auditFilePath ? null : auditLog.verifyChain();
      const result = auditFilePath ? verifyAuditLogFile(auditFilePath) : { ...chain, exitCode: chain.ok ? 0 : 1, count: auditLog.getEntries().length };
      res.writeHead(result.ok ? 200 : (result.exitCode === 1 ? 409 : 500), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/tool-calls') {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const state = parsedUrl.searchParams.get('state') || '';
      const lineage = parsedUrl.searchParams.get('lineage') || '';
      const olderThanMs = Number(parsedUrl.searchParams.get('olderThanMs') || 0) || 0;
      const limit = Number(parsedUrl.searchParams.get('limit') || 100) || 100;
      const entries = toolLedger.listEntries({ state, lineage, olderThanMs, limit });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, count: entries.length, orphaned_tool_calls: toolLedger.getOrphanCount(), entries }));
      return;
    }
    const toolCallMatch = urlPath.match(/^\/api\/tool-calls\/([^/]+)$/);
    if (req.method === 'GET' && toolCallMatch) {
      const id = decodeURIComponent(toolCallMatch[1]);
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const lineage = parsedUrl.searchParams.get('lineage') || '';
      const entry = toolLedger.getByToolCallId(id, { lineage });
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'tool_call_id not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...entry }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/ledger/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, durability: getDurabilitySnapshot() }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/ledger/compact') {
      let body = {};
      try { body = JSON.parse((await readRequestBody(req)) || '{}'); } catch {}
      const targetLedger = String(body.ledger || 'both').toLowerCase();
      const result = {};
      if (targetLedger === 'tool' || targetLedger === 'both') {
        result.tool = toolLedger.compact();
      }
      if (targetLedger === 'idempotency' || targetLedger === 'both') {
        result.idempotency = idempotencyLedger.compact();
      }
      res.writeHead(durabilityLatch.latched ? 503 : 200, {
        'Content-Type': 'application/json',
        ...(durabilityLatch.latched ? {
          'x-switch-degraded': 'true',
          'x-switch-degraded-reason': 'ledger_persist_failed',
          'Access-Control-Expose-Headers': EXPOSE_SWITCH_HEADERS,
        } : {}),
      });
      res.end(JSON.stringify({ ok: !durabilityLatch.latched, result, durability: getDurabilitySnapshot() }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/ledger/resolve') {
      let body = {};
      try { body = JSON.parse((await readRequestBody(req)) || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }
      const resolved = toolLedger.resolveEntry({
        lineage: body.lineage || '',
        tool_call_id: body.tool_call_id || body.toolCallId,
        resolution: body.resolution || 'resolved',
        note: body.note || '',
      });
      if (!resolved) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'tool_call_id not found' }));
        return;
      }
      auditLog.record({ actor: req.switchUser?.name || 'admin', action: 'ledger_resolve', target: resolved.tool_call_id, details: { resolution: resolved.resolution, note: resolved.resolutionNote } });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entry: toolLedger.getByToolCallId(resolved.tool_call_id, { lineage: resolved.lineage }) }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/reset-stats') {
      laneStats.clear();
      laneModelStats.clear();
      recordEvent('config', 'Manually reset request and model counters');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, health: healthFor(req.switchUser) }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/toggle-bypass') {
      const raw = await readRequestBody(req);
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      const model = String(body.model || '').trim();
      if (!model) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Missing model' }));
        return;
      }
      if (bypassedModels.has(model)) {
        bypassedModels.delete(model);
        recordEvent('config', `Re-enabled ${model}`, { model });
      } else {
        bypassedModels.add(model);
        recordEvent('config', `Bypassed ${model}`, { model });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, health: healthFor(req.switchUser) }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/test-model') {
      await handleTestModel(req, res);
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/test-email') {
      const raw = await readRequestBody(req);
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      const host = String(body.smtpHost || config.alerts.smtpHost || '').trim();
      const portNum = Number(body.smtpPort || config.alerts.smtpPort || 587);
      const user = String(body.smtpUser || config.alerts.smtpUser || '').trim();
      const pass = typeof body.smtpPass === 'string' && body.smtpPass.trim() && !body.smtpPass.includes('••••') ? body.smtpPass.trim() : secrets.SMTP_PASS;
      const from = String(body.from || config.alerts.from || user).trim();
      const to = String(body.to || config.alerts.to || '').trim();
      try {
        const rendered = renderTestEmail({ to, from, host, port: portNum, version: APP_VERSION });
        await sendSmtpEmail({ host, port: portNum, user, pass, from, to, ...rendered });
        lastAlertSentAt = new Date(now()).toISOString();
        lastAlertError = null;
        alertsSentCount += 1;
        recordEvent('config', `Test alert email sent to ${to}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, message: `Test email sent to ${to}`, health: healthFor(req.switchUser) }));
      } catch (err) {
        lastAlertError = err.message;
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/discover-models') {
      await handleDiscoverModels(req, res);
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/debug/test-target') {
      let body = {};
      try { body = JSON.parse((await readRequestBody(req)) || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, errorClass: 'protocol_mismatch', hint: 'Send a valid JSON body with { provider, model } or { target }.' }));
        return;
      }
      const rawTarget = String(body.target || '').trim();
      const provId = String(body.provider || (rawTarget.includes(':') ? rawTarget.slice(0, rawTarget.indexOf(':')) : '')).trim();
      const rawModel = String(body.model || (rawTarget.includes(':') ? rawTarget.slice(rawTarget.indexOf(':') + 1) : rawTarget)).trim();
      const prov = config.providers.find((pr) => pr.id === provId);
      if (!prov || !prov.baseUrl) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, errorClass: 'model_not_found', hint: `Configured provider "${provId || '(empty)'}" not found or missing baseUrl.` }));
        return;
      }
      const creds = getProviderCredentials(prov);
      const apiKey = creds[0]?.key || '';
      const t0 = now();
      try {
        const hdrs = { 'Content-Type': 'application/json' };
        if (apiKey) hdrs.Authorization = `Bearer ${apiKey}`;
        const probeRes = await fetchImpl(`${prov.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ model: rawModel, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
          signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
        });
        const latencyMs = Math.max(0, now() - t0);
        if (probeRes.ok) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, status: probeRes.status, provider: prov.id, model: rawModel, latencyMs, errorClass: null, hint: 'Connection verified.' }));
          return;
        }
        let errorClass = 'upstream_error';
        let hint = 'Upstream returned an error. Check provider status and logs.';
        if (probeRes.status === 401 || probeRes.status === 403) {
          errorClass = 'auth';
          hint = 'Check API key environment variable and permissions.';
        } else if (probeRes.status === 404) {
          errorClass = 'model_not_found';
          hint = `Verify model ID "${rawModel}" is available on provider "${prov.id}".`;
        } else if (probeRes.status === 429 || probeRes.status === 402) {
          errorClass = 'rate_limited';
          hint = 'Provider rate limit or quota hit; wait or add a backup credential.';
        } else if (probeRes.status === 400 || probeRes.status === 415 || probeRes.status === 422) {
          errorClass = 'protocol_mismatch';
          hint = 'Endpoint rejected the OpenAI chat payload format; verify baseUrl ends with /v1.';
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, status: probeRes.status, provider: prov.id, model: rawModel, latencyMs, errorClass, hint }));
        return;
      } catch (err) {
        const latencyMs = Math.max(0, now() - t0);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, status: 0, provider: prov.id, model: rawModel, latencyMs, errorClass: 'unreachable', hint: `Could not reach ${prov.baseUrl} (${err?.message || 'network error'}).` }));
        return;
      }
    }
    if (req.method === 'POST' && urlPath === '/api/debug/route') {
      const raw = await readRequestBody(req);
      let input = {};
      try { input = JSON.parse(raw || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }
      const routePath = String(input.path || '');
      const pathMatch = routePath.match(/^\/(?:v1\/)?lanes\/([^/]+)\/chat\/completions$/);
      const pathLaneId = pathMatch ? decodeURIComponent(pathMatch[1]) : String(input.pathLaneId || '');
      const reqBodyObj = input.body && typeof input.body === 'object' ? input.body : {};
      const reqHeadersObj = input.headers && typeof input.headers === 'object' ? input.headers : {};
      const outputMargin = Math.max(0, Number(reqBodyObj.max_completion_tokens ?? reqBodyObj.max_tokens ?? 0) || 0);
      const route = resolveRoute(
        config,
        { pathLaneId, headers: reqHeadersObj, body: reqBodyObj },
        {
          buildCandidateChain: (ch, reqCaps) => {
            const currentTime = now();
            const totalEst = (reqCaps?.estimatedTokens || 0) + outputMargin;
            return resolveLaneTargets(ch).map((t, idx) => {
              const until = cooldownUntil.get(cooldownKey(t)) || 0;
              const caps = getTargetCapabilities(t, ch);
              const compat = checkCapabilityCompatibility(caps, reqCaps);
              const win = Number(caps?.contextWindow);
              const contextSkipped = Number.isFinite(win) && win > 0 && totalEst > win;
              const poolSize = Array.isArray(t.credentials) ? t.credentials.length : 1;
              const readyCredentials = Array.isArray(t.credentials)
                ? t.credentials.filter((c) => (cooldownUntil.get(credentialCooldownKey(t, c.id)) || 0) <= currentTime).length
                : (until > currentTime ? 0 : 1);
              return {
                index: idx,
                provider: t.provider,
                model: t.model,
                poolSize,
                readyCredentials,
                bypassed: bypassedModels.has(t.model),
                cooldownRemainingSeconds: Math.max(0, Math.ceil((until - currentTime) / 1000)),
                status: bypassedModels.has(t.model) ? 'bypassed' : until > currentTime ? 'cooldown' : 'ready',
                capabilities: caps,
                contextSkipped,
                compatible: compat.compatible && !contextSkipped,
                incompatibleReasons: contextSkipped && !compat.reasons.includes('context_window') ? [...compat.reasons, 'context_window'] : compat.reasons,
              };
            });
          },
        }
      );
      const idempotencyHint = Boolean(String(reqHeadersObj['idempotency-key'] || reqHeadersObj['Idempotency-Key'] || '').trim());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        selectedChannel: route.selectedChannel ? route.selectedChannel.id : null,
        selectedChannelLabel: route.selectedChannel ? route.selectedChannel.label : null,
        contextFloor: route.selectedChannel ? computeLaneContextFloor(route.selectedChannel) : null,
        totalEstimatedTokens: (route.capabilities?.estimatedTokens || 0) + outputMargin,
        costPreview: (() => {
          const ch = route.selectedChannel;
          const pricing = ch?.modelPricing || {};
          const estIn = Number(route.capabilities?.estimatedTokens || 0);
          const estOut = Number(outputMargin || 0);
          const costs = [];
          let hasCachePricing = false;
          for (const c of (route.candidateChain || [])) {
            const p = pricing[c.model] || pricing[String(c.model || '').replace(/^[^:]+:/, '')];
            if (!p) continue;
            if (p.cacheReadPer1M !== undefined || p.cacheWritePer1M !== undefined) hasCachePricing = true;
            const est = (estIn / 1_000_000) * Number(p.inputPer1M || 0) + (estOut / 1_000_000) * Number(p.outputPer1M || 0);
            costs.push(Number(est.toFixed(6)));
          }
          if (costs.length === 0) return { minCostUsd: null, maxCostUsd: null, cacheAwareHint: false, estimated: true };
          return {
            minCostUsd: Math.min(...costs),
            maxCostUsd: Math.max(...costs),
            cacheAwareHint: hasCachePricing,
            estimated: true,
          };
        })(),
        idempotencyHint,
        matchedBy: route.matchedBy,
        matchedRule: route.matchedRule,
        taskHint: route.taskHint,
        ignoredSignals: route.ignoredSignals,
        capabilities: route.capabilities,
        candidateChain: route.candidateChain,
        explanationText: (() => {
          const chName = route.selectedChannel ? route.selectedChannel.label : 'no channel';
          const skipped = (route.candidateChain || []).filter((c) => c.contextSkipped || c.status === 'cooling' || c.compatible === false).map((c) => `${c.model} (${c.contextSkipped ? 'context_window' : c.status})`);
          const firstReady = (route.candidateChain || []).find((c) => c.compatible && c.status === 'ready');
          const skipPart = skipped.length > 0 ? ` Skipped: ${skipped.join(', ')}.` : '';
          const pickPart = firstReady ? ` First ready candidate: ${firstReady.model}.` : ' No ready candidate available.';
          return `Matched channel "${chName}" via ${route.matchedBy || 'default'}.${skipPart}${pickPart}`;
        })(),
      }));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/assistant/search') {
      const idx = loadDocsIndex();
      if (!idx) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'docs_index_missing', message: 'docs/index.json not found. Run scripts/build-docs-index.mjs.' }));
        return;
      }
      const searchUrl = new URL(req.url || '/api/assistant/search', 'http://localhost');
      const q = String(searchUrl.searchParams.get('q') || '').trim();
      const limit = Math.max(1, Math.min(20, Number(searchUrl.searchParams.get('limit') || 6) || 6));
      const hits = searchDocs(idx, q, { limit });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        query: q,
        chunks: hits.map((c) => {
          const cleanText = String(c.text || '').replace(/\s+/g, ' ').trim();
          return {
            chunkId: c.chunkId,
            doc: c.path,
            score: c.score,
            heading: c.heading,
            path: c.path,
            snippet: cleanText.length > 220 ? `${cleanText.slice(0, 220)}…` : cleanText,
          };
        }),
      }));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/assistant/doc') {
      const docUrl = new URL(req.url || '/api/assistant/doc', 'http://localhost');
      const rawRel = String(docUrl.searchParams.get('path') || '').trim().replace(/\\/g, '/');
      const isAllowed = /^(README\.md|docs\/[A-Za-z0-9_.-]+\.md|docs\/kb\/[A-Za-z0-9_.-]+\.md|docs\/recipes\/[A-Za-z0-9_.-]+\.md)$/.test(rawRel)
        && !rawRel.includes('..');
      if (!isAllowed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'disallowed_doc_path', message: 'Only README.md, docs/*.md, docs/kb/*.md, and docs/recipes/*.md are readable.' }));
        return;
      }
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const targetPath = path.resolve(repoRoot, rawRel);
      if (!targetPath.startsWith(repoRoot + path.sep) && targetPath !== path.join(repoRoot, 'README.md')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'disallowed_doc_path' }));
        return;
      }
      try {
        const content = fs.readFileSync(targetPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: rawRel, content }));
      } catch {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'doc_not_found', path: rawRel }));
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/assistant/state') {
      const raw = await readRequestBody(req);
      let input = {};
      try { input = JSON.parse(raw || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }
      const tool = String(input.tool || '').trim();
      const args = (input.args && typeof input.args === 'object') ? input.args : {};
      const healthSnap = buildHealthPayload();
      let result = null;
      if (tool === 'get_recent_errors') {
        result = getRecentErrors({ events: recentEvents, ...args });
      } else if (tool === 'get_error_summary') {
        result = getErrorSummary({ events: recentEvents, ...args });
      } else if (tool === 'get_cooldowns') {
        result = getCooldowns({ lanes: healthSnap.lanes || [], ...args });
      } else if (tool === 'get_config_summary') {
        result = getConfigSummary({ config, ...args });
      } else if (tool === 'get_admission_stats') {
        result = getAdmissionStats({ admissionStats: healthSnap.admissionStats || {} });
      } else if (tool === 'search_docs') {
        const idx = loadDocsIndex();
        const hits = searchDocsTool({ index: idx, query: args.query || '', k: args.k || 4 });
        result = {
          chunks: hits.map((c) => {
            const cleanText = String(c.text || '').replace(/\s+/g, ' ').trim();
            return {
              chunkId: c.chunkId,
              doc: c.path,
              score: c.score,
              heading: c.heading,
              path: c.path,
              snippet: cleanText.length > 220 ? `${cleanText.slice(0, 220)}…` : cleanText,
              text: c.text,
            };
          }),
          receipt: { kind: 'docs_search', tool: 'search_docs', timestamp: new Date().toISOString(), count: hits.length, redacted: true },
        };
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_tool', allowed: ['get_recent_errors', 'get_error_summary', 'get_cooldowns', 'get_config_summary', 'get_admission_stats', 'search_docs'] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/assistant/ask') {
      const raw = await readRequestBody(req);
      let input = {};
      try { input = JSON.parse(raw || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }
      const q = String(input.query || input.question || '').trim();
      const slots = (input.slots && typeof input.slots === 'object') ? input.slots : {};
      const knownLaneIds = (config.lanes || []).map((l) => l.id).filter(Boolean);
      const knownProviderIds = (config.providers || []).map((p) => p.id).filter(Boolean);
      const fastPlan = classifyOperatorQuery(q, slots, knownLaneIds, knownProviderIds, { nowMs: now() });
      if (fastPlan) {
        const live = buildLiveAnswer({ plan: fastPlan, health: buildHealthPayload(), events: recentEvents, config, slots, timeZone: String(input.timeZone || '').slice(0, 64), nowMs: now() });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'live_state',
          provenance: 'live_state',
          answer: live.answer,
          summary: live.summary,
          rows: live.rows,
          citations: [],
          citationVerified: false,
          unverifiedReason: null,
          liveStateReceipts: live.receipts,
          slots: live.slots,
          followUpChips: live.chips,
          llmTokensUsed: 0,
        }));
        return;
      }

      // A checked FAQ entry that clearly fits is shown word for word: no model, nothing to garble.
      const faqIndex = loadDocsIndex();
      const faqHit = faqIndex ? matchFaq(faqIndex, q) : null;
      if (faqHit) {
        const c = faqHit.chunk;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ...shapeAskResponse({ answerText: `${faqText(c)} [${c.chunkId}]`, chunks: [c], index: faqIndex, decision: { source: 'faq', chunkId: c.chunkId } }),
          provenance: 'docs',
          liveStateStrip: null,
          liveStateReceipts: [],
          followUpChips: ['Check live cooldowns', 'Last 10 errors'],
          llmTokensUsed: 0,
        }));
        return;
      }

      const assistantLane = (config.lanes || []).find((l) => String(l?.id || '').toLowerCase() === 'assistant');
      if (!assistantLane) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'assistant_not_configured' }));
        return;
      }
      const idx = loadDocsIndex();
      if (!idx) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'docs_index_missing' }));
        return;
      }
      const isTroubleshootQuery = /\b(503|502|504|429|404|401|cooldown|cooling|timeout|rate limit|error|errors|failing)\b/i.test(q) && !CHANGE_REQUEST_RE.test(q);
      let liveStateStrip = null;
      const liveStateReceipts = [];
      if (isTroubleshootQuery) {
        const healthSnap = buildHealthPayload();
        const cdOut = getCooldowns({ lanes: healthSnap.lanes || [] });
        const errOut = getRecentErrors({ events: recentEvents, limit: 5 });
        liveStateReceipts.push(cdOut.receipt, errOut.receipt);
        liveStateStrip = {
          coolingCount: cdOut.rows.length,
          cooling: cdOut.rows.slice(0, 5),
          recentErrorCount: errOut.rows.length,
          recentErrors: errOut.rows.slice(0, 5).map((r) => ({ ...r, compact: formatCompactErrorRow(r) })),
        };
      }
      const docFollowUps = isTroubleshootQuery
        ? ['Open troubleshooting.md', 'Check live cooldowns', 'Suggest config patch']
        : ['Check live cooldowns', 'Last 10 errors', 'Suggest config patch'];

      const limit = Math.max(1, Math.min(12, Number(input.limit || 4) || 4));
      // The two best FAQ entries first, then the general search.
      const faqChunks = rankFaq(idx, q, 2).map((h) => ({ ...h.chunk, score: Number(h.score.toFixed(6)) }));
      const chunks = [...faqChunks, ...searchDocs(idx, q, { limit: limit + 4 }).filter((c) => !String(c.path).startsWith('examples/') || /\b(examples?|sample|template|starter)\b/i.test(q)).slice(0, limit).filter((c) => !faqChunks.some((f) => f.chunkId === c.chunkId))];
      const related = relatedFaq(idx, q);
      const notCovered = `The SUB/SWITCH documentation does not answer this, so I will not guess. Try other words, or paste the exact error text. You can also ask on the Discord: https://discord.gg/WhPy2grm7${related.length ? `\n\nThese questions are answered and may be close: ${related.map((t) => `"${t}"`).join(', ')}` : ''}`;
      if (chunks.length === 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...shapeAskResponse({ answerText: 'INSUFFICIENT_CONTEXT', chunks: [], index: idx, decision: { source: 'no_match' } }), message: notCovered, provenance: 'docs', liveStateStrip, liveStateReceipts, followUpChips: docFollowUps, llmTokensUsed: 0 }));
        return;
      }
      const laneRes = await executeLaneRequest(
        assistantLane,
        'assistantAsk',
        { messages: buildAskMessages(q, chunks), temperature: 0.1, stream: false },
        '',
        { matchedBy: MATCHED_BY.LANE_PATH || 'lane_path', client: 'assistant' },
      );
      // Without an answer from the model, one fitting FAQ entry helps more than a list of search results.
      const faqWithoutModel = () => {
        // Lane names and values are not in the FAQ, so they only get in the way of a match.
        const topic = CHANGE_REQUEST_RE.test(q)
          ? knownLaneIds.reduce((t, id) => t.split(new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i')).join(' '), q).replace(/\bto \d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?(?!\w)/gi, ' ')
          : q;
        const near = closestFaq(idx, topic);
        if (!near) return false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ...shapeAskResponse({ answerText: `The model of the Assistant did not answer, so this is the closest entry in the documentation: **${near.heading.replace(/[*\[\]]/g, '')}**\n\n${faqText(near)} [${near.chunkId}]`, chunks: [near], index: idx, decision: { source: 'faq_closest', chunkId: near.chunkId, status: laneRes?.status || 0 } }),
          provenance: liveStateStrip ? 'hybrid' : 'docs',
          liveStateStrip,
          liveStateReceipts,
          followUpChips: docFollowUps,
        }));
        return true;
      };
      if (!laneRes || (laneRes.status && laneRes.status >= 400)) {
        if (faqWithoutModel()) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ...shapeAskResponse({
            answerText: '',
            chunks,
            index: idx,
            degraded: 'search_only',
            decision: { lane: assistantLane.id, status: laneRes?.status || 0, reason: laneRes ? `upstream_http_${laneRes.status}` : 'no_lane_response' },
          }),
          provenance: liveStateStrip ? 'hybrid' : 'docs',
          liveStateStrip,
          liveStateReceipts,
          followUpChips: docFollowUps,
        }));
        return;
      }
      let answerText = '';
      let parseReason = '';
      let askUsage = null;
      try {
        const rawBody = laneRes.upstreamRes && typeof laneRes.upstreamRes.text === 'function'
          ? await laneRes.upstreamRes.text()
          : (typeof laneRes.body === 'string' ? laneRes.body : String(laneRes.body || '{}'));
        const parsed = JSON.parse(rawBody || '{}');
        answerText = String(parsed?.choices?.[0]?.message?.content || '');
        if (parsed?.usage && typeof parsed.usage === 'object') askUsage = parsed.usage;
        if (!answerText) {
          parseReason = parsed?.error?.message
            ? `upstream_error:${String(parsed.error.message).slice(0, 120)}`
            : `empty_content(status=${laneRes.status},keys=${Object.keys(parsed || {}).join(',')})`;
        }
      } catch (err) {
        answerText = '';
        parseReason = `parse_error:${err?.message || 'unknown'}`;
      }
      if (!answerText) {
        if (faqWithoutModel()) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ...shapeAskResponse({
            answerText: '',
            chunks,
            index: idx,
            degraded: 'search_only',
            decision: { lane: assistantLane.id, status: laneRes?.status || 0, reason: parseReason },
          }),
          provenance: liveStateStrip ? 'hybrid' : 'docs',
          liveStateStrip,
          liveStateReceipts,
          followUpChips: docFollowUps,
        }));
        return;
      }
      // If the model does not know, or cites a wrong source, the closest checked FAQ entry is safer.
      const shaped = shapeAskResponse({ answerText, chunks, index: idx, degraded: 'none', decision: { lane: assistantLane.id, status: laneRes?.status || 200 } });
      // A real source is not enough: a second, short call checks that the answer fits the question and the source.
      // If that call fails, the answer is shown as before.
      let rejected = false;
      let answerCheck = 'none';
      if (shaped.citationVerified) {
        answerCheck = 'skipped';
        // The user is waiting, so a provider that hangs may not hold up a finished answer.
        const checkLane = { ...assistantLane, timeoutMs: Math.min(Number(assistantLane.timeoutMs) || 120_000, assistantCheckTimeoutMs), onExhausted: 'return_503' };
        try {
          const checkRes = await executeLaneRequest(checkLane, 'assistantCheck', { messages: buildCheckMessages(q, chunks, shaped.answer), temperature: 0, stream: false }, '', { matchedBy: MATCHED_BY.LANE_PATH || 'lane_path', client: 'assistant', quiet: true });
          if (checkRes && !(checkRes.status >= 400)) {
            const body = checkRes.upstreamRes && typeof checkRes.upstreamRes.text === 'function' ? await checkRes.upstreamRes.text() : (typeof checkRes.body === 'string' ? checkRes.body : JSON.stringify(checkRes.body || {}));
            const verdict = readVerdict(JSON.parse(body)?.choices?.[0]?.message?.content);
            if (verdict !== null) { rejected = verdict; answerCheck = verdict ? 'rejected' : 'passed'; }
          }
        } catch { /* keep the answer and say that it was not checked */ }
      }
      const askMeta = {
        provider: laneRes?.target?.provider || laneRes?.headers?.['x-switch-provider'] || null,
        model: laneRes?.target?.model || laneRes?.headers?.['x-switch-model-used'] || null,
        usage: askUsage,
        requestId: laneRes?.requestId || laneRes?.headers?.['x-switch-request-id'] || null,
      };
      const near = shaped.citationVerified && !rejected ? null : closestFaq(idx, q);
      if (near) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ...shapeAskResponse({ answerText: `Closest entry in the documentation: **${near.heading.replace(/[*\[\]]/g, '')}**\n\n${faqText(near)} [${near.chunkId}]`, chunks: [near, ...chunks.filter((c) => c.chunkId !== near.chunkId)], index: idx, decision: { source: 'faq_closest', chunkId: near.chunkId, modelStatus: shaped.unverifiedReason } }),
          ...askMeta,
          provenance: liveStateStrip ? 'hybrid' : 'docs',
          liveStateStrip,
          liveStateReceipts,
          followUpChips: docFollowUps,
        }));
        return;
      }
      if (rejected || (!shaped.insufficient && !shaped.citations.some((c) => c.valid))) answerText = 'INSUFFICIENT_CONTEXT';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ...shapeAskResponse({
          answerText,
          chunks,
          index: idx,
          degraded: 'none',
          decision: { lane: assistantLane.id, status: laneRes?.status || 200 },
        }),
        ...askMeta,
        answerCheck,
        message: notCovered,
        provenance: liveStateStrip ? 'hybrid' : 'docs',
        liveStateStrip,
        liveStateReceipts,
        followUpChips: docFollowUps,
      }));
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/assistant/suggest-config') {
      const assistantLane = (config.lanes || []).find((l) => String(l?.id || '').toLowerCase() === 'assistant');
      if (!assistantLane) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'assistant_not_configured' }));
        return;
      }
      const idx = loadDocsIndex();
      if (!idx) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'docs_index_missing' }));
        return;
      }
      const raw = await readRequestBody(req);
      let input = {};
      try { input = JSON.parse(raw || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }
      const description = String(input.description || input.query || '').trim();
      const refusal = description ? precheckSuggestRequest(description, config) : 'Please say what to change.';
      if (refusal) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, suggestion: null, diff: null, notes: [], validation: { ok: false, errors: [refusal], warnings: [] }, chunks: [], llmTokensUsed: 0 }));
        return;
      }
      const limit = Math.max(1, Math.min(12, Number(input.limit || 6) || 6));
      const chunks = searchDocs(idx, description, {
        limit,
        preferPaths: ['docs/config-reference.md', 'examples/'],
      });
      const laneRes = await executeLaneRequest(
        assistantLane,
        'assistantSuggestConfig',
        { messages: buildSuggestConfigMessages(description, chunks, config), temperature: 0.1, stream: false },
        '',
        { matchedBy: MATCHED_BY.LANE_PATH || 'lane_path', client: 'assistant' },
      );
      if (!laneRes || (laneRes.status && laneRes.status >= 400)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          degraded: 'search_only',
          suggestion: null,
          diff: null,
          validation: { ok: false, errors: ['Assistant upstream unavailable; fell back to search-only.'], warnings: [] },
          chunks: chunks.map((c) => ({ chunkId: c.chunkId, score: c.score, heading: c.heading, path: c.path })),
        }));
        return;
      }
      let content = '';
      try {
        const rawBody = laneRes.upstreamRes && typeof laneRes.upstreamRes.text === 'function'
          ? await laneRes.upstreamRes.text()
          : (typeof laneRes.body === 'string' ? laneRes.body : String(laneRes.body || '{}'));
        const parsed = JSON.parse(rawBody || '{}');
        content = String(parsed?.choices?.[0]?.message?.content || '');
      } catch {
        content = '';
      }
      const applied = applyScopedConfigPatch(config, content, { env: secrets, description });
      const pubChunks = chunks.map((c) => ({ chunkId: c.chunkId, score: c.score, heading: c.heading, path: c.path }));
      if (!applied.ok) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          suggestion: null,
          diff: null,
          validation: applied.validation,
          chunks: pubChunks,
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        suggestion: applied.patch,
        requested: applied.requested,
        notes: applied.notes,
        diff: renderJsonDiff(config, applied.candidate),
        validation: applied.validation,
        applyEnabled: assistantApplyEnabled === true,
        ...(assistantApplyEnabled === true ? { applyUrl: '/api/config' } : {}),
        chunks: pubChunks,
      }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Not found: ${req.method} ${urlPath}` } }));
    } catch (err) {
      if (err instanceof URIError && !res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'This address is not valid.', type: 'invalid_request_error' } }));
        return;
      }
      const detail = formatErrorDetail(err);
      if (logger && typeof logger.error === 'function') {
        logger.error(`[subswitch] Unhandled request error (${req.method} ${req.url || '/'}): ${detail}`);
      }
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Internal server error', type: 'internal_error' } }));
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  let shutdownPromise = null;
  function gracefulShutdown({ drainTimeoutMs = 10_000 } = {}) {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      admission.beginShutdown();
      const closeDone = new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
      if (typeof server.closeIdleConnections === 'function') {
        try { server.closeIdleConnections(); } catch {}
      }
      const drainRes = await admission.waitForDrain(drainTimeoutMs);
      if (!drainRes.drained && typeof server.closeAllConnections === 'function') {
        try { server.closeAllConnections(); } catch {}
      }
      await Promise.race([closeDone, new Promise((r) => setTimeout(r, 250).unref?.())]);
      try { await otlpExporter.flush(); } catch {}
      try { otlpExporter.close(); } catch {}
      return { drained: drainRes.drained, remaining: drainRes.remaining || 0 };
    })();
    return shutdownPromise;
  }

  return { server, cooldownUntil, buildHealthPayload, otlpExporter, auditLog, admission, gracefulShutdown, toolLedger, idempotencyLedger, durabilityLatch, affinityStore };
}

const FAVICON_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAmElEQVR4nGMQEpX+P5CYYdQBow4gV+MDf5eBcwDIchimuwOQLR8UDqDUESQ5AJvlw88BuCzBZikuRxDSh9MBpFiOywGk6CcrBHCpJcdysnIBtdPF8HQARbmAGo4YUAeQqpdq1TG5BdLQbQ/QxQHPXr6HY2zyJpdnwjG5aQOnA5Atx+YIZMuxOYLY7DnqgMGbBuiFRx0w6gAA39zzo/2wiLUAAAAASUVORK5CYII=',
  'base64'
);

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark" />
  <meta name="theme-color" content="#0f1115" />
  <title>SUB/SWITCH</title>
  <link rel="icon" type="image/png" href="/favicon.png" />
  <style>
    :root { color-scheme:dark; --bg:#0f1115; --card:#171a21; --border:#262b36; --text:#e6e9ef; --muted:#9aa4b2; --accent:#e04f44; --green:#34d399; --amber:#fbbf24; --red:#f87171; --blue:#60a5fa; }
    * { box-sizing: border-box; }
    body { margin:0; font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); padding:20px; line-height:1.45; }
    .container { max-width:1160px; margin:0 auto; display:grid; gap:14px; }
    header { display:flex; flex-wrap:nowrap; justify-content:space-between; align-items:flex-start; gap:16px; border-bottom:1px solid var(--border); padding-bottom:14px; }
    header > div:first-child { min-width:0; flex:1 1 auto; }
    .header-right { display:flex; flex-direction:column; align-items:flex-end; gap:10px; flex:0 0 auto; max-width:48%; }
    #active-model-badge { display:inline-block; max-width:280px; overflow:hidden; text-overflow:ellipsis; vertical-align:middle; }
    .header-actions { display:flex; flex-wrap:wrap; gap:10px; align-items:center; justify-content:flex-end; }
    button { background:var(--accent); color:#fff; border:none; border-radius:7px; padding:8px 14px; font-weight:600; cursor:pointer; font-size:0.84rem; }
    button.secondary { background:#262b36; color:var(--text); }
    button.mini { padding:4px 10px; font-size:0.75rem; background:#262b36; color:var(--text); }
    button.action-btn { background:#263042; color:#f3f6fb; border:1.5px solid #5c6f91; padding:9px 16px; }
    button.action-btn.primary-action { background:linear-gradient(180deg,#e5584d 0%,#c83e33 100%); border-color:#ff857b; }
    button.action-btn.test-action { background:rgba(96,165,250,0.14); border-color:rgba(96,165,250,0.65); color:#dbeafe; }
    button.action-btn.warn-action { background:rgba(251,191,36,0.13); border-color:rgba(251,191,36,0.6); color:#fef3c7; }
    @media (max-width:780px) { header { flex-wrap:wrap; } .header-right { max-width:100%; align-items:flex-start; } .header-actions { justify-content:flex-start; } }
    /* The server checks every role itself. This only hides what would be refused. */
    body:not([data-role="admin"]) [onclick*="openConfigModal("],
    body:not([data-role="admin"]) [onclick*="v3ApplyRouteDraft("],
    body:not([data-role="admin"]) [onclick*="v3MoveTarget("],
    body:not([data-role="admin"]) [onclick*="v3SaveAdvancedRoutes("],
    body:not([data-role="admin"]) [onclick*="v3PreviewAutoConfigure("],
    body:not([data-role="admin"]) [onclick*="v3ConfirmAutoConfigure("],
    body:not([data-role="admin"]) [onclick*="v3PreviewUndoAssistant("],
    body:not([data-role="admin"]) [onclick*="v3PreviewRemoveAssistant("],
    body:not([data-role="admin"]) [onclick*="v3ConfirmManageAssistant("],
    body:not([data-role="admin"]) [onclick*="v3AssistantApply("],
    body:not([data-role="admin"]) [onclick*="v3CompactLedger("],
    body:not([data-role="admin"]) [onclick*="v3ResolveEntry("],
    body:not([data-role="admin"]) [onclick*="resetStats("],
    body:not([data-role="admin"]) [onclick*="saveInspectedAsPreset("],
    body:not([data-role="admin"]) [onclick*="deleteSelectedPreset("],
    body:not([data-role="admin"]) [onclick*="sendTestEmail("],
    body:not([data-role="admin"]) [onclick*="discoverModels("],
    body:not([data-role="admin"]) .admin-only,
    body[data-role="viewer"] [onclick*="toggleBypass("],
    body[data-role="viewer"] [onclick*="resetCooldowns("],
    body[data-role="viewer"] [onclick*="v3ClearCooldownsWithUndo("],
    body[data-role="viewer"] [onclick*="openTestModal("],
    body[data-role="viewer"] [onclick*="runTest("],
    body[data-role="viewer"] [onclick*="v3TestTarget("],
    body[data-role="viewer"] [onclick*="v3AssistantSuggest("],
    body[data-role="viewer"] [onclick*="v3LoadLedger("],
    body[data-role="viewer"] [onclick*="v3VerifyAudit("] { display:none !important; }
    .account { position:relative; }
    body[data-user=""] .account { display:none; }
    .account summary { list-style:none; cursor:pointer; }
    .account summary::-webkit-details-marker { display:none; }
    .account-menu { position:absolute; right:0; top:calc(100% + 6px); z-index:60; min-width:180px; display:grid; gap:6px; padding:8px; background:var(--card); border:1px solid var(--border); border-radius:10px; box-shadow:0 10px 30px rgba(0,0,0,.45); }
    .account-menu button { text-align:left; }
    .user-row { display:grid; grid-template-columns:minmax(120px,1fr) 130px auto; gap:8px; align-items:center; padding:9px 0; border-top:1px solid var(--border); }
    @media (max-width:560px) { .user-row { grid-template-columns:1fr 1fr; } }
    .brand-link { display:inline-flex; align-items:center; gap:11px; text-decoration:none; color:inherit; }
    h1 { margin:0; font-size:1.3rem; letter-spacing:0.03em; }
    .sub { color:var(--muted); font-size:0.83rem; }
    .badge { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:999px; font-size:0.78rem; font-weight:600; border:1px solid var(--border); background:#12151b; white-space:nowrap; }
    .dot { width:8px; height:8px; border-radius:50%; background:var(--green); }
    .dot.cooldown { background:var(--amber); }
    .dot.bypassed { background:var(--muted); }
    .kpi-grid { display:grid; grid-template-columns:1.4fr 1.4fr 1fr 1.18fr 0.9fr; gap:10px; }
    .stat-label { white-space:nowrap; }
    @media (max-width:780px) { .kpi-grid { grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); } }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px; }
    .connect-grid { display:grid; grid-template-columns:1.8fr 1fr 1fr; gap:10px; }
    @media (max-width:780px) { .connect-grid { grid-template-columns:1fr; } }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px 16px; }
    .stat-label { color:var(--muted); font-size:0.74rem; text-transform:uppercase; letter-spacing:0.05em; }
    .stat-value { font-size:1.2rem; font-weight:700; margin-top:4px; word-break:break-word; }
    .kpi-model { font-size:clamp(0.84rem,1.25vw,1.02rem); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    h2 { margin:0 0 10px 0; font-size:0.98rem; }
    table { width:100%; border-collapse:collapse; font-size:0.85rem; }
    th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-weight:600; font-size:0.74rem; text-transform:uppercase; }
    code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:0.82rem; background:#101318; padding:2px 6px; border-radius:4px; }
    .form-grid { display:grid; gap:10px; }
    label { display:block; font-size:0.78rem; color:var(--muted); margin-bottom:4px; }
    input, textarea, select { width:100%; padding:8px 10px; border-radius:7px; border:1px solid var(--border); background:#101318; color:var(--text); font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:0.83rem; }
    .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
    .msg { font-size:0.84rem; color:var(--green); }
    .msg.err { color:var(--red); }
    .events { max-height:300px; overflow-y:auto; display:grid; gap:6px; }
    .event { display:flex; gap:10px; align-items:baseline; font-size:0.83rem; padding:6px 10px; background:#12151b; border-radius:6px; border:1px solid #1f2430; }
    .event button.inspect-btn { align-self:center; flex:0 0 auto; }
    .event-time { color:var(--muted); font-family:ui-monospace,monospace; font-size:0.76rem; white-space:nowrap; }
    .tag { font-size:0.7rem; font-weight:700; text-transform:uppercase; padding:2px 6px; border-radius:4px; white-space:nowrap; }
    .tag.success, .tag.recovery { background:rgba(52,211,153,0.15); color:var(--green); }
    .tag.rate_limit { background:rgba(251,191,36,0.15); color:var(--amber); }
    .tag.failover { background:rgba(96,165,250,0.15); color:var(--blue); }
    .tag.error { background:rgba(248,113,113,0.15); color:var(--red); }
    .tag.config, .tag.startup, .tag.request { background:rgba(154,164,178,0.15); color:var(--muted); }
    .filter-btn { padding:4px 10px; font-size:0.75rem; background:#262b36; color:var(--muted); }
    .filter-btn.active { background:var(--accent); color:#fff; }
    .inspect-backdrop { position:fixed; inset:0; background:rgba(0,0,0,0.72); display:none; align-items:center; justify-content:center; z-index:60; padding:16px; }
    .inspect-modal { background:var(--card); border:1px solid var(--border); border-radius:12px; max-width:860px; width:100%; max-height:88vh; overflow-y:auto; padding:16px 18px; display:grid; gap:12px; }
    .inspect-pre { margin:0; padding:10px 12px; background:#101318; border:1px solid var(--border); border-radius:7px; font-size:0.79rem; white-space:pre-wrap; word-break:break-word; max-height:260px; overflow-y:auto; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .tab-bar { display:flex; flex-wrap:wrap; gap:6px; border-bottom:1px solid var(--border); padding-bottom:8px; }
    .tab-btn { padding:6px 12px; font-size:0.8rem; background:#12151b; color:var(--muted); border:1px solid var(--border); border-radius:7px; }
    .tab-btn.active { background:var(--accent); color:#fff; border-color:var(--accent); }
    .lane-editor { background:#12151b; border:1px solid var(--border); border-radius:9px; padding:12px; display:grid; gap:8px; }
    .lane-editor details summary { cursor:pointer; color:var(--muted); font-size:0.8rem; font-weight:600; }
    .prov-pill { font-size:0.68rem; font-weight:700; text-transform:uppercase; padding:2px 6px; border-radius:4px; border:1px solid var(--border); background:#101318; color:var(--muted); }
    .key-badge { font-size:0.7rem; font-weight:600; margin-left:6px; padding:1px 6px; border-radius:4px; }
    .key-badge.set { background:rgba(52,211,153,0.15); color:var(--green); }
    .key-badge.unset { background:rgba(154,164,178,0.12); color:var(--muted); }
    .about-list { margin:8px 0 0 18px; padding:0; font-size:0.84rem; color:var(--muted); display:grid; gap:4px; }
    .about-list strong { color:var(--text); }
    .pill-list { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
    .model-pill { display:inline-flex; align-items:center; gap:6px; padding:4px 8px; border-radius:6px; border:1px solid var(--border); background:#101318; font-family:ui-monospace,monospace; font-size:0.76rem; }
    .model-pill button { padding:2px 6px; font-size:0.7rem; border-radius:4px; background:#262b36; }
    .view-tabs { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
    .view-tab { padding:7px 15px; font-size:0.84rem; font-weight:600; background:#171a21; color:var(--muted); border:1px solid var(--border); border-radius:8px; cursor:pointer; }
    .view-tab.active { background:var(--accent); color:#fff; border-color:var(--accent); }
    .bus-stack { display:grid; gap:12px; }
    .bus-card { background:#12151b; border:1px solid #2b3240; border-radius:10px; overflow:hidden; }
    .bus-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; padding:10px 14px; background:#1a1e27; border-bottom:1px solid #262b36; cursor:pointer; user-select:none; }
    .bus-head:hover { background:#1f2430; }
    .bus-head.collapsed { border-bottom:none; }
    .bus-title { display:flex; align-items:center; gap:8px; font-weight:700; font-size:0.92rem; }
    .bus-chev { color:var(--muted); font-size:0.82rem; width:14px; display:inline-block; }
    .bus-body { display:grid; gap:0; }
    .channel-block { border-top:1px solid #222732; }
    .channel-block:first-child { border-top:none; }
    .channel-block table { table-layout:fixed; width:100%; }
    .channel-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; padding:8px 14px; background:#141820; border-bottom:1px solid #1f2430; }
    .acc-item { background:#12151b; border:1px solid var(--border); border-radius:9px; overflow:hidden; }
    .acc-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; padding:9px 12px; cursor:pointer; background:#161a22; }
    .acc-head:hover { background:#1c212b; }
    .acc-body { padding:12px; border-top:1px solid var(--border); display:grid; gap:8px; }
  ${V3_STYLES}
  </style>
</head>
<body class="v3-respect-scheme">
${V3_TOP_BAR}
  <div class="container">
    <header>
      <div>
        <div class="row" style="gap:10px;">
          <a href="/" class="brand-link">
            <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
              <rect width="32" height="32" rx="7" fill="#12151b" stroke="#262b36" stroke-width="1.5"/>
              <path d="M5 11h8l3-5 4 11 3-6h4" stroke="#e04f44" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
              <circle cx="8" cy="23" r="2.1" fill="#e6e9ef"/>
              <circle cx="16" cy="23" r="2.1" fill="#34d399"/>
              <circle cx="24" cy="23" r="2.1" fill="#e04f44"/>
            </svg>
            <h1>SUB/SWITCH</h1>
          </a>
          <span id="app-version" class="badge">v3.9.0</span>
          <a id="update-pill" class="badge" href="#" target="_blank" rel="noopener noreferrer" style="display:none;text-decoration:none;border-color:rgba(251,191,36,0.55);color:var(--amber);background:rgba(251,191,36,0.1);"></a>
          <button type="button" class="mini" onclick="toggleAbout()">? About</button>
        </div>
        <div class="sub" style="margin-top:3px;">Generic multi-app LLM patch bay &amp; routing switchboard</div>
        <div class="sub" id="sys-meta" style="font-size:0.76rem;margin-top:2px;">Loading...</div>
      </div>
      <div class="header-right">
        <div class="row" style="justify-content:flex-end;">
          <span class="badge"><span class="dot"></span> <span id="uptime-text">Uptime: 0s</span></span>
          <span class="badge"><span class="dot"></span> <span id="active-model-badge">Running: -</span></span>
          <details class="account">
            <summary class="badge"><span id="account-name"></span></summary>
            <div class="account-menu">
              <button type="button" class="mini admin-only" onclick="openUsers()">Users and roles</button>
              <button type="button" class="mini" onclick="openOwnPassword()">Change my password</button>
              <button type="button" class="mini" onclick="logOut()">Log out</button>
            </div>
          </details>
        </div>
        <div class="header-actions">
          <button type="button" class="action-btn primary-action" onclick="openConfigModal()" title="Full settings modal: providers, API keys, SMTP alerts, rules &amp; defaults">&#9881; Full Config</button>
          <button type="button" class="action-btn" onclick="v3OpenAssistantPopout()" title="Open the documentation-grounded Assistant popout">Assistant</button>
          <button type="button" class="action-btn test-action" onclick="openTestModal()">Test Models</button>
          <button type="button" class="action-btn warn-action" onclick="resetCooldowns()">Clear Cooldowns</button>
        </div>
      </div>
    </header>
${V3_MARKUP}

    <div id="about-box" class="card" style="display:none;background:#12151b;">
      <div class="row" style="justify-content:space-between;">
        <strong style="font-size:0.9rem;">About SUB/SWITCH</strong>
        <button type="button" class="mini" onclick="toggleAbout()">Hide</button>
      </div>
      <ul class="about-list">
        <li><strong>Signal Buses &amp; Channels:</strong> Group related <strong>Channels</strong> under a <strong>Bus</strong> (e.g. <code>SUB/WAVE</code>, <code>QuintaOS</code>), each with its own model <strong>Chain</strong>. Route via <code>/v1/lanes/&lt;id&gt;/chat/completions</code>, <code>x-switch-lane</code>, <code>model</code> alias, or optional local <strong>Patch Rules</strong>.</li>
        <li><strong>Multi-provider &amp; custom OpenAI-compatible endpoints:</strong> Pool Gemini, Groq, Cloudflare Workers AI, OpenRouter, OpenAI, local Ollama fallback, or add your own compatible provider URLs.</li>
        <li><strong>Shared quota intelligence:</strong> Cooldowns are tracked globally by <code>baseUrl|model</code> and persisted across restarts; failovers handle <code>429</code>, <code>404</code>, <code>401/403</code>, <code>5xx</code>, timeouts, and Gemini <code>thought_signature</code> errors.</li>
        <li><strong>Per-lane policies:</strong> Configure Priority, Round-Robin, or Auto stress rotation, <code>503 + Retry-After</code> vs. local fallback, timeouts, output cleanup, and custom test presets.</li>
        <li><strong>Observability &amp; alerts:</strong> Dynamic lane stats, click-to-inspect Call Inspector (with Save as Test Preset), protocol + preset diagnostic tester, optional auth keys, and SMTP alerts.</li>
        <li><strong>Help &amp; Community:</strong> Need setup help or want to share configs? Join <a href="https://discord.gg/WhPy2grm7" target="_blank" rel="noopener noreferrer" style="color:#fbbf24;">SUB/SWITCH on Discord</a>.</li>
      </ul>
    </div>

    <div class="kpi-grid">
      <div class="card"><div class="stat-label">Last Served Model</div><div class="stat-value kpi-model" id="stat-last-served">-</div></div>
      <div class="card"><div class="stat-label">Next Up (Default)</div><div class="stat-value kpi-model" id="stat-active">-</div></div>
      <div class="card"><div class="stat-label">Total Requests</div><div class="stat-value" id="stat-total">0</div></div>
      <div class="card"><div class="stat-label">Rate Limits (429)</div><div class="stat-value" id="stat-429">0</div></div>
      <div class="card"><div class="stat-label">Requests rescued</div><div class="stat-value" id="stat-failovers">0</div></div>
    </div>

    <div class="row" style="justify-content:space-between;">
      <div class="view-tabs" id="main-view-tabs">
        <button type="button" class="view-tab active" data-v="patchbay" onclick="switchViewTab('patchbay')">Patchbay</button>
        <button type="button" class="view-tab" data-v="monitor" onclick="switchViewTab('monitor')">Monitor</button>
      </div>
      <div class="row" id="lane-pills-bar"></div>
    </div>

    <div id="view-patchbay" class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:12px;">
        <h2 style="margin:0;">Signal Buses &amp; Channels</h2>
        <div class="row">
          <button type="button" class="mini" onclick="setAllBusesCollapsed(false)">Expand All</button>
          <button type="button" class="mini" onclick="setAllBusesCollapsed(true)">Collapse All</button>
        </div>
      </div>
      <div id="bus-cards-container" class="bus-stack"></div>
    </div>

    <div id="view-monitor" class="card" style="display:none;">
      <div class="row" style="justify-content:space-between;margin-bottom:10px;">
        <div class="row" style="gap:10px;">
          <h2 style="margin:0;">Monitor · Recent Activity</h2>
          <div class="row" style="gap:4px;">
            <span role="tablist" aria-label="Monitor view mode" style="display:inline-flex;gap:4px;">
            <button type="button" role="tab" aria-selected="true" class="filter-btn active" id="mon-mode-stream" onclick="setMonitorMode('stream')">Stream</button>
            <button type="button" role="tab" aria-selected="false" class="filter-btn" id="mon-mode-chains" onclick="setMonitorMode('chains')">Chains</button>
            </span>
          </div>
        </div>
        <div class="row" id="event-filter-bar"></div>
      </div>
      <div class="events" id="events-list" style="max-height:560px;"></div>
    </div>

    <div id="view-connect" class="card" id-unused="connect-card" style="display:none;">
      <div id="connect-card">
        <div class="row" style="justify-content:space-between;margin-bottom:10px;">
          <h2 style="margin:0;">Connect an App</h2>
          <div class="tab-bar" id="connect-tabs" style="border:none;padding:0;"></div>
        </div>
        <div id="connect-body" class="form-grid"></div>
      </div>
    </div>
  </div>

  <div id="users-backdrop" class="inspect-backdrop" onclick="if(event.target===this)closeUsers()">
    <div class="inspect-modal" role="dialog" aria-labelledby="users-title">
      <div class="row" style="justify-content:space-between;">
        <strong id="users-title" style="font-size:0.95rem;"></strong>
        <button type="button" class="mini" onclick="closeUsers()">Close (Esc)</button>
      </div>
      <div id="users-body"></div>
      <div id="users-msg" class="msg" role="status"></div>
    </div>
  </div>

  <div id="inspect-backdrop" class="inspect-backdrop" onclick="if(event.target===this)closeInspect()">
    <div class="inspect-modal">
      <div class="row" style="justify-content:space-between;">
        <strong style="font-size:0.95rem;">Call Inspector</strong>
        <button type="button" class="mini" onclick="closeInspect()">Close (Esc)</button>
      </div>
      <div class="sub" id="inspect-meta"></div>
      <div><div class="row" style="justify-content:space-between;margin-bottom:4px;"><div class="stat-label">Request Prompt / Tools</div><button type="button" class="mini" onclick="copyField(document.getElementById('inspect-req').textContent, this)">Copy</button></div><pre id="inspect-req" class="inspect-pre"></pre></div>
      <div><div class="row" style="justify-content:space-between;margin-bottom:4px;"><div class="stat-label">Response Output</div><button type="button" class="mini" onclick="copyField(document.getElementById('inspect-res').textContent, this)">Copy</button></div><pre id="inspect-res" class="inspect-pre"></pre></div>
      <div class="row" id="save-preset-row" style="border-top:1px solid var(--border);padding-top:10px;display:none;">
        <input id="preset-name-input" type="text" placeholder="Preset name (e.g. smoke-test)" style="max-width:260px;" />
        <button type="button" class="secondary" onclick="saveInspectedAsPreset()">Save as Test Preset</button>
        <button type="button" class="secondary" onclick="copyInspectedAsCurl(this)">Copy as curl</button>
        <button type="button" class="secondary" onclick="exportInspectedJsonl()">Export JSONL</button>
        <button type="button" class="secondary" onclick="exportInspectedCsv()">Export CSV</button>
        <span class="sub" id="save-preset-msg"></span>
      </div>
    </div>
  </div>

  <div id="config-backdrop" class="inspect-backdrop" onclick="if(event.target===this)closeConfigModal()">
    <div class="inspect-modal">
      <div class="row" style="justify-content:space-between;">
        <strong style="font-size:0.98rem;">Patch Panel (data/config.json + .env secrets)</strong>
        <button type="button" class="mini" onclick="closeConfigModal()">Close (Esc)</button>
      </div>
      <div class="tab-bar">
        <button type="button" class="tab-btn active" onclick="switchConfigTab('lanes', this)">Channels</button>
        <button type="button" class="tab-btn" onclick="switchConfigTab('providers', this)">Providers &amp; Keys</button>
        <button type="button" class="tab-btn" onclick="switchConfigTab('alerts', this)">Alerts (SMTP)</button>
        <button type="button" class="tab-btn" onclick="switchConfigTab('rules', this)">Patch Rules</button>
        <button type="button" class="tab-btn" onclick="switchConfigTab('defaults', this)">Defaults &amp; Auth</button>
      </div>

      <div id="tab-lanes" class="form-grid">
        <div class="row" style="justify-content:space-between;">
          <span class="sub">Click a channel to expand. Each exposes <code>/v1/lanes/&lt;id&gt;/chat/completions</code> (or <code>x-switch-lane</code> / <code>model</code> alias).</span>
          <div class="row" style="gap:6px;">
            <button type="button" class="secondary" onclick="autoAssignAllLaneColors()">Auto-assign Colors</button>
            <button type="button" class="secondary" onclick="addNewLane()">+ Add Channel</button>
          </div>
        </div>
        <datalist id="bus-datalist"></datalist>
        <div id="lanes-editor-list" class="form-grid"></div>
        <details open style="border-top:1px solid var(--border);padding-top:10px;">
          <summary style="cursor:pointer;color:var(--muted);font-size:0.84rem;font-weight:600;margin-bottom:8px;">Discover &amp; Add Models</summary>
          <div class="row" style="justify-content:space-between;">
            <label style="margin:0;">Query provider catalog</label>
            <div class="row">
              <select id="discover-provider" style="width:auto;"></select>
              <select id="discover-target-lane" style="width:auto;"></select>
              <button type="button" class="secondary" id="discover-btn" onclick="discoverModels()">List Models</button>
            </div>
          </div>
          <div id="discovered-box" style="display:none;margin-top:8px;padding:10px;background:#12151b;border:1px solid var(--border);border-radius:8px;max-height:220px;overflow-y:auto;">
            <div class="row" style="justify-content:space-between;gap:8px;">
              <div class="sub" id="discover-status"></div>
              <button type="button" class="mini" id="discover-copy-btn" style="display:none;" onclick="copyAllDiscovered(this)">Copy All</button>
            </div>
            <div id="discovered-list"></div>
          </div>
        </details>
      </div>

      <div id="tab-providers" class="form-grid" style="display:none;">
        <div id="providers-editor-list" class="form-grid"></div>
        <div class="row" style="border-top:1px solid var(--border);padding-top:10px;">
          <button type="button" class="secondary" onclick="addCustomProvider()">+ Add Custom OpenAI-Compatible Provider</button>
        </div>
        <div class="lane-editor" style="margin-top:4px;">
          <strong style="font-size:0.86rem;">Local Fallback (Ollama)</strong>
          <div class="grid">
            <label style="display:flex;align-items:center;gap:6px;margin:0;"><input id="lf-enabled" type="checkbox" style="width:auto;" /> Enable local fallback</label>
            <div><label>OLLAMA_BASE_URL</label><input id="lf-url" type="text" placeholder="http://host.docker.internal:11434/v1" /></div>
            <div><label>OLLAMA_MODEL</label><input id="lf-model" type="text" placeholder="qwen2.5:7b" /></div>
          </div>
        </div>
      </div>

      <div id="tab-alerts" class="form-grid" style="display:none;">
        <label style="display:inline-flex;align-items:center;gap:6px;margin:0;color:var(--text);"><input id="alerts-enabled" type="checkbox" style="width:auto;" /> Enable SMTP Email Alerts</label>
        <div class="grid">
          <div><label>SMTP Host</label><input id="smtp-host" type="text" placeholder="smtp.example.com" /></div>
          <div><label>SMTP Port</label><input id="smtp-port" type="number" placeholder="587" /></div>
          <div><label>SMTP User</label><input id="smtp-user" type="text" placeholder="alerts@example.com" /></div>
          <div><label>SMTP Password / Token <span id="smtp-key-badge" class="key-badge unset">Not set</span></label><input id="smtp-pass" type="password" placeholder="••••" /></div>
          <div><label>From</label><input id="alert-from" type="text" placeholder="alerts@example.com" /></div>
          <div><label>To</label><input id="alert-to" type="text" placeholder="you@example.com" /></div>
          <div><label>Daily Digest Hour (0-23)</label><input id="alert-hour" type="number" min="0" max="23" /></div>
          <div><label>Critical Debounce (min)</label><input id="alert-debounce" type="number" min="1" /></div>
        </div>
        <div class="row"><button type="button" class="secondary" onclick="sendTestEmail()">Send Test Email</button><span class="sub" id="test-email-msg"></span></div>
      </div>

      <div id="tab-rules" class="form-grid" style="display:none;">
        <div class="row" style="justify-content:space-between;">
          <span class="sub">Optional fallback rules (case-insensitive substring) for apps that cannot send <code>x-switch-lane</code>. Stored only in your local <code>data/config.json</code>.</span>
          <button type="button" class="secondary" onclick="addTaskRule()">+ Add Rule</button>
        </div>
        <div id="rules-editor-list" class="form-grid"></div>
      </div>

      <div id="tab-defaults" class="form-grid" style="display:none;">
        <div class="grid">
          <div><label>Default 429 Cooldown (seconds)</label><input id="def-cooldown" type="number" min="1" /></div>
          <div><label>Max Retained Events</label><input id="def-max-events" type="number" min="20" max="500" /></div>
        </div>
        <div class="grid" style="border-top:1px solid var(--border);padding-top:10px;align-items:end;">
          <label style="display:flex;align-items:center;gap:6px;margin:0;color:var(--text);padding-bottom:8px;"><input id="def-cooldown-503-enabled" type="checkbox" style="width:auto;" /> Cool down on upstream 503 (overloaded)</label>
          <div><label>Upstream 503 Cooldown (seconds)</label><input id="def-cooldown-503-sec" type="number" min="1" max="3600" /></div>
        </div>
        <div class="grid" style="border-top:1px solid var(--border);padding-top:10px;align-items:center;">
          <label style="display:flex;align-items:center;gap:6px;margin:0;color:var(--text);"><input id="def-count-daily-quota-stress" type="checkbox" style="width:auto;" /> Count daily quota exhaustion as stress for Auto routing (switches to Round-Robin)</label>
        </div>
        <div class="grid" style="border-top:1px solid var(--border);padding-top:10px;">
          <div><label>PROXY_API_KEY (optional Bearer for /v1/*) <span id="proxy-auth-badge" class="key-badge unset">Off</span></label><input id="proxy-api-key" type="password" placeholder="Leave blank to keep open" /></div>
          <div><label>ADMIN_PASSWORD (shared login with the name admin, and for scripts) <span id="admin-auth-badge" class="key-badge unset">Off</span></label><input id="admin-password" type="password" placeholder="Leave blank to keep open" /></div>
        </div>
      </div>

      <div class="row" style="border-top:1px solid var(--border);padding-top:10px;justify-content:space-between;">
        <span class="msg" id="save-msg"></span>
        <div class="row">
          <button type="button" class="secondary" onclick="closeConfigModal()">Cancel</button>
          <button type="button" onclick="saveConfig()">Save &amp; Apply Immediately</button>
        </div>
      </div>
    </div>
  </div>

  <div id="test-backdrop" class="inspect-backdrop" onclick="if(event.target===this)closeTestModal()">
    <div class="inspect-modal">
      <div class="row" style="justify-content:space-between;">
        <strong style="font-size:0.98rem;">Model &amp; Lane Diagnostic Tester</strong>
        <button type="button" class="mini" onclick="closeTestModal()">Close (Esc)</button>
      </div>
      <div class="grid">
        <div><label>Lane</label><select id="test-lane-select" onchange="syncTestOptions()"></select></div>
        <div><label>Target</label><select id="test-target-select"></select></div>
        <div><label>Test Preset</label><select id="test-preset-select" onchange="updateDeletePresetBtn()"></select></div>
      </div>
      <div class="row">
        <button type="button" id="test-btn" onclick="runTest()">Run Test</button>
        <button type="button" class="mini" id="test-copy-btn" style="display:none;" onclick="copyField(document.getElementById('test-output').textContent, this)">Copy Output</button>
        <button type="button" class="mini" id="test-delete-preset-btn" style="display:none;" onclick="deleteSelectedPreset()">Delete Preset</button>
        <span class="sub" id="test-status"></span>
      </div>
      <pre id="test-output" class="inspect-pre" style="display:none;max-height:360px;"></pre>
    </div>
  </div>

  <script>
    let lastHealth = null;
    let draftLanes = [];
    let draftProviders = [];
    let draftTaskRules = [];
    let activeViewTab = 'patchbay';
    let expandedLanes = new Set();
    let expandedRules = new Set();
    let collapsedBuses = new Set((() => { try { return JSON.parse(localStorage.getItem('subswitch_collapsed_buses') || '[]'); } catch { return []; } })());

    function saveCollapsedBuses() {
      try { localStorage.setItem('subswitch_collapsed_buses', JSON.stringify(Array.from(collapsedBuses))); } catch {}
    }
    function toggleBusCard(busKey) {
      if (collapsedBuses.has(busKey)) collapsedBuses.delete(busKey);
      else collapsedBuses.add(busKey);
      saveCollapsedBuses();
      if (lastHealth) render(lastHealth);
    }
    function setAllBusesCollapsed(collapse) {
      if (!lastHealth) return;
      if (collapse) {
        const keys = new Set((lastHealth.lanes || []).map(l => String(l.bus || '').trim() || 'Ungrouped'));
        keys.forEach(k => collapsedBuses.add(k));
      } else {
        collapsedBuses.clear();
      }
      saveCollapsedBuses();
      render(lastHealth);
    }
    function switchViewTab(tab) {
      activeViewTab = tab;
      ['patchbay','monitor','connect'].forEach(t => {
        const el = document.getElementById('view-' + t);
        if (el) el.style.display = t === tab ? 'block' : 'none';
      });
      document.querySelectorAll('#main-view-tabs .view-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.v === tab);
      });
    }
    let eventFilter = (() => { try { return new URLSearchParams(window.location.search).get('filter') || JSON.parse(localStorage.getItem('subswitch_saved_view_v1') || '{}').filter || 'all'; } catch { return 'all'; } })();
    let clientFilter = (() => { try { return new URLSearchParams(window.location.search).get('client') || JSON.parse(localStorage.getItem('subswitch_saved_view_v1') || '{}').client || ''; } catch { return ''; } })();
    let affinityFilter = (() => { try { return new URLSearchParams(window.location.search).get('affinity') || JSON.parse(localStorage.getItem('subswitch_saved_view_v1') || '{}').affinity || ''; } catch { return ''; } })();
    function persistLiveFilters() {
      if (window.v3SaveView) window.v3SaveView({ filter: eventFilter, client: clientFilter, affinity: affinityFilter });
    }
    function setClientFilter(c) { clientFilter = c === clientFilter ? '' : (c || ''); persistLiveFilters(); if (lastHealth) render(lastHealth); }
    function setAffinityFilter(a) { affinityFilter = a === affinityFilter ? '' : (a || ''); persistLiveFilters(); if (lastHealth) render(lastHealth); }
    function resetLiveFilters() { eventFilter = 'all'; clientFilter = ''; affinityFilter = ''; persistLiveFilters(); if (lastHealth) render(lastHealth); }
    let monitorMode = 'stream';
    function setMonitorMode(m) {
      const bs = document.getElementById('mon-mode-stream');
      const bc = document.getElementById('mon-mode-chains');
      if (bs) bs.setAttribute('aria-selected', m === 'stream' ? 'true' : 'false');
      if (bc) bc.setAttribute('aria-selected', m === 'chains' ? 'true' : 'false');
      monitorMode = m === 'chains' ? 'chains' : 'stream';
      const sBtn = document.getElementById('mon-mode-stream');
      const cBtn = document.getElementById('mon-mode-chains');
      if (sBtn) sBtn.classList.toggle('active', monitorMode === 'stream');
      if (cBtn) cBtn.classList.toggle('active', monitorMode === 'chains');
      if (lastHealth) render(lastHealth);
    }
    let currentInspectEv = null;
    let modalOpen = false;

    function esc(s) { return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
    function fmtUptime(s) { const h=Math.floor(s/3600), m=Math.floor((s%3600)/60), r=s%60; return h>0 ? h+'h '+m+'m' : (m>0 ? m+'m '+r+'s' : r+'s'); }
    function fmtTok(n) { const v=Number(n||0); return v>=1e6 ? (v/1e6).toFixed(1)+'M' : (v>=1e3 ? (v/1e3).toFixed(1)+'k' : String(v)); }
    const PROV_PALETTE = ['#2dd4bf','#f472b6','#a78bfa','#38bdf8','#4ade80','#fbbf24','#f87171','#818cf8'];
    const STATUS_HUE_BANDS = [[0,14],[348,360],[34,56],[140,168]];
    function hexToHue(hex) {
      const raw = String(hex || '').trim().replace(/^#/, '');
      if (!/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw)) return null;
      const full = raw.length === 3 ? raw.split('').map(c => c + c).join('') : raw;
      const r = parseInt(full.slice(0,2), 16) / 255;
      const g = parseInt(full.slice(2,4), 16) / 255;
      const b = parseInt(full.slice(4,6), 16) / 255;
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      if (d < 0.08) return null;
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h = Math.round(h * 60);
      return h < 0 ? h + 360 : h;
    }
    function hslToHex(h, s, l) {
      const hue = ((h % 360) + 360) % 360;
      const sat = Math.max(0, Math.min(100, s)) / 100;
      const lig = Math.max(0, Math.min(100, l)) / 100;
      const c = (1 - Math.abs(2 * lig - 1)) * sat;
      const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
      const m = lig - c / 2;
      let r = 0, g = 0, b = 0;
      if (hue < 60) { r = c; g = x; } else if (hue < 120) { r = x; g = c; }
      else if (hue < 180) { g = c; b = x; } else if (hue < 240) { g = x; b = c; }
      else if (hue < 300) { r = x; b = c; } else { r = c; b = x; }
      const tx = v => Math.round((v + m) * 255).toString(16).padStart(2, '0');
      return '#' + tx(r) + tx(g) + tx(b);
    }
    function toPickerHex(val) {
      const raw = String(val || '').trim();
      if (/^#[0-9a-f]{6}$/i.test(raw)) return raw;
      if (/^#[0-9a-f]{3}$/i.test(raw)) return '#' + raw.slice(1).split('').map(c => c + c).join('');
      return '#60a5fa';
    }
    const CHANNEL_PALETTE = ['#38bdf8','#f472b6','#a78bfa','#2dd4bf','#fb7185','#818cf8','#e879f9','#67e8f9','#f9a8d4','#93c5fd'];
    function pickDistinctColor(existingColors, opts) {
      const s = opts?.saturation ?? 72, l = opts?.lightness ?? 68;
      const usedSet = new Set((existingColors || []).map(c => String(c || '').trim().toLowerCase()).filter(Boolean));
      const used = (existingColors || []).map(hexToHue).filter(h => h !== null);
      if (!used.length) return CHANNEL_PALETTE[0];
      const unused = CHANNEL_PALETTE.filter(c => !usedSet.has(c.toLowerCase()));
      if (unused.length > 0) {
        let bestColor = unused[0], bestMin = -1;
        for (const hex of unused) {
          const ch = hexToHue(hex);
          if (ch === null) continue;
          let minDist = 180;
          for (const uh of used) {
            const d = Math.abs(ch - uh) % 360;
            const dist = d > 180 ? 360 - d : d;
            if (dist < minDist) minDist = dist;
          }
          if (minDist > bestMin) { bestMin = minDist; bestColor = hex; }
        }
        return bestColor;
      }
      let bestHue = 205, bestScore = -Infinity;
      for (let cand = 0; cand < 360; cand += 5) {
        let minDist = 180;
        for (const uh of used) {
          const d = Math.abs(cand - uh) % 360;
          const dist = d > 180 ? 360 - d : d;
          if (dist < minDist) minDist = dist;
        }
        const pen = STATUS_HUE_BANDS.some(([lo, hi]) => cand >= lo && cand <= hi) ? 35 : 0;
        if (minDist - pen > bestScore) { bestScore = minDist - pen; bestHue = cand; }
      }
      return hslToHex(bestHue, s, l);
    }
    function setLaneColor(idx, val, rerender) {
      if (!draftLanes[idx]) return;
      draftLanes[idx].color = val;
      if (rerender) renderLanesEditor();
    }
    function autoColorLane(idx) {
      if (!draftLanes[idx]) return;
      const used = draftLanes.filter((_, j) => j !== idx).map(l => l.color);
      draftLanes[idx].color = pickDistinctColor(used);
      renderLanesEditor();
    }
    function autoAssignAllLaneColors() {
      const assigned = [];
      draftLanes.forEach(l => {
        l.color = pickDistinctColor(assigned);
        assigned.push(l.color);
      });
      renderLanesEditor();
    }
    function setProvColor(idx, val, rerender) {
      if (!draftProviders[idx]) return;
      draftProviders[idx].color = val;
      if (rerender) renderProvidersEditor();
    }
    function autoColorProvider(idx) {
      if (!draftProviders[idx]) return;
      const used = [...draftProviders.filter((_, j) => j !== idx).map(p => p.color), ...draftLanes.map(l => l.color)];
      draftProviders[idx].color = pickDistinctColor(used);
      renderProvidersEditor();
    }
    function genProvColor(id) {
      const s = String(id || '').trim().toLowerCase();
      let h = 0;
      for (let i = 0; i < s.length; i += 1) { h = ((h << 5) - h) + s.charCodeAt(i); h |= 0; }
      return PROV_PALETTE[Math.abs(h) % PROV_PALETTE.length];
    }
    function providerColor(id) {
      const key = String(id || '').trim().toLowerCase();
      if (key === 'ollama') return '#34d399';
      const prov = (lastHealth?.providers || []).find(p => String(p.id || '').toLowerCase() === key);
      if (prov && prov.color && prov.color !== '#9aa4b2') return prov.color;
      return genProvColor(key);
    }

    function toggleAbout() {
      const el = document.getElementById('about-box');
      el.style.display = el.style.display === 'none' ? 'block' : 'none';
    }

    function setEventFilter(f) {
      eventFilter = f;
      if (lastHealth) render(lastHealth);
    }

    function render(data) {
      lastHealth = data;
      document.getElementById('app-version').textContent = 'v' + (data.system?.version || '3.9.0');
      const updPill = document.getElementById('update-pill');
      if (data.update && data.update.updateAvailable && data.update.latestVersion) {
        updPill.style.display = 'inline-flex';
        updPill.textContent = 'Update available: v' + data.update.latestVersion;
        updPill.href = data.update.releaseUrl || 'https://github.com/Floating4-ai/subswitch';
      } else {
        updPill.style.display = 'none';
      }
      document.getElementById('sys-meta').textContent = 'Node ' + data.system.nodeVersion + ' · RAM ' + data.system.memoryRssMb + ' MB · Load ' + data.system.loadAvg1m + ' · ' + data.lanes.length + ' lane(s)';
      document.getElementById('uptime-text').textContent = 'Uptime: ' + fmtUptime(data.system.uptimeSeconds);
      const amb = document.getElementById('active-model-badge');
      amb.textContent = 'Running: ' + (data.lastActiveModel || '-');
      amb.title = data.lastActiveModel || '';
      document.getElementById('stat-last-served').textContent = data.lastActiveModel || '-';
      document.getElementById('stat-active').textContent = data.activeModel || '-';
      document.getElementById('stat-total').textContent = data.stats.totalRequests;
      document.getElementById('stat-429').textContent = data.stats.rateLimitsHit;
      document.getElementById('stat-failovers').textContent = data.stats.failovers;

      const busGroups = [];
      const busMap = new Map();
      const coolingSet = new Map();
      const hasAnyBus = data.lanes.some(l => String(l.bus || '').trim());
      for (const l of data.lanes) {
        const bKey = hasAnyBus ? (String(l.bus || '').trim() || 'Ungrouped') : (l.label || l.id);
        let grp = busMap.get(bKey);
        if (!grp) {
          grp = { name: bKey, color: l.color, channels: [], req: 0, tok: 0, cooling: 0, isSingleUnbused: !hasAnyBus };
          busMap.set(bKey, grp);
          busGroups.push(grp);
        }
        grp.channels.push(l);
        grp.req += (l.stats.totalRequests || 0);
        grp.tok += (l.stats.totalTokens || 0);
        for (const t of (l.targets || [])) {
          if (t.status === 'cooldown') {
            grp.cooling += 1;
            if (!coolingSet.has(t.model)) coolingSet.set(t.model, t.cooldownRemainingSeconds);
          }
        }
      }

      busGroups.sort((a, b) => {
        const aAsst = String(a.name || '').trim().toLowerCase() === 'ai assistant' || a.channels.every((c) => String(c?.id || '').toLowerCase() === 'assistant');
        const bAsst = String(b.name || '').trim().toLowerCase() === 'ai assistant' || b.channels.every((c) => String(c?.id || '').toLowerCase() === 'assistant');
        return Number(aAsst) - Number(bAsst);
      });

      const pillsBar = document.getElementById('lane-pills-bar');
      pillsBar.innerHTML = busGroups.map(g =>
        '<span class="badge" style="color:' + esc(g.color) + ';border-color:' + esc(g.color) + '55;">' + esc(g.name) + ': ' + g.req + ' req · ' + fmtTok(g.tok) + '</span>'
      ).join('')
        + '<span class="badge">Success: ' + data.stats.successRate + '%</span>'
        + '<button type="button" class="mini" onclick="resetStats()">Reset Stats</button>';

      const busCardsHtml = busGroups.map(g => {
        const isCol = collapsedBuses.has(g.name);
        const chCountLabel = g.channels.length === 1 ? '1 channel' : g.channels.length + ' channels';
        const coolBadge = g.cooling > 0 ? '<span class="tag rate_limit">' + g.cooling + ' cooling</span>' : '';
        const channelsHtml = g.channels.map(l => {
          const isRr = l.effectiveStrategy === 'round_robin';
          const stratSuffix = l.strategy === 'auto' ? (isRr ? ' (Auto · Stressed)' : ' (Auto)') : '';
          const stratText = (isRr ? 'Round-Robin' : 'Priority') + stratSuffix;
          const stratColor = isRr ? 'var(--red)' : 'var(--green)';
          const exText = l.onExhausted === 'return_503' ? ' · 503 on exhausted' : '';
          const mRows = (l.targets || []).map(t => {
            const dotCls = t.status === 'bypassed' ? 'bypassed' : (t.status === 'cooldown' ? 'cooldown' : '');
            const stTxt = t.status === 'bypassed' ? 'Bypassed' : (t.status === 'cooldown' ? 'Cooldown' : 'Ready');
            const dem = t.judgePenalty ? ' <span class="tag rate_limit" title="' + esc(t.judgePenalty.reason) + '">Demoted (' + t.judgePenalty.score + ')</span>' : '';
            const pColor = providerColor(t.provider);
            return '<tr>'
              + '<td style="padding-left:14px;"><span class="prov-pill" style="color:' + esc(pColor) + ';border-color:' + esc(pColor) + '55;background:' + esc(pColor) + '1a;">' + esc(t.provider) + '</span></td>'
              + '<td style="color:var(--muted);">#' + t.priority + '</td>'
              + '<td><code style="white-space:nowrap;color:' + esc(pColor) + ';border:1px solid ' + esc(pColor) + '44;">' + esc(t.model) + '</code></td>'
              + '<td><span class="badge"><span class="dot ' + dotCls + '"></span>' + stTxt + '</span>' + dem + '</td>'
              + '<td>' + (t.status === 'cooldown' ? fmtUptime(t.cooldownRemainingSeconds) : '-') + '</td>'
              + '<td>' + t.hits + '</td><td>' + t.errors + '</td>'
              + '<td>' + (t.avgMs != null ? t.avgMs + 'ms' : '-') + '</td>'
              + '<td>' + fmtTok(t.tokens) + '</td>'
              + '<td style="padding-right:14px;"><button type="button" class="mini" data-m="' + esc(t.model) + '" onclick="toggleBypass(this.dataset.m)">' + (t.status === 'bypassed' ? 'Enable' : 'Bypass') + '</button></td>'
              + '</tr>';
          }).join('');
          return '<div class="channel-block" style="border-left:3px solid ' + esc(l.color) + ';">'
            + '<div class="channel-head">'
            + '<div class="row" style="gap:8px;">'
            + '<span class="tag" style="background:' + esc(l.color) + '22;color:' + esc(l.color) + ';">' + esc(l.label) + (l.isDefault ? ' ★' : '') + '</span>'
            + '<span style="font-size:0.78rem;color:' + stratColor + ';font-weight:600;">' + esc(stratText) + '</span>'
            + '<span class="sub" style="font-size:0.74rem;">' + esc(exText) + '</span>'
            + '</div>'
            + '<span class="sub" style="font-size:0.76rem;">' + (l.stats.totalRequests||0) + ' req · ' + fmtTok(l.stats.totalTokens||0) + ' tok</span>'
            + '</div>'
            + '<table><colgroup><col style="width:108px"><col style="width:54px"><col><col style="width:104px"><col style="width:78px"><col style="width:46px"><col style="width:56px"><col style="width:68px"><col style="width:68px"><col style="width:76px"></colgroup><thead><tr><th style="padding-left:14px;">Provider</th><th>Order</th><th>Model</th><th>Status</th><th>Cooldown</th><th>Hits</th><th>Errors</th><th>Avg ms</th><th>Tokens</th><th style="padding-right:14px;">Action</th></tr></thead>'
            + '<tbody>' + mRows + '</tbody></table>'
            + '</div>';
        }).join('');
        return '<div class="bus-card">'
          + '<div class="bus-head' + (isCol ? ' collapsed' : '') + '" style="border-left:3px solid ' + esc(g.color) + ';" data-b="' + esc(g.name) + '" onclick="toggleBusCard(this.dataset.b)">'
          + '<div class="bus-title"><span class="bus-chev">' + (isCol ? '▸' : '▾') + '</span><span>' + esc(g.name) + '</span><span class="sub" style="font-weight:500;font-size:0.76rem;">' + chCountLabel + '</span>' + coolBadge + '</div>'
          + '<span class="sub" style="font-size:0.78rem;">' + g.req + ' req · ' + fmtTok(g.tok) + ' tok</span>'
          + '</div>'
          + (isCol ? '' : '<div class="bus-body">' + channelsHtml + '</div>')
          + '</div>';
      });
      if (data.localFallbackState) {
        const lf = data.localFallbackState;
        const olColor = providerColor('ollama');
        busCardsHtml.push('<div class="bus-card"><div class="bus-head" style="cursor:default;border-left:3px solid var(--green);"><div class="bus-title"><span class="tag recovery">Local Fallback</span><span class="sub" style="font-weight:400;font-size:0.76rem;">Used when cloud chains are exhausted</span></div></div>'
          + '<table><tbody><tr><td style="padding-left:14px;"><span class="prov-pill" style="color:' + esc(olColor) + ';border-color:' + esc(olColor) + '55;background:' + esc(olColor) + '1a;">ollama</span></td><td style="color:var(--muted);">FB</td><td><code style="white-space:nowrap;color:' + esc(olColor) + ';border:1px solid ' + esc(olColor) + '44;">' + esc(lf.model) + '</code></td><td><span class="badge"><span class="dot"></span>' + esc(lf.status) + '</span></td><td>-</td><td style="text-align:right;padding-right:14px;"><button type="button" class="mini" data-m="' + esc(lf.model) + '" onclick="toggleBypass(this.dataset.m)">' + (lf.status === 'bypassed' ? 'Enable' : 'Bypass') + '</button></td></tr></tbody></table></div>');
      }
      document.getElementById('bus-cards-container').innerHTML = busCardsHtml.join('');

      const banner = document.getElementById('cooldown-banner');
      if (banner) {
        if (coolingSet.size > 0) {
          const msg = 'Cooldown active: ' + Array.from(coolingSet.entries()).map(([m,s]) => m + ' (' + fmtUptime(s) + ')').join(', ');
          banner.className = 'v3-health-slot cooling';
          banner.textContent = msg;
          banner.title = msg;
        } else {
          const allTargets = (data.lanes || []).reduce((acc, l) => acc + ((l.targets || []).length), 0);
          const readyTargets = (data.lanes || []).reduce((acc, l) => acc + ((l.targets || []).filter((t) => t.status === 'ready').length), 0);
          const adm = data.admissionStats || { queueDepth: 0, shedCount: 0 };
          const orphans = Number(data.orphaned_tool_calls || 0);
          const okMsg = '● All ' + readyTargets + '/' + allTargets + ' targets ready · ' + adm.queueDepth + ' queued · ' + adm.shedCount + ' shed · ' + orphans + ' orphan' + (orphans === 1 ? '' : 's');
          banner.className = 'v3-health-slot';
          banner.textContent = okMsg;
          banner.title = okMsg;
        }
      }

      const uniqueClients = Array.from(new Set((data.recentEvents || []).map(ev => ev.client).filter(Boolean)));
      const filterBtns = [
        ['all', 'All'], ['success', '200 OK'], ['issues', 'Requests rescued & Errors'],
        ...data.lanes.map(l => ['lane:' + l.id, l.label])
      ];
      const clientBtns = uniqueClients.map(c =>
        '<button type="button" class="filter-btn ' + (clientFilter === c ? 'active' : '') + '" data-c="' + esc(c) + '" onclick="setClientFilter(this.dataset.c)">client: ' + esc(c) + '</button>'
      ).join('');
      const affBtns = ['hit', 'miss', 'broken'].map(a =>
        '<button type="button" class="filter-btn ' + (affinityFilter === a ? 'active' : '') + '" data-a="' + esc(a) + '" onclick="setAffinityFilter(this.dataset.a)">affinity: ' + a + '</button>'
      ).join('');
      const hasActiveFilters = eventFilter !== 'all' || Boolean(clientFilter) || Boolean(affinityFilter);
      const resetFilterBtn = hasActiveFilters
        ? '<button type="button" class="filter-btn" onclick="resetLiveFilters()">Reset filters</button>'
        : '';
      document.getElementById('event-filter-bar').innerHTML = filterBtns.map(([id, lbl]) =>
        '<button type="button" class="filter-btn ' + (eventFilter === id ? 'active' : '') + '" data-f="' + esc(id) + '" onclick="setEventFilter(this.dataset.f)">' + esc(lbl) + '</button>'
      ).join('') + clientBtns + affBtns + resetFilterBtn;

      const labelMap = { success:'200 OK', request:'200 OK', rate_limit:'429 LIMIT', failover:'RESCUED', recovery:'READY', error:'ERROR', config:'CONFIG', startup:'START' };
      const laneColorMap = new Map((data.lanes || []).map(l => [l.id, l.color || '#64748b']));
      const formatEvMsg = (ev) => {
        const msg = String(ev.message || '');
        if (!msg.startsWith('[')) return esc(msg);
        const endIdx = msg.indexOf(']');
        if (endIdx <= 1) return esc(msg);
        const prefix = msg.slice(1, endIdx);
        const rest = msg.slice(endIdx + 1).trimStart();
        const col = (ev.lane && laneColorMap.get(ev.lane)) || '#64748b';
        return '<span class="badge" style="background:' + esc(col) + '22;color:' + esc(col) + ';border:1px solid ' + esc(col) + '55;border-radius:4px;padding:0 5px;margin-right:5px;font-size:0.78em;font-weight:600;">' + esc(prefix) + '</span>' + esc(rest);
      };
      const filtered = (data.recentEvents || []).filter(ev => {
        if (clientFilter && ev.client !== clientFilter) return false;
        if (affinityFilter && ev.affinity !== affinityFilter) return false;
        if (eventFilter === 'success') return ev.type === 'success' || ev.type === 'request';
        if (eventFilter === 'issues') return ev.type === 'failover' || ev.type === 'rate_limit' || ev.type === 'error';
        if (eventFilter.startsWith('lane:')) return ev.lane === eventFilter.slice(5);
        return true;
      });
      renderConnectCard(data);
      if (monitorMode === 'chains') {
        const groups = new Map();
        for (const ev of filtered) {
          const cid = ev.requestId || ev.parentRequestId || ev.id;
          if (!groups.has(cid)) groups.set(cid, []);
          groups.get(cid).push(ev);
        }
        document.getElementById('events-list').innerHTML = Array.from(groups.entries()).map(([cid, items]) => {
          const shortId = String(cid).slice(0, 8);
          const rows = items.map(ev => {
            const hasIns = Boolean(ev.inspect);
            return '<div class="event" style="margin-left:10px;border-left:2px solid var(--border);">'
              + '<span class="event-time">' + new Date(ev.timestamp).toLocaleTimeString() + '</span>'
              + '<span class="tag ' + esc(ev.type) + '">' + esc(labelMap[ev.type] || ev.type) + '</span>'
              + '<span style="flex:1;">' + formatEvMsg(ev) + '</span>'
              + ((ev.type === 'error' || ev.type === 'rate_limit' || ev.type === 'failover') ? '<button type="button" class="mini" data-ev-id="' + esc(ev.id) + '" data-req-id="' + esc(ev.requestId || '') + '" onclick="explainEvent(this.dataset.reqId, this.dataset.evId)">Explain</button>' : '')
              + (hasIns ? '<button type="button" class="mini inspect-btn" aria-label="Inspect request ' + esc(String(ev.requestId || ev.id).slice(0, 8)) + ' on ' + esc(ev.lane || 'default') + '" data-id="' + esc(ev.id) + '" onclick="openInspect(this.dataset.id)">Inspect</button>' : '')
              + '<div id="explain-box-' + esc(ev.id) + '" style="display:none;width:100%;margin-top:6px;padding:8px 10px;border-radius:6px;border:1px solid var(--border);background:#0d1016;font-size:0.78rem;line-height:1.45;"></div>'
              + '</div>';
          }).join('');
          const degEv = items.find(ev => ev.degraded || ev.continuity === 'degraded');
          const degReason = degEv ? (degEv.degradedReason || degEv.continuityReason || 'degraded') : '';
          const degPill = degEv ? ' <span class="badge" style="background:#3a2b10;color:#fbbf24;border:1px solid #92400e;margin-left:6px;">DEGRADED · ' + esc(degReason) + '</span>' : '';
          return '<div style="display:grid;gap:4px;padding:6px;border:1px solid #262b36;border-radius:8px;background:#101318;">'
            + '<div class="sub" style="font-size:0.74rem;">Chain <code>' + esc(shortId) + '</code> · ' + items.length + (items.length === 1 ? ' event' : ' events') + degPill + '</div>'
            + rows + '</div>';
        }).join('');
      } else {
        document.getElementById('events-list').innerHTML = filtered.map(ev => {
          const hasIns = Boolean(ev.inspect);
          const clientChip = ev.client ? ' <span class="badge" style="margin-left:6px;background:#1e293b;color:#cbd5e1;border:1px solid #334155;">' + esc(ev.client) + '</span>' : '';
          const qwLabel = ev.quotaWindow === 'daily' ? 'daily quota reset' : (ev.quotaWindow === 'minute' ? 'per-minute' : '');
          const qwPill = ev.type === 'rate_limit' && qwLabel ? ' <span class="v3-qw-pill">' + qwLabel + '</span>' : '';
          const affBadge = ev.affinity ? ' <span class="v3-aff-badge v3-aff-' + esc(ev.affinity) + '" title="Session affinity: ' + esc(ev.affinity) + '">affinity: ' + esc(ev.affinity) + '</span>' : '';
          return '<div class="event">'
            + '<span class="event-time">' + new Date(ev.timestamp).toLocaleTimeString() + '</span>'
            + '<span class="tag ' + esc(ev.type) + '">' + esc(labelMap[ev.type] || ev.type) + '</span>'
            + '<span style="flex:1;">' + formatEvMsg(ev) + clientChip + qwPill + affBadge + '</span>'
            + ((ev.type === 'error' || ev.type === 'rate_limit' || ev.type === 'failover') ? '<button type="button" class="mini" data-ev-id="' + esc(ev.id) + '" data-req-id="' + esc(ev.requestId || '') + '" onclick="explainEvent(this.dataset.reqId, this.dataset.evId)">Explain</button>' : '')
            + (hasIns ? '<button type="button" class="mini inspect-btn" aria-label="Inspect request ' + esc(String(ev.requestId || ev.id).slice(0, 8)) + ' on ' + esc(ev.lane || 'default') + '" data-id="' + esc(ev.id) + '" onclick="openInspect(this.dataset.id)">Inspect</button>' : '')
            + '<div id="explain-box-' + esc(ev.id) + '" style="display:none;width:100%;margin-top:6px;padding:8px 10px;border-radius:6px;border:1px solid var(--border);background:#0d1016;font-size:0.78rem;line-height:1.45;"></div>'
            + '</div>';
        }).join('');
      }
    }

    async function explainEvent(reqId, evId) {
      const box = document.getElementById('explain-box-' + evId);
      if (!box) return;
      if (box.style.display === 'block' && box.dataset.loaded === '1') {
        box.style.display = 'none';
        return;
      }
      box.style.display = 'block';
      box.textContent = 'Analyzing event…';
      try {
        const qs = new URLSearchParams();
        if (reqId) qs.set('requestId', reqId);
        if (evId) qs.set('eventId', evId);
        const r = await fetch('/api/explain?' + qs.toString());
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) {
          box.textContent = 'Explain unavailable: ' + (d.error || ('HTTP ' + r.status));
          return;
        }
        const sevColor = d.severity === 'critical' ? '#f87171' : (d.severity === 'high' ? '#fb923c' : (d.severity === 'medium' ? '#fbbf24' : '#94a3b8'));
        const contrib = Array.isArray(d.contributing) && d.contributing.length
          ? '<div class="sub" style="margin-top:4px;font-size:0.74rem;">Also affected: ' + d.contributing.map((c) => esc(String(c.target || '')) + ' (' + esc(String(c.cause || '')) + ')').join(', ') + '</div>'
          : '';
        const patch = d.config_patch_hint
          ? '<pre class="inspect-pre" style="margin-top:6px;font-size:0.74rem;">' + esc(JSON.stringify(d.config_patch_hint, null, 2)) + '</pre>'
          : '';
        const safePrompt = 'How do I fix ' + String(d.root_cause || 'this error') + (d.lane ? ' on lane ' + String(d.lane) : '') + '?';
        box.dataset.loaded = '1';
        box.innerHTML = '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:4px;">'
          + '<span><span class="badge" style="color:' + esc(sevColor) + ';border:1px solid ' + esc(sevColor) + '55;background:' + esc(sevColor) + '1a;margin-right:6px;">' + esc(String(d.severity || 'unknown')) + '</span>'
          + '<strong>' + esc(String(d.root_cause || 'insufficient_context')) + '</strong>'
          + (d.target ? ' <span class="sub">on <code>' + esc(String(d.target)) + '</code></span>' : '')
          + '</span>'
          + '<button type="button" class="mini" data-ask="' + esc(safePrompt) + '" onclick="if(window.v3OpenAssistantPopout){window.v3OpenAssistantPopout(this.dataset.ask);}">Ask Assistant</button>'
          + '</div>'
          + '<div>' + esc(String(d.explanation || '')) + '</div>'
          + contrib + patch;
      } catch {
        box.textContent = 'Explain request failed.';
      }
    }

    let activeTemplateId = '';
    function selectConnectTemplate(id) {
      activeTemplateId = id;
      if (lastHealth) renderConnectCard(lastHealth);
    }
    function copyField(val, btn) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(val).catch(() => {});
      }
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = orig; }, 1200);
      }
    }
    function renderConnectCard(data) {
      const templates = data.templates || [];
      if (!templates.length) {
        document.getElementById('connect-card').style.display = 'none';
        return;
      }
      if (!activeTemplateId || !templates.some(t => t.id === activeTemplateId)) activeTemplateId = templates[0].id;
      const tpl = templates.find(t => t.id === activeTemplateId) || templates[0];
      const base = window.location.origin + '/v1';
      const apiKeyLabel = data.system?.auth?.proxyApiKeySet ? '<your PROXY_API_KEY>' : 'any-placeholder';
      const matchedLane = (data.lanes || []).find(l => l.id === tpl.id) || (data.lanes || []).find(l => l.isDefault) || (data.lanes || [])[0];
      const modelId = matchedLane ? matchedLane.id : tpl.id;
      document.getElementById('connect-tabs').innerHTML = templates.map(t =>
        '<button type="button" class="tab-btn ' + (t.id === tpl.id ? 'active' : '') + '" data-tid="' + esc(t.id) + '" onclick="selectConnectTemplate(this.dataset.tid)">' + esc(t.label) + '</button>'
      ).join('');
      const guideRows = (tpl.clientGuides || []).map(g =>
        '<div class="lane-editor" style="gap:4px;">'
        + '<div class="row" style="justify-content:space-between;"><strong style="font-size:0.84rem;">' + esc(g.app) + '</strong><span class="prov-pill">' + esc(g.testedVersion) + '</span></div>'
        + '<div class="sub" style="font-size:0.79rem;">' + esc(g.gotcha) + '</div>'
        + '</div>'
      ).join('');
      document.getElementById('connect-body').innerHTML =
        '<div class="sub">' + esc(tpl.description) + ' · Strategy: <code>' + esc(tpl.strategy) + '</code> · Timeout: <code>' + Math.round((tpl.timeoutMs||45000)/1000) + 's</code> · Exhausted: <code>' + esc(tpl.onExhausted) + '</code></div>'
        + '<div class="connect-grid">'
        + '<div><label>Base URL</label><div class="row" style="flex-wrap:nowrap;"><input readonly value="' + esc(base) + '" /><button type="button" class="mini" data-v="' + esc(base) + '" onclick="copyField(this.dataset.v,this)">Copy</button></div></div>'
        + '<div><label>API Key</label><div class="row" style="flex-wrap:nowrap;"><input readonly value="' + esc(apiKeyLabel) + '" /><button type="button" class="mini" data-v="' + esc(apiKeyLabel) + '" onclick="copyField(this.dataset.v,this)">Copy</button></div></div>'
        + '<div><label>Model ID (lane)</label><div class="row" style="flex-wrap:nowrap;"><input readonly value="' + esc(modelId) + '" /><button type="button" class="mini" data-v="' + esc(modelId) + '" onclick="copyField(this.dataset.v,this)">Copy</button></div></div>'
        + '</div>'
        + '<div class="grid">' + guideRows + '</div>';
    }

        function openInspect(evId) {
      const ev = (lastHealth?.recentEvents || []).find(e => e.id === evId);
      if (!ev || !ev.inspect) return;
      currentInspectEv = ev;
      const ins = ev.inspect;
      if (typeof window.v3OpenInspector === 'function') {
        window.v3OpenInspector({
          laneId: ins.laneId,
          laneLabel: ins.laneLabel,
          lane: ev.lane || ins.laneId,
          matchedBy: ev.matchedBy || '',
          model: ins.model || ev.model || '',
          status: ins.status || ev.status || 200,
          ms: ins.ms ?? ev.ms,
          tokens: ins.tokens,
          attempts: ev.attempts || [],
          degraded: Boolean(ev.degraded),
          degradedReason: ev.degradedReason || '',
          continuity: ev.continuity || '',
          continuityReason: ev.continuityReason || '',
          traceId: ev.traceId || '',
          request: ins.request || '',
          response: ins.response || '',
          rawPayload: ins.rawPayload,
          client: ev.client || '',
        });
        return;
      }
      const hintTxt = ins.taskHint && ins.taskHint.toLowerCase() !== String(ins.laneId || '').toLowerCase() ? ' · ' + ins.taskHint : '';
      document.getElementById('inspect-meta').textContent = (ins.laneLabel || ins.laneId || '') + hintTxt + ' · ' + (ins.model || '-') + ' · HTTP ' + (ins.status || 200) + ' · ' + (ins.ms != null ? ins.ms + 'ms' : '-');
      document.getElementById('inspect-req').textContent = ins.request || '(empty)';
      document.getElementById('inspect-res').textContent = ins.response || '(empty)';
      document.getElementById('save-preset-row').style.display = ins.rawPayload ? 'flex' : 'none';
      document.getElementById('save-preset-msg').textContent = '';
      document.getElementById('inspect-backdrop').style.display = 'flex';
    }
    function closeInspect() { document.getElementById('inspect-backdrop').style.display = 'none'; }

    async function saveInspectedAsPreset() {
      if (!currentInspectEv?.inspect?.rawPayload) return;
      const label = document.getElementById('preset-name-input').value.trim() || 'captured-call';
      const msg = document.getElementById('save-preset-msg');
      const res = await fetch('/api/save-preset', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ laneId: currentInspectEv.inspect.laneId, label, payload: currentInspectEv.inspect.rawPayload })
      });
      const data = await res.json();
      msg.textContent = data.ok ? 'Saved preset "' + label + '"!' : (data.error || 'Failed');
      if (data.ok && data.health) render(data.health);
    }

    function copyInspectedAsCurl(btn) {
      if (!currentInspectEv?.inspect?.rawPayload) return;
      const ins = currentInspectEv.inspect;
      const url = window.location.origin + '/v1/lanes/' + encodeURIComponent(ins.laneId || 'default') + '/chat/completions';
      const payload = JSON.stringify(ins.rawPayload).replace(/'/g, "'\\\\''");
      const cmd = "curl -sS '" + url + "' -H 'Content-Type: application/json' -H 'Authorization: Bearer <PROXY_API_KEY>' -d '" + payload + "'";
      copyField(cmd, btn);
      const msg = document.getElementById('save-preset-msg');
      if (msg) msg.textContent = 'Copied curl command (key redacted).';
    }

    function exportInspectedJsonl() {
      const events = (lastHealth?.recentEvents || []).filter(ev => ev.inspect);
      const lines = events.map(ev => JSON.stringify({
        ts: ev.timestamp,
        requestId: ev.requestId || ev.id,
        channel: ev.lane || ev.inspect?.laneId || '',
        matchedBy: ev.matchedBy || '',
        model: ev.model || ev.inspect?.model || '',
        status: ev.inspect?.status || ev.status || null,
        latencyMs: ev.ms || ev.inspect?.ms || null,
        degraded: Boolean(ev.degraded),
        degradedReason: ev.degradedReason || '',
        type: ev.type,
        message: ev.message,
      })).join('\\n') + '\\n';
      const blob = new Blob([lines], { type: 'application/x-ndjson' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'subswitch-events.jsonl';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }
    function exportInspectedCsv() {
      const events = (lastHealth?.recentEvents || []).map(ev => ({
        ts: ev.timestamp,
        requestId: ev.requestId || ev.id,
        channel: ev.lane || ev.inspect?.laneId || '',
        client: ev.client || '',
        affinity: ev.affinity || '',
        quotaWindow: ev.quotaWindow || '',
        matchedBy: ev.matchedBy || '',
        model: ev.model || ev.inspect?.model || '',
        status: ev.inspect?.status || ev.status || '',
        latencyMs: ev.ms || ev.inspect?.ms || '',
        degraded: Boolean(ev.degraded),
        degradedReason: ev.degradedReason || '',
        type: ev.type,
        message: ev.message,
      }));
      const csv = window.v3ToCsv ? window.v3ToCsv(events) : '';
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'subswitch-events.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    function switchConfigTab(tab, btn) {
      ['lanes','providers','alerts','rules','defaults'].forEach(t => { document.getElementById('tab-' + t).style.display = t === tab ? 'grid' : 'none'; });
      document.querySelectorAll('#config-backdrop .tab-btn').forEach(b => b.classList.remove('active'));
      if (btn) btn.classList.add('active');
    }

    // --- People: account menu, users and roles. ---
    const ME = { name: document.body.dataset.user || '', role: document.body.dataset.role || 'admin' };
    const ROLE_NAMES = { viewer: 'Viewer', operator: 'Operator', admin: 'Admin' };
    document.getElementById('account-name').textContent = ME.name + ' · ' + ROLE_NAMES[ME.role] + ' ▾';
    // When the login has ended, every call would fail without a word. Go to the login page instead.
    const plainFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const r = await plainFetch(...args);
      if (ME.name && r.status === 401 && String(args[0]).startsWith('/api/') && !String(args[0]).startsWith('/api/me/')) {
        const d = await r.clone().json().catch(() => ({}));
        if (d.code === 'login_needed') { modalOpen = false; location.href = '/login'; }
      }
      return r;
    };
    async function callUsers(path, body) {
      const msg = document.getElementById('users-msg');
      msg.className = 'msg'; msg.textContent = '';
      const r = await fetch(path, body ? { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) } : undefined);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { msg.className = 'msg err'; msg.textContent = d.error || 'That did not work.'; return null; }
      return d;
    }
    async function logOut() { await fetch('/api/logout', { method:'POST' }); location.href = '/login'; }
    function closeUsers() { document.getElementById('users-backdrop').style.display = 'none'; }
    function showUsers(title, html) {
      document.querySelector('.account').open = false;
      document.getElementById('users-title').textContent = title;
      document.getElementById('users-msg').textContent = '';
      document.getElementById('users-body').innerHTML = html;
      document.getElementById('users-backdrop').style.display = 'flex';
    }
    function openOwnPassword() {
      showUsers('Change my password', '<form class="form-grid" onsubmit="event.preventDefault();saveOwnPassword()"><label>Password now<input id="pw-now" type="password" autocomplete="current-password" required /></label><label>New password (at least 10 characters)<input id="pw-new" type="password" autocomplete="new-password" minlength="10" required /></label><label>The new password again<input id="pw-again" type="password" autocomplete="new-password" required /></label><div><button>Change password</button></div></form>');
    }
    async function saveOwnPassword() {
      const v = id => document.getElementById(id).value, msg = document.getElementById('users-msg');
      if (v('pw-new') !== v('pw-again')) { msg.className = 'msg err'; msg.textContent = 'The two new passwords are different.'; return; }
      if (await callUsers('/api/me/password', { current: v('pw-now'), next: v('pw-new') })) { document.getElementById('users-body').innerHTML = ''; msg.textContent = 'Your password is changed. Your other devices are logged out.'; }
    }
    let users = [], sharedPassword = false;
    async function openUsers() {
      showUsers('Users and roles', '<div class="sub">Loading...</div>');
      const d = await callUsers('/api/users');
      if (d) { users = d.users; sharedPassword = d.sharedPassword; renderUsers(); }
    }
    function roleSelect(attrs, role) {
      return '<select ' + attrs + '>' + Object.keys(ROLE_NAMES).map(r => '<option value="' + r + '"' + (r === role ? ' selected' : '') + '>' + ROLE_NAMES[r] + '</option>').join('') + '</select>';
    }
    function renderUsers() {
      document.getElementById('users-body').innerHTML =
        '<p class="sub" style="margin:0 0 10px;"><strong>Viewer</strong> sees lanes, errors and costs, and asks the Assistant. <strong>Operator</strong> also clears cooldowns, pauses and tests models. <strong>Admin</strong> can do everything.</p>'
        + (sharedPassword ? '<p class="sub" style="margin:0 0 10px;">The shared password from <code>ADMIN_PASSWORD</code> still works, with the name <strong>admin</strong>. To turn it off, make an admin account of your own, remove that line from <code>.env</code> and restart.</p>' : '')
        + users.map((u, i) => '<div class="user-row"><div><strong>' + esc(u.name) + '</strong><div class="sub">' + (u.closedAt ? 'Closed' : u.lastSeen ? 'Last here ' + esc(new Date(u.lastSeen).toLocaleString()) : 'Not logged in') + '</div></div>'
          + (u.closedAt ? '<span class="sub">' + ROLE_NAMES[u.role] + '</span>' : roleSelect('aria-label="Role of ' + esc(u.name) + '" onchange="changeUser(' + i + ',&quot;role&quot;,{role:this.value})"', u.role))
          + '<div class="row" style="gap:6px;">' + (u.closedAt ? '<button type="button" class="mini" onclick="changeUser(' + i + ',&quot;reopen&quot;)">Open again</button>'
            : '<button type="button" class="mini" onclick="newPasswordFor(' + i + ')">New password</button><button type="button" class="mini" onclick="closeAccount(' + i + ')">Close account</button>') + '</div></div>').join('')
        + '<form class="grid" style="border-top:1px solid var(--border);padding-top:12px;margin-top:6px;align-items:end;" onsubmit="event.preventDefault();addUser()"><label>Name<input id="nu-name" autocomplete="off" required /></label><label>First password<input id="nu-pw" type="password" autocomplete="new-password" minlength="10" required /></label><label>Role' + roleSelect('id="nu-role"', 'viewer') + '</label><div><button>Add user</button></div></form>';
    }
    async function changeUser(i, action, more) {
      const d = await callUsers('/api/users', { action, id: users[i].id, ...more });
      if (d) users = d.users;
      const text = document.getElementById('users-msg').textContent;
      renderUsers();
      if (d) document.getElementById('users-msg').textContent = 'Saved.'; else document.getElementById('users-msg').textContent = text;
    }
    function closeAccount(i) { if (window.confirm('Close the account of ' + users[i].name + '? They are logged out at once. You can open it again later.')) changeUser(i, 'close'); }
    function newPasswordFor(i) {
      const u = users[i];
      showUsers('New password for ' + u.name, '<form class="form-grid" onsubmit="event.preventDefault();changeUser(' + i + ',&quot;password&quot;,{password:document.getElementById(&quot;np&quot;).value})"><label>New password (at least 10 characters)<input id="np" type="password" autocomplete="new-password" minlength="10" required /></label><div class="row"><button>Save</button><button type="button" class="secondary" onclick="openUsers()">Back</button></div></form>');
    }
    async function addUser() {
      const v = id => document.getElementById(id).value;
      const d = await callUsers('/api/users', { action:'create', name: v('nu-name'), password: v('nu-pw'), role: v('nu-role') });
      if (d) { users = d.users; renderUsers(); document.getElementById('users-msg').textContent = 'Added. Give them the password in person. They can change it from the menu with their name.'; }
    }

    function openConfigModal() {
      if (!lastHealth || ME.role !== 'admin') return;
      modalOpen = true;
      draftLanes = JSON.parse(JSON.stringify(lastHealth.config.lanes || []));
      draftProviders = JSON.parse(JSON.stringify(lastHealth.providers || [])).map(p => ({ ...p, savedId: p.id }));
      draftTaskRules = JSON.parse(JSON.stringify(lastHealth.config.taskRules || []));
      expandedLanes.clear();
      expandedRules.clear();
      document.getElementById('save-msg').textContent = '';
      document.getElementById('lf-enabled').checked = Boolean(lastHealth.config.localFallback?.enabled);
      document.getElementById('lf-url').value = lastHealth.config.localFallback?.baseUrl || '';
      document.getElementById('lf-model').value = lastHealth.config.localFallback?.model || '';
      document.getElementById('alerts-enabled').checked = Boolean(lastHealth.config.alerts?.enabled);
      document.getElementById('smtp-host').value = lastHealth.config.alerts?.smtpHost || '';
      document.getElementById('smtp-port').value = lastHealth.config.alerts?.smtpPort || 587;
      document.getElementById('smtp-user').value = lastHealth.config.alerts?.smtpUser || '';
      document.getElementById('smtp-pass').value = lastHealth.config.alerts?.maskedSmtpPass || '';
      document.getElementById('alert-from').value = lastHealth.config.alerts?.from || '';
      document.getElementById('alert-to').value = lastHealth.config.alerts?.to || '';
      document.getElementById('alert-hour').value = lastHealth.config.alerts?.dailyHour ?? 8;
      document.getElementById('alert-debounce').value = lastHealth.config.alerts?.criticalDebounceMin ?? 30;
      const smtpBadge = document.getElementById('smtp-key-badge');
      smtpBadge.className = 'key-badge ' + (lastHealth.config.alerts?.hasSmtpPass ? 'set' : 'unset');
      smtpBadge.textContent = lastHealth.config.alerts?.hasSmtpPass ? 'Configured' : 'Not set';
      document.getElementById('def-cooldown').value = Math.round((lastHealth.config.defaultCooldownMs || 60000) / 1000);
      document.getElementById('def-cooldown-503-enabled').checked = lastHealth.config.cooldownOn503 !== false;
      document.getElementById('def-count-daily-quota-stress').checked = Boolean(lastHealth.config.countDailyQuotaAsStress);
      document.getElementById('def-cooldown-503-sec').value = Math.round((lastHealth.config.cooldown503Ms || 30000) / 1000);
      document.getElementById('def-max-events').value = lastHealth.config.maxEvents || 80;
      const pAuth = document.getElementById('proxy-auth-badge');
      pAuth.className = 'key-badge ' + (lastHealth.system.auth.proxyApiKeySet ? 'set' : 'unset');
      pAuth.textContent = lastHealth.system.auth.proxyApiKeySet ? 'Enabled' : 'Off';
      const aAuth = document.getElementById('admin-auth-badge');
      aAuth.className = 'key-badge ' + (lastHealth.system.auth.adminPasswordSet ? 'set' : 'unset');
      aAuth.textContent = lastHealth.system.auth.adminPasswordSet ? 'Enabled' : 'Off';
      renderLanesEditor();
      renderProvidersEditor();
      renderTaskRulesEditor();
      syncDiscoverSelects();
      document.getElementById('config-backdrop').style.display = 'flex';
      openedDraft = JSON.stringify(configDraft());
      openedRevision = lastHealth.config.baseRevision;
    }
    function closeConfigModal() {
      if (configIsDirty() && !window.confirm('You have unsaved changes. Close without saving them?')) return;
      modalOpen = false; document.getElementById('config-backdrop').style.display = 'none';
    }

    function syncDiscoverSelects() {
      document.getElementById('discover-provider').innerHTML = draftProviders.map(p => '<option value="' + esc(p.id) + '">' + esc(p.label) + '</option>').join('');
      document.getElementById('discover-target-lane').innerHTML = draftLanes.map((l,i) => '<option value="' + i + '">+ ' + esc(l.label) + '</option>').join('');
    }

    function weakModelsHtml(i) {
      const l = draftLanes[i];
      return (l.models||[]).map((m, k) => '<label style="display:flex;align-items:center;gap:5px;margin:0;"><input type="checkbox" style="width:auto;" ' + ((l.weakModels||[]).includes(m)?'checked':'') + ' onchange="setWeakModel(' + i + ',' + k + ',this.checked)" /> ' + esc(m) + '</label>').join('') || '<span class="sub">Add models first.</span>';
    }
    function renderWeakModels(i) {
      const box = document.getElementById('weak-models-' + i);
      if (box) box.innerHTML = weakModelsHtml(i);
    }
    function setWeakModel(i, k, on) {
      const l = draftLanes[i], m = l.models[k];
      l.weakModels = (l.weakModels||[]).filter(x => x !== m).concat(on ? [m] : []);
    }
    function updateLaneCsv(el) {
      const idx = Number(el.dataset.idx);
      const field = el.dataset.field;
      if (!draftLanes[idx] || !field) return;
      draftLanes[idx][field] = el.value.split(',').map(s => s.trim()).filter(Boolean);
    }

    function toggleLaneAcc(idx) {
      if (expandedLanes.has(idx)) expandedLanes.delete(idx);
      else expandedLanes.add(idx);
      renderLanesEditor();
    }
    function syncBusDatalist() {
      const dl = document.getElementById('bus-datalist');
      if (!dl) return;
      const names = Array.from(new Set(draftLanes.map(l => String(l.bus || '').trim()).filter(Boolean)));
      dl.innerHTML = names.map(n => '<option value="' + esc(n) + '"></option>').join('');
    }
    function renderLanesEditor() {
      syncBusDatalist();
      document.getElementById('lanes-editor-list').innerHTML = draftLanes.map((l, i) => {
        const isOpen = expandedLanes.has(i);
        const busPrefix = l.bus ? '<span class="sub">' + esc(l.bus) + ' /</span> ' : '';
        const count = (l.models || []).length;
        return '<div class="acc-item" style="border-left:3px solid ' + esc(l.color) + ';">'
          + '<div class="acc-head" onclick="toggleLaneAcc(' + i + ')">'
          + '<div class="row" style="gap:8px;">'
          + '<span class="bus-chev">' + (isOpen ? '▾' : '▸') + '</span>'
          + '<strong style="color:' + esc(l.color) + ';">' + busPrefix + esc(l.label || l.id) + (l.isDefault ? ' ★' : '') + '</strong>'
          + '<span class="sub" style="font-size:0.75rem;">' + esc(l.strategy) + ' · ' + count + (count === 1 ? ' model' : ' models') + '</span>'
          + '</div>'
          + '<span class="sub" style="font-size:0.75rem;">' + (isOpen ? 'Hide' : 'Edit') + '</span>'
          + '</div>'
          + (isOpen ? '<div class="acc-body">'
            + '<div class="row" style="justify-content:space-between;">'
            + '<label style="display:flex;align-items:center;gap:4px;margin:0;"><input type="radio" name="def-lane" ' + (l.isDefault ? 'checked' : '') + ' onchange="setDefaultLane(' + i + ')" style="width:auto;" /> Default channel</label>'
            + (draftLanes.length > 1 ? '<button type="button" class="mini" onclick="removeLane(' + i + ')">Remove</button>' : '')
            + '</div>'
            + '<div class="grid">'
            + '<div><label>Bus (optional group)</label><input list="bus-datalist" value="' + esc(l.bus || '') + '" oninput="draftLanes[' + i + '].bus=this.value;syncBusDatalist()" placeholder="e.g. QuintaOS" /></div>'
            + '<div><label>Channel Label</label><input value="' + esc(l.label) + '" oninput="draftLanes[' + i + '].label=this.value;syncDiscoverSelects()" /></div>'
            + '<div><label>ID (URL slug)</label><input value="' + esc(l.id) + '" oninput="draftLanes[' + i + '].id=this.value" /></div>'
            + '<div><label>Strategy</label><select onchange="draftLanes[' + i + '].strategy=this.value">'
            + '<option value="auto" ' + (l.strategy==='auto'?'selected':'') + '>Auto (Priority→RR)</option>'
            + '<option value="priority" ' + (l.strategy==='priority'?'selected':'') + '>Priority (Fixed)</option>'
            + '<option value="round_robin" ' + (l.strategy==='round_robin'?'selected':'') + '>Round-Robin</option>'
            + '</select></div>'
            + '<div><label>Badge Color</label><div class="row" style="flex-wrap:nowrap;gap:6px;"><input type="color" value="' + esc(toPickerHex(l.color)) + '" oninput="setLaneColor(' + i + ',this.value,true)" style="width:36px;height:34px;padding:2px;flex:0 0 auto;cursor:pointer;" /><input type="text" aria-label="Custom hex color" value="' + esc(l.color) + '" oninput="setLaneColor(' + i + ',this.value,false)" /><button type="button" class="mini" aria-label="Auto color" onclick="autoColorLane(' + i + ')" style="flex:0 0 auto;">Auto</button></div></div>'
            + '</div>'
            + '<div><label>Signal Chain (comma-separated models)</label><input value="' + esc((l.models||[]).join(',')) + '" data-idx="' + i + '" data-field="models" oninput="updateLaneCsv(this);renderWeakModels(' + i + ')" /></div>'
            + '<div><label>Weaker models: use only when the others cannot answer</label><div class="row" id="weak-models-' + i + '" style="gap:6px 14px;">' + weakModelsHtml(i) + '</div></div>'
            + '<details><summary>Advanced options (timeout, exhausted behavior, aliases, features)</summary>'
            + '<div class="grid" style="margin-top:8px;">'
            + '<div><label>Timeout (seconds)</label><input type="number" min="1" value="' + Math.round((l.timeoutMs||120000)/1000) + '" oninput="draftLanes[' + i + '].timeoutMs=Math.max(1000,Number(this.value)*1000)" /></div>'
            + '<div><label>When Exhausted</label><select onchange="draftLanes[' + i + '].onExhausted=this.value">'
            + '<option value="fallback_local" ' + (l.onExhausted==='fallback_local'?'selected':'') + '>Fallback to Ollama</option>'
            + '<option value="return_503" ' + (l.onExhausted==='return_503'?'selected':'') + '>Return 503 + Retry-After</option>'
            + '</select></div>'
            + '<div><label>Aliases (CSV)</label><input value="' + esc((l.aliases||[]).join(',')) + '" data-idx="' + i + '" data-field="aliases" oninput="updateLaneCsv(this)" /></div>'
            + '<div><label>Judge Model Override</label><input value="' + esc(l.judgeModel||'') + '" oninput="draftLanes[' + i + '].judgeModel=this.value" placeholder="Auto cross-provider" /></div>'
            + '</div>'
            + '<div class="row" style="margin-top:8px;gap:14px;">'
            + ['stripThoughtTags','spokenCleanup','stripCloudflareResponseFormat','normalizeResponseModel','pinToolCallModel','enableAsyncJudge'].map(k =>
              '<label style="display:flex;align-items:center;gap:5px;margin:0;"><input type="checkbox" style="width:auto;" ' + (l.features?.[k]?'checked':'') + ' onchange="draftLanes[' + i + '].features.' + k + '=this.checked" /> ' + k + '</label>'
            ).join('')
            + '</div></details></div>' : '')
          + '</div>';
      }).join('');
    }

    function setDefaultLane(idx) { draftLanes.forEach((l, i) => l.isDefault = i === idx); renderLanesEditor(); }
    function addNewLane() {
      const n = draftLanes.length + 1;
      const used = [...draftProviders.map(p => p.color), ...draftLanes.map(l => l.color)];
      draftLanes.push({ id:'channel-'+n, label:'Channel '+n, bus:'', color:pickDistinctColor(used), isDefault:false, aliases:[], models:[], strategy:'priority', onExhausted:'fallback_local', timeoutMs:120000, judgeModel:'', features:{ stripThoughtTags:true, spokenCleanup:false, stripCloudflareResponseFormat:false, normalizeResponseModel:false, pinToolCallModel:true, enableAsyncJudge:false }, taskOverrides:{}, testPresets:[] });
      expandedLanes.add(draftLanes.length - 1);
      renderLanesEditor(); syncDiscoverSelects();
    }
    function removeLane(idx) {
      const wasDef = draftLanes[idx].isDefault;
      draftLanes.splice(idx, 1);
      if (wasDef && draftLanes.length) draftLanes[0].isDefault = true;
      renderLanesEditor(); syncDiscoverSelects();
    }

    function toggleRuleAcc(idx) {
      if (expandedRules.has(idx)) expandedRules.delete(idx);
      else expandedRules.add(idx);
      renderTaskRulesEditor();
    }
    function renderTaskRulesEditor() {
      const el = document.getElementById('rules-editor-list');
      if (!el) return;
      if (!draftTaskRules.length) {
        el.innerHTML = '<div class="sub">No patch rules configured. Explicit URL path, <code>x-switch-lane</code> header, and <code>model</code> routing still apply.</div>';
        return;
      }
      const laneOpts = '<option value="">(keep default channel, label only)</option>' + draftLanes.map(l => '<option value="' + esc(l.id) + '">' + esc((l.bus ? l.bus + ' / ' : '') + l.label) + '</option>').join('');
      el.innerHTML = draftTaskRules.map((r, i) => {
        const isOpen = expandedRules.has(i);
        const summaryPat = r.pattern ? '<code>' + esc(r.pattern) + '</code>' : '<span class="sub">(empty)</span>';
        const summaryTarget = r.label || r.lane || 'default';
        return '<div class="acc-item">'
          + '<div class="acc-head" onclick="toggleRuleAcc(' + i + ')">'
          + '<div class="row" style="gap:8px;">'
          + '<span class="bus-chev">' + (isOpen ? '▾' : '▸') + '</span>'
          + '<input type="checkbox" style="width:auto;" ' + (r.enabled !== false ? 'checked' : '') + ' onclick="event.stopPropagation()" onchange="draftTaskRules[' + i + '].enabled=this.checked" />'
          + '<span>' + summaryPat + ' <span class="sub">→ ' + esc(summaryTarget) + '</span></span>'
          + '</div>'
          + '<div class="row" style="gap:8px;"><span class="sub" style="font-size:0.75rem;">' + (isOpen ? 'Hide' : 'Edit') + '</span><button type="button" class="mini" onclick="event.stopPropagation();removeTaskRule(' + i + ')">Remove</button></div>'
          + '</div>'
          + (isOpen ? '<div class="acc-body">'
            + '<div class="grid">'
            + '<div><label>Match text (substring)</label><input value="' + esc(r.pattern || '') + '" oninput="draftTaskRules[' + i + '].pattern=this.value" placeholder="e.g. classify mood" /></div>'
            + '<div><label>Match field</label><select onchange="draftTaskRules[' + i + '].matchField=this.value">'
            + '<option value="system" ' + (r.matchField==='system'?'selected':'') + '>System prompt only</option>'
            + '<option value="messages" ' + ((r.matchField||'messages')==='messages'?'selected':'') + '>Messages (all roles)</option>'
            + '<option value="tools" ' + (r.matchField==='tools'?'selected':'') + '>Tool names</option>'
            + '<option value="any" ' + (r.matchField==='any'?'selected':'') + '>Messages + Tools</option>'
            + '</select></div>'
            + '<div><label>Route to channel</label><select data-r="' + i + '" onchange="draftTaskRules[' + i + '].lane=this.value">' + laneOpts.replace('value="' + esc(r.lane || '') + '"', 'value="' + esc(r.lane || '') + '" selected') + '</select></div>'
            + '<div><label>Display label</label><input value="' + esc(r.label || '') + '" oninput="draftTaskRules[' + i + '].label=this.value" placeholder="e.g. tagging" /></div>'
            + '</div></div>' : '')
          + '</div>';
      }).join('');
    }
    function addTaskRule() {
      draftTaskRules.push({ id: 'rule-' + (draftTaskRules.length + 1), pattern: '', lane: '', label: '', matchField: 'messages', enabled: true });
      expandedRules.add(draftTaskRules.length - 1);
      renderTaskRulesEditor();
    }
    function removeTaskRule(idx) {
      draftTaskRules.splice(idx, 1);
      renderTaskRulesEditor();
    }

        function renderProvidersEditor() {
      document.getElementById('providers-editor-list').innerHTML = draftProviders.map((p, i) => {
        const pc = (p.color && p.color !== '#9aa4b2') ? p.color : genProvColor(p.id);
        const swatch = toPickerHex(pc);
        return '<div class="lane-editor" style="border-left:3px solid ' + esc(pc) + ';">'
          + '<div class="row" style="justify-content:space-between;"><strong><span id="prov-title-' + i + '">' + esc(p.label) + '</span> <code id="prov-code-' + i + '" style="color:' + esc(pc) + ';border:1px solid ' + esc(pc) + '44;">' + esc(p.id) + ':</code></strong>'
          + '<div class="row" style="gap:8px;flex-wrap:nowrap;"><span class="key-badge ' + (p.hasApiKey?'set':'unset') + '">' + (p.hasApiKey?'Configured':'Not set') + '</span>'
          + '<button type="button" class="mini" onclick="removeProvider(' + i + ')" title="Remove provider">Delete</button></div></div>'
          + '<div class="grid">'
          + '<div><label>Label</label><input value="' + esc(p.label) + '" oninput="setProvLabel(' + i + ',this.value)" /></div>'
          + (BUILTIN_PROVIDER_IDS.includes(p.id) ? '' : '<div><label>Short name (goes in front of its models)</label><input id="prov-id-' + i + '" value="' + esc(p.id) + '" onchange="setProvId(' + i + ',this.value,false)" /></div>')
          + '<div><label>Color</label><div class="row" style="flex-wrap:nowrap;gap:6px;"><input type="color" value="' + esc(swatch) + '" oninput="setProvColor(' + i + ',this.value,true)" style="width:36px;height:34px;padding:2px;flex:0 0 auto;cursor:pointer;" /><input type="text" aria-label="Custom hex color" value="' + esc(pc) + '" oninput="setProvColor(' + i + ',this.value,false)" /><button type="button" class="mini" aria-label="Auto color" onclick="autoColorProvider(' + i + ')" style="flex:0 0 auto;">Auto</button></div></div>'
          + (p.type === 'cloudflare'
            ? '<div><label>' + esc(p.accountIdEnv||'CLOUDFLARE_ACCOUNT_ID') + '</label><input value="' + esc(p.accountId||'') + '" oninput="draftProviders[' + i + '].accountId=this.value" /></div>'
            : '<div><label>Base URL</label><input value="' + esc(p.baseUrl||'') + '" oninput="draftProviders[' + i + '].baseUrl=this.value" /></div>')
          + '<div><label>API Key (' + esc(p.apiKeyEnv) + ')</label><input type="password" value="' + esc(p.maskedApiKey||'') + '" oninput="draftProviders[' + i + '].newApiKey=this.value" placeholder="Leave blank to keep" /></div>'
          + '</div></div>';
      }).join('');
    }

    const BUILTIN_PROVIDER_IDS = ${JSON.stringify(BUILTIN_PROVIDERS.map((b) => b.id))};
    function setProvLabel(i, value) {
      const p = draftProviders[i];
      p.label = value;
      document.getElementById('prov-title-' + i).textContent = value;
      // A new provider is called by its label. Later the short name changes only on purpose.
      if (p.followLabel && value.trim()) setProvId(i, value, true);
    }
    function setProvId(i, value, fromLabel) {
      const p = draftProviders[i], old = p.id;
      const taken = new Set(BUILTIN_PROVIDER_IDS.concat(draftProviders.filter(x => x !== p).map(x => x.id)));
      const wanted = String(value).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
      let id = wanted || old;
      for (let n = 2; taken.has(id); n += 1) id = wanted + '-' + n;
      if (!fromLabel) p.followLabel = false;
      p.id = id;
      document.getElementById('prov-code-' + i).textContent = id + ':';
      document.getElementById('prov-id-' + i).value = id;
      if (id === old) return;
      draftLanes = renameInModels(draftLanes, old, id);
      draftTaskRules = renameInModels(draftTaskRules, old, id);
      renderLanesEditor(); syncDiscoverSelects();
    }
    // Changes "old:model" to "new:model" in every value and key, so that no lane loses its models.
    function renameInModels(x, old, id) {
      const fix = v => v.toLowerCase().startsWith(old + ':') ? id + v.slice(old.length) : v;
      if (typeof x === 'string') return fix(x);
      if (Array.isArray(x)) return x.map(v => renameInModels(v, old, id));
      if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [fix(k), renameInModels(v, old, id)]));
      return x;
    }
    // Settings without a field in this window can name a provider too.
    function renamedSettings() {
      const out = {};
      draftProviders.filter(p => p.savedId && p.savedId !== p.id).forEach(p => {
        ['policy', 'modelCapabilities'].forEach(k => {
          const v = out[k] ?? lastHealth.config[k];
          if (v !== undefined) out[k] = renameInModels(v, p.savedId, p.id);
        });
        ['allowedProviders', 'deniedProviders'].forEach(k => {
          const list = out.policy?.rules?.[k];
          if (Array.isArray(list)) out.policy.rules[k] = list.map(x => String(x).toLowerCase() === p.savedId ? p.id : x);
        });
      });
      return out;
    }

    function removeProvider(idx) {
      const prov = draftProviders[idx];
      if (!prov) return;
      const prefix = prov.id + ':';
      const usedIn = draftLanes.filter(l => (l.models || []).some(m => String(m).startsWith(prefix))).map(l => l.label || l.id);
      const msg = usedIn.length
        ? 'Delete provider "' + (prov.label || prov.id) + '"? It is still referenced by: ' + usedIn.join(', ') + '. Save Config to persist.'
        : 'Delete provider "' + (prov.label || prov.id) + '"? Save Config to persist.';
      if (!window.confirm(msg)) return;
      draftProviders.splice(idx, 1);
      renderProvidersEditor(); syncDiscoverSelects();
    }

    function addCustomProvider() {
      const existing = new Set(draftProviders.map(p => p.id));
      let n = draftProviders.length + 1;
      while (existing.has('custom-' + n)) n += 1;
      const used = [...draftProviders.map(p => p.color), ...draftLanes.map(l => l.color)];
      draftProviders.push({ id:'custom-'+n, label:'Custom '+n, type:'openai', baseUrl:'https://api.example.com/v1', apiKeyEnv:'CUSTOM_'+n+'_API_KEY', accountIdEnv:'', color:pickDistinctColor(used), quirks:{}, hasApiKey:false, maskedApiKey:'', newApiKey:'', followLabel:true });
      renderProvidersEditor(); syncDiscoverSelects();
    }

    let lastDiscoveredIds = [];
    function copyAllDiscovered(btn) {
      if (!lastDiscoveredIds.length) return;
      copyField(lastDiscoveredIds.join('\\n'), btn);
    }
    async function discoverModels() {
      const provId = document.getElementById('discover-provider').value;
      const box = document.getElementById('discovered-box');
      const statusEl = document.getElementById('discover-status');
      const listEl = document.getElementById('discovered-list');
      const copyBtn = document.getElementById('discover-copy-btn');
      box.style.display = 'block';
      statusEl.textContent = 'Querying ' + provId + '...';
      listEl.innerHTML = '';
      lastDiscoveredIds = [];
      if (copyBtn) copyBtn.style.display = 'none';
      const res = await fetch('/api/discover-models?provider=' + encodeURIComponent(provId));
      const data = await res.json();
      if (!data.ok) { statusEl.textContent = 'Error: ' + (data.error || 'Failed'); return; }
      lastDiscoveredIds = (data.models || []).map(m => m.id);
      if (copyBtn && lastDiscoveredIds.length) copyBtn.style.display = 'inline-flex';
      statusEl.textContent = 'Found ' + data.total + ' models — click to append to selected lane:';
      listEl.innerHTML = Object.entries(data.groups || {}).map(([g, items]) =>
        '<div style="margin-top:8px;"><div class="stat-label">' + esc(g) + ' (' + items.length + ')</div><div class="pill-list">'
        + items.map(m => '<span class="model-pill"><span>' + esc(m.id) + '</span><button type="button" data-id="' + esc(m.id) + '" onclick="copyField(this.dataset.id, this)">Copy</button><button type="button" data-id="' + esc(m.id) + '" onclick="appendDiscovered(this.dataset.id)">+ Add</button></span>').join('')
        + '</div></div>'
      ).join('');
    }

    function appendDiscovered(modelId) {
      const idx = Number(document.getElementById('discover-target-lane').value || 0);
      const lane = draftLanes[idx];
      if (!lane) return;
      if (!lane.models.includes(modelId)) lane.models.push(modelId);
      renderLanesEditor();
    }

    // Everything in this window that a save would send.
    function configDraft() {
      const providerSecrets = {}, providerAccounts = {};
      draftProviders.forEach(p => {
        if (p.newApiKey && !p.newApiKey.includes('••••')) providerSecrets[p.apiKeyEnv] = p.newApiKey;
        if (p.type === 'cloudflare' && p.accountId !== undefined) providerAccounts[p.accountIdEnv || 'CLOUDFLARE_ACCOUNT_ID'] = p.accountId;
      });
      return {
      defaultCooldownMs: Number(document.getElementById('def-cooldown').value) * 1000,
      countDailyQuotaAsStress: document.getElementById('def-count-daily-quota-stress').checked,
      cooldownOn503: document.getElementById('def-cooldown-503-enabled').checked,
      cooldown503Ms: Math.max(1, Number(document.getElementById('def-cooldown-503-sec').value || 30)) * 1000,
      maxEvents: Number(document.getElementById('def-max-events').value),
      ...renamedSettings(),
      providers: draftProviders,
      providerSecrets, providerAccounts,
      lanes: draftLanes,
      taskRules: draftTaskRules,
      localFallback: { enabled: document.getElementById('lf-enabled').checked, baseUrl: document.getElementById('lf-url').value, model: document.getElementById('lf-model').value },
      alerts: {
        enabled: document.getElementById('alerts-enabled').checked,
        smtpHost: document.getElementById('smtp-host').value,
        smtpPort: Number(document.getElementById('smtp-port').value),
        smtpUser: document.getElementById('smtp-user').value,
        from: document.getElementById('alert-from').value,
        to: document.getElementById('alert-to').value,
        dailyHour: Number(document.getElementById('alert-hour').value),
        criticalDebounceMin: Number(document.getElementById('alert-debounce').value),
      },
      smtpPass: document.getElementById('smtp-pass').value,
      proxyApiKey: document.getElementById('proxy-api-key').value || undefined,
      adminPassword: document.getElementById('admin-password').value || undefined,
      };
    }
    let openedDraft = '';
    let openedRevision = '';
    function configIsDirty() { return modalOpen && JSON.stringify(configDraft()) !== openedDraft; }
    window.addEventListener('beforeunload', e => { if (configIsDirty()) { e.preventDefault(); e.returnValue = ''; } });

    async function saveConfig() {
      const msg = document.getElementById('save-msg');
      msg.className = 'msg'; msg.textContent = 'Saving...';
      const res = await fetch('/api/config', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ ...configDraft(), baseRevision: openedRevision }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) { msg.className = 'msg err'; msg.textContent = data.error || 'Failed'; return; }
      msg.textContent = data.message;
      draftProviders.forEach(p => { p.savedId = p.id; p.followLabel = false; });
      render(data.health);
      openedDraft = JSON.stringify(configDraft());
      openedRevision = data.health.config.baseRevision;
    }

    function openTestModal() {
      if (!lastHealth) return;
      document.getElementById('test-lane-select').innerHTML = lastHealth.lanes.map(l => '<option value="' + esc(l.id) + '">' + esc(l.label) + '</option>').join('');
      syncTestOptions();
      document.getElementById('test-output').style.display = 'none';
      document.getElementById('test-copy-btn').style.display = 'none';
      document.getElementById('test-backdrop').style.display = 'flex';
    }
    function closeTestModal() { document.getElementById('test-backdrop').style.display = 'none'; }

    function syncTestOptions() {
      const laneId = document.getElementById('test-lane-select').value;
      const lane = (lastHealth?.lanes || []).find(l => l.id === laneId);
      if (!lane) return;
      document.getElementById('test-target-select').innerHTML = '<option value="LANE">Lane Route (end-to-end failover)</option><option value="ALL">All Models in Lane</option>'
        + (lane.models || []).map(m => '<option value="' + esc(m) + '">' + esc(m) + '</option>').join('');
      const presets = [...(lastHealth.builtinTestPresets || []), ...(lane.testPresets || [])];
      document.getElementById('test-preset-select').innerHTML = presets.map(p => '<option value="' + esc(p.id) + '">' + esc(p.label) + '</option>').join('');
      updateDeletePresetBtn();
    }

    function updateDeletePresetBtn() {
      const btn = document.getElementById('test-delete-preset-btn');
      if (!btn || !lastHealth) return;
      const laneId = document.getElementById('test-lane-select').value;
      const presetId = document.getElementById('test-preset-select').value;
      const lane = (lastHealth.lanes || []).find(l => l.id === laneId);
      const isCustom = Boolean(lane && (lane.testPresets || []).some(p => p.id === presetId));
      btn.style.display = isCustom ? 'inline-flex' : 'none';
    }

    async function deleteSelectedPreset() {
      const laneId = document.getElementById('test-lane-select').value;
      const sel = document.getElementById('test-preset-select');
      const presetId = sel.value;
      const label = sel.options[sel.selectedIndex]?.text || presetId;
      if (!window.confirm('Delete saved preset "' + label + '"?')) return;
      const res = await fetch('/api/delete-preset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ laneId, id: presetId }),
      });
      const data = await res.json();
      if (data.ok && data.health) {
        render(data.health);
        syncTestOptions();
        document.getElementById('test-status').textContent = 'Deleted preset "' + label + '"';
      } else {
        document.getElementById('test-status').textContent = 'Delete failed: ' + (data.error || 'Unknown error');
      }
    }

    async function runTest() {
      const btn = document.getElementById('test-btn');
      const out = document.getElementById('test-output');
      btn.disabled = true; out.style.display = 'block'; out.textContent = 'Running...';
      document.getElementById('test-status').textContent = 'Testing...';
      const res = await fetch('/api/test-model', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ laneId: document.getElementById('test-lane-select').value, target: document.getElementById('test-target-select').value, presetId: document.getElementById('test-preset-select').value })
      });
      const data = await res.json();
      if (data.health) render(data.health);
      out.textContent = (data.results || []).map(r => '=== ' + r.model + ' | HTTP ' + r.status + ' (' + r.ms + 'ms) ===\\n' + r.body).join('\\n\\n');
      document.getElementById('test-copy-btn').style.display = out.textContent ? 'inline-flex' : 'none';
      document.getElementById('test-status').textContent = 'Done';
      btn.disabled = false;
    }

    async function sendTestEmail() {
      const msg = document.getElementById('test-email-msg');
      msg.textContent = 'Sending...';
      const res = await fetch('/api/test-email', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ smtpHost: document.getElementById('smtp-host').value, smtpPort: Number(document.getElementById('smtp-port').value), smtpUser: document.getElementById('smtp-user').value, smtpPass: document.getElementById('smtp-pass').value, from: document.getElementById('alert-from').value, to: document.getElementById('alert-to').value })
      });
      const data = await res.json();
      msg.textContent = data.ok ? data.message : ('Error: ' + (data.error || 'Failed'));
    }

    async function resetCooldowns() { const d = await (await fetch('/api/reset-cooldowns',{method:'POST'})).json(); if (d.ok) render(d.health); }
    async function resetStats() { const d = await (await fetch('/api/reset-stats',{method:'POST'})).json(); if (d.ok) render(d.health); }
    async function toggleBypass(model) { const d = await (await fetch('/api/toggle-bypass',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model})})).json(); if (d.ok) render(d.health); }

    document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeInspect(); closeConfigModal(); closeTestModal(); closeUsers(); } });
    async function refresh() { if (modalOpen) return; try { const d = await (await fetch('/api/health')).json(); render(d); } catch {} }
    let livePollTimer = null;
    function startFallbackPolling() {
      if (livePollTimer) return;
      livePollTimer = setInterval(refresh, 5000);
    }
    function stopFallbackPolling() {
      if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }
    }
    function startLiveEventStream() {
      if (typeof EventSource !== 'function') { startFallbackPolling(); return; }
      try {
        const es = new EventSource('/api/events/stream');
        es.addEventListener('snapshot', (e) => {
          stopFallbackPolling();
          if (modalOpen) return;
          try { render(JSON.parse(e.data)); } catch {}
        });
        es.addEventListener('log', () => {
          if (!modalOpen) refresh();
        });
        es.onerror = () => {
          startFallbackPolling();
        };
      } catch {
        startFallbackPolling();
      }
    }
    refresh();
    startLiveEventStream();
  </script>
${V3_SCRIPT}
</body>
</html>`;
