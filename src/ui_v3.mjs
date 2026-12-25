/**
 * SUB/SWITCH v3.0 UI/UX layer (vanilla HTML/CSS/JS, zero build step, zero deps).
 * Matches the native matte charcoal/black + coral-red theme via CSS variables.
 * Provides:
 * - Pure `explainRequest(record)` helper (reusable in both Node tests and browser)
 * - Pinned always-visible one-line status bar aligned to container max-width (1160px)
 * - 3 primary navigation tabs (Live, Routes, Connect) + System incident dashboard
 * - Routes diagram editor with drag-and-drop + keyboard pill reordering,
 *   per-target Test button, live plain-English fallback preview,
 *   semantic Save diff, and Apply/Cancel persistence via POST /api/config
 * - Right-side Request Inspector slide-over drawer (Timeline, Headers, Bodies, Trace)
 * - Connect snippet tabs + inline browser probe
 * - System incident panels: Health (with 10s Undo toast), In-flight, Queue,
 *   Ledger (with Orphans only filter + manual resolve, no Replay), Audit Verify, Alerts, Config
 * - Keyboard shortcuts overlay (`?`, `g l`, `g r`, `g c`, `g s`, `/`, `r`)
 */

/**
 * Pure client/server-shared helper producing a concise plain-English explanation
 * for a request record. Gracefully omits missing fields (never emits "undefinedms" or "$NaN").
 */
export function explainRequest(record) {
  if (!record || typeof record !== 'object') {
    return 'No request details available.';
  }
  const parts = [];
  const lane = record.laneLabel || record.lane || record.channel || '';
  const matchedBy = record.matchedBy || record.matched_by || '';
  if (lane) {
    parts.push(`Routed to "${lane}"${matchedBy ? ` (matched via ${matchedBy})` : ''}.`);
  }

  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const failed = attempts.filter((a) => a && a.ok === false);
  if (failed.length > 0) {
    const desc = failed.map((a) => {
      const m = a.model || a.target || 'upstream';
      const why = a.errorClass || a.status || 'error';
      const cd = Number.isFinite(Number(a.cooldownSec)) && Number(a.cooldownSec) > 0
        ? ` (cooldown ${Math.round(Number(a.cooldownSec))}s)`
        : '';
      return `${m} failed with ${why}${cd}`;
    });
    parts.push(`Fallback triggered: ${desc.join('; ')}.`);
  }

  const winner = record.model || record.modelUsed || '';
  if (winner) {
    const metrics = [];
    const ms = Number(record.ms ?? record.latencyMs);
    if (Number.isFinite(ms) && ms >= 0) metrics.push(`${Math.round(ms)}ms`);
    const tok = Number(record.tokens ?? record.totalTokens);
    if (Number.isFinite(tok) && tok > 0) metrics.push(`${Math.round(tok)} tokens`);
    const cost = Number(record.estimatedCostUsd ?? record.costUsd);
    if (Number.isFinite(cost) && cost >= 0) metrics.push(`~$${cost.toFixed(4)}`);
    parts.push(`Served by ${winner}${metrics.length ? ` (${metrics.join(', ')})` : ''}.`);
  }

  const client = String(record.client || record['x-switch-client'] || '').trim();
  if (client) {
    parts.push(`Client: ${client}.`);
  }

  const cachedTok = Number(record.cachedTokens ?? record.cacheReadTokens ?? record.usage?.cache_read_input_tokens ?? 0);
  if (Number.isFinite(cachedTok) && cachedTok > 0) {
    const saved = Number(record.cacheSavingsUsd ?? record.estimatedCacheSavingsUsd ?? NaN);
    const savedText = Number.isFinite(saved) && saved >= 0 ? ` (est. $${saved.toFixed(4)} saved)` : '';
    parts.push(`Cached: ${Math.round(cachedTok)} tokens${savedText}.`);
  }

  const deg = record.degradedReason || record.continuityReason || '';
  if (record.degraded && deg) {
    parts.push(`Degraded: ${deg}.`);
  } else if (record.continuity && record.continuity !== 'preserved') {
    parts.push(`Continuity: ${record.continuity}${deg ? ` (${deg})` : ''}.`);
  }

  const cb = record.costBreakdown;
  if (cb && Number.isFinite(Number(cb.attemptCostUsd))) {
    const aCost = Number(cb.attemptCostUsd || 0).toFixed(4);
    const cCost = Number(cb.chainTotalCostUsd ?? cb.attemptCostUsd ?? 0).toFixed(4);
    const abCost = Number(cb.abandonedCostUsd || 0).toFixed(4);
    parts.push(`est. $${aCost} this attempt · $${cCost} chain total · $${abCost} abandoned.`);
  }

  const isFailoverRecord = record.type === 'failover' || failed.length > 0;
  if (isFailoverRecord && record.cpr_score !== null && record.cpr_score !== undefined && Number.isFinite(Number(record.cpr_score))) {
    const cprScore = Number(record.cpr_score);
    const cprThresh = Number.isFinite(Number(record.cpr_threshold)) ? Number(record.cpr_threshold) : 0.5;
    const cprOutcome = record.cpr_outcome || (cprScore >= cprThresh ? 'preserved' : 'degraded');
    const cloMs = Math.round(Number(record.cloMs || 0));
    parts.push(`Continuity heuristic: ${cprOutcome} (score ${cprScore.toFixed(2)}) · +${cloMs}ms overhead.`);
  }

  return parts.length > 0 ? parts.join(' ') : 'Request recorded.';
}

/**
 * Pure RFC 4180 CSV serializer for event/aggregate exports.
 */
export function toCsv(rows = [], columns = null) {
  const list = Array.isArray(rows) ? rows : [];
  const escapeCell = (val) => {
    const s = val === null || val === undefined
      ? ''
      : (typeof val === 'object' ? JSON.stringify(val) : String(val));
    if (/[",\r\n]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  if (list.length === 0) {
    return Array.isArray(columns) && columns.length > 0 ? `${columns.map(escapeCell).join(',')}\n` : '';
  }
  const cols = Array.isArray(columns) && columns.length > 0
    ? columns
    : Array.from(new Set(list.flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : []))));
  const header = cols.map(escapeCell).join(',');
  const body = list.map((r) => cols.map((c) => escapeCell(r ? r[c] : '')).join(','));
  return `${[header, ...body].join('\n')}\n`;
}

