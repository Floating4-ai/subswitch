/**
 * Read-only live-state tool registry & deterministic fast-path router
 * for SUB/SWITCH Assistant v4.1.
 *
 * Zero external dependencies, no database, no raw secret exposure.
 */
import { searchDocs } from './docs_search.mjs';

const SECRET_FIELD_RE = /(api[_-]?key|password|secret|token|authorization|cookie|smtp[_-]?pass)/i;

function clampLimit(val, fallback = 10, min = 1, max = 50) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function scrubMessage(text) {
  return String(text || '')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,})/g, '[REDACTED]')
    .slice(0, 260);
}

export function makeLiveStateReceipt({ tool, filter = {}, count = 0, nowMs = Date.now() }) {
  return {
    kind: 'live_state',
    tool,
    timestamp: new Date(nowMs).toISOString(),
    filter,
    count,
    redacted: true,
  };
}

/**
 * Bounded, redacted reader for recent error/rate_limit/failover events.
 * Hard-capped to 1..50 rows; never emits headers, tokens, or request bodies.
 */
export function getRecentErrors({ events = [], limit = 10, statusCode, lane, provider, since, nowMs = Date.now() } = {}) {
  const cap = clampLimit(limit, 10, 1, 50);
  const wantStatus = statusCode !== undefined && statusCode !== null && statusCode !== '' ? Number(statusCode) : null;
  const wantLane = lane ? String(lane).trim().toLowerCase() : '';
  const wantProv = provider ? String(provider).trim().toLowerCase() : '';
  const sinceMs = since ? Date.parse(String(since)) : NaN;

  const list = Array.isArray(events) ? events : [];
  const rows = [];
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const isErrType = ev.type === 'error' || ev.type === 'rate_limit' || (Number(ev.status) >= 400);
    if (!isErrType) continue;
    if (wantStatus !== null && Number.isFinite(wantStatus) && Number(ev.status) !== wantStatus) continue;
    if (wantLane && String(ev.lane || '').trim().toLowerCase() !== wantLane) continue;
    if (wantProv) {
      const m = String(ev.model || '').toLowerCase();
      const p = String(ev.provider || '').toLowerCase();
      if (p !== wantProv && !m.startsWith(`${wantProv}:`)) continue;
    }
    if (Number.isFinite(sinceMs) && ev.timestamp) {
      const evMs = Date.parse(String(ev.timestamp));
      if (Number.isFinite(evMs) && evMs < sinceMs) continue;
    }
    rows.push({
      timestamp: ev.timestamp || null,
      type: ev.type || 'error',
      status: ev.status ?? null,
      lane: ev.lane || null,
      provider: ev.provider || (String(ev.model || '').includes(':') ? String(ev.model).split(':')[0] : null),
      model: ev.model || null,
      errorClass: ev.errorClass || null,
      message: scrubMessage(ev.message),
      requestId: ev.requestId || null,
    });
    if (rows.length >= cap) break;
  }

  const filter = {
    limit: cap,
    ...(wantStatus !== null && Number.isFinite(wantStatus) ? { statusCode: wantStatus } : {}),
    ...(wantLane ? { lane: wantLane } : {}),
    ...(wantProv ? { provider: wantProv } : {}),
    ...(Number.isFinite(sinceMs) ? { since } : {}),
  };
  return {
    rows,
    receipt: makeLiveStateReceipt({ tool: 'get_recent_errors', filter, count: rows.length, nowMs }),
  };
}

export function formatCompactErrorRow(row) {
  if (!row || typeof row !== 'object') return '';
  const code = row.status ?? row.type ?? 'err';
  const lane = row.lane || '-';
  const model = row.model || '-';
  const cdMatch = String(row.message || '').match(/cooldown\s+([0-9hms\s]+?)(?:[,)]|$)/i);
  const cdPart = cdMatch ? `cooldown ${cdMatch[1].trim()}` : (row.errorClass || '');
  return [code, lane, model, cdPart].filter(Boolean).join(' · ');
}

/**
 * Aggregate/count error summary reader over the in-memory event ring buffer.
 */
