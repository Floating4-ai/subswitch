/**
 * Plain-language answers built only from live state. No model call, no network, no secrets.
 */
import { getAdmissionStats, getConfigSummary, getCooldowns, getErrorSummary, getRecentErrors, groupErrorsByRequest, formatCompactErrorRow } from './assistant_state.mjs';

const EXPLAIN = {
  RATE_LIMIT: ['The provider refused the request because too many were sent in a short time.', 'It usually clears by itself. If it happens often, spread requests over more models (round_robin or quota_headroom) or send fewer at once.'],
  QUOTA_EXHAUSTED: ['The daily or plan quota of this provider key is used up.', 'Waiting for the reset is the only fix for this key. Until then, make sure the lane has a model from another provider, or a local fallback.'],
  AUTH_CONFIG_401: ['The provider refused the API key.', 'Check the key in .env (no spaces or quotes, right provider). Restart after editing .env by hand, then click Clear Cooldowns.'],
  AUTH_CONFIG_403: ['The key is valid but may not use this model or service.', 'Check the permissions and the plan of the key on the website of the provider.'],
  AUTH_CONFIG_404: ['The provider does not know this model or address.', 'Check the model ID with "Discover & Add Models" in Full Config. If every model of the provider gives 404, check its baseUrl.'],
  AUTH_CONFIG: ['The provider is not set up correctly for this model.', 'Check that the provider exists in Full Config, then its key, baseUrl and model ID.'],
  TIMEOUT: ['The provider did not answer in time.', 'If it happens often, move this model down in the lane, or lower timeoutMs so the next model is tried sooner. For a slow local model, raise timeoutMs instead.'],
  NETWORK: ['subswitch could not connect to the provider.', 'Check that the service is running, and check its address and port. For a cloud provider, check the internet connection and DNS.'],
  TRANSIENT_UPSTREAM: ['The provider had a problem of its own (5xx).', 'Wait for the provider. A second provider in the lane protects you meanwhile.'],
  CONTEXT_LENGTH: ['The prompt was too long for this model.', 'Send less text, or add a model with a larger context window to the lane.'],
  CONTENT_FILTER: ['The provider refused the request for safety reasons.', 'Change the prompt or the input. subswitch does not try another model on purpose.'],
  INVALID_REQUEST: ['The provider did not accept the request itself.', 'Open the request with Inspect and check the parameters that your app sends. Another model would probably refuse it too.'],
};

export function explainErrorRow(row) {
  if (!row) return null;
  const status = Number(row.status) || Number(String(row.message || '').match(/\b([45]\d\d)\b/)?.[1]) || 0;
  let key = String(row.errorClass || '').toUpperCase();
  const msg = String(row.message || '');
  if (key === 'TRANSIENT_UPSTREAM' || !key) {
    if (/timed? ?out|timeout|aborted/i.test(msg)) key = 'TIMEOUT';
    else if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|fetch failed|EHOSTUNREACH|ECONNRESET/i.test(msg)) key = 'NETWORK';
  }
  if (!EXPLAIN[key]) {
    if (/quota|daily/i.test(msg)) key = 'QUOTA_EXHAUSTED';
    else if (status === 429) key = 'RATE_LIMIT';
    else if ([401, 403, 404].includes(status)) key = 'AUTH_CONFIG';
    else if (status >= 500) key = 'TRANSIENT_UPSTREAM';
    else if (status >= 400) key = 'INVALID_REQUEST';
  }
  const hit = EXPLAIN[`${key}_${status}`] || EXPLAIN[key];
  return hit ? { cause: hit[0], fix: hit[1] } : null;
}

