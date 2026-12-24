export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
export const DEFAULT_HISTOGRAM_BUCKETS_SEC = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
export const DEFAULT_RING_BUFFER_MAX = 500;

const ALLOWED_ERROR_CLASSES = new Set([
  'none',
  'rate_limit',
  'quota_exhausted',
  'auth_config',
  'context_length',
  'content_filter',
  'timeout',
  'network',
  'server_error',
  'bad_request',
  'not_found',
  'ledger_persist_failed',
  'tool_ledger_write_failed',
  'continuity_unportable',
  'shed',
  'unknown',
]);

/**
 * Escape a Prometheus label value per exposition format 0.0.4.
 */
export function escapePromLabel(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

/**
 * Clamp and normalize an error_class label to prevent high cardinality.
 */
export function normalizeErrorClass(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw === 'ok') return 'none';
  if (ALLOWED_ERROR_CLASSES.has(raw)) return raw;
  const cleaned = raw.replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 32);
  return ALLOWED_ERROR_CLASSES.has(cleaned) ? cleaned : 'unknown';
}

function formatLabels(labels) {
  const pairs = [];
  for (const [k, v] of Object.entries(labels || {})) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) continue;
    // Never allow high-cardinality correlation identifiers as Prometheus labels
    if (k === 'request_id' || k === 'trace_id' || k === 'lineage') continue;
    pairs.push(`${k}="${escapePromLabel(v)}"`);
  }
  return pairs.length > 0 ? `{${pairs.join(',')}}` : '';
}

function renderHistogram(lines, name, help, samples = [], buckets = DEFAULT_HISTOGRAM_BUCKETS_SEC) {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} histogram`);
  const valid = Array.isArray(samples)
    ? samples.filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)
    : [];
  const counts = new Array(buckets.length).fill(0);
  let sum = 0;
  for (const v of valid) {
    sum += v;
    for (let i = 0; i < buckets.length; i += 1) {
      if (v <= buckets[i]) counts[i] += 1;
    }
  }
  for (let i = 0; i < buckets.length; i += 1) {
    lines.push(`${name}_bucket{le="${buckets[i]}"} ${counts[i]}`);
  }
  lines.push(`${name}_bucket{le="+Inf"} ${valid.length}`);
  lines.push(`${name}_sum ${Number(sum.toFixed(6))}`);
  lines.push(`${name}_count ${valid.length}`);
}

/**
 * Render SUB/SWITCH runtime metrics in Prometheus text exposition format 0.0.4.
 */
export function formatPrometheusMetrics({
  requests = [],
  ttftSeconds = [],
  tpotSeconds = [],
  failovers = [],
  cooldowns = [],
  shedTotal = 0,
  ledgerOrphans = 0,
  estimatedCosts = [],
  ringBufferMax = DEFAULT_RING_BUFFER_MAX,
} = {}) {
  const lines = [];

  lines.push('# HELP subswitch_requests_total Total proxy requests by route, provider, model, HTTP status, and normalized error class.');
  lines.push('# TYPE subswitch_requests_total counter');
  for (const row of requests) {
    const labels = formatLabels({
      route: row.route || 'unknown',
      provider: row.provider || 'unknown',
      model: row.model || 'unknown',
      status: String(row.status ?? 0),
      error_class: normalizeErrorClass(row.errorClass),
    });
    lines.push(`subswitch_requests_total${labels} ${Math.max(0, Number(row.count) || 0)}`);
  }

  renderHistogram(
    lines,
    'subswitch_ttft_seconds',
    `Time to first token in seconds (bounded ring buffer, last ${ringBufferMax} samples).`,
    ttftSeconds,
  );

  renderHistogram(
    lines,
    'subswitch_tpot_seconds',
    `Time per output token in seconds (bounded ring buffer, last ${ringBufferMax} samples).`,
    tpotSeconds,
  );

  lines.push('# HELP subswitch_failover_total Total failover transitions from one target to another.');
  lines.push('# TYPE subswitch_failover_total counter');
  for (const row of failovers) {
    const labels = formatLabels({
      from: row.from || 'unknown',
      to: row.to || 'unknown',
    });
    lines.push(`subswitch_failover_total${labels} ${Math.max(0, Number(row.count) || 0)}`);
  }

  lines.push('# HELP subswitch_cooldown_active Whether a target currently has an active cooldown (1 = cooling, 0 = ready).');
  lines.push('# TYPE subswitch_cooldown_active gauge');
  for (const row of cooldowns) {
    const labels = formatLabels({ target: row.target || 'unknown' });
    lines.push(`subswitch_cooldown_active${labels} ${row.active ? 1 : 0}`);
  }

  lines.push('# HELP subswitch_shed_total Total requests shed by admission control.');
  lines.push('# TYPE subswitch_shed_total counter');
  lines.push(`subswitch_shed_total ${Math.max(0, Number(shedTotal) || 0)}`);

  lines.push('# HELP subswitch_ledger_orphans Current count of orphaned EMITTED tool-call ledger entries.');
  lines.push('# TYPE subswitch_ledger_orphans gauge');
  lines.push(`subswitch_ledger_orphans ${Math.max(0, Number(ledgerOrphans) || 0)}`);

  lines.push('# HELP subswitch_estimated_cost_usd_total Estimated upstream spend in USD by route and provider.');
  lines.push('# TYPE subswitch_estimated_cost_usd_total counter');
  for (const row of estimatedCosts) {
    const labels = formatLabels({
      route: row.route || 'unknown',
      provider: row.provider || 'unknown',
    });
    lines.push(`subswitch_estimated_cost_usd_total${labels} ${Math.max(0, Number(row.usd) || 0).toFixed(6)}`);
  }

  return `${lines.join('\n')}\n`;
}
