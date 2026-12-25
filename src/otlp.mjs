import crypto from 'node:crypto';

export const DEFAULT_OTLP_MAX_QUEUE = 500;
export const DEFAULT_OTLP_FLUSH_MS = 5000;
export const DEFAULT_OTLP_TIMEOUT_MS = 2000;
export const GENAI_SEMCONV_REV = '2026-12';

/**
 * Isolated GenAI semantic convention mapping (Development stability).
 * All gen_ai.* attribute names live here so x-switch-* headers remain stable.
 */
export const GENAI_ATTRS = {
  PROVIDER_NAME: 'gen_ai.provider.name',
  REQUEST_MODEL: 'gen_ai.request.model',
  RESPONSE_MODEL: 'gen_ai.response.model',
  OPERATION_NAME: 'gen_ai.operation.name',
  AGENT_NAME: 'gen_ai.agent.name',
  TTFT_MS: 'client.operation.time_to_first_chunk',
  TPOT_MS: 'client.operation.time_per_output_chunk',
};

function clampAgentName(value) {
  const cleaned = String(value ?? '').trim().replace(/[^A-Za-z0-9._:/ -]/g, '').slice(0, 64).trim();
  return cleaned;
}

function toHexId(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function toNanoString(ms) {
  return `${BigInt(Math.max(0, Math.round(Number(ms) || 0))) * 1_000_000n}`;
}

function toOtlpAttributes(attrs = {}) {
  const out = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null) continue;
    const lower = key.toLowerCase();
    if (lower.includes('key') || lower.includes('secret') || lower.includes('password') || lower.includes('authorization')) {
      continue;
    }
    if (typeof val === 'boolean') out.push({ key, value: { boolValue: val } });
    else if (typeof val === 'number' && Number.isFinite(val)) {
      if (Number.isInteger(val)) out.push({ key, value: { intValue: String(val) } });
      else out.push({ key, value: { doubleValue: val } });
    } else {
      out.push({ key, value: { stringValue: String(val) } });
    }
  }
  return out;
}

/**
 * Create a zero-dependency, fail-safe OTLP/HTTP JSON trace exporter.
 * Completely no-op when `endpoint` is empty.
 */