export function getErrorSummary({ events = [], statusCode, lane, provider, since, windowHours, limit = 50, nowMs = Date.now() } = {}) {
  const effectiveSince = since || (Number.isFinite(Number(windowHours)) && Number(windowHours) > 0
    ? new Date(nowMs - Number(windowHours) * 3600_000).toISOString()
    : '');
  const cap = clampLimit(limit, 50, 1, 50);
  const wantStatus = statusCode !== undefined && statusCode !== null && statusCode !== '' ? Number(statusCode) : null;
  const wantLane = lane ? String(lane).trim().toLowerCase() : '';
  const wantProv = provider ? String(provider).trim().toLowerCase() : '';
  const sinceMs = effectiveSince ? Date.parse(String(effectiveSince)) : NaN;

  const list = Array.isArray(events) ? events : [];
  const allRows = [];
  const byStatus = {};
  const byLane = {};
  const byProvider = {};

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const isErrType = ev.type === 'error' || ev.type === 'rate_limit' || (Number(ev.status) >= 400);
    if (!isErrType) continue;
    if (wantStatus !== null && Number.isFinite(wantStatus) && Number(ev.status) !== wantStatus) continue;
    if (wantLane && String(ev.lane || '').trim().toLowerCase() !== wantLane) continue;
    const prov = ev.provider || (String(ev.model || '').includes(':') ? String(ev.model).split(':')[0] : null);
    if (wantProv) {
      const m = String(ev.model || '').toLowerCase();
      const p = String(prov || '').toLowerCase();
      if (p !== wantProv && !m.startsWith(`${wantProv}:`)) continue;
    }
    if (Number.isFinite(sinceMs) && ev.timestamp) {
      const evMs = Date.parse(String(ev.timestamp));
      if (Number.isFinite(evMs) && evMs < sinceMs) continue;
    }
    const row = {
      timestamp: ev.timestamp || null,
      type: ev.type || 'error',
      status: ev.status ?? null,
      lane: ev.lane || null,
      provider: prov,
      model: ev.model || null,
      errorClass: ev.errorClass || null,
      message: scrubMessage(ev.message),
      requestId: ev.requestId || null,
    };
    allRows.push(row);
    const sKey = String(row.status ?? row.errorClass ?? 'other');
    byStatus[sKey] = (byStatus[sKey] || 0) + 1;
    const lKey = String(row.lane || 'unknown');
    byLane[lKey] = (byLane[lKey] || 0) + 1;
    const pKey = String(row.provider || 'unknown');
    byProvider[pKey] = (byProvider[pKey] || 0) + 1;
  }

  const rows = allRows.slice(0, cap);
  const windowLabel = Number.isFinite(Number(windowHours)) && Number(windowHours) > 0
    ? `${Number(windowHours)}h`
    : (since ? 'window' : 'recent');
  const filter = {
    ...(wantStatus !== null && Number.isFinite(wantStatus) ? { statusCode: wantStatus } : {}),
    ...(wantLane ? { lane: wantLane } : {}),
    ...(wantProv ? { provider: wantProv } : {}),
    ...(effectiveSince ? { since: effectiveSince } : {}),
  };
  return {
    total: allRows.length,
    windowLabel,
    byStatus,
    byLane,
    byProvider,
    rows,
    receipt: makeLiveStateReceipt({ tool: 'get_error_summary', filter, count: allRows.length, nowMs }),
  };
}

/**
 * Active cooldowns reader scoped optionally by lane or provider.
 */
export function getCooldowns({ lanes = [], lane, provider, nowMs = Date.now() } = {}) {
  const wantLane = lane ? String(lane).trim().toLowerCase() : '';
  const wantProv = provider ? String(provider).trim().toLowerCase() : '';
  const rows = [];
  for (const l of (Array.isArray(lanes) ? lanes : [])) {
    if (!l || typeof l !== 'object') continue;
    if (wantLane && String(l.id || '').toLowerCase() !== wantLane && String(l.label || '').toLowerCase() !== wantLane) continue;
    for (const t of (Array.isArray(l.targets) ? l.targets : [])) {
      if (!t || t.status !== 'cooldown') continue;
      if (wantProv && String(t.provider || '').toLowerCase() !== wantProv) continue;
      rows.push({
        lane: l.id,
        laneLabel: l.label || l.id,
        provider: t.provider || null,
        model: t.model || null,
        remainingSeconds: Number(t.cooldownRemainingSeconds || 0),
        reason: scrubMessage(t.cooldownReason || t.lastError || 'cooldown'),
      });
    }
  }
  const filter = {
    ...(wantLane ? { lane: wantLane } : {}),
    ...(wantProv ? { provider: wantProv } : {}),
  };
  return {
    rows,
    receipt: makeLiveStateReceipt({ tool: 'get_cooldowns', filter, count: rows.length, nowMs }),
  };
}