export const V3_STYLES = `
.v3-metrics-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin: 10px 0; }
@media (max-width: 820px) { .v3-metrics-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.v3-metric-card { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; background: #101318; }
.v3-metric-label { font-size: 0.74rem; color: var(--muted); }
.v3-metric-val { font-size: 1.15rem; font-weight: 700; color: var(--text); margin: 2px 0; }
.v3-metric-delta { font-size: 0.72rem; color: var(--muted); }
.v3-hist-row { display: flex; align-items: center; gap: 6px; font-size: 0.74rem; margin: 2px 0; }
.v3-hist-bar-bg { flex: 1; height: 10px; background: #1e293b; border-radius: 4px; overflow: hidden; }
.v3-hist-bar-fill { height: 100%; background: var(--accent); border-radius: 4px; }
.v3-spend-bar-bg { width: 100%; height: 10px; background: #1e293b; border-radius: 5px; overflow: hidden; margin-top: 4px; }
.v3-spend-bar-fill { height: 100%; background: #34d399; border-radius: 5px; }
.v3-aff-badge { display: inline-flex; align-items: center; border-radius: 999px; padding: 1px 7px; font-size: 0.72rem; font-weight: 600; margin-left: 6px; }
.v3-aff-hit { background: rgba(52, 211, 153, 0.14); color: var(--green); border: 1px solid rgba(52, 211, 153, 0.4); }
.v3-aff-miss { background: rgba(148, 163, 184, 0.14); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.35); }
.v3-aff-broken { background: rgba(239, 68, 68, 0.18); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.55); }
.v3-qw-pill { display: inline-flex; align-items: center; border-radius: 999px; padding: 1px 7px; font-size: 0.71rem; margin-left: 6px; background: rgba(251, 191, 36, 0.14); color: var(--amber); border: 1px solid rgba(251, 191, 36, 0.4); }
/* SUB/SWITCH v3.0 — Native Matte Charcoal + Coral-Red Theme */
@media (prefers-color-scheme: light) {
  body.v3-respect-scheme { --bg:#f6f7f9; --card:#ffffff; --border:#d8dde6; --text:#111827; --muted:#5b6472; }
}
.v3-wrap { max-width: 1160px; margin: 0 auto; width: 100%; }
.v3-status-bar {
  position: sticky; top: 0; z-index: 40;
  margin: -20px -20px 12px -20px; padding: 8px 20px;
  background: #12151b; border-bottom: 1px solid var(--border);
  font-size: 0.82rem; color: var(--text); cursor: pointer;
}
.v3-status-bar[data-state="degraded"] { border-bottom-color: var(--amber); }
.v3-status-inner { max-width: 1160px; margin: 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.v3-status-detail {
  margin: -12px -20px 12px -20px; padding: 8px 20px;
  background: rgba(251, 191, 36, 0.08); border-bottom: 1px solid rgba(251, 191, 36, 0.35);
  font-size: 0.79rem; color: var(--amber);
}
.v3-status-detail-inner { max-width: 1160px; margin: 0 auto; }
.v3-nav-row { display: flex; align-items: center; gap: 12px; flex-wrap: nowrap; margin: 0 0 12px 0; }
.v3-nav { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; flex: 0 0 auto; margin: 0; }
.v3-health-slot {
  flex: 1 1 auto; min-width: 0; padding: 6px 12px; border-radius: 8px;
  font-size: 0.8rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  border: 1px solid rgba(52, 211, 153, 0.35); background: rgba(52, 211, 153, 0.08); color: var(--green);
}
.v3-health-slot.cooling {
  border-color: rgba(251, 191, 36, 0.45); background: rgba(251, 191, 36, 0.1); color: var(--amber);
}
@media (max-width: 780px) { .v3-nav-row { flex-wrap: wrap; } .v3-health-slot { width: 100%; white-space: normal; } }
.v3-nav-btn {
  border: 1px solid var(--border); background: var(--card); color: var(--muted);
  border-radius: 7px; padding: 6px 12px; font-size: 0.83rem; cursor: pointer; font-weight: 600;
}
.v3-nav-btn:hover { color: var(--text); border-color: #3a4150; }
.v3-nav-btn[aria-selected="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
.v3-nav-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.v3-nav-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.v3-view { display: none; }
.v3-view.active { display: block; }
.v3-panel {
  border: 1px solid var(--border); border-radius: 10px;
  background: var(--card); padding: 14px 16px; margin-bottom: 12px;
}
.v3-panel h3 { margin: 0 0 4px 0; font-size: 0.95rem; color: var(--text); }
.v3-muted { color: var(--muted); font-size: 0.8rem; margin: 0 0 10px 0; }
.v3-pill-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0; }
.v3-pill {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px;
  border-radius: 7px; background: #101318; border: 1px solid var(--border);
  font-size: 0.78rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  cursor: grab; color: var(--text); user-select: none;
}
.v3-pill.dragging { opacity: 0.45; border-color: var(--accent); }
.v3-pill.drag-over { border-color: var(--amber); background: rgba(251, 191, 36, 0.08); }
.v3-pill button { border: none; background: transparent; color: var(--muted); cursor: pointer; padding: 0 3px; font-size: 0.74rem; font-family: inherit; }
.v3-pill button:hover { color: var(--text); }
.v3-pill button.v3-pill-test { color: var(--blue); }
.v3-diff-bar {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;
  padding: 10px 12px; margin-top: 10px; border-radius: 8px;
  background: rgba(251, 191, 36, 0.08); border: 1px solid rgba(251, 191, 36, 0.35);
  font-size: 0.82rem; color: var(--text);
}
.v3-drawer-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.6); z-index: 90; display: none; }
.v3-drawer-backdrop.open { display: block; }
.v3-drawer {
  position: fixed; top: 0; right: 0; width: min(520px, 96vw); height: 100vh; z-index: 100;
  background: var(--card); border-left: 1px solid var(--border);
  transform: translateX(100%); transition: transform 0.18s ease;
  display: flex; flex-direction: column; padding: 16px; overflow-y: auto;
}
.v3-drawer.open { transform: translateX(0); }
.v3-toast {
  position: fixed; bottom: 18px; right: 18px; z-index: 120;
  background: var(--card); border: 1px solid var(--border); color: var(--text);
  padding: 10px 14px; border-radius: 8px; font-size: 0.83rem;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  display: none; align-items: center; gap: 10px;
}
.v3-toast.open { display: inline-flex; }
.v3-kbd { padding: 1px 6px; border: 1px solid var(--border); background: #101318; border-radius: 4px; font-family: ui-monospace, monospace; font-size: 0.74rem; color: var(--muted); }
.v3-code { background: #101318; border: 1px solid var(--border); border-radius: 7px; padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; white-space: pre-wrap; overflow-x: auto; color: var(--text); }
.v3-table { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
.v3-table th, .v3-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); }
.v3-badge-ambig { background: rgba(251, 191, 36, 0.14); color: var(--amber); border: 1px solid rgba(251, 191, 36, 0.4); border-radius: 999px; padding: 1px 7px; font-size: 0.72rem; }
.v3-durability-banner {
  margin: -12px -20px 12px -20px; padding: 9px 20px;
  background: rgba(239, 68, 68, 0.18); border-bottom: 1px solid rgba(239, 68, 68, 0.65);
  color: #fecaca; font-size: 0.82rem; font-weight: 600;
}
.v3-durability-banner-inner { max-width: 1160px; margin: 0 auto; }
.v3-ledger-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 820px) { .v3-ledger-grid { grid-template-columns: 1fr; } }
.v3-ledger-card { border: 1px solid var(--border); border-radius: 8px; padding: 12px; background: #101318; }
.v3-ledger-card h4 { margin: 0 0 6px 0; font-size: 0.88rem; color: var(--text); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.v3-ledger-meta { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; font-size: 0.79rem; margin: 6px 0 10px 0; }
.v3-ledger-meta dt { color: var(--muted); }
.v3-ledger-meta dd { margin: 0; color: var(--text); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
.v3-badge-intact { background: rgba(52, 211, 153, 0.12); color: var(--green); border: 1px solid rgba(52, 211, 153, 0.4); border-radius: 999px; padding: 1px 8px; font-size: 0.72rem; }
.v3-badge-latched { background: rgba(239, 68, 68, 0.18); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.6); border-radius: 999px; padding: 1px 8px; font-size: 0.72rem; }
`;

export const V3_TOP_BAR = `
<div id="v3-status-bar" class="v3-status-bar" role="status" aria-live="polite" data-state="healthy" onclick="v3ToggleStatusDetail()">
  <div class="v3-status-inner">
    <span id="v3-status-text">● Loading route health…</span>
    <span class="v3-muted" style="margin:0;">Press <span class="v3-kbd">?</span> for shortcuts</span>
  </div>
</div>
<div id="v3-status-detail" class="v3-status-detail" style="display:none;"><div id="v3-status-detail-inner" class="v3-status-detail-inner"></div></div>
<div id="v3-durability-banner" class="v3-durability-banner" role="alert" aria-live="assertive" style="display:none;"><div id="v3-durability-banner-inner" class="v3-durability-banner-inner"></div></div>
`;

