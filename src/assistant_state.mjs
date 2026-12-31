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

/** The provider of an event. A model without a provider in front of it is a Gemini model. */
function eventProvider(ev) {
  const model = String(ev.model || '');
  return ev.provider || (model.includes(':') ? model.split(':')[0] : (model ? 'gemini' : null));
}

/**
 * Bounded, redacted reader for recent error/rate_limit/failover events.
 * Hard-capped to 1..50 rows; never emits headers, tokens, or request bodies.
 */
export function getRecentErrors({ events = [], limit = 10, statusCode, lane, provider, since: sinceArg, windowHours, nowMs = Date.now() } = {}) {
  const since = sinceArg || (Number(windowHours) > 0 ? new Date(nowMs - Number(windowHours) * 3600_000).toISOString() : '');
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
    // A cut-off answer is worth a row in Monitor, but the request succeeded, so it is not counted as an error.
    if (!isErrType || ev.errorClass === 'OUTPUT_TRUNCATED') continue;
    if (wantStatus !== null && Number.isFinite(wantStatus) && Number(ev.status) !== wantStatus) continue;
    if (wantLane && String(ev.lane || '').trim().toLowerCase() !== wantLane) continue;
    if (wantProv) {
      const m = String(ev.model || '').toLowerCase();
      const p = String(eventProvider(ev) || '').toLowerCase();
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
      provider: eventProvider(ev),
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

/**
 * Puts the errors of one request together and says how the request ended.
 * One request can fail on several models and still be answered by the next one.
 */
export function groupErrorsByRequest({ events = [], rows = [], nowMs = Date.now(), openMs = 120_000 } = {}) {
  const groups = new Map();
  rows.forEach((row, i) => {
    const key = row.requestId || `single-${i}`;
    if (!groups.has(key)) groups.set(key, { requestId: row.requestId || null, lane: row.lane, newest: row.timestamp, errors: [] });
    groups.get(key).errors.unshift(row); // Rows come newest first, a story is told oldest first.
  });
  for (const g of groups.values()) {
    const own = g.requestId ? events.filter((e) => e?.requestId === g.requestId) : [];
    const done = own.find((e) => e.type === 'success' || e.type === 'failover');
    const truncated = own.some((e) => e.errorClass === 'OUTPUT_TRUNCATED');
    const last = Date.parse(String(own[0]?.timestamp || g.newest || ''));
    g.answeredBy = done?.model || null;
    g.outcome = done ? (truncated ? 'cut_off' : 'answered')
      : !g.requestId ? 'unknown'
        : nowMs - last < openMs ? 'open' : 'no_answer';
  }
  return [...groups.values()];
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
export function getErrorSummary({ events = [], statusCode, lane, provider, since, windowHours, sinceLabel = '', limit = 50, nowMs = Date.now() } = {}) {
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
    // A cut-off answer is worth a row in Monitor, but the request succeeded, so it is not counted as an error.
    if (!isErrType || ev.errorClass === 'OUTPUT_TRUNCATED') continue;
    if (wantStatus !== null && Number.isFinite(wantStatus) && Number(ev.status) !== wantStatus) continue;
    if (wantLane && String(ev.lane || '').trim().toLowerCase() !== wantLane) continue;
    const prov = eventProvider(ev);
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
  const wh = Number(windowHours);
  const windowLabel = sinceLabel || (Number.isFinite(wh) && wh > 0
    ? (wh < 1 ? `${Math.round(wh * 60)}m` : `${wh}h`)
    : (since ? 'window' : 'recent'));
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

const HOW_TO_RE = /^(?:so |ok |okay |but |and |hi |hey |please )*(?:how (?:do|does|did|can|should|would|to|is|long|often)\b|why\b|where\b|when\b|what (?:does|do|happens|if|kind|should|causes?)\b|(?:can|could|does|do|should|is there|are there any (?:buttons?|settings?|ways?)|explain|tell me|describe)\b)/;
/** "Change the timeout of ..." asks for a change, not for the current state. */
export const CHANGE_REQUEST_RE = /^\W*(?:(?:please|can you|could you|i want to|id like to) )*(?:change|set|raise|lower|increase|decrease|reduce|disable|enable|rename|delete)\b/i;
const NOW_RE = /\b(right now|currently|at the moment|now|today|yesterday|last|latest|recent(?:ly)?|past|active|so far|happening)\b/;
const IDENTIFIER_RE = /\b[a-z]{2,}[0-9]*(?:[A-Z][a-z0-9]+)+\b|\b[A-Z]{3,}(?:_[A-Z]+)+\b|x-switch-|--[a-z]/;
const NOT_A_LANE = new Set(['a', 'all', 'any', 'and', 'the', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'each', 'every', 'which', 'what', 'same', 'other', 'another', 'one', 'by', 'per', 'default', 'in', 'on', 'for', 'of', 'to', 'is', 'are', 'has', 'have', 'with', 'from', 'second', 'first', 'new', 'per', 'wrong', 'right', 'whole', 'entire', 'or', 'how', 'many', 'last', 'route', 'show', 'me', 'does', 'do', 'mean', 'down', 'there', 'when', 'if', 'then', 'using', 'per-lane']);

function findKnown(lower, names) {
  const hits = [];
  for (const n of (Array.isArray(names) ? names : [])) {
    const id = String(n || '').toLowerCase();
    if (id.length < 2) continue;
    const at = lower.search(new RegExp(`(^|[^a-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`));
    if (at !== -1) hits.push({ id, at });
  }
  return hits.sort((a, b) => b.id.length - a.id.length)[0]?.id || '';
}

function parseWindow(lower, nowMs) {
  const hr = lower.match(/\b(\d{1,3})\s*(?:hours?|hrs?|h)\b/);
  const min = lower.match(/\b(\d{1,3})\s*(?:minutes?|mins?|m)\b/);
  const day = lower.match(/\b(\d{1,2})\s*(?:days?|d)\b/);
  if (hr) return { windowHours: Math.max(1, Math.min(168, Number(hr[1]))) };
  if (min) return { windowHours: Math.max(1, Math.min(999, Number(min[1]))) / 60 };
  if (day) return { windowHours: Math.max(1, Math.min(30, Number(day[1]))) * 24 };
  if (/\b(?:last|past|this) hour\b/.test(lower)) return { windowHours: 1 };
  if (/\b(?:last|past) day\b/.test(lower)) return { windowHours: 24 };
  if (/\btoday\b/.test(lower)) {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return { since: d.toISOString(), sinceLabel: 'today' };
  }
  return {};
}

/**
 * Deterministic fast-path classifier for operator live-state queries & slot follow-ups.
 * Returns null when the query should go to documentation retrieval instead.
 *
 * Only questions about current values are answered here. "How do cooldowns work?" mentions a
 * live topic but asks for an explanation, so it returns null.
 */
export function classifyOperatorQuery(query, slots = {}, knownLaneIds = [], knownProviderIds = [], { nowMs = Date.now() } = {}) {
  const q = String(query || '').trim();
  const lower = q.toLowerCase().replace(/[’']/g, '');
  if (!q) return null;
  const words = lower.split(/\s+/).length;
  const s = slots && typeof slots === 'object' ? slots : {};
  const prev = s.lastTool ? { tool: String(s.lastTool), args: (s.lastArgs && typeof s.lastArgs === 'object') ? s.lastArgs : {} } : null;
  const prevErrors = prev && /^get_(recent_errors|error_summary)$/.test(prev.tool);

  if (/^(?:please )?open (?:the )?troubleshooting(?:\.md| guide| page)?\W*$/.test(lower)) return { tool: 'open_doc', args: { path: 'docs/troubleshooting.md' } };
  if (/\b(reset|clear|remove)\b.*\bfilters?\b/.test(lower)) return { tool: 'reset_filters', args: {} };

  let lane = findKnown(lower, knownLaneIds);
  const provider = findKnown(lower, (Array.isArray(knownProviderIds) ? knownProviderIds : []).filter((p) => String(p).toLowerCase() !== lane));
  const refersBack = /\b(there|that lane|this lane|same lane|the lane)\b/.test(lower);
  if (!lane && refersBack && s.lastLane) lane = String(s.lastLane).toLowerCase();
  let unknownLane = '';
  if (!lane) {
    const m = lower.match(/\b(?:lane|channel)\s+["“]?([a-z0-9][a-z0-9_-]{1,39})/) || lower.match(/\b([a-z0-9][a-z0-9_-]{1,39})["”]?\s+(?:lane|channel)\b/) || lower.match(/\b(?:on|for|in)\s+["“]?([a-z0-9]+[_-][a-z0-9_-]+)\b/);
    if (m && !NOT_A_LANE.has(m[1]) && !findKnown(m[1], knownProviderIds)) unknownLane = m[1];
  }

  const statusMatch = lower.match(/\b(40[0134689]|413|422|429|50[0234]|529)s?\b/);
  const statusCode = statusMatch ? Number(statusMatch[1]) : (/\brate[- ]limits?\b/.test(lower) ? 429 : undefined);
  const limitMatch = lower.match(/\b(?:last|recent|top|latest)\s+(\d{1,3})\b/);
  const limit = limitMatch ? clampLimit(limitMatch[1], 10, 1, 50) : 10;
  const win = parseWindow(lower, nowMs);
  const scope = {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(lane ? { lane } : {}),
    ...(provider ? { provider } : {}),
    ...win,
  };
  const hasScope = Object.keys(scope).length > 0;
  const laneOrAsk = (plan) => (unknownLane ? { tool: 'unknown_lane', args: { name: unknownLane } } : plan);

  // A change to a lane that does not exist. "Set up a new lane" is not one, so "the", "my" or "lane <name>" is needed.
  if (!lane && CHANGE_REQUEST_RE.test(lower)) {
    const m = lower.match(/\b(?:the|my) ["“]?([a-z0-9][a-z0-9_-]{1,39})["”]? (?:lane|channel)\b/) || lower.match(/\b(?:of|on|for|in) (?:the )?(?:lane|channel) ["“]?([a-z0-9][a-z0-9_-]{1,39})/);
    if (m && !NOT_A_LANE.has(m[1])) return { tool: 'unknown_lane', args: { name: m[1] } };
  }

  if (words <= 8 && /\b(what|how) about the other (one|lane)\b|^the other one\W*$/.test(lower)) return { tool: 'clarify_lane', args: {} };

  // --- Follow-ups. They need an earlier live answer in this conversation. ---
  if (prev && words <= 12) {
    if (prevErrors) {
      if (/\bwhy did (that|this|it|the)\b.*\b(happen|fail|error)|\bwhat (caused|causes) (that|this|it)\b|\bhow (do|can|should) i (fix|solve|stop) (that|this|it|them)\b|\bwhat does (that|this) (error )?mean\b/.test(lower)) return { tool: 'explain_error', args: { fix: /\bfix|solve|stop\b/.test(lower) } };
      if (/^(?:please |and |then |now |after that,? ?)*(?:count|group|break|sort|split)\b.*\bby (lane|status|provider)\b/.test(lower) || /\b(those|them|these)\b.*\bby (lane|status|provider)\b/.test(lower)) return { tool: 'get_error_summary', args: { ...prev.args, ...scope } };
      if (/\braw rows\b|\bshow (me )?(the )?(rows|details)\b/.test(lower)) return { tool: 'get_recent_errors', args: { limit: 10, ...prev.args, ...scope } };
      if (/^(?:please |and |then |now |ok |after that,? ?)*(?:filter|only|just|what about|how about|and for|for|and|same for|show only|but only)\b/.test(lower) && (hasScope || unknownLane) && !HOW_TO_RE.test(lower)) return laneOrAsk({ tool: prev.tool, args: { ...prev.args, ...scope } });
    }
    if (prev.tool === 'get_cooldowns' && /^(?:and |then |now )*(?:what about|how about|and for|for|and|same for)\b/.test(lower) && (lane || provider || unknownLane)) return laneOrAsk({ tool: 'get_cooldowns', args: { ...scope } });
    if (/\bdoes (that|this|it) mean\b.*\b(down|broken|dead|offline|not working)\b|\bis (it|that lane|the lane) (down|broken|working|ok)\b/.test(lower) && (lane || s.lastLane)) return { tool: 'lane_status', args: { lane: lane || String(s.lastLane).toLowerCase() } };
  }

  // "count those by lane" and "show raw rows" also make sense without an earlier error answer: they are about errors.
  if (words <= 10 && /^(?:please |and |then |now |ok |after that,? ?)*(?:count|group|break|sort|split)\b.*\bby (lane|status|provider)\b/.test(lower)) return laneOrAsk({ tool: 'get_error_summary', args: { ...scope } });
  if (words <= 8 && /^(?:please |and |then |now |ok |after that,? ?)*show (?:me )?(?:the )?raw rows\W*$/.test(lower)) return { tool: 'get_recent_errors', args: { limit: 10, ...scope } };

  // The user's own settings come from the config, never from the docs or an example file.
  if (/\b(which|what) lane is (?:the |my |set as )*default\b|\b(?:whats|what is) (?:the |my )default lane\b/.test(lower)) return { tool: 'get_lane_config', args: { lane: '', isDefault: true } };
  if (lane && !/\b(can|could|should|add|remove|change|set|use|if|best)\b/.test(lower) && (/\b(what|which|list|show|name|tell me|give)\b.*\bmodels?\b/.test(lower) || /\b(whats|what is|what are|show|list)\b.*\b(strategy|timeout|aliases|alias|settings|config|configuration|setup)\b/.test(lower))) return { tool: 'get_lane_config', args: { lane } };

  // --- Live state of one lane. ---
  if ((lane || unknownLane) && !/\b(if|would|happens)\b/.test(lower) && /\b(whats|what is) (wrong|going on|happening|up) with\b|\bis\b.*\b(down|ok|okay|working|healthy|broken|up)\b|\bstatus of\b|\bhealth of\b/.test(lower)) return laneOrAsk({ tool: 'lane_status', args: { lane } });

  // Changing something, or asking how something works, is not a question about live values.
  if (/\b(suggest|patch|configure|meaning of|what do .* mean|difference between|button|toast)\b/.test(lower)) return null;
  // "Do old clients get a 404 or hit live-dj?" asks how it works, not what happened.
  if (/\b(do|does|did|will|would)\b.+\b(gets?|returns?|hits?|sees?|receives?)\b/.test(lower) && !NOW_RE.test(lower) && !/^(?:how many|show|list)\b/.test(lower)) return null;
  const ownErrors = (statusCode !== undefined || lane || provider) && /^(?:can|could) i (?:show|see|list|get|filter)\b.*\berrors?\b/.test(lower) && !/\b(dashboard|page|button|where)\b/.test(lower);
  if (HOW_TO_RE.test(lower) && !ownErrors && !/^(?:so |ok |and )*(?:can you |could you |tell me |explain )(?:show|list|get|give|how many|which|the last|about the last)\b/.test(lower)) return null;
  if (IDENTIFIER_RE.test(q)) return null;
  if (/\bhow many\b.*\b(can|could|should|may|allowed|before|max(?:imum)?)\b/.test(lower)) return null;
  const whatIs = /^(?:so |ok |and )*(?:what (?:is|are)|whats)\b/.test(lower);

  // "Which requests got no answer?"
  if (/^(?:show |list |tell me )?(?:me )?(?:the )?(?:which |what |how many |any )?requests? (?:that |which )?(?:failed|got no answer|were not answered|had no answer)\b/.test(lower)) return laneOrAsk({ tool: 'get_recent_errors', args: { limit: 50, onlyLost: true, ...scope } });

  const errorWord = /\b(errors?|failures?|failed requests?|rate[- ]limits?|40[0134689]s?|413s?|422s?|429s?|50[0234]s?|529s?)\b/.test(lower);
  if (errorWord) {
    const count = /\b(total|how many|count|number of|by lane|by status|by provider|by route|per lane|per provider|summary|breakdown|most|worst)\b/.test(lower);
    if (count) return laneOrAsk({ tool: 'get_error_summary', args: { ...scope } });
    if (/\b(show|list|get|give|any|only|see|filter)\b/.test(lower) || NOW_RE.test(lower)) {
      if (!whatIs || NOW_RE.test(lower)) return laneOrAsk({ tool: 'get_recent_errors', args: { limit, ...scope } });
    }
    return null;
  }

  if (/\b(cooling|cooldowns?|cooled)\b/.test(lower)) {
    if (whatIs && !NOW_RE.test(lower) && !/\bcooling\b/.test(lower)) return null;
    if (/\b(clear|reset|remove|set|change|stop|avoid|vs|versus|or)\b/.test(lower)) return null;
    if (NOW_RE.test(lower) || /\b(show|list|any|which|what|check|there|cooling)\b/.test(lower) || words <= 3 || lane || provider) return laneOrAsk({ tool: 'get_cooldowns', args: { ...(lane ? { lane } : {}), ...(provider ? { provider } : {}) } });
    return null;
  }

  if (/\b(how many (?:[a-z]+ )?(routes|lanes|providers|models)|config summary|(?:list|show)(?: me)?(?: my| all| the)* (routes|lanes|providers)|which (lanes|routes|providers) (do i have|are configured)|routes? configured|lanes? configured|what lanes do i have)\b/.test(lower)) {
    return { tool: 'get_config_summary', args: { section: /\bproviders?\b/.test(lower) ? 'providers' : (/\b(lanes?|routes?)\b/.test(lower) ? 'lanes' : '') } };
  }

  if (/\b(admission stats?|queue depth|shed count|in[- ]?flight)\b/.test(lower) || (/\b(queued?|queue|waiting)\b/.test(lower) && (NOW_RE.test(lower) || /\b(show|any|anything|how many)\b/.test(lower)))) {
    if (whatIs && !NOW_RE.test(lower)) return null;
    return { tool: 'get_admission_stats', args: {} };
  }
  return null;
}