/** Why one model did not answer, in a few words. */
const SHORT = { RATE_LIMIT: 'too many requests', QUOTA_EXHAUSTED: 'quota used up', AUTH_CONFIG: 'key or model not accepted', TIMEOUT: 'too slow', NETWORK: 'not reachable', TRANSIENT_UPSTREAM: 'provider had a problem', CONTEXT_LENGTH: 'prompt too long', CONTENT_FILTER: 'refused for safety reasons', INVALID_REQUEST: 'did not accept the request' };
export function shortReason(row) {
  const msg = String(row?.message || '');
  if (/thought_signature/.test(msg)) return 'would not continue the work of another model';
  const hit = explainErrorRow(row);
  const key = Object.keys(EXPLAIN).find((k) => EXPLAIN[k][0] === hit?.cause) || '';
  return SHORT[key] || SHORT[key.replace(/_\d+$/, '')] || (row?.status ? `error ${row.status}` : 'error');
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function clock(iso, timeZone, nowMs) {
  const at = new Date(iso || NaN);
  if (Number.isNaN(at.getTime())) return '';
  const opts = (zone) => ({ hour: 'numeric', minute: '2-digit', ...(nowMs - at.getTime() > 12 * 3600_000 ? { month: 'short', day: 'numeric' } : {}), timeZone: zone });
  try { if (timeZone) return at.toLocaleString('en-US', opts(timeZone)); } catch { /* unknown time zone */ }
  return `${at.toLocaleString('en-US', opts('UTC'))} UTC`;
}

function tellRequest(g, timeZone, nowMs) {
  const chain = g.errors.map((e) => `\`${e.model || 'unknown model'}\` ${shortReason(e)}`).join(', then ');
  const end = { answered: `**answered** by \`${g.answeredBy}\``, cut_off: `**cut-off answer** from \`${g.answeredBy}\``, no_answer: '**no answer**', open: '**not finished yet**', unknown: 'outcome not known' }[g.outcome];
  return `- ${[clock(g.newest, timeZone, nowMs), g.lane].filter(Boolean).join(' · ')}: ${end}. ${chain}.`;
}

const ERROR_CHIPS = ['Count by lane', 'Filter to 503 only', 'Show raw rows'];
const line = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'none';
const label = (id) => `**${id}**`;

export function buildLiveAnswer({ plan, health = {}, events = [], config = {}, slots = {}, timeZone = '', nowMs = Date.now() }) {
  const args = plan.args || {};
  const next = { ...slots };
  const lanes = Array.isArray(health.lanes) ? health.lanes : [];
  const laneIds = (config.lanes || []).map((l) => l.id).filter(Boolean);
  const out = { answer: '', summary: null, rows: [], receipts: [], slots: next, chips: [] };
  const remember = (rows = []) => {
    next.lastTool = plan.tool;
    next.lastArgs = { ...args };
    if (args.lane) next.lastLane = args.lane;
    if (args.statusCode) next.lastStatusCode = args.statusCode;
    if (rows[0]?.provider) next.lastProvider = rows[0].provider;
    if (rows[0]) { next.lastError = { status: rows[0].status, errorClass: rows[0].errorClass, lane: rows[0].lane, model: rows[0].model, message: rows[0].message }; if (!args.lane && rows[0].lane) next.lastLane = String(rows[0].lane).toLowerCase(); }
  };
  // The event list is short. Say so when it cannot cover the time asked for.
  const coverage = () => {
    const cap = Number(config.maxEvents) || 80;
    if (events.length < cap) return '';
    const oldest = Date.parse(String(events[events.length - 1]?.timestamp || ''));
    const from = args.since ? Date.parse(args.since) : (Number(args.windowHours) > 0 ? nowMs - Number(args.windowHours) * 3600_000 : NaN);
    if (!Number.isFinite(oldest) || (Number.isFinite(from) && oldest <= from)) return '';
    const mins = Math.max(1, Math.round((nowMs - oldest) / 60_000));
    const ago = mins < 120 ? `${mins} minutes` : `${Math.round(mins / 60)} hours`;
    return `\n\nThis count is not complete: subswitch keeps only the last ${cap} events, which go back about ${ago}. Raise \`maxEvents\` (up to 500) to keep more.`;
  };
  const filterText = [args.statusCode ? `status ${args.statusCode}` : '', args.lane ? `lane ${args.lane}` : '', args.provider ? `provider ${args.provider}` : '', args.sinceLabel || (args.windowHours ? `last ${args.windowHours < 1 ? `${Math.round(args.windowHours * 60)} minutes` : `${args.windowHours} hour${args.windowHours === 1 ? '' : 's'}`}` : '')].filter(Boolean).join(', ');

  if (plan.tool === 'get_lane_config') {
    const l = (config.lanes || []).find((x) => (args.isDefault ? x.isDefault : String(x.id).toLowerCase() === String(args.lane).toLowerCase())) || (args.isDefault ? (config.lanes || [])[0] : null);
    if (!l) { out.answer = `There is no such lane. Your lanes: ${laneIds.join(', ') || 'none'}.`; return out; }
    const models = Array.isArray(l.models) ? l.models : [];
    out.answer = `${args.isDefault ? `Your default lane is ${label(l.id)}. It gets every request that names no lane and matches no task rule.\n\n` : ''}Lane ${label(l.id)}${l.isDefault && !args.isDefault ? ' (default)' : ''}:\n- **Models, in order:** ${models.map((m) => `\`${m}\``).join(', ') || 'none'}\n- **Strategy:** ${l.strategy || 'priority'}\n- **Timeout:** ${Math.round((Number(l.timeoutMs) || 120000) / 1000)} seconds\n- **If every model fails:** ${l.onExhausted || 'fallback_local'}${l.aliases?.length ? `\n- **Aliases:** ${l.aliases.join(', ')}` : ''}`;
    out.receipts = [{ kind: 'live_state', tool: 'get_lane_config', timestamp: new Date(nowMs).toISOString(), count: models.length, redacted: true }];
    out.chips = ['Check live cooldowns', 'How many routes do I have configured?'];
    next.lastTool = plan.tool; next.lastArgs = { ...args }; next.lastLane = String(l.id).toLowerCase();
    return out;
  }

  if (plan.tool === 'get_error_summary') {
    const r = getErrorSummary({ events, ...args, nowMs });
    out.rows = r.rows.map((x) => ({ ...x, compact: formatCompactErrorRow(x) }));
    out.receipts = [r.receipt];
    out.summary = { total: r.total, windowLabel: r.windowLabel, byStatus: r.byStatus, byLane: r.byLane, byProvider: r.byProvider };
    const top = Object.entries(r.byLane).sort((a, b) => b[1] - a[1])[0];
    out.answer = `**Total errors (${r.windowLabel}):** ${r.total}${args.lane || args.statusCode || args.provider ? ` for ${filterText}` : ''}\n- **By lane:** ${line(r.byLane)}\n- **By status:** ${line(r.byStatus)}\n- **By provider:** ${line(r.byProvider)}${top && !args.lane && Object.keys(r.byLane).length > 1 ? `\n\nMost errors: lane ${label(top[0])} (${top[1]}).` : ''}${coverage()}`;
    out.chips = ERROR_CHIPS;
    remember(r.rows);
  } else if (plan.tool === 'get_recent_errors') {
    const r = getRecentErrors({ events, ...args, nowMs });
    out.rows = r.rows.map((x) => ({ ...x, compact: formatCompactErrorRow(x) }));
    out.receipts = [r.receipt];
    const count = (f) => { const o = {}; for (const x of r.rows) { const k = String(f(x) ?? 'unknown'); o[k] = (o[k] || 0) + 1; } return o; };
    out.summary = { total: r.rows.length, windowLabel: 'recent', byStatus: count((x) => x.status ?? x.errorClass ?? 'other'), byLane: count((x) => x.lane), byProvider: count((x) => x.provider) };
    const all = groupErrorsByRequest({ events, rows: r.rows, nowMs });
    const lost = all.filter((g) => g.outcome === 'no_answer');
    const ok = all.filter((g) => g.outcome === 'answered' || g.outcome === 'cut_off').length;
    const shown = args.onlyLost ? lost : [...lost, ...all.filter((g) => g.outcome !== 'no_answer')];
    if (args.onlyLost) out.rows = out.rows.filter((x) => lost.some((g) => g.requestId === x.requestId));
    out.summary.requests = { total: all.length, answered: ok, noAnswer: lost.length };
    const where = filterText ? ` for ${filterText}` : '';
    if (r.rows.length === 0) out.answer = `No errors found${where} in the events that subswitch still keeps.${coverage()}`;
    else if (args.onlyLost && lost.length === 0) out.answer = `Every request${where} got an answer, as far as the kept events show. ${plural(ok, 'request')} needed another model.${coverage()}`;
    else {
      const head = args.onlyLost ? `**${plural(lost.length, 'request')} got no answer${where}:**`
        : `**${plural(r.rows.length, 'error')}${where}, in ${plural(all.length, 'request')}.** ${lost.length === 0 && ok === all.length ? 'Every one of them still got an answer.' : `${ok} still got an answer, ${lost.length} did not.`}`;
      out.answer = `${head}\n\n${shown.slice(0, 10).map((g) => tellRequest(g, timeZone, nowMs)).join('\n')}${shown.length > 10 ? `\n- … and ${shown.length - 10} more` : ''}${coverage()}`;
    }
    out.chips = ['Which requests got no answer?', ...ERROR_CHIPS.slice(0, 2)];
    remember(r.rows);
  } else if (plan.tool === 'get_cooldowns') {
    const r = getCooldowns({ lanes, ...args, nowMs });
    out.rows = r.rows;
    out.receipts = [r.receipt];
    out.answer = r.rows.length === 0
      ? `No models are cooling down right now${filterText ? ` for ${filterText}` : ''}.`
      : r.rows.map((x) => `- **${x.lane}** · \`${x.model}\` — ${x.remainingSeconds}s remaining (${x.reason})`).join('\n');
    out.chips = ['Last 10 errors', 'Total errors in last 24 hours', 'Config summary'];
    remember();
  } else if (plan.tool === 'get_config_summary') {
    const r = getConfigSummary({ config, ...args, nowMs });
    out.receipts = [r.receipt];
    const s = r.summary;
    out.answer = `**Configured:** ${s.routeCount} route(s), ${s.providerCount} provider(s), buses: ${s.buses.join(', ') || 'none'}.\n${args.section === 'providers'
      ? (config.providers || []).map((p) => `- **${p.id}**`).join('\n')
      : (s.lanes || []).map((l) => `- **${l.id}** (${l.bus}): ${l.modelCount} model(s) [${l.models.slice(0, 4).join(', ')}${l.modelCount > 4 ? ', …' : ''}]`).join('\n')}`;
    out.chips = ['Active cooldowns', 'Last 10 errors', 'Admission stats'];
  } else if (plan.tool === 'get_admission_stats') {
    const r = getAdmissionStats({ admissionStats: health.admissionStats || {}, nowMs });
    out.receipts = [r.receipt];
    const st = r.stats;
    out.answer = `${st.queueDepth === 0 ? 'Nothing is waiting in the queue.' : `${st.queueDepth} request(s) are waiting in the queue.`}\n**In-flight:** ${st.inFlightGlobal} (stream=${st.inFlightStream}, non-stream=${st.inFlightNonStream}) · **Queue depth:** ${st.queueDepth} · **Shed count:** ${st.shedCount}`;
    out.chips = ['Active cooldowns', 'Last 10 errors'];
  } else if (plan.tool === 'lane_status') {
    const l = lanes.find((x) => String(x.id).toLowerCase() === args.lane);
    const targets = Array.isArray(l?.targets) ? l.targets : [];
    const ready = targets.filter((t) => t.status === 'ready');
    const errs = getRecentErrors({ events, lane: args.lane, limit: 3, nowMs });
    out.receipts = [getCooldowns({ lanes, lane: args.lane, nowMs }).receipt, errs.receipt];
    out.rows = errs.rows.map((x) => ({ ...x, compact: formatCompactErrorRow(x) }));
    const why = explainErrorRow(errs.rows[0]);
    const head = targets.length === 0 ? `Lane ${label(args.lane)} has no models of its own.`
      : ready.length === 0 ? `Lane ${label(args.lane)} cannot answer from its own models right now: none of its ${targets.length} model(s) is ready.`
        : ready.length === targets.length ? `Lane ${label(args.lane)} is working: all ${targets.length} model(s) are ready.`
          : `Lane ${label(args.lane)} is working, with fewer models: ${ready.length} of ${targets.length} are ready. The next one is \`${ready[0].model}\`.`;
    const notReady = targets.filter((t) => t.status !== 'ready').map((t) => `- \`${t.model}\`: ${t.status}${t.cooldownRemainingSeconds ? `, ${t.cooldownRemainingSeconds}s left` : ''}`).join('\n');
    out.answer = `${head}${notReady ? `\n${notReady}` : ''}${errs.rows.length ? `\n\nNewest error: ${out.rows[0].compact}.${why ? ` ${why.cause} ${why.fix}` : ''}` : '\n\nNo recent errors for this lane.'}`;
    out.chips = ['Active cooldowns', 'Show raw rows', 'Open troubleshooting.md'];
    next.lastLane = args.lane;
    next.lastTool = 'get_recent_errors';
    next.lastArgs = { lane: args.lane };
    if (errs.rows[0]) next.lastError = { status: errs.rows[0].status, errorClass: errs.rows[0].errorClass, lane: errs.rows[0].lane, model: errs.rows[0].model, message: errs.rows[0].message };
  } else if (plan.tool === 'explain_error') {
    const e = slots.lastError;
    const why = explainErrorRow(e);
    out.answer = !e ? 'There was no error in the last answer. Ask for "last 5 errors" first.'
      : why ? `About the newest error (${formatCompactErrorRow(e)}):\n${why.cause}\n**What to do:** ${why.fix}`
        : `I have no explanation for this error: ${formatCompactErrorRow(e)}. Open the request with Inspect to see the full message.`;
    out.chips = ['Open troubleshooting.md', 'Active cooldowns', 'Last 10 errors'];
  } else if (plan.tool === 'reset_filters') {
    for (const k of Object.keys(next)) next[k] = null;
    out.answer = 'Filters cleared. The next question starts fresh.';
    out.chips = ['Last 10 errors', 'Active cooldowns', 'Config summary'];
  } else if (plan.tool === 'open_doc') {
    out.answer = `Open it here: [${args.path}#upstream-error-class-matrix]`;
  } else if (plan.tool === 'clarify_lane' || plan.tool === 'unknown_lane') {
    out.answer = `${plan.tool === 'unknown_lane' ? `There is no lane called "${args.name}".` : 'Which lane do you mean?'} Your lanes: ${laneIds.join(', ') || 'none'}.`;
    out.chips = laneIds.slice(0, 3).map((id) => `What is wrong with ${id}?`);
  }
  return out;
}
