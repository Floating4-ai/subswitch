/**
 * Deterministic baseline: regexes over the same text the model sees.
 * This is the bar the model has to clear to be worth running.
 */
import { CAUSES, severityFor, connectionAdvice, groupEndpoint404s } from './explain_labels.mjs';

const NAME = '([\\w./@-]+(?::[\\w./@-]+)*)';
const PATTERNS = [
  ['quota_exhausted', new RegExp(`Quota exhausted \\((?:\\d+), (?<note>[^)]*)\\) on ${NAME}`, 'g')],
  ['rate_limited', new RegExp(`Rate limit \\((?:\\d+), [^)]*\\) on ${NAME}`, 'g')],
  ['auth_rejected', new RegExp(`(?:HTTP|Upstream) (?:401|403) on ${NAME}`, 'g')],
  ['model_not_found', new RegExp(`(?:HTTP|Upstream) 404 on ${NAME}`, 'g')],
  ['upstream_outage', new RegExp(`Upstream 5\\d\\d on ${NAME}`, 'g')],
  ['idempotency_state_unknown', new RegExp(`TRANSIENT_UPSTREAM on ${NAME} \\(\\d+ms\\) with Idempotency-Key`, 'g')],
  ['upstream_timeout', new RegExp(`TRANSIENT_UPSTREAM on ${NAME} \\(\\d+ms\\): (?:This operation was aborted|aborted|.*?timed? ?out)`, 'g')],
  ['connection_failed', new RegExp(`TRANSIENT_UPSTREAM on ${NAME} \\(\\d+ms\\): fetch failed`, 'g')],
  ['stream_failed_pre_commit', new RegExp(`Stream failed before commit on ${NAME}`, 'g')],
  ['stream_dropped_mid_response', new RegExp(`Stream (?:error|interrupted) on ${NAME}`, 'g')],
  ['context_window_exceeded', new RegExp(`(?:CONTEXT_LENGTH \\(\\d+\\) from ${NAME}(?=:)|Skipped (?<skipped>[\\w./@:-]+) \\(estimated)`, 'g')],
  ['invalid_request', new RegExp(`INVALID_REQUEST \\(\\d+\\) from ${NAME}(?=:)`, 'g')],
  ['content_filter', new RegExp(`CONTENT_FILTER \\(\\d+\\) from ${NAME}(?=:)`, 'g')],
  ['unknown_provider', new RegExp(`Skipped ${NAME}: there is no provider`, 'g')],
  ['policy_blocked', new RegExp(`Skipped ${NAME} \\(policy: `, 'g')],
  ['output_truncated', new RegExp(`Response truncated at token limit \\(finish_reason=length\\) on ${NAME}`, 'g')],
  ['cost_limit_blocked', new RegExp(`Skipped ${NAME} \\(fallback_cost_limit_exceeded`, 'g')],
  ['continuity_blocked', new RegExp(`Skipped cross-provider ${NAME}`, 'g')],
  ['capability_mismatch', new RegExp(`Skipped ${NAME} \\(missing_`, 'g')],
  ['response_schema_invalid', new RegExp(`response_(?:invalid_json|schema_mismatch) from ${NAME}(?=[:"\\n ]|$)`, 'g')],
];
const REASONS = { 429: 'rate_limited', rate_limit: 'rate_limited', 402: 'quota_exhausted', quota_exhausted: 'quota_exhausted', daily_quota_exhausted: 'quota_exhausted', 401: 'auth_rejected', 403: 'auth_rejected', 404: 'model_not_found', timeout: 'upstream_timeout', network_error: 'connection_failed', 500: 'upstream_outage', 502: 'upstream_outage', 503: 'upstream_outage', 504: 'upstream_outage', zero_content_stream: 'stream_failed_pre_commit', stream_error_pre_chunk: 'stream_failed_pre_commit', context_window: 'context_window_exceeded', fallback_cost_limit_exceeded: 'cost_limit_blocked', continuity_unportable: 'continuity_blocked', missing_tool_support: 'capability_mismatch', missing_json_support: 'capability_mismatch', response_invalid_json: 'response_schema_invalid', response_schema_mismatch: 'response_schema_invalid', length: 'output_truncated', idempotency_state_unknown: 'idempotency_state_unknown', ledger_persist_failed: 'ledger_persist_failed' };
const BY_CLASS = { RATE_LIMIT: 'rate_limited', QUOTA_EXHAUSTED: 'quota_exhausted', CONTEXT_LENGTH: 'context_window_exceeded', INVALID_REQUEST: 'invalid_request', CONTENT_FILTER: 'content_filter', CAPABILITY_MISMATCH: 'capability_mismatch', COST_LIMIT: 'cost_limit_blocked' };