export const V3_MARKUP = `
<div class="v3-wrap">
  <div class="v3-nav-row">
    <nav class="v3-nav" role="tablist" aria-label="Primary navigation">
      <button type="button" role="tab" class="v3-nav-btn" data-v3-tab="live" aria-selected="true" onclick="v3SwitchTab('live')">Live</button>
      <button type="button" role="tab" class="v3-nav-btn" data-v3-tab="routes" aria-selected="false" onclick="v3SwitchTab('routes')">Routes</button>
      <button type="button" role="tab" class="v3-nav-btn" data-v3-tab="connect" aria-selected="false" onclick="v3SwitchTab('connect')">Connect</button>
      <button type="button" role="tab" class="v3-nav-btn" data-v3-tab="system" aria-selected="false" onclick="v3SwitchTab('system')">&#9881; System</button>
    </nav>
    <div id="cooldown-banner" class="v3-health-slot" role="status" aria-live="polite" onclick="v3ToggleStatusDetail()" style="cursor:pointer;">● Loading route capacity…</div>
  </div>

  <section id="v3-view-routes" class="v3-view" aria-label="Routes editor">
    <div class="v3-panel">
      <h3>Routes &amp; Chains</h3>
      <p class="v3-muted">Reorder targets with drag-and-drop or ▲/▼ buttons. Review the semantic diff and click Apply Changes to persist.</p>
      <div id="v3-routes-list"></div>
      <div id="v3-routes-diff" class="v3-diff-bar" style="display:none;">
        <span id="v3-routes-diff-text"></span>
        <span style="display:inline-flex;gap:8px;">
          <button type="button" class="v3-nav-btn" onclick="v3CancelRouteDraft()">Cancel</button>
          <button type="button" id="v3-routes-save-btn" class="v3-nav-btn primary" onclick="v3ApplyRouteDraft()">Apply Changes</button>
        </span>
      </div>
      <details style="margin-top:12px;">
        <summary style="cursor:pointer;font-weight:600;font-size:0.84rem;color:var(--text);">Advanced route policy (continuityPolicy, sessionAffinity, cost rails, toolPolicy)</summary>
        <p class="v3-muted" style="margin-top:6px;">Quick-edit per-route safety and cost rails below, or open Full Config for API keys, providers, SMTP alerts, and patch rules.</p>
        <div id="v3-routes-advanced" style="display:grid;gap:8px;margin:8px 0;"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="v3-nav-btn primary" onclick="v3SaveAdvancedRoutes()">Save Advanced Policy</button>
          <button type="button" class="v3-nav-btn" onclick="openConfigModal()">Open Full Config</button>
        </div>
      </details>
    </div>
    <div class="v3-panel">
      <h3>Starter Presets</h3>
      <p class="v3-muted">Zero-config starting points under <code>examples/</code> (run <code>node src/server.mjs --init &lt;preset&gt;</code>).</p>
      <div class="v3-pill-row">
        <span class="v3-pill" style="cursor:default;">coding-agent-dual-cloud</span>
        <span class="v3-pill" style="cursor:default;">chat-cloud-plus-ollama</span>
        <span class="v3-pill" style="cursor:default;">homelab-local-only</span>
      </div>
    </div>
  </section>

  <section id="v3-view-connect" class="v3-view" aria-label="Connect a client">
    <div class="v3-panel">
      <h3>Connect a Client in 30 Seconds</h3>
      <p class="v3-muted">Copy your OpenAI-compatible endpoint and alias into any SDK or agent.</p>
      <div class="v3-pill-row">
        <code id="v3-connect-endpoint" class="v3-pill" style="cursor:default;"></code>
        <button type="button" class="v3-nav-btn" onclick="v3CopyText(document.getElementById('v3-connect-endpoint').textContent, 'Endpoint copied')">Copy URL</button>
        <button type="button" class="v3-nav-btn" onclick="v3BrowserProbe()">Test from this browser</button>
        <span id="v3-probe-status" class="v3-muted" style="margin:0;"></span>
        <button type="button" class="v3-nav-btn" onclick="v3CopyText(document.getElementById('v3-probe-status').textContent, 'Probe output copied')">Copy</button>
      </div>
      <div class="v3-nav" role="tablist" aria-label="Client code snippets" style="margin-top:10px;">
        <button type="button" role="tab" class="v3-nav-btn" aria-selected="true" onclick="v3ShowSnippet('python', this)">OpenAI SDK (Python)</button>
        <button type="button" role="tab" class="v3-nav-btn" aria-selected="false" onclick="v3ShowSnippet('node', this)">OpenAI SDK (Node)</button>
        <button type="button" role="tab" class="v3-nav-btn" aria-selected="false" onclick="v3ShowSnippet('curl', this)">curl</button>
        <button type="button" role="tab" class="v3-nav-btn" aria-selected="false" onclick="v3ShowSnippet('agents', this)">Claude Code / Continue / Cline / Cursor</button>
        <button type="button" role="tab" class="v3-nav-btn" aria-selected="false" onclick="v3ShowSnippet('ha', this)">Home Assistant / generic</button>
      </div>
      <pre id="v3-snippet-code" class="v3-code"></pre>
      <button type="button" class="v3-nav-btn" style="margin-top:8px;" onclick="v3CopyText(document.getElementById('v3-snippet-code').textContent, 'Snippet copied')">Copy snippet</button>
    </div>
  </section>

  <section id="v3-view-system" class="v3-view" aria-label="System incident dashboard">
    <div class="v3-panel">
      <h3>Health &amp; Cooldowns</h3>
      <p class="v3-muted">Current route, target, and credential pool health. Clearing cooldowns starts a 10-second Undo window before resetting.</p>
      <div id="v3-sys-health">Loading…</div>
      <div style="margin-top:10px;">
        <button type="button" id="v3-sys-clear-cd-btn" class="v3-nav-btn" onclick="v3ClearCooldownsWithUndo()">Clear cooldowns</button>
      </div>
    </div>
    <div class="v3-panel">
      <h3>In-flight &amp; Queue</h3>
      <p class="v3-muted">Live concurrency and admission control counters from <code>admission.stats()</code>.</p>
      <div id="v3-sys-queue">Loading…</div>
    </div>
    <div class="v3-panel">
      <h3>Ledger</h3>
      <p class="v3-muted">Durable tool-call and idempotency ledgers. Manual resolution requires a note; no automatic replay is offered.</p>
      <div class="v3-ledger-grid">
        <div class="v3-ledger-card">
          <h4><span>Tool-Call Ledger</span><span id="v3-tool-ledger-badge" class="v3-badge-intact">intact</span></h4>
          <dl id="v3-tool-ledger-meta" class="v3-ledger-meta"></dl>
          <div class="v3-pill-row">
            <select id="v3-ledger-filter" style="max-width:190px;" onchange="v3LoadLedger()">
              <option value="">All states</option>
              <option value="EMITTED">EMITTED</option>
              <option value="RESULT_OBSERVED">RESULT_OBSERVED</option>
              <option value="AMBIGUOUS">AMBIGUOUS</option>
              <option value="RESOLVED">RESOLVED</option>
            </select>
            <label style="font-size:0.8rem;color:var(--text);"><input type="checkbox" id="v3-ledger-orphans" onchange="v3LoadLedger()" /> Orphans only</label>
            <button type="button" class="v3-nav-btn" onclick="v3LoadLedger()">Refresh</button>
            <button type="button" class="v3-nav-btn" onclick="v3CompactLedger('tool')">Compact</button>
          </div>
          <div id="v3-sys-ledger">Loading…</div>
        </div>
        <div class="v3-ledger-card">
          <h4><span>Idempotency Ledger</span><span id="v3-idemp-ledger-badge" class="v3-badge-intact">intact</span></h4>
          <dl id="v3-idemp-ledger-meta" class="v3-ledger-meta"></dl>
          <div class="v3-pill-row">
            <button type="button" class="v3-nav-btn" onclick="v3LoadLedger()">Refresh</button>
            <button type="button" class="v3-nav-btn" onclick="v3CompactLedger('idempotency')">Compact</button>
          </div>
          <p class="v3-muted" style="margin-bottom:0;">Stores scoped <code>Idempotency-Key</code> fingerprints with per-line <code>sha256</code> checksums.</p>
        </div>
      </div>
    </div>
    <div class="v3-panel">
      <h3>Audit Log</h3>
      <p class="v3-muted">Tamper-evident hash chain verification (<code>--verify-audit</code>).</p>
      <button type="button" class="v3-nav-btn" onclick="v3VerifyAudit()">Verify chain</button>
      <span id="v3-audit-status" class="v3-muted" style="margin-left:8px;"></span>
    </div>
    <div class="v3-panel" id="v3-sys-metrics-panel">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <h3 style="margin:0;">Metrics</h3>
        <a href="/metrics" target="_blank" rel="noopener" class="v3-nav-btn" style="text-decoration:none;">Prometheus /metrics ↗</a>
      </div>
      <p class="v3-muted">Live headline cards, latency histograms, failover waterfall, cache economics, and route spend caps.</p>
      <div id="v3-metrics-cards" class="v3-metrics-grid"></div>
      <div id="v3-metrics-histograms" style="margin:10px 0;"></div>
      <div id="v3-metrics-cache" style="margin:10px 0;"></div>
      <div id="v3-metrics-spend" style="margin:10px 0;"></div>
      <div style="margin-top:12px;">
        <div class="v3-pill-row" style="justify-content:space-between;">
          <div style="display:flex;align-items:center;gap:8px;">
            <strong style="font-size:0.86rem;">Explore</strong>
            <select id="v3-explore-groupby" style="max-width:180px;" onchange="v3LoadExplore()">
              <option value="route">Group by: route</option>
              <option value="provider">Group by: provider</option>
              <option value="model">Group by: model</option>
              <option value="client">Group by: client</option>
              <option value="error_class">Group by: error_class</option>
              <option value="status">Group by: status</option>
            </select>
          </div>
          <button type="button" class="v3-nav-btn" onclick="v3ExportExploreCsv()">Export CSV</button>
        </div>
        <div id="v3-explore-table"><p class="v3-muted">Open System tab to load Explore aggregates.</p></div>
      </div>
    </div>
    <div class="v3-panel">
      <h3>Alerts &amp; Config</h3>
      <p class="v3-muted">SMTP alert state and active runtime summary.</p>
      <div id="v3-sys-config">Loading…</div>
    </div>
  </section>
</div>

<div id="v3-drawer-backdrop" class="v3-drawer-backdrop" onclick="v3CloseInspector()"></div>
<aside id="v3-inspector-drawer" class="v3-drawer" aria-label="Request Inspector">
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
    <strong>Request Inspector</strong>
    <button type="button" class="v3-nav-btn" onclick="v3CloseInspector()">Close</button>
  </div>
  <p id="v3-inspect-sentence" style="font-size:0.88rem;line-height:1.45;margin:4px 0 8px 0;"></p>
  <button type="button" class="v3-nav-btn" style="align-self:flex-start;margin-bottom:10px;" onclick="v3CopyText(document.getElementById('v3-inspect-sentence').textContent, 'Explanation copied')">Copy explanation</button>
  <div class="v3-nav" role="tablist" aria-label="Inspector tabs">
    <button type="button" role="tab" class="v3-nav-btn" aria-selected="true" onclick="v3InspectorTab('timeline', this)">Timeline</button>
    <button type="button" role="tab" class="v3-nav-btn" aria-selected="false" onclick="v3InspectorTab('headers', this)">Headers</button>
    <button type="button" role="tab" class="v3-nav-btn" aria-selected="false" onclick="v3InspectorTab('bodies', this)">Bodies</button>
    <button type="button" role="tab" class="v3-nav-btn" aria-selected="false" onclick="v3InspectorTab('trace', this)">Trace</button>
  </div>
  <div id="v3-inspect-body" class="v3-code" style="flex:1;"></div>
  <button type="button" class="v3-nav-btn" style="align-self:flex-start;margin-top:6px;" onclick="v3CopyText(document.getElementById('v3-inspect-body').textContent, 'Inspector output copied')">Copy output</button>
  <details style="margin-top:10px;">
    <summary style="cursor:pointer;font-size:0.8rem;color:var(--muted);">Raw JSON</summary>
    <pre id="v3-inspect-raw" class="v3-code" style="margin-top:6px;"></pre>
    <button type="button" class="v3-nav-btn" style="margin-top:6px;" onclick="v3CopyText(document.getElementById('v3-inspect-raw').textContent, 'Raw JSON copied')">Copy JSON</button>
  </details>
</aside>

<div id="v3-toast" class="v3-toast" role="status" aria-live="polite">
  <span id="v3-toast-msg"></span>
  <button type="button" id="v3-toast-undo" class="v3-nav-btn" style="display:none;">Undo</button>
</div>

<div id="v3-shortcuts-modal" class="v3-drawer" style="height:auto;max-height:80vh;top:10vh;right:50%;transform:translateX(50%);display:none;border:1px solid var(--border);border-radius:12px;">
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
    <strong>Keyboard Shortcuts</strong>
    <button type="button" class="v3-nav-btn" onclick="document.getElementById('v3-shortcuts-modal').style.display='none'">Close</button>
  </div>
  <p><span class="v3-kbd">g l</span> Live &nbsp;·&nbsp; <span class="v3-kbd">g r</span> Routes &nbsp;·&nbsp; <span class="v3-kbd">g c</span> Connect &nbsp;·&nbsp; <span class="v3-kbd">g s</span> System</p>
  <p><span class="v3-kbd">/</span> Search &nbsp;·&nbsp; <span class="v3-kbd">r</span> Replay selected request &nbsp;·&nbsp; <span class="v3-kbd">?</span> Toggle help</p>
</div>
`;

