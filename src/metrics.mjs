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
  costPerSuccess = [],
  attemptCosts = [],
  abandonedAttemptCosts = [],
  failedRequestCosts = [],
  continuityCpr = [],
  continuityThresholds = [],
  continuityOverheadSecondsTotal = [],
  continuityOverheadSeconds = [],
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

  lines.push('# HELP subswitch_cost_per_success_usd Total attempt spend divided by successful requests per route.');
  lines.push('# TYPE subswitch_cost_per_success_usd gauge');
  for (const row of costPerSuccess) {
    const labels = formatLabels({ route: row.route || 'unknown' });
    lines.push(`subswitch_cost_per_success_usd${labels} ${Math.max(0, Number(row.usd) || 0).toFixed(6)}`);
  }

  lines.push('# HELP subswitch_attempt_cost_usd_total Cumulative estimated spend across all upstream attempts by outcome.');
  lines.push('# TYPE subswitch_attempt_cost_usd_total counter');
  for (const row of attemptCosts) {
    const labels = formatLabels({
      route: row.route || 'unknown',
      provider: row.provider || 'unknown',
      model: row.model || 'unknown',
      outcome: row.outcome || 'failed',
    });
    lines.push(`subswitch_attempt_cost_usd_total${labels} ${Math.max(0, Number(row.usd) || 0).toFixed(6)}`);
  }

  lines.push('# HELP subswitch_abandoned_attempt_cost_usd_total Estimated spend on failed/pre-commit-aborted attempts whose request later succeeded on another target.');
  lines.push('# TYPE subswitch_abandoned_attempt_cost_usd_total counter');
  for (const row of abandonedAttemptCosts) {
    const labels = formatLabels({ route: row.route || 'unknown' });
    lines.push(`subswitch_abandoned_attempt_cost_usd_total${labels} ${Math.max(0, Number(row.usd) || 0).toFixed(6)}`);
  }

  lines.push('# HELP subswitch_failed_request_cost_usd_total Estimated spend on attempts for requests that fully failed.');
  lines.push('# TYPE subswitch_failed_request_cost_usd_total counter');
  for (const row of failedRequestCosts) {
    const labels = formatLabels({ route: row.route || 'unknown' });
    lines.push(`subswitch_failed_request_cost_usd_total${labels} ${Math.max(0, Number(row.usd) || 0).toFixed(6)}`);
  }

  lines.push('# HELP subswitch_continuity_preservation_rate_structural Fraction of failover responses preserving salient tokens from prior turns (structural lexical Jaccard heuristic; see docs/continuity-heuristic.md).');
  lines.push('# TYPE subswitch_continuity_preservation_rate_structural gauge');
  for (const row of continuityCpr) {
    const labels = formatLabels({ route: row.route || 'unknown' });
    lines.push(`subswitch_continuity_preservation_rate_structural${labels} ${Math.max(0, Math.min(1, Number(row.rate) || 0)).toFixed(4)}`);
  }

  lines.push('# HELP subswitch_continuity_threshold_info Configured CPR heuristic threshold per route (default 0.5; see docs/continuity-heuristic.md).');
  lines.push('# TYPE subswitch_continuity_threshold_info gauge');
  for (const row of continuityThresholds) {
    const labels = formatLabels({ route: row.route || 'unknown' });
    lines.push(`subswitch_continuity_threshold_info${labels} ${Math.max(0, Math.min(1, Number(row.threshold ?? 0.5))).toFixed(4)}`);
  }

  lines.push('# HELP subswitch_continuity_latency_overhead_seconds_total Cumulative measured latency overhead in seconds from failed attempts preceding winning failover attempts.');
  lines.push('# TYPE subswitch_continuity_latency_overhead_seconds_total counter');
  for (const row of continuityOverheadSecondsTotal) {
    const labels = formatLabels({ route: row.route || 'unknown' });
    lines.push(`subswitch_continuity_latency_overhead_seconds_total${labels} ${Math.max(0, Number(row.seconds) || 0).toFixed(6)}`);
  }

  renderHistogram(
    lines,
    'subswitch_continuity_latency_overhead_seconds',
    `Measured continuity latency overhead in seconds on failover requests (bounded ring buffer, last ${ringBufferMax} samples).`,
    continuityOverheadSeconds,
  );

  return `${lines.join('\n')}\n`;
}