export function createOtlpExporter({
  endpoint = '',
  serviceName = 'subswitch',
  maxQueueSize = DEFAULT_OTLP_MAX_QUEUE,
  flushIntervalMs = DEFAULT_OTLP_FLUSH_MS,
  timeoutMs = DEFAULT_OTLP_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanEndpoint = String(endpoint || '').trim().replace(/\/+$/, '');
  const enabled = Boolean(cleanEndpoint);
  const tracesUrl = cleanEndpoint.endsWith('/v1/traces') ? cleanEndpoint : `${cleanEndpoint}/v1/traces`;
  const limit = Math.max(10, Number(maxQueueSize) || DEFAULT_OTLP_MAX_QUEUE);
  const queue = [];
  let droppedCount = 0;

  let timer = null;
  if (enabled && flushIntervalMs > 0) {
    timer = setInterval(() => {
      void flush();
    }, flushIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function enqueueSpan(span) {
    if (!enabled) return;
    if (queue.length >= limit) {
      queue.shift(); // drop-oldest on overflow
      droppedCount += 1;
    }
    queue.push(span);
  }

  /**
   * Record a completed proxy request as a root SERVER span (kind: 2)
   * with sibling CLIENT spans (kind: 3) for each upstream attempt.
   */
  function recordRequestTrace({
    traceId: explicitTraceId = '',
    requestId = '',
    channel = '',
    matchedBy = '',
    startTimeMs = Date.now(),
    endTimeMs = Date.now(),
    status = 200,
    degraded = false,
    degradedReason = '',
    clientName = '',
    attempts = [],
    decision = null,
  } = {}) {
    if (!enabled) return null;
    const traceId = /^[0-9a-f]{32}$/.test(explicitTraceId) ? explicitTraceId : toHexId(16);
    const rootSpanId = toHexId(8);
    const rootSpan = {
      traceId,
      spanId: rootSpanId,
      name: `POST ${channel || 'chat'}`,
      kind: 2, // SERVER
      startTimeUnixNano: toNanoString(startTimeMs),
      endTimeUnixNano: toNanoString(Math.max(startTimeMs, endTimeMs)),
      attributes: toOtlpAttributes({
        'subswitch.request_id': requestId,
        'subswitch.channel': channel,
        'subswitch.matched_by': matchedBy,
        'http.status_code': status,
        'subswitch.degraded': Boolean(degraded),
        ...(degradedReason ? { 'subswitch.degraded_reason': degradedReason } : {}),
        ...(clampAgentName(clientName) ? { [GENAI_ATTRS.AGENT_NAME]: clampAgentName(clientName) } : {}),
        ...(decision?.strategy ? { 'subswitch.decision.strategy': String(decision.strategy) } : {}),
        ...(decision?.selected?.model ? { 'subswitch.decision.selected_model': String(decision.selected.model) } : {}),
        ...(decision?.inputs?.affinity?.state ? { 'subswitch.decision.affinity_state': String(decision.inputs.affinity.state) } : {}),
      }),
      status: { code: status >= 500 ? 2 : 1 },
    };
    enqueueSpan(rootSpan);

    let cursorMs = startTimeMs;
    for (const att of (Array.isArray(attempts) ? attempts : [])) {
      const lat = Math.max(0, Number(att?.latencyMs) || 0);
      const attEnd = cursorMs + lat;
      enqueueSpan({
        traceId,
        spanId: toHexId(8),
        parentSpanId: rootSpanId,
        name: `attempt ${att?.provider || 'unknown'}/${att?.model || 'unknown'}`,
        kind: 3, // CLIENT
        startTimeUnixNano: toNanoString(cursorMs),
        endTimeUnixNano: toNanoString(attEnd),
        attributes: toOtlpAttributes({
          'subswitch.request_id': requestId,
          'subswitch.provider': att?.provider || '',
          'subswitch.model': att?.model || '',
          [GENAI_ATTRS.PROVIDER_NAME]: att?.provider || '',
          [GENAI_ATTRS.REQUEST_MODEL]: att?.model || '',
          [GENAI_ATTRS.OPERATION_NAME]: 'chat',
          ...(Number.isFinite(att?.ttftMs) ? { [GENAI_ATTRS.TTFT_MS]: att.ttftMs } : {}),
          ...(Number.isFinite(att?.tpotMs) ? { [GENAI_ATTRS.TPOT_MS]: att.tpotMs } : {}),
          // Any credential-like attribute MUST come from deriveCredentialId or safeCredentialId, never raw config.
          'subswitch.credential_id': att?.credentialId || '',
          'http.status_code': att?.status ?? 0,
          'subswitch.error_class': att?.errorClass || '',
          'subswitch.skipped': Boolean(att?.skipped),
          'subswitch.cooldown_triggered': Boolean(att?.cooldownTriggered),
        }),
        status: { code: att?.errorClass ? 2 : 1 },
      });
      cursorMs = attEnd;
    }
    return { traceId, rootSpanId };
  }

  async function flush() {
    if (!enabled || queue.length === 0 || typeof fetchImpl !== 'function') return { sent: 0, ok: true };
    const batch = queue.splice(0, queue.length);
    const body = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: toOtlpAttributes({ 'service.name': serviceName, 'subswitch.semconv.rev': GENAI_SEMCONV_REV }),
          },
          scopeSpans: [
            {
              scope: { name: 'subswitch.otlp', version: '1.0.0' },
              spans: batch,
            },
          ],
        },
      ],
    });
    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
      const res = await fetchImpl(tracesUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        ...(signal ? { signal } : {}),
      });
      return { sent: batch.length, ok: Boolean(res?.ok), status: res?.status || 0 };
    } catch {
      // Fail-safe: dead collector never blocks request serving
      return { sent: 0, ok: false };
    }
  }

  function close() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    enabled,
    recordRequestTrace,
    flush,
    close,
    queueSize: () => queue.length,
    droppedCount: () => droppedCount,
  };
}