/**
 * Redacted config summary reader — lane/route counts, buses, and model IDs only.
 * Never exposes secrets, API keys, passwords, or raw env values.
 */
export function getConfigSummary({ config = {}, section, nowMs = Date.now() } = {}) {
  const lanes = Array.isArray(config.lanes) ? config.lanes : [];
  const providers = Array.isArray(config.providers) ? config.providers : [];
  const busSet = new Set();
  const laneRows = lanes.map((l) => {
    const bus = String(l?.bus || '').trim() || 'Ungrouped';
    busSet.add(bus);
    return {
      id: l.id,
      label: l.label || l.id,
      bus,
      enabled: l.enabled !== false,
      strategy: l.strategy || 'priority',
      modelCount: Array.isArray(l.models) ? l.models.length : 0,
      models: Array.isArray(l.models) ? l.models.slice(0, 12) : [],
    };
  });
  const providerRows = providers.map((p) => {
    const out = {
      id: p.id,
      modelCount: Array.isArray(p.models) ? p.models.length : 0,
    };
    for (const [k, v] of Object.entries(p)) {
      if (SECRET_FIELD_RE.test(k)) continue;
      if (k === 'id' || k === 'models' || k === 'baseUrl') continue;
      if (typeof v === 'boolean' || typeof v === 'number') out[k] = v;
    }
    return out;
  });

  const sec = section ? String(section).trim().toLowerCase() : '';
  const summary = {
    routeCount: laneRows.length,
    providerCount: providerRows.length,
    buses: Array.from(busSet),
    assistantConfigured: laneRows.some((l) => String(l.id || '').toLowerCase() === 'assistant'),
    ...(sec === 'providers'
      ? { providers: providerRows }
      : sec === 'lanes'
        ? { lanes: laneRows }
        : { lanes: laneRows, providers: providerRows }),
  };

  return {
    summary,
    receipt: makeLiveStateReceipt({ tool: 'get_config_summary', filter: sec ? { section: sec } : {}, count: laneRows.length, nowMs }),
  };
}

export function getAdmissionStats({ admissionStats = {}, nowMs = Date.now() } = {}) {
  const stats = {
    inFlightGlobal: Number(admissionStats?.inFlight?.global || 0),
    inFlightStream: Number(admissionStats?.inFlight?.stream || 0),
    inFlightNonStream: Number(admissionStats?.inFlight?.nonStream || 0),
    queueDepth: Number(admissionStats?.queueDepth || 0),
    shedCount: Number(admissionStats?.shedCount || 0),
    shuttingDown: Boolean(admissionStats?.shuttingDown),
  };
  return {
    stats,
    receipt: makeLiveStateReceipt({ tool: 'get_admission_stats', filter: {}, count: 1, nowMs }),
  };
}

export function searchDocsTool({ index, query, k = 4 } = {}) {
  if (!index) return [];
  const cap = clampLimit(k, 4, 1, 12);
  return searchDocs(index, String(query || '').trim(), { limit: cap });
}

/**
 * Deterministic fast-path classifier for operator live-state queries & slot follow-ups.
 * Returns null when the query should go to doc retrieval / LLM synthesis.
 */
