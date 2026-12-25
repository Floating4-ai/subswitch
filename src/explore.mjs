/**
 * Zero-dependency v3.3 analytics helpers:
 * - Configurable latency histograms + p95
 * - Token-weighted cache economics + ClaudeScope-style stacked <svg> bar
 * - ?groupBy= Explore table aggregation
 */

export const DEFAULT_LATENCY_BUCKETS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10000];
export const EXPLORE_GROUP_FIELDS = ['route', 'provider', 'model', 'client', 'error_class', 'status'];

export function computeHistogram(samples = [], bucketEdgesMs = DEFAULT_LATENCY_BUCKETS_MS) {
  const valid = (Array.isArray(samples) ? samples : [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0);
  const edges = (Array.isArray(bucketEdgesMs) && bucketEdgesMs.length > 0 ? bucketEdgesMs : DEFAULT_LATENCY_BUCKETS_MS)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);

  const buckets = edges.map((le) => ({ le, label: le >= 1000 ? `${(le / 1000).toFixed(le % 1000 === 0 ? 0 : 1)}s` : `${le}ms`, count: 0 }));
  let overflow = 0;
  let sum = 0;
  for (const v of valid) {
    sum += v;
    let placed = false;
    for (const b of buckets) {
      if (v <= b.le) {
        b.count += 1;
        placed = true;
        break;
      }
    }
    if (!placed) overflow += 1;
  }
  buckets.push({ le: Infinity, label: 'Inf+', count: overflow });

  let p95 = 0;
  if (valid.length > 0) {
    const sorted = [...valid].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
    p95 = Math.round(sorted[idx]);
  }
  const maxCount = buckets.reduce((m, b) => Math.max(m, b.count), 0);
  return {
    buckets,
    maxCount,
    p95,
    count: valid.length,
    sum: Math.round(sum),
  };
}

export function computeCacheEconomics({
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  uncachedInputTokens = 0,
  outputTokens = 0,
  inputPer1M = 0,
  cacheReadPer1M = null,
  cacheWritePer1M = null,
} = {}) {
  const read = Math.max(0, Number(cacheReadTokens) || 0);
  const write = Math.max(0, Number(cacheWriteTokens) || 0);
  const uncached = Math.max(0, Number(uncachedInputTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  const totalInput = read + write + uncached;
  const hitRate = totalInput > 0 ? read / totalInput : 0;

  const baseIn = Math.max(0, Number(inputPer1M) || 0);
  const readRate = Number.isFinite(Number(cacheReadPer1M)) ? Math.max(0, Number(cacheReadPer1M)) : baseIn * 0.1;
  const writeRate = Number.isFinite(Number(cacheWritePer1M)) ? Math.max(0, Number(cacheWritePer1M)) : baseIn * 1.25;
  const savingsUsd = baseIn > 0
    ? Math.max(0, ((read * (baseIn - readRate)) - (write * (writeRate - baseIn))) / 1_000_000)
    : 0;

  return {
    cacheReadTokens: read,
    cacheWriteTokens: write,
    uncachedInputTokens: uncached,
    outputTokens: output,
    totalInputTokens: totalInput,
    hitRate,
    savingsUsd,
  };
}

export function renderTokenStackSvg({
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  uncachedInputTokens = 0,
  outputTokens = 0,
  width = 240,
  height = 14,
} = {}) {
  const parts = [
    { key: 'cache_read', val: Math.max(0, Number(cacheReadTokens) || 0), color: '#34d399', label: 'Cache read' },
    { key: 'cache_write', val: Math.max(0, Number(cacheWriteTokens) || 0), color: '#60a5fa', label: 'Cache write' },
    { key: 'uncached', val: Math.max(0, Number(uncachedInputTokens) || 0), color: '#fbbf24', label: 'Uncached input' },
    { key: 'output', val: Math.max(0, Number(outputTokens) || 0), color: '#f87171', label: 'Output' },
  ];
  const total = parts.reduce((acc, p) => acc + p.val, 0);
  if (total <= 0) {
    return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-label="No token breakdown"><rect x="0" y="0" width="${width}" height="${height}" rx="4" fill="#1e293b"/></svg>`;
  }
  let x = 0;
  const rects = parts
    .filter((p) => p.val > 0)
    .map((p) => {
      const w = Math.max(1, (p.val / total) * width);
      const r = `<rect x="${x.toFixed(1)}" y="0" width="${w.toFixed(1)}" height="${height}" fill="${p.color}"><title>${p.label}: ${Math.round(p.val)}</title></rect>`;
      x += w;
      return r;
    })
    .join('');
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Token breakdown">${rects}</svg>`;
}

export function buildExploreTable(events = [], groupBy = 'route') {
  const field = EXPLORE_GROUP_FIELDS.includes(String(groupBy || '').toLowerCase())
    ? String(groupBy).toLowerCase()
    : 'route';
  const buckets = new Map();

  for (const ev of (Array.isArray(events) ? events : [])) {
    if (!ev || typeof ev !== 'object') continue;
    let key = 'unknown';
    if (field === 'route') key = String(ev.lane || ev.channel || ev.route || 'unknown');
    else if (field === 'provider') key = String(ev.provider || ev.inspect?.provider || 'unknown');
    else if (field === 'model') key = String(ev.model || ev.inspect?.model || 'unknown');
    else if (field === 'client') key = String(ev.client || '(unattributed)');
    else if (field === 'error_class') key = String(ev.errorClass || (ev.type === 'error' ? 'error' : 'none'));
    else if (field === 'status') key = String(ev.status || ev.inspect?.status || (ev.type === 'success' ? 200 : 'n/a'));

    let row = buckets.get(key);
    if (!row) {
      row = {
        key,
        requests: 0,
        ok: 0,
        rescued: 0,
        errors: 0,
        rateLimits: 0,
        totalMs: 0,
        msCount: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      };
      buckets.set(key, row);
    }
    row.requests += 1;
    if (ev.type === 'success' || ev.type === 'request') row.ok += 1;
    if (ev.type === 'failover') { row.ok += 1; row.rescued += 1; }
    if (ev.type === 'error') row.errors += 1;
    if (ev.type === 'rate_limit') row.rateLimits += 1;
    const ms = Number(ev.ms ?? ev.inspect?.ms ?? NaN);
    if (Number.isFinite(ms) && ms >= 0) {
      row.totalMs += ms;
      row.msCount += 1;
    }
    const tok = Number(ev.tokens ?? ev.totalTokens ?? 0);
    if (Number.isFinite(tok) && tok > 0) row.totalTokens += tok;
    const cost = Number(ev.estimatedCostUsd ?? ev.costUsd ?? 0);
    if (Number.isFinite(cost) && cost > 0) row.estimatedCostUsd += cost;
  }

  return Array.from(buckets.values())
    .map((r) => ({
      group: field,
      key: r.key,
      requests: r.requests,
      ok: r.ok,
      rescued: r.rescued,
      errors: r.errors,
      rateLimits: r.rateLimits,
      avgLatencyMs: r.msCount > 0 ? Math.round(r.totalMs / r.msCount) : 0,
      totalTokens: Math.round(r.totalTokens),
      estimatedCostUsd: Number(r.estimatedCostUsd.toFixed(6)),
    }))
    .sort((a, b) => b.requests - a.requests || a.key.localeCompare(b.key));
}