export const V3_SCRIPT = `
<script>
(() => {
  const explainRequest = ${explainRequest.toString()};
  const toCsv = ${toCsv.toString()};
  window.v3ExplainRequest = explainRequest;
  window.v3ToCsv = toCsv;

  const V3_VIEW_STORAGE_KEY = 'subswitch_saved_view_v1';
  function v3ReadSavedView() {
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem(V3_VIEW_STORAGE_KEY) || '{}') || {}; } catch {}
    try {
      const qs = new URLSearchParams(window.location.search || '');
      for (const k of ['filter', 'client', 'affinity', 'ledgerState', 'orphans']) {
        if (qs.has(k)) stored[k] = qs.get(k);
      }
    } catch {}
    return stored;
  }
  function v3SaveView(patch = {}) {
    const cur = { ...v3ReadSavedView(), ...patch };
    try { localStorage.setItem(V3_VIEW_STORAGE_KEY, JSON.stringify(cur)); } catch {}
    try {
      const url = new URL(window.location.href);
      for (const [k, v] of Object.entries(cur)) {
        if (v === '' || v === null || v === undefined || v === 'false' || v === false || v === 'all') {
          url.searchParams.delete(k);
        } else {
          url.searchParams.set(k, String(v));
        }
      }
      window.history.replaceState({}, '', url.toString());
    } catch {}
  }
  window.v3SaveView = v3SaveView;
  window.v3ReadSavedView = v3ReadSavedView;
  let v3LastInspect = null;
  let v3KeyPrefix = '';
  let v3UndoTimer = null;
  let v3HealthCache = null;
  let v3DraftModels = null; // Map laneId -> string[]
  let v3DragState = null;

  function fmtDur(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s >= 3600) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
    if (s >= 60) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    return s + 's';
  }

  function escHtml(val) {
    return String(val ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function showToast(msg, onUndo) {
    const t = document.getElementById('v3-toast');
    const m = document.getElementById('v3-toast-msg');
    const u = document.getElementById('v3-toast-undo');
    if (!t || !m || !u) return;
    m.textContent = msg;
    if (onUndo) {
      u.style.display = 'inline-block';
      u.onclick = () => { clearTimeout(v3UndoTimer); t.classList.remove('open'); onUndo(); };
    } else {
      u.style.display = 'none';
    }
    t.classList.add('open');
    clearTimeout(v3UndoTimer);
    v3UndoTimer = setTimeout(() => t.classList.remove('open'), onUndo ? 10000 : 2500);
  }

  window.v3CopyText = (txt, label) => {
    try { navigator.clipboard?.writeText(String(txt || '')); showToast(label || 'Copied'); } catch { showToast('Copy failed'); }
  };

  window.v3ToggleStatusDetail = () => {
    const el = document.getElementById('v3-status-detail');
    const inner = document.getElementById('v3-status-detail-inner');
    if (!el || !inner || !inner.innerHTML.trim()) return;
    el.style.display = el.style.display === 'none' ? 'block' : 'none';
  };

  window.v3SwitchTab = (tab) => {
    document.querySelectorAll('[data-v3-tab]').forEach((b) => {
      b.setAttribute('aria-selected', b.getAttribute('data-v3-tab') === tab ? 'true' : 'false');
    });
    ['routes', 'connect', 'system'].forEach((name) => {
      const el = document.getElementById('v3-view-' + name);
      if (el) el.classList.toggle('active', tab === name);
    });
    if (tab === 'connect') v3InitConnect();
    if (tab === 'routes') v3RenderRoutes();
    if (tab === 'system') { v3RenderSystem(); v3LoadLedger(); v3LoadExplore(); }
  };

  function v3InitConnect() {
    const ep = document.getElementById('v3-connect-endpoint');
    if (ep) ep.textContent = window.location.origin + '/v1';
    const firstBtn = document.querySelector('#v3-view-connect [role="tab"]');
    if (firstBtn) v3ShowSnippet('python', firstBtn);
  }

  window.v3ShowSnippet = (kind, btn) => {
    const base = window.location.origin + '/v1';
    const model = (v3HealthCache?.lanes?.[0]?.id) || 'default';
    document.querySelectorAll('#v3-view-connect [role="tab"]').forEach((b) => b.setAttribute('aria-selected', b === btn ? 'true' : 'false'));
    const map = {
      python: 'from openai import OpenAI\\nclient = OpenAI(base_url="' + base + '", api_key="your-proxy-key")\\nresp = client.chat.completions.create(model="' + model + '", messages=[{"role":"user","content":"Hello"}])\\nprint(resp.choices[0].message.content)',
      node: 'import OpenAI from "openai";\\nconst client = new OpenAI({ baseURL: "' + base + '", apiKey: "your-proxy-key" });\\nconst resp = await client.chat.completions.create({ model: "' + model + '", messages: [{ role: "user", content: "Hello" }] });\\nconsole.log(resp.choices[0].message.content);',
      curl: 'curl ' + base + '/chat/completions -H "Content-Type: application/json" -d \\'{"model":"' + model + '","messages":[{"role":"user","content":"Hello"}]}\\'',
      agents: 'Base URL: ' + base + '\\nModel: ' + model + '\\nAPI Key: your PROXY_API_KEY (or any placeholder if auth is off)',
      ha: 'OpenAI-compatible URL: ' + base + '\\nModel: ' + model + '\\nTip: Keep embeddings pointed directly at local Ollama.'
    };
    const code = document.getElementById('v3-snippet-code');
    if (code) code.textContent = map[kind] || map.curl;
  };

  window.v3BrowserProbe = async () => {
    const st = document.getElementById('v3-probe-status');
    if (st) st.textContent = 'Probing…';
    try {
      const r = await fetch('/v1/models');
      if (st) st.textContent = r.ok ? 'OK (' + r.status + ')' : 'Error (' + r.status + ')';
    } catch {
      if (st) st.textContent = 'Unreachable';
    }
  };

  function collectCoolingTargets(d) {
    const seen = new Map();
    const lanes = Array.isArray(d?.lanes) ? d.lanes : [];
    for (const l of lanes) {
      for (const t of (Array.isArray(l.targets) ? l.targets : [])) {
        if (t && t.status === 'cooldown' && !seen.has(t.model)) {
          seen.set(t.model, Number(t.cooldownRemainingSeconds || 0));
        }
      }
    }
    if (d?.localFallback && d.localFallback.status === 'cooldown' && !seen.has(d.localFallback.model)) {
      seen.set(d.localFallback.model, Number(d.localFallback.cooldownRemainingSeconds || 0));
    }
    return Array.from(seen.entries()).map(([model, sec]) => ({ model, sec }));
  }

  async function v3RefreshStatus() {
    try {
      const r = await fetch('/api/health');
      if (!r.ok) return;
      const d = await r.json();
      v3HealthCache = d;
      const bar = document.getElementById('v3-status-bar');
      const txt = document.getElementById('v3-status-text');
      const det = document.getElementById('v3-status-detail');
      const detIn = document.getElementById('v3-status-detail-inner');
      const lanes = Array.isArray(d.lanes) ? d.lanes : [];
      const cooling = collectCoolingTargets(d);
      const targetCount = lanes.reduce((acc, l) => acc + ((l.models || []).length), 0);
      const orphans = Number(d.orphaned_tool_calls || 0);
      const dur = d.durability || null;
      const dBanner = document.getElementById('v3-durability-banner');
      const dBannerIn = document.getElementById('v3-durability-banner-inner');
      if (dBanner && dBannerIn) {
        if (dur && dur.latched) {
          dBanner.style.display = 'block';
          dBannerIn.textContent = '● Durability compromised · ledger writes failing (' + (dur.code || 'EIO') + ') · requests that depend on the tool/idempotency ledger are being refused · restart after fixing disk';
        } else {
          dBanner.style.display = 'none';
          dBannerIn.textContent = '';
        }
      }
      if (bar && txt) {
        const adm = d.admissionStats || { inFlight: { global: 0, stream: 0, nonStream: 0 }, queueDepth: 0, shedCount: 0 };
        const routeImpacts = lanes.map((l) => {
          const ts = Array.isArray(l.targets) ? l.targets : [];
          const ready = ts.filter((t) => t && t.status === 'ready');
          const cool = ts.filter((t) => t && t.status === 'cooldown');
          if (cool.length === 0) return null;
          const next = ready[0]?.model || 'none ready';
          return escHtml(l.label || l.id) + ': ' + ready.length + '/' + ts.length + ' ready (next: ' + escHtml(next) + ')';
        }).filter(Boolean);
        const sysLine = 'In-flight: ' + adm.inFlight.global + ' (stream ' + adm.inFlight.stream + ', non-stream ' + adm.inFlight.nonStream + ') · Queue: ' + adm.queueDepth + ' · Shed: ' + adm.shedCount + ' · Orphaned tool calls: ' + orphans + (orphans > 0 ? ' (inspect in ⚙ System → Tool-Call Ledger)' : '');
        if (detIn) {
          detIn.innerHTML = (routeImpacts.length > 0 ? '<div><strong>Route impact:</strong> ' + routeImpacts.join(' &nbsp;·&nbsp; ') + '</div>' : '')
            + '<div style="margin-top:' + (routeImpacts.length > 0 ? '4px' : '0') + ';color:var(--text);">' + sysLine + '</div>';
        }
        if (cooling.length > 0) {
          bar.setAttribute('data-state', 'degraded');
          txt.textContent = '◐ ' + cooling.length + ' target(s) cooling · ' + lanes.length + ' route(s), ' + targetCount + ' target(s)' + (orphans > 0 ? ', ' + orphans + ' orphan(s)' : '') + ' (click for impact & queue)';
        } else {
          bar.setAttribute('data-state', 'healthy');
          txt.textContent = '● All chains healthy · ' + lanes.length + ' route(s), ' + targetCount + ' target(s), ' + orphans + ' orphan(s) (click for queue)';
        }
      }
      if (document.getElementById('v3-view-routes')?.classList.contains('active') && !v3DraftModels) {
        v3RenderRoutes();
      }
      if (document.getElementById('v3-view-system')?.classList.contains('active')) {
        v3RenderSystem();
      }
    } catch {}
  }

  function ensureDraftModels() {
    if (v3DraftModels) return v3DraftModels;
    const map = {};
    for (const l of (v3HealthCache?.lanes || [])) {
      map[l.id] = Array.isArray(l.models) ? [...l.models] : [];
    }
    return map;
  }

  function computeSemanticDiff() {
    const lanes = Array.isArray(v3HealthCache?.lanes) ? v3HealthCache.lanes : [];
    if (!v3DraftModels) return { changedRoutes: 0, reorderedCount: 0, text: '' };
    let changedRoutes = 0;
    let reorderedCount = 0;
    const changedLabels = [];
    for (const l of lanes) {
      const orig = Array.isArray(l.models) ? l.models : [];
      const next = Array.isArray(v3DraftModels[l.id]) ? v3DraftModels[l.id] : orig;
      if (orig.length === next.length && orig.some((m, i) => m !== next[i])) {
        changedRoutes += 1;
        changedLabels.push(l.label || l.id);
        for (let i = 0; i < orig.length; i += 1) {
          if (orig[i] !== next[i]) reorderedCount += 1;
        }
      }
    }
    if (changedRoutes === 0) return { changedRoutes: 0, reorderedCount: 0, text: '' };
    return {
      changedRoutes,
      reorderedCount,
      text: changedRoutes + ' route(s) changed (' + changedLabels.join(', ') + ') · ' + reorderedCount + ' position(s) reordered · cooldown scope unchanged',
    };
  }

  function updateDiffBar() {
    const bar = document.getElementById('v3-routes-diff');
    const txt = document.getElementById('v3-routes-diff-text');
    const diff = computeSemanticDiff();
    if (!bar || !txt) return;
    if (diff.changedRoutes > 0) {
      txt.textContent = diff.text;
      bar.style.display = 'flex';
    } else {
      bar.style.display = 'none';
      v3DraftModels = null;
    }
  }

  function moveTarget(laneId, fromIdx, toIdx) {
    const draft = ensureDraftModels();
    const list = draft[laneId];
    if (!list || fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= list.length || toIdx >= list.length) return;
    const [item] = list.splice(fromIdx, 1);
    list.splice(toIdx, 0, item);
    v3DraftModels = draft;
    v3RenderRoutes();
  }

  window.v3MoveTarget = (laneId, idx, delta) => moveTarget(laneId, idx, idx + delta);

  window.v3DragStart = (laneId, idx, ev) => {
    v3DragState = { laneId, idx };
    if (ev?.currentTarget) ev.currentTarget.classList.add('dragging');
    try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', laneId + ':' + idx); } catch {}
  };
  window.v3DragOver = (laneId, idx, ev) => {
    if (!v3DragState || v3DragState.laneId !== laneId) return;
    ev.preventDefault();
    ev.currentTarget.classList.add('drag-over');
  };
  window.v3DragLeave = (ev) => { ev.currentTarget.classList.remove('drag-over'); };
  window.v3DragEnd = (ev) => {
    ev.currentTarget.classList.remove('dragging');
    document.querySelectorAll('.v3-pill.drag-over').forEach((n) => n.classList.remove('drag-over'));
    v3DragState = null;
  };
  window.v3Drop = (laneId, idx, ev) => {
    ev.preventDefault();
    ev.currentTarget.classList.remove('drag-over');
    if (v3DragState && v3DragState.laneId === laneId && v3DragState.idx !== idx) {
      moveTarget(laneId, v3DragState.idx, idx);
    }
    v3DragState = null;
  };

  window.v3CancelRouteDraft = () => {
    v3DraftModels = null;
    v3RenderRoutes();
    showToast('Reorder cancelled');
  };

  window.v3ApplyRouteDraft = async () => {
    if (!v3DraftModels) return;
    const cfg = v3HealthCache?.config;
    if (!cfg || !Array.isArray(cfg.lanes)) {
      showToast('Save failed: config not loaded yet');
      return;
    }
    const btn = document.getElementById('v3-routes-save-btn');
    if (btn) btn.disabled = true;
    try {
      const nextLanes = cfg.lanes.map((l) => (
        v3DraftModels[l.id] ? { ...l, models: v3DraftModels[l.id] } : l
      ));
      const saveRes = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cfg, lanes: nextLanes }),
      });
      if (!saveRes.ok) {
        const err = await saveRes.json().catch(() => ({}));
        showToast('Save failed: ' + (err.error || saveRes.status));
        return;
      }
      v3DraftModels = null;
      showToast('Route order saved & reloaded');
      await v3RefreshStatus();
      v3RenderRoutes();
    } catch {
      showToast('Save failed (network error)');
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  function v3SparklineSvg(samples) {
    const vals = Array.isArray(samples) ? samples.filter((n) => Number.isFinite(Number(n)) && Number(n) >= 0).map(Number) : [];
    if (vals.length < 2) return '';
    const w = 112;
    const h = 24;
    const max = Math.max(...vals, 1);
    const min = Math.min(...vals, 0);
    const span = Math.max(max - min, 1);
    const pts = vals.map((v, i) => {
      const x = Math.round((i / (vals.length - 1)) * (w - 4) + 2);
      const y = Math.round(h - 3 - ((v - min) / span) * (h - 6));
      return x + ',' + y;
    }).join(' ');
    const avg = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
    return '<span style="display:inline-flex;align-items:center;gap:6px;margin-left:8px;" title="15m latency sparkline (avg ' + avg + 'ms, ' + vals.length + ' samples)">'
      + '<svg width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true" style="vertical-align:middle;">'
      + '<polyline fill="none" stroke="#60a5fa" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" points="' + pts + '"/></svg>'
      + '<span class="v3-muted" style="margin:0;font-size:0.72rem;">' + avg + 'ms</span></span>';
  }

  function v3RenderAdvancedRoutes() {
    const box = document.getElementById('v3-routes-advanced');
    if (!box || !v3HealthCache?.config) return;
    const lanes = Array.isArray(v3HealthCache.config.lanes) ? v3HealthCache.config.lanes : [];
    const provs = Array.isArray(v3HealthCache.providers) ? v3HealthCache.providers : [];
    const keyPoolCount = provs.reduce((acc, p) => acc + (Array.isArray(p.apiKeys) ? p.apiKeys.length : (p.hasApiKey ? 1 : 0)), 0);
    const poolSummary = '<div class="v3-muted" style="margin:0;">Configured provider keys (apiKeys): <strong>' + keyPoolCount + '</strong> across ' + provs.filter((p) => p.hasApiKey || (Array.isArray(p.apiKeys) && p.apiKeys.length)).length + ' provider(s).</div>';
    box.innerHTML = poolSummary + lanes.map((l) => {
      const safeId = escHtml(l.id);
      const cp = String(l.continuityPolicy || 'best-effort');
      const sa = l.sessionAffinity ? 'checked' : '';
      const ma = l.maxAttempts ?? '';
      const mcs = l.maxChainSpend ?? '';
      const mfcm = l.maxFallbackCostMultiple ?? '';
      const tp = Array.isArray(l.toolPolicy) && l.toolPolicy.length ? l.toolPolicy.length + ' rule(s)' : 'none';
      return '<div data-adv-lane="' + safeId + '" style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;background:#101318;">'
        + '<div style="font-size:0.82rem;font-weight:600;margin-bottom:6px;">' + escHtml(l.label || l.id) + ' <span class="v3-muted">(' + safeId + ' · toolPolicy: ' + escHtml(tp) + ')</span></div>'
        + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;align-items:end;">'
        + '<label style="font-size:0.74rem;color:var(--muted);">continuityPolicy<select data-adv-field="continuityPolicy" style="margin-top:2px;">'
        + '<option value="best-effort"' + (cp === 'best-effort' ? ' selected' : '') + '>best-effort</option>'
        + '<option value="preserve"' + (cp === 'preserve' ? ' selected' : '') + '>preserve</option>'
        + '<option value="stateless-only"' + (cp === 'stateless-only' ? ' selected' : '') + '>stateless-only</option>'
        + '</select></label>'
        + '<label style="font-size:0.74rem;color:var(--muted);">maxAttempts<input data-adv-field="maxAttempts" type="number" min="1" placeholder="auto" value="' + escHtml(ma) + '" style="margin-top:2px;" /></label>'
        + '<label style="font-size:0.74rem;color:var(--muted);">maxChainSpend ($)<input data-adv-field="maxChainSpend" type="number" min="0" step="0.001" placeholder="off" value="' + escHtml(mcs) + '" style="margin-top:2px;" /></label>'
        + '<label style="font-size:0.74rem;color:var(--muted);">maxCostMultiple<input data-adv-field="maxFallbackCostMultiple" type="number" min="0.1" step="0.1" placeholder="off" value="' + escHtml(mfcm) + '" style="margin-top:2px;" /></label>'
        + '<label style="font-size:0.78rem;color:var(--text);display:flex;align-items:center;gap:6px;padding-bottom:6px;"><input data-adv-field="sessionAffinity" type="checkbox" style="width:auto;" ' + sa + ' />sessionAffinity</label>'
        + '</div></div>';
    }).join('');
  }

  window.v3SaveAdvancedRoutes = async () => {
    const cfg = v3HealthCache?.config;
    if (!cfg || !Array.isArray(cfg.lanes)) { showToast('Save failed: config not loaded yet'); return; }
    const box = document.getElementById('v3-routes-advanced');
    if (!box) return;
    const byId = new Map();
    box.querySelectorAll('[data-adv-lane]').forEach((row) => {
      const id = row.getAttribute('data-adv-lane');
      const patch = {};
      patch.continuityPolicy = row.querySelector('[data-adv-field="continuityPolicy"]')?.value || 'best-effort';
      patch.sessionAffinity = Boolean(row.querySelector('[data-adv-field="sessionAffinity"]')?.checked);
      const maRaw = row.querySelector('[data-adv-field="maxAttempts"]')?.value.trim();
      patch.maxAttempts = maRaw ? Number(maRaw) : undefined;
      const mcsRaw = row.querySelector('[data-adv-field="maxChainSpend"]')?.value.trim();
      patch.maxChainSpend = mcsRaw ? Number(mcsRaw) : undefined;
      const mfcmRaw = row.querySelector('[data-adv-field="maxFallbackCostMultiple"]')?.value.trim();
      patch.maxFallbackCostMultiple = mfcmRaw ? Number(mfcmRaw) : undefined;
      byId.set(id, patch);
    });
    const nextLanes = cfg.lanes.map((l) => {
      const p = byId.get(l.id);
      if (!p) return l;
      const updated = { ...l, continuityPolicy: p.continuityPolicy, sessionAffinity: p.sessionAffinity };
      if (p.maxAttempts !== undefined && Number.isFinite(p.maxAttempts)) updated.maxAttempts = p.maxAttempts;
      else delete updated.maxAttempts;
      if (p.maxChainSpend !== undefined && Number.isFinite(p.maxChainSpend)) updated.maxChainSpend = p.maxChainSpend;
      else delete updated.maxChainSpend;
      if (p.maxFallbackCostMultiple !== undefined && Number.isFinite(p.maxFallbackCostMultiple)) updated.maxFallbackCostMultiple = p.maxFallbackCostMultiple;
      else delete updated.maxFallbackCostMultiple;
      return updated;
    });
    try {
      const saveRes = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cfg, lanes: nextLanes }),
      });
      if (!saveRes.ok) {
        const err = await saveRes.json().catch(() => ({}));
        showToast('Save failed: ' + (err.error || saveRes.status));
        return;
      }
      showToast('Advanced route policies saved');
      await v3RefreshStatus();
      v3RenderRoutes();
    } catch {
      showToast('Save failed (network error)');
    }
  };

  function v3RenderRoutes() {
    const el = document.getElementById('v3-routes-list');
    if (!el || !v3HealthCache) return;
    const lanes = Array.isArray(v3HealthCache.lanes) ? v3HealthCache.lanes : [];
    if (lanes.length === 0) {
      el.innerHTML = '<p class="v3-muted">No routes configured yet. Pick a starter preset below.</p>';
      return;
    }
    el.innerHTML = lanes.map((l) => {
      const models = (v3DraftModels && v3DraftModels[l.id]) ? v3DraftModels[l.id] : (Array.isArray(l.models) ? l.models : []);
      const preview = models.length === 0
        ? 'No targets configured.'
        : models.length === 1
          ? 'Single target (' + escHtml(models[0]) + '). Add a second target to enable failover.'
          : 'If ' + escHtml(models[0]) + ' fails, try ' + models.slice(1).map(escHtml).join(' → ') + '.';
      const safeLane = escHtml(l.id).replace(/'/g, '');
      const spark = v3SparklineSvg(l.recentLatencies);
      const pills = models.map((m, i) => {
        const safeM = escHtml(m).replace(/'/g, '');
        return '<span class="v3-pill" draggable="true"'
          + ' ondragstart="v3DragStart(\\'' + safeLane + '\\',' + i + ',event)"'
          + ' ondragover="v3DragOver(\\'' + safeLane + '\\',' + i + ',event)"'
          + ' ondragleave="v3DragLeave(event)"'
          + ' ondragend="v3DragEnd(event)"'
          + ' ondrop="v3Drop(\\'' + safeLane + '\\',' + i + ',event)"'
          + ' title="Drag to reorder">'
          + '<span>' + (i + 1) + '. ' + escHtml(m) + '</span>'
          + (i > 0 ? '<button type="button" onclick="v3MoveTarget(\\'' + safeLane + '\\',' + i + ',-1)" aria-label="Move ' + escHtml(m) + ' up">▲</button>' : '')
          + (i < models.length - 1 ? '<button type="button" onclick="v3MoveTarget(\\'' + safeLane + '\\',' + i + ',1)" aria-label="Move ' + escHtml(m) + ' down">▼</button>' : '')
          + '<button type="button" class="v3-pill-test" onclick="v3TestTarget(\\'' + safeM + '\\')" aria-label="Test ' + escHtml(m) + '">Test</button>'
          + '</span>';
      }).join(' <span class="v3-muted" style="margin:0;">→</span> ');
      const costPrev = l.costPreview && Number.isFinite(Number(l.costPreview.minUsd)) && Number.isFinite(Number(l.costPreview.maxUsd))
        ? ' · est. $' + Number(l.costPreview.minUsd).toFixed(4) + '–$' + Number(l.costPreview.maxUsd).toFixed(4) + ' for this request'
        : '';
      return '<div style="padding:10px 0;border-bottom:1px solid var(--border);"><div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;"><strong>' + escHtml(l.label || l.id) + '</strong> <span class="v3-muted" style="margin:0;">(' + escHtml(l.id) + ' · ' + escHtml(l.strategy || 'auto') + costPrev + ')</span>' + spark + '</div><div class="v3-pill-row">' + (pills || '<span class="v3-muted">Empty chain</span>') + '</div><div class="v3-muted" style="margin:0;">' + preview + '</div></div>';
    }).join('');
    updateDiffBar();
    v3RenderAdvancedRoutes();
  }

  window.v3TestTarget = async (target) => {
    showToast('Testing ' + target + '…');
    try {
      const r = await fetch('/api/debug/test-target', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target }) });
      const d = await r.json();
      showToast(d.ok ? target + ' OK (' + d.latencyMs + 'ms)' : target + ': ' + (d.errorClass || 'error'));
    } catch { showToast('Test failed for ' + target); }
  };

  let v3PendingClearTimer = null;
  window.v3ClearCooldownsWithUndo = () => {
    if (v3PendingClearTimer) clearTimeout(v3PendingClearTimer);
    showToast('Clearing cooldowns in 10s…', () => {
      if (v3PendingClearTimer) { clearTimeout(v3PendingClearTimer); v3PendingClearTimer = null; }
      showToast('Cooldown clear cancelled');
    });
    v3PendingClearTimer = setTimeout(async () => {
      v3PendingClearTimer = null;
      try {
        const r = await fetch('/api/reset-cooldowns', { method: 'POST' });
        if (r.ok) { showToast('Cooldowns cleared'); await v3RefreshStatus(); v3RenderSystem(); }
        else showToast('Failed to clear cooldowns');
      } catch { showToast('Failed to clear cooldowns'); }
    }, 10000);
  };

  function v3RenderSystem() {
    const d = v3HealthCache || {};
    const cooling = collectCoolingTargets(d);
    const adm = d.admissionStats || { inFlight: { global: 0, stream: 0, nonStream: 0 }, queueDepth: 0, shedCount: 0, shuttingDown: false };
    const hEl = document.getElementById('v3-sys-health');
    const dur = d.durability || null;
    if (hEl) {
      const readyLabel = adm.shuttingDown
        ? 'Not ready'
        : (dur && dur.latched)
          ? 'Ready · durability latched (tool calls will be refused)'
          : cooling.length > 0
            ? 'Degraded (' + cooling.length + ' cooling)'
            : 'Ready';
      hEl.innerHTML = 'Status: <strong>' + readyLabel + '</strong>'
        + ' · Orphaned tool calls: ' + Number(d.orphaned_tool_calls || 0)
        + ' · Routes: ' + ((d.lanes || []).length)
        + (cooling.length > 0 ? '<div class="v3-muted" style="margin-top:6px;">Cooling: ' + cooling.map((c) => escHtml(c.model) + ' (' + fmtDur(c.sec) + ')').join(', ') + '</div>' : '');
    }
    const renderLedgerMeta = (badgeId, metaId, st) => {
      const badge = document.getElementById(badgeId);
      const meta = document.getElementById(metaId);
      const stateText = st?.status || 'intact';
      if (badge) {
        badge.textContent = stateText;
        badge.className = stateText === 'latched' ? 'v3-badge-latched' : (stateText === 'recovering' ? 'v3-badge-ambig' : 'v3-badge-intact');
      }
      if (meta) {
        meta.innerHTML =
          '<dt>Records</dt><dd>' + Number(st?.recordCount || 0) + '</dd>' +
          '<dt>TTL</dt><dd>' + Math.round(Number(st?.ttlMs || 0) / 1000) + 's</dd>' +
          '<dt>Last write</dt><dd>' + escHtml(st?.lastWriteAt || 'never') + '</dd>' +
          '<dt>Last error</dt><dd>' + escHtml(st?.lastError ? ((st.lastErrorCode ? st.lastErrorCode + ': ' : '') + st.lastError) : 'none') + '</dd>';
      }
    };
    renderLedgerMeta('v3-tool-ledger-badge', 'v3-tool-ledger-meta', dur?.toolLedger);
    renderLedgerMeta('v3-idemp-ledger-badge', 'v3-idemp-ledger-meta', dur?.idempotencyLedger);
    const qEl = document.getElementById('v3-sys-queue');
    if (qEl) qEl.textContent = 'In-flight global=' + adm.inFlight.global + ' (stream=' + adm.inFlight.stream + ', non-stream=' + adm.inFlight.nonStream + ') · queueDepth=' + adm.queueDepth + ' · shedCount=' + adm.shedCount;
    const cEl = document.getElementById('v3-sys-config');
    if (cEl) cEl.textContent = 'Version: v' + (d.system?.version || '3.5.0') + ' · Node: ' + (d.system?.nodeVersion || d.system?.node || '');
    v3RenderMetricsPanel(d);
  }

  let v3PrevHeadline = null;
  function v3DeltaText(cur, prev, suffix = '') {
    if (prev === null || prev === undefined || !Number.isFinite(Number(prev))) return 'baseline';
    const diff = Number(cur) - Number(prev);
    if (Math.abs(diff) < 0.0001) return '0' + suffix + ' vs prev';
    return (diff > 0 ? '+' : '') + diff.toFixed(suffix === '%' ? 1 : (Math.abs(diff) < 1 && diff !== 0 ? 4 : 0)) + suffix + ' vs prev';
  }
  function v3RenderMetricsPanel(d) {
    const cardsEl = document.getElementById('v3-metrics-cards');
    const histEl = document.getElementById('v3-metrics-histograms');
    const cacheEl = document.getElementById('v3-metrics-cache');
    const spendEl = document.getElementById('v3-metrics-spend');
    if (!cardsEl) return;
    const st = d.stats || {};
    const ms = d.metricsSummary || {};
    const totalReq = Number(st.totalRequests || 0);
    const okReq = Number(st.successfulRequests || 0);
    const successRate = totalReq > 0 ? (okReq / totalReq) * 100 : 100;
    const rescued = Number(st.failovers || 0);
    const spend = Number(ms.totalSpendUsd || 0);
    const p95 = Number(ms.p95TtftMs || 0);
    const ce = ms.cacheEconomics || {};
    const hitPct = Number(ce.hitRate || 0) * 100;
    const prev = v3PrevHeadline || {};
    const allLat = (d.lanes || []).flatMap((l) => Array.isArray(l.recentLatencies) ? l.recentLatencies : []);
    const spark = v3SparklineSvg(allLat);
    const cards = [
      ['Requests', totalReq, v3DeltaText(totalReq, prev.totalReq), spark],
      ['Success rate', successRate.toFixed(1) + '%', v3DeltaText(successRate, prev.successRate, '%'), ''],
      ['Requests rescued', rescued, v3DeltaText(rescued, prev.rescued), ''],
      ['Cost per success', '$' + Number(ms.costPerSuccessUsd || 0).toFixed(4), v3DeltaText(Number(ms.costPerSuccessUsd || 0), prev.cps) + ' · total $' + spend.toFixed(4), ''],
      ['p95 TTFT', p95 + 'ms', v3DeltaText(p95, prev.p95, 'ms'), spark],
      ['Cache hit rate', hitPct.toFixed(1) + '%', v3DeltaText(hitPct, prev.hitPct, '%'), ''],
      ['Continuity', ms.cprRate !== null && ms.cprRate !== undefined ? (Number(ms.cprRate) * 100).toFixed(1) + '%' : 'n/a', 'CLO median ' + Math.round(Number(ms.cloMedianMs || 0)) + 'ms', v3SparklineSvg((ms.cprSparkline || []).map((v) => Number(v) * 100))],
    ];
    cardsEl.innerHTML = cards.map(([lbl, val, delta, sp]) =>
      '<div class="v3-metric-card"><div class="v3-metric-label">' + escHtml(lbl) + '</div><div class="v3-metric-val">' + escHtml(String(val)) + '</div><div class="v3-metric-delta">' + escHtml(delta) + '</div>' + sp + '</div>'
    ).join('');
    v3PrevHeadline = { totalReq, successRate, rescued, spend, cps: Number(ms.costPerSuccessUsd || 0), p95, hitPct };

    if (histEl) {
      const h = ms.latencyHistogram || { buckets: [], maxCount: 0, count: 0 };
      const maxC = Math.max(1, Number(h.maxCount || 1));
      const rows = (h.buckets || []).map((b) => {
        const pct = Math.round((Number(b.count || 0) / maxC) * 100);
        return '<div class="v3-hist-row"><span style="width:44px;color:var(--muted);">' + escHtml(b.label) + '</span><div class="v3-hist-bar-bg"><div class="v3-hist-bar-fill" style="width:' + pct + '%;"></div></div><span style="width:32px;text-align:right;">' + Number(b.count || 0) + '</span></div>';
      }).join('');
      histEl.innerHTML = '<strong style="font-size:0.84rem;">Latency / TTFT Histogram</strong> <span class="v3-muted">(' + Number(h.count || 0) + ' samples · failover waterfall: ' + okReq + ' ok / ' + rescued + ' rescued)</span>' + (rows || '<p class="v3-muted">No latency samples yet.</p>');
    }
    if (cacheEl) {
      const read = Number(ce.cacheReadTokens || 0);
      const write = Number(ce.cacheWriteTokens || 0);
      const uncached = Number(ce.uncachedInputTokens || 0);
      const output = Number(ce.outputTokens || 0);
      const tot = read + write + uncached + output;
      const segs = [
        [read, '#34d399', 'Cache read'],
        [write, '#60a5fa', 'Cache write'],
        [uncached, '#fbbf24', 'Uncached input'],
        [output, '#f87171', 'Output'],
      ];
      let x = 0;
      const rects = tot > 0 ? segs.filter((s) => s[0] > 0).map(([val, color, lbl]) => {
        const w = (val / tot) * 320;
        const r = '<rect x="' + x.toFixed(1) + '" y="0" width="' + Math.max(1, w).toFixed(1) + '" height="14" fill="' + color + '"><title>' + lbl + ': ' + val + '</title></rect>';
        x += w;
        return r;
      }).join('') : '<rect x="0" y="0" width="320" height="14" rx="4" fill="#1e293b"/>';
      cacheEl.innerHTML = '<strong style="font-size:0.84rem;">Cache Economics</strong> <span class="v3-muted">(' + hitPct.toFixed(1) + '% hit · est. $' + Number(ce.savingsUsd || 0).toFixed(4) + ' saved)</span><div style="margin-top:6px;"><svg width="320" height="14" viewBox="0 0 320 14" role="img" aria-label="Token breakdown">' + rects + '</svg></div>';
    }
    if (spendEl) {
      const spendMap = ms.spendByRoute || {};
      const lines = (d.lanes || []).map((l) => {
        const used = Number(spendMap[l.id] || 0);
        const cap = Number.isFinite(Number(l.maxChainSpend)) && Number(l.maxChainSpend) > 0 ? Number(l.maxChainSpend) : null;
        const pct = cap ? Math.min(100, Math.round((used / cap) * 100)) : 0;
        return '<div style="margin:6px 0;"><div style="display:flex;justify-content:space-between;font-size:0.78rem;"><span>' + escHtml(l.label || l.id) + '</span><span>$' + used.toFixed(2) + (cap ? ' of $' + cap.toFixed(2) + ' cap' : ' (no cap)') + '</span></div>' + (cap ? '<div class="v3-spend-bar-bg"><div class="v3-spend-bar-fill" style="width:' + pct + '%;' + (pct >= 85 ? 'background:#ef4444;' : '') + '"></div></div>' : '') + '</div>';
      }).join('');
      spendEl.innerHTML = '<strong style="font-size:0.84rem;">Cost per Route</strong>' + (lines || '<p class="v3-muted">No routes configured.</p>');
    }
  }

  let v3LastExploreRows = [];
  window.v3LoadExplore = async () => {
    const sel = document.getElementById('v3-explore-groupby');
    const box = document.getElementById('v3-explore-table');
    if (!box) return;
    const groupBy = sel?.value || 'route';
    try {
      const r = await fetch('/api/explore?groupBy=' + encodeURIComponent(groupBy));
      const d = await r.json();
      const rows = Array.isArray(d.rows) ? d.rows : [];
      v3LastExploreRows = rows;
      if (rows.length === 0) { box.innerHTML = '<p class="v3-muted">No events to aggregate yet.</p>'; return; }
      box.innerHTML = '<table class="v3-table"><thead><tr><th>' + escHtml(groupBy) + '</th><th>Requests</th><th>OK</th><th>Rescued</th><th>Errors</th><th>429s</th><th>Avg ms</th><th>Est. USD</th></tr></thead><tbody>' +
        rows.map((row) => '<tr><td><code>' + escHtml(row.key) + '</code></td><td>' + row.requests + '</td><td>' + row.ok + '</td><td>' + row.rescued + '</td><td>' + row.errors + '</td><td>' + (row.rateLimits || 0) + '</td><td>' + row.avgLatencyMs + '</td><td>$' + Number(row.estimatedCostUsd || 0).toFixed(4) + '</td></tr>').join('') +
        '</tbody></table>';
    } catch { box.textContent = 'Failed to load Explore aggregates.'; }
  };

  window.v3ExportExploreCsv = () => {
    const sel = document.getElementById('v3-explore-groupby');
    const groupBy = sel?.value || 'route';
    window.location.href = '/api/explore?groupBy=' + encodeURIComponent(groupBy) + '&format=csv';
  };

  window.v3LoadLedger = async () => {
    const box = document.getElementById('v3-sys-ledger');
    if (!box) return;
    const stEl = document.getElementById('v3-ledger-filter');
    const orphEl = document.getElementById('v3-ledger-orphans');
    const st = stEl?.value || '';
    const orphans = Boolean(orphEl?.checked);
    v3SaveView({ ledgerState: st, orphans: orphans ? 'true' : '' });
    const qs = new URLSearchParams();
    if (orphans) { qs.set('state', 'EMITTED'); qs.set('olderThanMs', '120000'); }
    else if (st) qs.set('state', st);
    try {
      const r = await fetch('/api/tool-calls?' + qs.toString());
      const d = await r.json();
      const rows = Array.isArray(d.entries) ? d.entries : [];
      if (rows.length === 0) { box.innerHTML = '<p class="v3-muted">No matching tool-call ledger entries.</p>'; return; }
      box.innerHTML = '<table class="v3-table"><thead><tr><th>Tool Call</th><th>State</th><th>Lineage Source</th><th>Action</th></tr></thead><tbody>' +
        rows.map((e) => '<tr><td><code>' + escHtml(e.tool_call_id) + '</code></td><td>' + escHtml(e.state) + '</td><td>' + escHtml(e.lineage_source || '-') + '</td><td>' +
          (e.state === 'RESOLVED' ? 'Resolved' : '<button type="button" class="v3-nav-btn" onclick="v3ResolveEntry(\\'' + escHtml(e.lineage).replace(/'/g, '') + '\\', \\'' + escHtml(e.tool_call_id).replace(/'/g, '') + '\\')">Mark resolved</button>') +
          '</td></tr>').join('') +
        '</tbody></table>';
    } catch { box.textContent = 'Failed to load ledger.'; }
  };

  window.v3CompactLedger = async (ledger) => {
    try {
      const r = await fetch('/api/ledger/compact', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ledger: ledger || 'both' }),
      });
      const d = await r.json();
      if (v3HealthCache && d.durability) v3HealthCache.durability = d.durability;
      showToast(r.ok ? 'Compacted ' + ledger + ' ledger' : 'Compact failed (durability latched)');
      await v3RefreshStatus();
      v3RenderSystem();
    } catch { showToast('Compact request failed'); }
  };

  window.v3ResolveEntry = async (lineage, toolCallId) => {
    const note = window.prompt('Resolution evidence note (required):', 'Manually verified outside proxy');
    if (!note) return;
    const r = await fetch('/api/ledger/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lineage, tool_call_id: toolCallId, resolution: 'resolved', note }),
    });
    if (r.ok) { showToast('Marked resolved'); v3LoadLedger(); }
    else showToast('Failed to resolve entry');
  };

  window.v3VerifyAudit = async () => {
    const el = document.getElementById('v3-audit-status');
    if (el) el.textContent = 'Verifying…';
    try {
      const r = await fetch('/api/audit/verify');
      const d = await r.json();
      if (el) el.textContent = d.ok ? 'Valid (' + d.count + ' entries)' : 'Failed: ' + (d.reason || d.error || 'mismatch');
    } catch { if (el) el.textContent = 'Verification error'; }
  };

  window.v3OpenInspector = (rec) => {
    v3LastInspect = rec || {};
    const sentenceEl = document.getElementById('v3-inspect-sentence');
    if (sentenceEl) {
      const aff = String(v3LastInspect.affinity || v3LastInspect['x-switch-affinity'] || '').toLowerCase();
      const affTips = {
        hit: 'Session affinity pinned and reused the same cache-warm target.',
        miss: 'No matching affinity pin was found; routed normally.',
        broken: 'Pinned target was unavailable or cooling; failed over to another target.',
      };
      const affBadge = aff && affTips[aff]
        ? ' <span class="v3-aff-badge v3-aff-' + escHtml(aff) + '" title="' + escHtml(affTips[aff]) + '">affinity: ' + escHtml(aff) + '</span>'
        : '';
      sentenceEl.innerHTML = escHtml(explainRequest(v3LastInspect)) + affBadge;
    }
    document.getElementById('v3-inspect-raw').textContent = JSON.stringify(v3LastInspect, null, 2);
    v3InspectorTab('timeline', document.querySelector('#v3-inspector-drawer [role="tab"]'));
    document.getElementById('v3-drawer-backdrop').classList.add('open');
    document.getElementById('v3-inspector-drawer').classList.add('open');
  };

  window.v3CloseInspector = () => {
    document.getElementById('v3-drawer-backdrop').classList.remove('open');
    document.getElementById('v3-inspector-drawer').classList.remove('open');
  };

  window.v3InspectorTab = (tab, btn) => {
    document.querySelectorAll('#v3-inspector-drawer [role="tab"]').forEach((b) => b.setAttribute('aria-selected', b === btn ? 'true' : 'false'));
    const body = document.getElementById('v3-inspect-body');
    const r = v3LastInspect || {};
    if (tab === 'headers') body.textContent = JSON.stringify(r.headers || {}, null, 2);
    else if (tab === 'bodies') body.textContent = JSON.stringify({ request: r.request || '[redacted]', response: r.response || '' }, null, 2);
    else if (tab === 'trace') body.textContent = r.traceId ? ('Trace ID: ' + r.traceId + ' (/api/debug/trace/' + r.traceId + ')') : 'No trace captured for this request.';
    else body.textContent = explainRequest(r);
  };

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (e.key === '?') {
      const m = document.getElementById('v3-shortcuts-modal');
      if (m) m.style.display = m.style.display === 'block' ? 'none' : 'block';
      return;
    }
    if (e.key === 'g') { v3KeyPrefix = 'g'; return; }
    if (v3KeyPrefix === 'g') {
      v3KeyPrefix = '';
      if (e.key === 'l') v3SwitchTab('live');
      else if (e.key === 'r') v3SwitchTab('routes');
      else if (e.key === 'c') v3SwitchTab('connect');
      else if (e.key === 's') v3SwitchTab('system');
    }
  });

  v3RefreshStatus();
  setInterval(v3RefreshStatus, 10000);
})();
</script>
`;