export function classifyOperatorQuery(query, slots = {}, knownLaneIds = []) {
  const q = String(query || '').trim();
  const lower = q.toLowerCase();
  if (!q) return null;

  const explicitLane = (() => {
    const m = lower.match(/\b(?:on|in|for)\s+(?:lane\s+)?([a-z0-9_-]{2,40})\b/);
    if (m && !['this', 'that', 'there', 'here', 'the', 'my', 'all', 'last'].includes(m[1])) {
      return m[1];
    }
    for (const id of knownLaneIds) {
      if (id && lower.includes(String(id).toLowerCase())) return String(id).toLowerCase();
    }
    return '';
  })();

  const refersPrevious = /\b(there|that lane|same lane|it)\b/.test(lower);
  const resolvedLane = explicitLane || (refersPrevious ? String(slots?.lastLane || '').toLowerCase() : '');

  const statusMatch = lower.match(/\b(400|401|403|404|408|429|500|502|503|504|529)\b/);
  const resolvedStatus = statusMatch
    ? Number(statusMatch[1])
    : (/\b(only|filter)\b/.test(lower) && slots?.lastStatusCode ? Number(slots.lastStatusCode) : undefined);

  const limitMatch = lower.match(/\b(?:last|recent|top)\s+(\d{1,3})\b/);
  const limit = limitMatch ? clampLimit(limitMatch[1], 10, 1, 50) : 10;

  // Wants config patch or synthesis? Let LLM handle it.
  if (/\b(suggest|patch|change|configure|how to|why did|explain|meaning of|what do .* mean)\b/.test(lower) && !/\bhow many\b/.test(lower) && !/\btotal\b/.test(lower)) {
    return null;
  }

  // Aggregate/count error intent (e.g., "total number of errors in last 24 hours", "how many 503s", "errors by lane")
  if (/\b(errors?|failures?|503s?|429s?|502s?|500s?|529s?|rate limits?)\b/.test(lower) && /\b(total|how many|count|number of|by lane|by status|by provider|summary)\b/.test(lower)) {
    let windowHours;
    const hrMatch = lower.match(/\b(\d{1,3})\s*(?:hours?|hrs?|h)\b/);
    const dayMatch = lower.match(/\b(\d{1,2})\s*(?:days?|d)\b/);
    if (hrMatch) windowHours = Math.max(1, Math.min(168, Number(hrMatch[1])));
    else if (dayMatch) windowHours = Math.max(1, Math.min(30, Number(dayMatch[1]))) * 24;
    else if (/\blast\s+day\b|\btoday\b|\b24\s*h\b/.test(lower)) windowHours = 24;

    return {
      tool: 'get_error_summary',
      args: {
        ...(windowHours ? { windowHours } : {}),
        ...(resolvedStatus !== undefined ? { statusCode: resolvedStatus } : (/\b429s?|rate limit/.test(lower) ? { statusCode: 429 } : (/\b503s?/.test(lower) ? { statusCode: 503 } : {}))),
        ...(resolvedLane ? { lane: resolvedLane } : {}),
        ...(slots?.lastProvider && /\bsame provider\b/.test(lower) ? { provider: slots.lastProvider } : {}),
      },
    };
  }

  if (/\b(errors?|failures?|503s?|429s?|502s?|500s?|529s?|rate limits?)\b/.test(lower) && /\b(last|recent|show|list|filter|get|any|only)\b/.test(lower)) {
    return {
      tool: 'get_recent_errors',
      args: {
        limit,
        ...(resolvedStatus !== undefined ? { statusCode: resolvedStatus } : (/\b429s?|rate limit/.test(lower) ? { statusCode: 429 } : {})),
        ...(resolvedLane ? { lane: resolvedLane } : {}),
        ...(slots?.lastProvider && /\bsame provider\b/.test(lower) ? { provider: slots.lastProvider } : {}),
      },
    };
  }

  if (/\b(cooling|cooldowns?|cooled)\b/.test(lower)) {
    return {
      tool: 'get_cooldowns',
      args: {
        ...(resolvedLane ? { lane: resolvedLane } : {}),
      },
    };
  }

  if (/\b(how many (routes|lanes|providers|models)|config summary|list (routes|lanes|providers)|routes? configured|lanes? configured)\b/.test(lower)) {
    return {
      tool: 'get_config_summary',
      args: {
        section: /\bproviders?\b/.test(lower) ? 'providers' : (/\blanes?|routes?\b/.test(lower) ? 'lanes' : ''),
      },
    };
  }

  if (/\b(admission|queue depth|in[- ]?flight|shed count|shedding)\b/.test(lower)) {
    return { tool: 'get_admission_stats', args: {} };
  }

  return null;
}