function attemptsFrom(text) {
  const m = text.match(/\{.*"attempts":\[.*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

export function diagnoseWithRules(input) {
  const text = input.replace(/\\"/g, '"');
  let laneCfg = null;
  try { if (input.includes('Incident:\n')) laneCfg = JSON.parse(input.slice(input.indexOf('Incident:\n') + 10)).lane || null; } catch {}
  if (!laneCfg) { const m = input.match(/Lane config:\n(\{.*\})/); if (m) try { laneCfg = JSON.parse(m[1]); } catch {} }
  const found = [];
  const add = (cause, target, at, extra = {}) => { if (!found.some((f) => f.cause === cause && f.target === target)) found.push({ cause, target, at, ...extra }); };
  const log = attemptsFrom(input);
  if (log) log.attempts.forEach((a, i) => {
    if (!a.errorClass) return;
    let cause = BY_CLASS[a.errorClass];
    if (a.errorClass === 'AUTH_CONFIG') cause = text.includes(`Skipped ${a.model}: there is no provider`) ? 'unknown_provider' : a.status === 404 ? 'model_not_found' : 'auth_rejected';
    if (a.errorClass === 'TRANSIENT_UPSTREAM') cause = a.reason && REASONS[a.reason] ? REASONS[a.reason] : a.status ? 'upstream_outage' : REASONS[log.degradedReason] || 'connection_failed';
    if (a.errorCode && a.status === 0) cause = 'connection_failed'; // "timeout" also covers failed connects
    if (cause) add(cause, a.model, i, { daily: a.quotaWindow === 'daily', code: a.errorCode });
  });
  for (const [cause, re] of PATTERNS) for (const m of text.matchAll(re)) add(cause, m.groups?.skipped ?? m.slice(1).filter(Boolean).at(-1), m.index, { daily: /daily/.test(m.groups?.note || '') });
  found.sort((a, b) => a.at - b.at);

  const reason = text.match(/x-switch-degraded-reason["']?\s*[:=]\s*"?([\w]+)/i)?.[1];
  const status = Number(text.match(/HTTP\/1\.1 (\d{3})|"status":(\d{3})/)?.slice(1).find(Boolean) || 0);
  if (/Durability latched|ledger_persist_failed|ledger_write_failed/.test(text)) { found.length = 0; add('ledger_persist_failed', null, 0); }
  else if (/x-switch-shed["']?:\s*"?true/i.test(text)) { found.length = 0; add('proxy_overloaded', null, 0); }
  else if (/x-switch-policy-violation|Request blocked by policy \(/.test(text)) { found.length = 0; add('policy_blocked', text.match(new RegExp(`\\] → ${NAME}`))?.[1] || null, 0); }
  else if (!found.length && /No compatible models satisfy request capabilities/.test(text)) add('capability_mismatch', null, 0);
  else if (reason && REASONS[reason] && !found.length) add(REASONS[reason], text.match(new RegExp(`x-switch-model-used["']?:\\s*"?${NAME}`))?.[1] || null, 0, { daily: reason === 'daily_quota_exhausted' });

  const lane = laneCfg?.id || text.match(/x-proxy-lane["']?:\s*"?([\w-]+)/i)?.[1] || text.match(/"(?:lane|channel)":"([\w-]+)"/)?.[1] || null;
  found.splice(0, found.length, ...groupEndpoint404s(found));
  const abstain = !found.length;
  const root = abstain ? { cause: 'insufficient_context', target: null } : found.slice().sort((a, b) => CAUSES[a.cause].rank - CAUSES[b.cause].rank || a.at - b.at)[0];
  const served = status ? status < 400 && !/event: error/.test(text) : /failover(?: to |=)/.test(text) && !/returning 503/.test(text);
  let patch = null;
  if (laneCfg) {
    const id = laneCfg.id;
    if (root.cause === 'rate_limited' && laneCfg.models.length > 1 && ['auto', 'priority'].includes(laneCfg.strategy)) patch = { lanes: [{ id, strategy: 'quota_headroom' }] };
    if (root.cause === 'upstream_timeout' && laneCfg.timeoutMs < 60000) patch = { lanes: [{ id, timeoutMs: laneCfg.timeoutMs * 2 }] };
    if (root.cause === 'continuity_blocked') patch = { lanes: [{ id, continuityPolicy: 'best-effort' }] };
    if (root.cause === 'model_not_found') {
      const dead = found.filter((f) => f.cause === 'model_not_found').map((f) => f.target);
      const models = laneCfg.models.filter((m) => !dead.includes(m));
      if (models.length) patch = { lanes: [{ id, models }] };
    }
    const limit = Number(text.match(/maximum context length (?:is|of) (\d+)/)?.[1]);
    if (root.cause === 'context_window_exceeded' && limit) patch = { lanes: [{ id, modelCapabilities: { ...(laneCfg.modelCapabilities || {}), [root.target]: { ...(laneCfg.modelCapabilities?.[root.target] || {}), contextWindow: limit } } }] };
  }
  return JSON.stringify({
    root_cause: root.cause, error_class: CAUSES[root.cause].cls, severity: severityFor(root.cause, served), lane, target: root.target,
    contributing: root.target === null ? [] : found.filter((f) => f !== root && f.target).map(({ target, cause }) => ({ target, cause })),
    recommended_action: CAUSES[root.cause].action, explanation: root.cause === 'connection_failed' ? `${CAUSES[root.cause].what} ${connectionAdvice(root.code || (root.target ? text.slice(root.at).match(/fetch failed \[([A-Z0-9_]+)\]/)?.[1] : null))}` : CAUSES[root.cause].what, config_patch_hint: patch,
    missing_context: abstain ? ['recent_events'] : [],
  });
}
