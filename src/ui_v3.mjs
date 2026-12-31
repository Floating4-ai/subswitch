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

/**
 * Pure zero-dep, XSS-safe Markdown renderer for Assistant responses.
 * Always escapes HTML first, then renders fenced code blocks, inline code,
 * **bold**, bullet lists, and clickable allowlisted doc citation chips.
 */
export function renderSafeMarkdown(rawText) {
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const formatInline = (line) => {
    let out = esc(line);
    const codeTokens = [];
    out = out.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push('<code class="v3-md-code">' + code + '</code>');
      return '\u0000C' + idx + '\u0000';
    });
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\[([A-Za-z0-9_./-]+\.md(?:#[A-Za-z0-9_./#-]+)?)\]/g, (_, fullId) => {
      const parts = fullId.split('#');
      const docPath = parts[0];
      const sec = parts[1] || '';
      const shortDoc = docPath.split('/').pop();
      const label = sec ? (shortDoc + ' · ' + sec.replace(/-/g, ' ')) : shortDoc;
      return '<button type="button" class="v3-cite-chip" data-doc-path="' + docPath + '" data-doc-anchor="' + sec + '" onclick="v3OpenDocViewer(this.dataset.docPath, this.dataset.docAnchor)">' + label + '</button>';
    });
    out = out.replace(/\u0000C(\d+)\u0000/g, (_, i) => codeTokens[Number(i)] || '');
    return out;
  };
  const src = String(rawText ?? '').replace(/\r\n/g, '\n');
  if (!src.trim()) return '';
  const blocks = src.split(/(```[a-zA-Z0-9_-]*\n[\s\S]*?```)/g);
  const html = [];
  for (const blk of blocks) {
    if (!blk) continue;
    const fenceMatch = blk.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)```$/);
    if (fenceMatch) {
      html.push('<pre class="v3-md-pre"><code>' + esc(fenceMatch[1].replace(/\n$/, '')) + '</code></pre>');
      continue;
    }
    const lines = blk.split('\n');
    let inList = false;
    for (const line of lines) {
      const trimmed = line.trim();
      const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
      if (bulletMatch) {
        if (!inList) { html.push('<ul class="v3-md-ul">'); inList = true; }
        html.push('<li>' + formatInline(bulletMatch[1]) + '</li>');
      } else {
        if (inList) { html.push('</ul>'); inList = false; }
        if (trimmed) html.push('<p class="v3-md-p">' + formatInline(trimmed) + '</p>');
      }
    }
    if (inList) html.push('</ul>');
  }
  return html.join('');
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
.v3-wrap { max-width: 1160px; margin: 0 auto; width: 100%; min-width: 0; }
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
#v3-assistant-top-pill { display: inline-flex; align-items: center; gap: 6px; line-height: 1.25; }
#v3-assistant-top-pill[hidden] { display: none !important; }
.v3-md-p { margin: 0 0 6px 0; }
.v3-md-p:last-child { margin-bottom: 0; }
.v3-md-ul { margin: 4px 0 6px 18px; padding: 0; }
.v3-md-ul li { margin: 2px 0; }
.v3-md-code { background: rgba(255,255,255,0.08); border: 1px solid var(--border); border-radius: 4px; padding: 0 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.79em; }
.v3-md-pre { margin: 6px 0; padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border); background: #0d1016; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.77rem; white-space: pre-wrap; }
.v3-cite-chip { display: inline-flex; align-items: center; border-radius: 999px; border: 1px solid rgba(52,211,153,0.4); background: rgba(52,211,153,0.1); color: var(--green); font-size: 0.72rem; padding: 1px 7px; margin: 0 2px; cursor: pointer; font-family: inherit; }
.v3-cite-chip:hover { background: rgba(52,211,153,0.2); }
.v3-thread-turn { border: 1px solid var(--border); border-radius: 9px; padding: 9px 11px; margin-bottom: 8px; background: rgba(0,0,0,0.18); }
.v3-thread-q { font-size: 0.8rem; font-weight: 600; color: var(--text); margin-bottom: 4px; display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; }
.v3-prov-tag { font-size: 0.68rem; font-weight: 600; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
.v3-prov-live { border-color: rgba(251,191,36,0.45); color: var(--amber); background: rgba(251,191,36,0.1); }
.v3-prov-docs { border-color: rgba(52,211,153,0.4); color: var(--green); background: rgba(52,211,153,0.1); }
.v3-prov-hybrid { border-color: rgba(96,165,250,0.45); color: #93c5fd; background: rgba(96,165,250,0.12); }
.v3-err-row { border: 1px solid var(--border); border-radius: 6px; padding: 4px 8px; margin-top: 4px; background: rgba(0,0,0,0.2); font-size: 0.78rem; }
.v3-err-row summary { cursor: pointer; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.76rem; }
.v3-err-detail { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--border); color: var(--muted); font-size: 0.74rem; white-space: pre-wrap; word-break: break-word; }
.v3-doc-card { border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; margin-bottom: 6px; background: rgba(0,0,0,0.2); }
.v3-live-strip { border: 1px solid rgba(251,191,36,0.35); background: rgba(251,191,36,0.06); border-radius: 7px; padding: 6px 9px; margin-bottom: 6px; font-size: 0.77rem; color: var(--amber); }
@media (max-width: 780px) {
  .container { grid-template-columns: minmax(0, 1fr); }
  .v3-nav, .v3-nav-row { flex-wrap: wrap; }
  .v3-nav { flex: 0 1 auto; }
  .v3-health-slot { flex-basis: 100%; }
  .v3-panel { overflow-x: auto; overflow-wrap: anywhere; }
  .v3-status-hint { display: none; }
}
`;

export const V3_TOP_BAR = `
<div id="v3-status-bar" class="v3-status-bar" role="status" aria-live="polite" data-state="healthy" onclick="v3ToggleStatusDetail()">
  <div class="v3-status-inner">
    <span id="v3-status-text">● Loading route health…</span>
    <span id="v3-assistant-top-pill" class="v3-badge-ambig" hidden onclick="event.stopPropagation();">
      <button type="button" style="background:none;border:0;color:inherit;font:inherit;padding:0;cursor:pointer;" onclick="event.stopPropagation();v3GoToAssistant();">Assistant: not configured</button>
      <button type="button" aria-label="Dismiss Assistant notice" title="Dismiss" style="background:none;border:0;color:inherit;font:inherit;padding:0 2px;cursor:pointer;opacity:0.8;" onclick="event.stopPropagation();v3DismissAssistantPill();">&times;</button>
    </span>
    <span class="v3-muted v3-status-hint" style="margin:0;">Press <span class="v3-kbd">?</span> for shortcuts</span>
  </div>
</div>
<div id="v3-status-detail" class="v3-status-detail" style="display:none;"><div id="v3-status-detail-inner" class="v3-status-detail-inner"></div></div>
<div id="v3-durability-banner" class="v3-durability-banner" role="alert" aria-live="assertive" style="display:none;"><div id="v3-durability-banner-inner" class="v3-durability-banner-inner"></div></div>
`;

export const V3_MARKUP = `
<div class="v3-wrap">
  <div id="v3-first-use-banner" class="v3-panel" hidden style="border-color:rgba(251,191,36,0.45);background:rgba(251,191,36,0.08);margin-bottom:12px;">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
      <p style="margin:0;font-size:0.88rem;line-height:1.45;">Welcome to <strong>SUB/SWITCH</strong> — start with the Assistant to explore docs and auto-configure a lane, or jump to System to add your first provider (Ollama works locally with no API key).</p>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <button type="button" class="v3-nav-btn" onclick="v3GoToAssistant()">Open System → Assistant</button>
        <button type="button" class="v3-nav-btn" onclick="openConfigModal()">Add provider</button>
        <button type="button" class="v3-nav-btn" aria-label="Dismiss welcome notice" onclick="v3DismissFirstUseBanner()">&times;</button>
      </div>
    </div>
  </div>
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
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <button type="button" id="v3-sys-clear-cd-btn" class="v3-nav-btn" onclick="v3ClearCooldownsWithUndo()">Clear cooldowns</button>
        <a id="v3-report-bug-link" class="v3-nav-btn" href="https://github.com/Floating4-ai/subswitch/issues/new?template=bug_report.yml" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">Report a bug &#8599;</a>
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
    <div id="v3-sys-assistant-panel" class="v3-panel" hidden>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
        <h3 style="margin:0;">Assistant</h3>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" id="v3-assistant-undo-btn" class="v3-nav-btn" onclick="v3PreviewUndoAssistant()" disabled>Undo last change</button>
          <button type="button" class="v3-nav-btn" onclick="v3PreviewRemoveAssistant()" style="color:#fca5a5;">Remove Assistant lane</button>
        </div>
      </div>
      <p class="v3-muted">Documentation-grounded Q&amp;A and validated config patch suggestions using your <code>assistant</code> route.</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
        <input id="v3-assistant-input" type="text" placeholder="Ask about config, routing, policy DSL, or describe a change…" onkeydown="if(event.key==='Enter'){event.preventDefault();v3AssistantAsk();}" style="flex:1;min-width:240px;padding:7px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);" />
        <button type="button" id="v3-assistant-ask-btn" class="v3-nav-btn" onclick="v3AssistantAsk()">Ask</button>
        <button type="button" id="v3-assistant-suggest-btn" class="v3-nav-btn" onclick="v3AssistantSuggest()">Suggest Config</button>
        <button type="button" id="v3-assistant-apply-btn" class="v3-nav-btn" onclick="v3AssistantApply()" title="Switched off by default (beta)" disabled hidden>Apply</button>
      </div>
      <div id="v3-assistant-status" class="v3-muted" style="font-size:0.84rem;margin-bottom:6px;"></div>
      <div id="v3-assistant-output" style="white-space:pre-wrap;font-size:0.88rem;line-height:1.45;"></div>
      <div id="v3-assistant-citations" style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;"></div>
      <pre id="v3-assistant-diff" hidden style="margin-top:8px;padding:10px;border-radius:8px;background:rgba(0,0,0,0.22);overflow:auto;font-size:0.8rem;"></pre>
      <div id="v3-assistant-manage-box" hidden style="margin-top:8px;padding:10px;border-radius:8px;border:1px solid var(--border);background:rgba(0,0,0,0.2);">
        <div id="v3-assistant-manage-status" style="font-size:0.82rem;margin-bottom:6px;color:var(--text);"></div>
        <pre id="v3-assistant-manage-diff" style="margin:0 0 8px 0;padding:8px;border-radius:6px;background:rgba(0,0,0,0.28);overflow:auto;font-size:0.76rem;color:var(--text);"></pre>
        <div style="display:flex;gap:8px;">
          <button type="button" id="v3-assistant-manage-confirm-btn" class="v3-nav-btn primary" onclick="v3ConfirmManageAssistant()">Confirm &amp; Save</button>
          <button type="button" class="v3-nav-btn" onclick="v3CancelManageAssistant()">Cancel</button>
        </div>
      </div>
      <div id="v3-assistant-help-row" class="v3-muted" style="margin-top:8px;font-size:0.8rem;">Need help? <a href="https://discord.gg/WhPy2grm7" target="_blank" rel="noopener noreferrer" style="color:#fbbf24;">Join SUB/SWITCH on Discord</a></div>
    </div>
    <details id="v3-sys-assistant-setup" class="v3-panel" style="border-color:rgba(251,191,36,0.55);border-left:4px solid #f59e0b;background:rgba(251,191,36,0.06);color:var(--text);">
      <summary style="cursor:pointer;font-size:0.92rem;list-style:revert;display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><span>&#9656; <strong>Assistant:</strong> disabled (opt-in)</span><span class="v3-badge-ambig" style="font-size:0.72rem;padding:1px 7px;">Setup available</span></summary>
      <p class="v3-muted" style="margin:8px 0 6px 0;font-size:0.86rem;">Add a lane with <code>id: "assistant"</code> in <code>config.json</code> to enable grounded Q&amp;A and config suggestions.</p>
      <div style="display:grid;gap:4px;font-size:0.8rem;margin:8px 0;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:rgba(0,0,0,0.16);">
        <div><strong style="color:var(--text);">Provider:</strong> Where models live (e.g., Ollama locally, Gemini, Groq, Anthropic).</div>
        <div><strong style="color:var(--text);">Lane:</strong> A named group of models + spend cap for a job (like <code>assistant</code>).</div>
        <div><strong style="color:var(--text);">Bus / Channel / Chain:</strong> How requests travel and fall back when a model is busy or cooling.</div>
      </div>
      <div id="v3-assistant-verify" style="margin:8px 0;padding:8px 10px;border-radius:8px;border:1px solid var(--border);font-size:0.8rem;">
        <div style="font-weight:600;color:var(--text);margin-bottom:4px;">Verify Setup (local-only)</div>
        <div id="v3-verify-index">○ <code>docs/index.json</code> present</div>
        <div id="v3-verify-config">○ <code>validateConfig()</code> passing</div>
        <div id="v3-verify-model">○ &ge;1 configured model</div>
      </div>
      <div id="v3-assistant-get-started" hidden style="margin:8px 0;padding:10px;border-radius:8px;border:1px solid rgba(251,191,36,0.35);background:rgba(251,191,36,0.06);font-size:0.82rem;color:var(--text);">
        <div style="font-weight:600;margin-bottom:4px;">Get Started (No providers configured yet)</div>
        <ol style="margin:4px 0 6px 18px;padding:0;line-height:1.45;">
          <li><strong>Local-first (Ollama):</strong> Install and run Ollama locally, then pull a small instruct model (e.g. <code>ollama pull qwen2.5:3b</code>).</li>
          <li>Click <strong>Auto-configure</strong> below to preview and save a lane via <code>POST /api/config</code>.</li>
        </ol>
        <p class="v3-muted" style="margin:4px 0;"><strong>Hosted path:</strong> Any configured cloud provider and key in <code>config.json</code> can also be selected.</p>
        <p class="v3-muted" style="margin:4px 0;">Need help setting up a provider? <a href="https://discord.gg/WhPy2grm7" target="_blank" rel="noopener noreferrer" style="color:#fbbf24;">Join SUB/SWITCH on Discord</a></p>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin:8px 0 4px 0;gap:8px;flex-wrap:wrap;">
        <span class="v3-muted" style="font-size:0.8rem;">Example lane snippet</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="v3-nav-btn" onclick="v3CopyText(document.getElementById('v3-assistant-snippet').textContent, 'Assistant JSON snippet copied')">Copy JSON snippet</button>
          <button type="button" class="v3-nav-btn primary" onclick="v3PreviewAutoConfigure('auto')">Auto-configure</button>
        </div>
      </div>
      <pre id="v3-assistant-snippet" style="margin:0;padding:10px;border-radius:8px;background:rgba(0,0,0,0.22);overflow:auto;font-size:0.78rem;color:var(--text);">{
  "id": "assistant",
  "label": "Docs Assistant",
  "models": ["&lt;provider&gt;:&lt;model&gt;"],
  "maxChainSpend": 0.05,
  "admission": { "maxInFlight": 2 }
}</pre>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:8px;">
        <span class="v3-muted" style="font-size:0.78rem;">Starter presets (via <code>POST /api/config</code>):</span>
        <button type="button" class="v3-nav-btn" onclick="v3PreviewAutoConfigure('ollama')">Local-only (Ollama)</button>
        <button type="button" class="v3-nav-btn" onclick="v3PreviewAutoConfigure('cloud')">Single cheap cloud lane</button>
        <button type="button" class="v3-nav-btn" onclick="v3PreviewAutoConfigure('docs_only')">Docs search only</button>
      </div>
      <div id="v3-autoconfigure-box" hidden style="margin-top:8px;padding:10px;border-radius:8px;border:1px solid var(--border);background:rgba(0,0,0,0.2);">
        <div id="v3-autoconfigure-status" style="font-size:0.82rem;margin-bottom:6px;color:var(--text);"></div>
        <pre id="v3-autoconfigure-diff" style="margin:0 0 8px 0;padding:8px;border-radius:6px;background:rgba(0,0,0,0.28);overflow:auto;font-size:0.76rem;color:var(--text);"></pre>
        <div style="display:flex;gap:8px;">
          <button type="button" id="v3-autoconfigure-confirm-btn" class="v3-nav-btn primary" onclick="v3ConfirmAutoConfigure()">Confirm &amp; Save</button>
          <button type="button" class="v3-nav-btn" onclick="v3CancelAutoConfigure()">Cancel</button>
        </div>
      </div>
      <p id="v3-assistant-index-note" class="v3-muted" hidden style="margin:8px 0 0 0;font-size:0.82rem;">Offline search (<code>GET /api/assistant/search</code>) is available; generation stays <code>404 assistant_not_configured</code> until the lane is saved.</p>
    </details>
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

<div id="v3-assistant-popout-backdrop" class="v3-drawer-backdrop" onclick="v3CloseAssistantPopout()"></div>
<aside id="v3-assistant-popout" class="v3-drawer" aria-label="Assistant Popout">
  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
    <strong>SUB/SWITCH Assistant</strong>
    <div style="display:flex;gap:6px;">
      <button type="button" class="v3-nav-btn" onclick="v3ClearPopoutChat()">Clear chat</button>
      <button type="button" class="v3-nav-btn" onclick="v3CloseAssistantPopout();v3GoToAssistant();">Open in System</button>
      <button type="button" class="v3-nav-btn" onclick="v3CloseAssistantPopout()">Close</button>
    </div>
  </div>
  <p class="v3-muted" style="font-size:0.82rem;margin:0 0 8px 0;">Ask about live errors/cooldowns (0 tokens) or grounded docs (n8n, Ollama, Cline, Home Assistant, etc.).</p>
  <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
    <input id="v3-popout-input" type="text" placeholder="Last 10 errors, active cooldowns, or configure n8n…" onkeydown="if(event.key==='Enter'){event.preventDefault();v3PopoutAsk();}" style="flex:1;min-width:180px;padding:7px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);" />
    <button type="button" id="v3-popout-ask-btn" class="v3-nav-btn primary" onclick="v3PopoutAsk()">Ask</button>
    <button type="button" class="v3-nav-btn" onclick="v3PopoutSearch()">Search docs</button>
  </div>
  <div id="v3-popout-status" class="v3-muted" style="font-size:0.82rem;margin-bottom:6px;"></div>
  <div id="v3-popout-output" style="font-size:0.85rem;line-height:1.45;overflow:auto;flex:0 1 auto;max-height:62vh;"></div>
  <div id="v3-popout-citations" style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;"></div>
  <div id="v3-popout-followups" style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;"></div>
  <div class="v3-muted" style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);font-size:0.78rem;">Need help? <a href="https://discord.gg/WhPy2grm7" target="_blank" rel="noopener noreferrer" style="color:#fbbf24;">Join SUB/SWITCH on Discord</a></div>
</aside>

<div id="v3-doc-viewer-backdrop" class="v3-drawer-backdrop" onclick="v3CloseDocViewer()"></div>
<aside id="v3-doc-viewer" class="v3-drawer" aria-label="Documentation Viewer">
  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
    <strong id="v3-doc-viewer-title" style="font-size:0.88rem;word-break:break-word;">Documentation</strong>
    <button type="button" class="v3-nav-btn" onclick="v3CloseDocViewer()">Close</button>
  </div>
  <div id="v3-doc-viewer-body" style="font-size:0.84rem;line-height:1.5;overflow:auto;flex:1;"></div>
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
  const renderSafeMarkdown = ${renderSafeMarkdown.toString()};
  window.v3ExplainRequest = explainRequest;
  window.v3ToCsv = toCsv;
  window.v3RenderSafeMd = renderSafeMarkdown;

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
      const aTopPill = document.getElementById('v3-assistant-top-pill');
      if (aTopPill) {
        const hasAsst = lanes.some((l) => String(l?.id || '').toLowerCase() === 'assistant');
        const pillDismissed = (() => { try { return localStorage.getItem('subswitch_dismiss_assistant_pill') === '1'; } catch { return false; } })();
        aTopPill.hidden = hasAsst || pillDismissed;
      }
      const firstUseBanner = document.getElementById('v3-first-use-banner');
      if (firstUseBanner) {
        const provCount = Number(d.assistant?.configuredProviders ?? (Array.isArray(d.providers) ? d.providers.length : 0));
        const modCount = Number(d.assistant?.configuredModels ?? lanes.reduce((acc, l) => acc + ((l.models || []).length), 0));
        const fuDismissed = (() => { try { return localStorage.getItem('subswitch_dismiss_first_use') === '1'; } catch { return false; } })();
        firstUseBanner.hidden = !(provCount === 0 && modCount === 0) || fuDismissed;
      }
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
          const askPrompt = 'Why are ' + cooling.length + ' target(s) cooling down and how should I tune cooldowns?';
          const askHint = cooling.length > 0
            ? ' <button type="button" class="v3-nav-btn" style="margin-left:8px;padding:2px 8px;font-size:0.75rem;" data-ask-prompt="' + escHtml(askPrompt) + '" onclick="event.stopPropagation();v3OpenAssistantPopout(this.dataset.askPrompt);">Ask Assistant</button>'
            : '';
          detIn.innerHTML = (routeImpacts.length > 0 ? '<div><strong>Route impact:</strong> ' + routeImpacts.join(' &nbsp;·&nbsp; ') + askHint + '</div>' : '')
            + '<div style="margin-top:' + (routeImpacts.length > 0 ? '4px' : '0') + ';color:var(--text);">' + sysLine + (routeImpacts.length === 0 ? askHint : '') + '</div>';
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
      const divWarnings = (v3HealthCache.diversity && v3HealthCache.diversity[l.id] && Array.isArray(v3HealthCache.diversity[l.id].warnings))
        ? v3HealthCache.diversity[l.id].warnings
        : [];
      const divHtml = divWarnings.length > 0
        ? '<div class="v3-pill-row" style="margin-top:4px;">' + divWarnings.map((w) => '<span class="v3-pill" style="background:rgba(245,158,11,0.12);border-color:rgba(245,158,11,0.45);color:#f59e0b;font-size:11px;">⚠ ' + escHtml(w) + '</span>').join(' ') + '</div>'
        : '';
      return '<div style="padding:10px 0;border-bottom:1px solid var(--border);"><div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;"><strong>' + escHtml(l.label || l.id) + '</strong> <span class="v3-muted" style="margin:0;">(' + escHtml(l.id) + ' · ' + escHtml(l.strategy || 'auto') + costPrev + ')</span>' + spark + '</div><div class="v3-pill-row">' + (pills || '<span class="v3-muted">Empty chain</span>') + '</div><div class="v3-muted" style="margin:0;">' + preview + '</div>' + divHtml + '</div>';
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
    if (cEl) cEl.textContent = 'Version: v' + (d.system?.version || '4.0.2') + ' · Node: ' + (d.system?.nodeVersion || d.system?.node || '');
        const bugLink = document.getElementById('v3-report-bug-link');
    if (bugLink) {
      const qs = new URLSearchParams({ template: 'bug_report.yml' });
      const ver = 'subswitch v' + (d.system?.version || 'unknown') + ', Node ' + (d.system?.nodeVersion || d.system?.node || '');
      qs.set('version', ver);
      const lastCode = (d.recentEvents || []).find((e) => e && e.errorCode)?.errorCode;
      if (lastCode) qs.set('logs', 'errorCode: ' + String(lastCode));
      bugLink.href = 'https://github.com/Floating4-ai/subswitch/issues/new?' + qs.toString();
    }
    const lanesArr = Array.isArray(d.lanes) ? d.lanes : [];
    const asstLane = lanesArr.find((l) => String(l?.id || '').toLowerCase() === 'assistant') || null;
    const hasAssistant = Boolean(asstLane);
    const provCount = Number(d.assistant?.configuredProviders ?? (Array.isArray(d.providers) ? d.providers.length : 0));
    const modCount = Number(d.assistant?.configuredModels ?? lanesArr.reduce((acc, l) => acc + ((l.models || []).length), 0));
    const pillDismissed = (() => { try { return localStorage.getItem('subswitch_dismiss_assistant_pill') === '1'; } catch { return false; } })();
    const aTopPill = document.getElementById('v3-assistant-top-pill');
    if (aTopPill) aTopPill.hidden = hasAssistant || pillDismissed;
    const aPanel = document.getElementById('v3-sys-assistant-panel');
    if (aPanel) aPanel.hidden = !hasAssistant;
    const aSetup = document.getElementById('v3-sys-assistant-setup');
    if (aSetup) {
      aSetup.hidden = hasAssistant;
      if (hasAssistant) aSetup.open = false;
    }
    const aGetStarted = document.getElementById('v3-assistant-get-started');
    if (aGetStarted) aGetStarted.hidden = provCount > 0;
    const askBtn = document.getElementById('v3-assistant-ask-btn');
    const sugBtn = document.getElementById('v3-assistant-suggest-btn');
    const liveDisabled = !hasAssistant || provCount === 0 || (asstLane && asstLane.enabled === false);
    if (askBtn) askBtn.disabled = liveDisabled;
    if (sugBtn) sugBtn.disabled = liveDisabled;
    const vIdx = document.getElementById('v3-verify-index');
    if (vIdx) vIdx.innerHTML = (d.assistant?.docsIndexAvailable ? '&#10003;' : '&#9675;') + ' <code>docs/index.json</code> present';
    const vCfg = document.getElementById('v3-verify-config');
    if (vCfg) vCfg.innerHTML = (d.assistant?.validationOk ? '&#10003;' : '&#9675;') + ' <code>validateConfig()</code> passing';
    const vMod = document.getElementById('v3-verify-model');
    if (vMod) vMod.innerHTML = (modCount >= 1 ? '&#10003;' : '&#9675;') + ' &ge;1 configured model (' + modCount + ')';
    const aSnippet = document.getElementById('v3-assistant-snippet');
    if (aSnippet) {
      let firstModel = String(d.assistant?.firstActiveModel || '').trim();
      if (!firstModel) {
        for (const lane of lanesArr) {
          if (Array.isArray(lane?.models)) {
            const found = lane.models.find((m) => typeof m === 'string' && m.trim().length > 0);
            if (found) { firstModel = found.trim(); break; }
          }
        }
      }
      if (!firstModel) firstModel = '<provider>:<model>';
      aSnippet.textContent = JSON.stringify({
        id: 'assistant',
        bus: 'AI Assistant',
        label: 'Docs Assistant',
        models: [firstModel],
        maxChainSpend: 0.05,
        admission: { maxInFlight: 2 },
      }, null, 2);
    }
    const undoBtn = document.getElementById('v3-assistant-undo-btn');
    if (undoBtn) undoBtn.disabled = !v3AssistantPrevConfigSnapshot;
    const aIndexNote = document.getElementById('v3-assistant-index-note');
    if (aIndexNote) aIndexNote.hidden = !(d.assistant && d.assistant.docsIndexAvailable);
    v3RenderMetricsPanel(d);
  }

  window.v3DismissAssistantPill = function v3DismissAssistantPill() {
    try { localStorage.setItem('subswitch_dismiss_assistant_pill', '1'); } catch {}
    const el = document.getElementById('v3-assistant-top-pill');
    if (el) el.hidden = true;
  };

  window.v3DismissFirstUseBanner = function v3DismissFirstUseBanner() {
    try { localStorage.setItem('subswitch_dismiss_first_use', '1'); } catch {}
    const el = document.getElementById('v3-first-use-banner');
    if (el) el.hidden = true;
  };

  window.v3GoToAssistant = function v3GoToAssistant() {
    v3SwitchTab('system');
    const d = v3HealthCache || {};
    const hasAssistant = Array.isArray(d.lanes) && d.lanes.some((l) => String(l?.id || '').toLowerCase() === 'assistant');
    const target = document.getElementById(hasAssistant ? 'v3-sys-assistant-panel' : 'v3-sys-assistant-setup');
    if (target) {
      if (!hasAssistant && target.tagName === 'DETAILS') target.open = true;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  let v3PendingAutoConfig = null;
  window.v3CancelAutoConfigure = function v3CancelAutoConfigure() {
    v3PendingAutoConfig = null;
    const box = document.getElementById('v3-autoconfigure-box');
    if (box) box.hidden = true;
  };

  window.v3PreviewAutoConfigure = async function v3PreviewAutoConfigure(mode) {
    const box = document.getElementById('v3-autoconfigure-box');
    const stEl = document.getElementById('v3-autoconfigure-status');
    const diffEl = document.getElementById('v3-autoconfigure-diff');
    const confirmBtn = document.getElementById('v3-autoconfigure-confirm-btn');
    if (!box || !stEl || !diffEl) return;
    box.hidden = false;
    stEl.textContent = 'Building candidate config preview…';
    diffEl.textContent = '';
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      const curRes = await fetch('/api/config');
      const rawCur = await curRes.json();
      const cur = (rawCur && typeof rawCur === 'object' && rawCur.config && typeof rawCur.config === 'object') ? rawCur.config : (rawCur || {});
      const next = JSON.parse(JSON.stringify(cur));
      if (!Array.isArray(next.lanes)) next.lanes = [];
      const existing = next.lanes.find((l) => String(l?.id || '').toLowerCase() === 'assistant');
      if (existing) {
        stEl.textContent = 'Already configured: an "assistant" lane already exists. Edit it in Routes or Full Config rather than overwriting.';
        diffEl.textContent = JSON.stringify(existing, null, 2);
        v3PendingAutoConfig = null;
        return;
      }
      const d = v3HealthCache || {};
      let firstModel = String(d.assistant?.firstActiveModel || '').trim();
      if (!firstModel) {
        for (const lane of next.lanes) {
          if (Array.isArray(lane?.models)) {
            const found = lane.models.find((m) => typeof m === 'string' && m.trim().length > 0);
            if (found) { firstModel = found.trim(); break; }
          }
        }
      }
      const hasProviders = Array.isArray(next.providers) && next.providers.length > 0;
      let laneDraft;
      if (mode === 'ollama') {
        if (!Array.isArray(next.providers)) next.providers = [];
        if (!next.providers.some((p) => String(p?.id || '').toLowerCase() === 'ollama')) {
          const ollamaBase = String(next.localFallback?.baseUrl || '').trim();
          next.providers.push({ id: 'ollama', baseUrl: ollamaBase, apiKeyEnv: '', models: ['qwen2.5:3b'] });
        }
        laneDraft = { id: 'assistant', bus: 'AI Assistant', label: 'Docs Assistant (Ollama)', models: ['ollama:qwen2.5:3b'], maxChainSpend: 0, admission: { maxInFlight: 1 } };
      } else if (mode === 'docs_only') {
        laneDraft = { id: 'assistant', bus: 'AI Assistant', label: 'Docs Assistant (Search Only)', enabled: false, models: [], maxChainSpend: 0, admission: { maxInFlight: 1 } };
      } else if (mode === 'cloud' && firstModel) {
        laneDraft = { id: 'assistant', bus: 'AI Assistant', label: 'Docs Assistant', models: [firstModel], maxChainSpend: 0.05, admission: { maxInFlight: 2 } };
      } else if (hasProviders && firstModel) {
        laneDraft = { id: 'assistant', bus: 'AI Assistant', label: 'Docs Assistant', models: [firstModel], maxChainSpend: 0.05, admission: { maxInFlight: 2 } };
      } else {
        laneDraft = { id: 'assistant', bus: 'AI Assistant', label: 'Docs Assistant (Draft)', enabled: false, models: ['<provider>:<model>'], maxChainSpend: 0.05, admission: { maxInFlight: 1 } };
      }
      next.lanes.push(laneDraft);
      const valRes = await fetch('/api/config/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: next }),
      });
      const valData = await valRes.json().catch(() => ({}));
      if (!valRes.ok || !valData.ok) {
        const errs = (valData.validation?.errors || []).join('; ') || valData.error || ('HTTP ' + valRes.status);
        stEl.textContent = 'Validation failed (Confirm & Save disabled): ' + errs;
        diffEl.textContent = valData.diff || JSON.stringify(laneDraft, null, 2);
        v3PendingAutoConfig = null;
        return;
      }
      const warns = (valData.validation?.warnings || []).length;
      v3PendingAutoConfig = next;
      stEl.textContent = 'validateConfig() passed' + (warns ? ' (' + warns + ' warning(s))' : '') + ' — review the diff below and click Confirm & Save to submit to POST /api/config.';
      diffEl.textContent = valData.diff || JSON.stringify(laneDraft, null, 2);
      if (confirmBtn) confirmBtn.disabled = false;
    } catch {
      stEl.textContent = 'Failed to load current config.';
      v3PendingAutoConfig = null;
    }
  };

  let v3AssistantPrevConfigSnapshot = null;
  let v3PendingManageConfig = null;

  function v3SanitizeSnapshot(cfg) {
    const clone = JSON.parse(JSON.stringify(cfg || {}));
    delete clone.baseRevision; // An undo brings back old settings on purpose.
    if (clone.alerts && typeof clone.alerts === 'object') {
      delete clone.alerts.maskedSmtpPass;
      delete clone.alerts.smtpPass;
      delete clone.alerts.hasSmtpPass;
    }
    return clone;
  }

  window.v3ConfirmAutoConfigure = async function v3ConfirmAutoConfigure() {
    if (!v3PendingAutoConfig) return;
    const stEl = document.getElementById('v3-autoconfigure-status');
    const confirmBtn = document.getElementById('v3-autoconfigure-confirm-btn');
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      const preRes = await fetch('/api/config');
      const preRaw = await preRes.json().catch(() => ({}));
      const preCfg = (preRaw && typeof preRaw === 'object' && preRaw.config && typeof preRaw.config === 'object') ? preRaw.config : preRaw;
      const r = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(v3PendingAutoConfig),
      });
      const out = await r.json().catch(() => ({}));
      if (r.ok) {
        if (preCfg && typeof preCfg === 'object') v3AssistantPrevConfigSnapshot = v3SanitizeSnapshot(preCfg);
        v3PendingAutoConfig = null;
        try { localStorage.removeItem('subswitch_dismiss_assistant_pill'); } catch {}
        showToast('Assistant lane saved via /api/config');
        await v3RefreshStatus();
        v3RenderSystem();
        const box = document.getElementById('v3-autoconfigure-box');
        if (box) box.hidden = true;
      } else {
        if (stEl) stEl.textContent = 'Validation rejected save: ' + (out.error || (Array.isArray(out.errors) ? out.errors.join('; ') : r.status));
        if (confirmBtn) confirmBtn.disabled = false;
      }
    } catch {
      if (stEl) stEl.textContent = 'Save request failed.';
      if (confirmBtn) confirmBtn.disabled = false;
    }
  };

  window.v3CancelManageAssistant = function v3CancelManageAssistant() {
    v3PendingManageConfig = null;
    const box = document.getElementById('v3-assistant-manage-box');
    if (box) box.hidden = true;
  };

  window.v3PreviewUndoAssistant = async function v3PreviewUndoAssistant() {
    if (!v3AssistantPrevConfigSnapshot) return;
    const box = document.getElementById('v3-assistant-manage-box');
    const stEl = document.getElementById('v3-assistant-manage-status');
    const diffEl = document.getElementById('v3-assistant-manage-diff');
    const confirmBtn = document.getElementById('v3-assistant-manage-confirm-btn');
    if (!box || !stEl || !diffEl) return;
    box.hidden = false;
    stEl.textContent = 'Validating undo snapshot…';
    diffEl.textContent = '';
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      const valRes = await fetch('/api/config/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: v3AssistantPrevConfigSnapshot }),
      });
      const valData = await valRes.json().catch(() => ({}));
      if (!valRes.ok || !valData.ok) {
        const errs = (valData.validation?.errors || []).join('; ') || valData.error || ('HTTP ' + valRes.status);
        stEl.textContent = 'Undo validation failed: ' + errs;
        v3PendingManageConfig = null;
        return;
      }
      // null removes a setting that did not exist before the change.
      v3PendingManageConfig = { policy: null, features: null, statusMonitor: null, catalogProvenance: null, ...v3AssistantPrevConfigSnapshot };
      stEl.textContent = 'Undo snapshot passed validateConfig() — confirm to restore via POST /api/config.';
      diffEl.textContent = valData.diff || JSON.stringify(v3AssistantPrevConfigSnapshot, null, 2);
      if (confirmBtn) confirmBtn.disabled = false;
    } catch {
      stEl.textContent = 'Undo validation request failed.';
      v3PendingManageConfig = null;
    }
  };

  window.v3PreviewRemoveAssistant = async function v3PreviewRemoveAssistant() {
    const box = document.getElementById('v3-assistant-manage-box');
    const stEl = document.getElementById('v3-assistant-manage-status');
    const diffEl = document.getElementById('v3-assistant-manage-diff');
    const confirmBtn = document.getElementById('v3-assistant-manage-confirm-btn');
    if (!box || !stEl || !diffEl) return;
    box.hidden = false;
    stEl.textContent = 'Building removal preview…';
    diffEl.textContent = '';
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      const curRes = await fetch('/api/config');
      const rawCur = await curRes.json();
      const cur = (rawCur && typeof rawCur === 'object' && rawCur.config && typeof rawCur.config === 'object') ? rawCur.config : (rawCur || {});
      const next = JSON.parse(JSON.stringify(cur));
      next.lanes = (Array.isArray(next.lanes) ? next.lanes : []).filter((l) => String(l?.id || '').toLowerCase() !== 'assistant');
      const valRes = await fetch('/api/config/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: next }),
      });
      const valData = await valRes.json().catch(() => ({}));
      if (!valRes.ok || !valData.ok) {
        const errs = (valData.validation?.errors || []).join('; ') || valData.error || ('HTTP ' + valRes.status);
        stEl.textContent = 'Removal validation failed: ' + errs;
        v3PendingManageConfig = null;
        return;
      }
      v3PendingManageConfig = next;
      stEl.textContent = 'Removal passed validateConfig() — confirm to remove the "assistant" lane via POST /api/config.';
      diffEl.textContent = valData.diff || 'Removed lane id="assistant"';
      if (confirmBtn) confirmBtn.disabled = false;
    } catch {
      stEl.textContent = 'Failed to build removal preview.';
      v3PendingManageConfig = null;
    }
  };

  window.v3ConfirmManageAssistant = async function v3ConfirmManageAssistant() {
    if (!v3PendingManageConfig) return;
    const stEl = document.getElementById('v3-assistant-manage-status');
    const confirmBtn = document.getElementById('v3-assistant-manage-confirm-btn');
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      const preRes = await fetch('/api/config');
      const preRaw = await preRes.json().catch(() => ({}));
      const preCfg = (preRaw && typeof preRaw === 'object' && preRaw.config && typeof preRaw.config === 'object') ? preRaw.config : preRaw;
      const r = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(v3PendingManageConfig),
      });
      const out = await r.json().catch(() => ({}));
      if (r.ok) {
        if (preCfg && typeof preCfg === 'object') v3AssistantPrevConfigSnapshot = v3SanitizeSnapshot(preCfg);
        v3PendingManageConfig = null;
        showToast('Assistant configuration updated via /api/config');
        await v3RefreshStatus();
        v3RenderSystem();
        const box = document.getElementById('v3-assistant-manage-box');
        if (box) box.hidden = true;
      } else {
        if (stEl) stEl.textContent = 'Save rejected: ' + (out.error || r.status);
        if (confirmBtn) confirmBtn.disabled = false;
      }
    } catch {
      if (stEl) stEl.textContent = 'Save request failed.';
      if (confirmBtn) confirmBtn.disabled = false;
    }
  };

  window.v3OpenDocViewer = async function v3OpenDocViewer(docPath, anchor) {
    const bd = document.getElementById('v3-doc-viewer-backdrop');
    const dr = document.getElementById('v3-doc-viewer');
    const titleEl = document.getElementById('v3-doc-viewer-title');
    const bodyEl = document.getElementById('v3-doc-viewer-body');
    const p = String(docPath || '').trim();
    if (!bd || !dr || !bodyEl || !p) return;
    if (titleEl) titleEl.textContent = p + (anchor ? (' #' + anchor) : '');
    bodyEl.innerHTML = '<p class="v3-muted">Loading document…</p>';
    bd.classList.add('open');
    dr.classList.add('open');
    try {
      const r = await fetch('/api/assistant/doc?path=' + encodeURIComponent(p));
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) {
        bodyEl.innerHTML = '<p class="v3-muted">Document unavailable: ' + escHtml(data.error || ('HTTP ' + r.status)) + '</p>';
        return;
      }
      bodyEl.innerHTML = renderSafeMarkdown(data.content || '');
    } catch {
      bodyEl.innerHTML = '<p class="v3-muted">Failed to load document.</p>';
    }
  };

  window.v3CloseDocViewer = function v3CloseDocViewer() {
    const bd = document.getElementById('v3-doc-viewer-backdrop');
    const dr = document.getElementById('v3-doc-viewer');
    if (bd) bd.classList.remove('open');
    if (dr) dr.classList.remove('open');
  };

  window.v3OpenAssistantPopout = function v3OpenAssistantPopout(prefillQuery) {
    const bd = document.getElementById('v3-assistant-popout-backdrop');
    const dr = document.getElementById('v3-assistant-popout');
    if (bd) bd.classList.add('open');
    if (dr) dr.classList.add('open');
    v3RenderPopoutThread();
    const inp = document.getElementById('v3-popout-input');
    if (inp && typeof prefillQuery === 'string' && prefillQuery.trim()) {
      inp.value = prefillQuery.trim();
    }
    if (inp) inp.focus();
  };

  window.v3CloseAssistantPopout = function v3CloseAssistantPopout() {
    const bd = document.getElementById('v3-assistant-popout-backdrop');
    const dr = document.getElementById('v3-assistant-popout');
    if (bd) bd.classList.remove('open');
    if (dr) dr.classList.remove('open');
  };

  window.v3PopoutSearch = async function v3PopoutSearch() {
    const q = String(document.getElementById('v3-popout-input')?.value || '').trim();
    const sEl = document.getElementById('v3-popout-status');
    const oEl = document.getElementById('v3-popout-output');
    const cEl = document.getElementById('v3-popout-citations');
    const fEl = document.getElementById('v3-popout-followups');
    if (!q || !sEl || !oEl) return;
    sEl.textContent = 'Searching docs/index.json…';
    oEl.innerHTML = '';
    if (cEl) cEl.innerHTML = '';
    if (fEl) fEl.innerHTML = '';
    try {
      const r = await fetch('/api/assistant/search?q=' + encodeURIComponent(q));
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        sEl.textContent = 'Search unavailable: ' + (data.error || r.status);
        return;
      }
      const hits = Array.isArray(data.chunks) ? data.chunks : [];
      sEl.textContent = hits.length + ' matching documentation chunk(s) (offline search)';
      if (hits.length === 0) {
        oEl.innerHTML = '<p class="v3-muted">No matching chunks.</p>';
        return;
      }
      oEl.innerHTML = hits.map((c) => {
        const docPath = String(c.doc || String(c.chunkId || '').split('#')[0] || '');
        const anchor = String(c.chunkId || '').split('#')[1] || '';
        const snip = String(c.snippet || c.text || '').replace(/\\s+/g, ' ').trim().slice(0, 220);
        const askQ = 'Explain ' + (c.heading || docPath) + ' from ' + docPath;
        return '<div class="v3-doc-card">'
          + '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">'
          + '<button type="button" class="v3-cite-chip" data-doc-path="' + escHtml(docPath) + '" data-doc-anchor="' + escHtml(anchor) + '" onclick="v3OpenDocViewer(this.dataset.docPath, this.dataset.docAnchor)">' + escHtml(c.chunkId || docPath) + '</button>'
          + '<button type="button" class="v3-nav-btn" style="font-size:0.72rem;padding:2px 7px;" data-ask-q="' + escHtml(askQ) + '" onclick="v3PopoutFollowUp(this.dataset.askQ)">Ask about this</button>'
          + '</div>'
          + '<div style="font-weight:600;font-size:0.82rem;margin-bottom:2px;">' + escHtml(c.heading || '') + '</div>'
          + (snip ? '<div class="v3-muted" style="margin:0;font-size:0.78rem;line-height:1.38;">' + escHtml(snip) + '</div>' : '')
          + '</div>';
      }).join('');
    } catch {
      sEl.textContent = 'Search request failed.';
    }
  };

  let v3PopoutThread = (() => {
    try { const raw = sessionStorage.getItem('subswitch_assistant_thread'); return raw ? JSON.parse(raw) : []; } catch { return []; }
  })();
  let v3PopoutSlots = (() => {
    try { const raw = sessionStorage.getItem('subswitch_assistant_slots'); return raw ? JSON.parse(raw) : {}; } catch { return {}; }
  })();
  function v3SavePopoutState() {
    if (v3PopoutThread.length > 16) v3PopoutThread = v3PopoutThread.slice(v3PopoutThread.length - 16);
    try {
      sessionStorage.setItem('subswitch_assistant_thread', JSON.stringify(v3PopoutThread));
      sessionStorage.setItem('subswitch_assistant_slots', JSON.stringify(v3PopoutSlots));
    } catch {}
  }

  function v3FormatBreakdown(obj) {
    if (!obj || typeof obj !== 'object') return '';
    const entries = Object.entries(obj).filter(([, v]) => Number(v) > 0);
    return entries.map(([k, v]) => escHtml(k) + ': <strong>' + Number(v) + '</strong>').join(' · ');
  }

  function v3RenderErrorRows(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (list.length === 0) return '';
    const items = list.map((row) => {
      const summaryText = row.compact || [row.statusCode || 'err', row.lane || '-', row.model || '-', row.cooldownRemainingSeconds ? ('cooldown ' + row.cooldownRemainingSeconds + 's') : ''].filter(Boolean).join(' · ');
      const detailLines = [
        row.timestamp ? ('Time: ' + row.timestamp) : '',
        row.provider ? ('Provider: ' + row.provider) : '',
        row.errorClass ? ('Class: ' + row.errorClass) : '',
        row.requestId ? ('Request ID: ' + row.requestId) : '',
        row.message ? ('Message: ' + row.message) : '',
      ].filter(Boolean).join('\\n');
      return '<details class="v3-err-row"><summary>' + escHtml(summaryText) + '</summary>'
        + '<div class="v3-err-detail">' + escHtml(detailLines || JSON.stringify(row, null, 2)) + '</div></details>';
    }).join('');
    return '<details style="margin-top:6px;"><summary style="cursor:pointer;font-size:0.78rem;color:var(--muted);">Show ' + list.length + ' row' + (list.length === 1 ? '' : 's') + '</summary>' + items + '</details>';
  }

  function v3ProvenanceBadge(prov) {
    if (prov === 'live_state') return '<span class="v3-prov-tag v3-prov-live">Live state · 0 tokens</span>';
    if (prov === 'hybrid') return '<span class="v3-prov-tag v3-prov-hybrid">Hybrid (live + docs)</span>';
    return '<span class="v3-prov-tag v3-prov-docs">Grounded docs</span>';
  }

  function v3LiveStripText(strip) {
    if (!strip || typeof strip !== 'object') return String(strip || '');
    const cooling = Number(strip.coolingCount || 0);
    const errors = Number(strip.recentErrorCount || 0);
    const last = errors && Array.isArray(strip.recentErrors) && strip.recentErrors[0] ? String(strip.recentErrors[0].compact || '') : '';
    return 'Right now: ' + (cooling === 0 ? 'no models' : cooling + (cooling === 1 ? ' model' : ' models')) + ' cooling down. '
      + (last ? 'Latest error: ' + last : 'No recent errors.');
  }

  function v3TimeZone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; }
  }

  function v3RenderTurnHtml(turn) {
    const prov = turn.provenance || (turn.status === 'live_state' ? 'live_state' : 'docs');
    let bodyHtml = '';
    if (turn.liveStateStrip) {
      bodyHtml += '<div class="v3-live-strip">' + escHtml(v3LiveStripText(turn.liveStateStrip)) + '</div>';
    }
    if (turn.summary && typeof turn.summary === 'object' && !turn.summary.requests) {
      const s = turn.summary;
      const winLabel = s.windowHours ? (s.windowHours + 'h') : 'all time';
      bodyHtml += '<div style="margin-bottom:4px;font-size:0.84rem;"><strong>Total errors (' + escHtml(winLabel) + '): ' + Number(s.total || 0) + '</strong></div>';
      const byStatus = v3FormatBreakdown(s.byStatus);
      const byLane = v3FormatBreakdown(s.byLane);
      const byProv = v3FormatBreakdown(s.byProvider);
      if (byStatus) bodyHtml += '<div class="v3-muted" style="margin:2px 0;font-size:0.76rem;">Status: ' + byStatus + '</div>';
      if (byLane) bodyHtml += '<div class="v3-muted" style="margin:2px 0;font-size:0.76rem;">Lane: ' + byLane + '</div>';
      if (byProv) bodyHtml += '<div class="v3-muted" style="margin:2px 0;font-size:0.76rem;">Provider: ' + byProv + '</div>';
      if (Array.isArray(turn.rows) && turn.rows.length > 0) {
        bodyHtml += v3RenderErrorRows(turn.rows);
      }
    } else if (turn.a) {
      bodyHtml += '<div style="font-size:0.83rem;line-height:1.45;">' + renderSafeMarkdown(turn.a) + '</div>';
      if (Array.isArray(turn.rows) && turn.rows.length > 0) {
        bodyHtml += v3RenderErrorRows(turn.rows);
      }
    }
    if (turn.answerCheck === 'skipped') bodyHtml += '<div class="v3-muted" style="font-size:0.72rem;color:var(--muted);margin-top:4px;">This answer was not double-checked, because the model did not reply in time. Please check the source.</div>';
    if (turn.citationVerified === false && turn.unverifiedReason) {
      bodyHtml += '<div class="v3-muted" style="margin-top:4px;font-size:0.72rem;color:#fca5a5;">Citations unverified: ' + escHtml(turn.unverifiedReason) + '</div>';
    }
    return '<div class="v3-thread-turn">'
      + '<div class="v3-thread-q"><span>' + escHtml(turn.q || '') + '</span>' + v3ProvenanceBadge(prov) + '</div>'
      + bodyHtml
      + '</div>';
  }

  function v3RenderPopoutThread() {
    const oEl = document.getElementById('v3-popout-output');
    if (!oEl) return;
    if (!Array.isArray(v3PopoutThread) || v3PopoutThread.length === 0) {
      oEl.innerHTML = '';
      return;
    }
    oEl.innerHTML = v3PopoutThread.map(v3RenderTurnHtml).join('');
    oEl.scrollTop = oEl.scrollHeight;
  }

  window.v3ClearPopoutChat = function v3ClearPopoutChat() {
    v3PopoutThread = [];
    v3PopoutSlots = {};
    v3SavePopoutState();
    const inp = document.getElementById('v3-popout-input');
    if (inp) { inp.value = ''; inp.focus(); }
    const sEl = document.getElementById('v3-popout-status');
    const oEl = document.getElementById('v3-popout-output');
    const cEl = document.getElementById('v3-popout-citations');
    const fEl = document.getElementById('v3-popout-followups');
    if (sEl) sEl.textContent = 'Chat cleared.';
    if (oEl) oEl.innerHTML = '';
    if (cEl) cEl.innerHTML = '';
    if (fEl) fEl.innerHTML = '';
  };

  window.v3PopoutFollowUp = function v3PopoutFollowUp(text) {
    const label = String(text || '').trim();
    if (label === 'Open troubleshooting.md') {
      v3OpenDocViewer('docs/troubleshooting.md', '');
      return;
    }
    if (label === 'Suggest config patch') {
      const last = v3PopoutThread[v3PopoutThread.length - 1];
      const target = document.getElementById('v3-assistant-input');
      v3CloseAssistantPopout();
      v3GoToAssistant();
      if (target && last && last.q) target.value = last.q;
      return;
    }
    const inp = document.getElementById('v3-popout-input');
    if (inp) inp.value = label;
    v3PopoutAsk();
  };

  function v3RenderPopoutFollowUps(chips) {
    const fEl = document.getElementById('v3-popout-followups');
    if (!fEl) return;
    const list = Array.isArray(chips) ? chips : [];
    fEl.innerHTML = list.map((label) => (
      '<button type="button" class="v3-nav-btn" style="font-size:0.75rem;padding:2px 8px;" data-followup="' + escHtml(label) + '" onclick="v3PopoutFollowUp(this.dataset.followup)">' + escHtml(label) + '</button>'
    )).join('');
  }

  function v3RenderPopoutProvenance(citations, receipts) {
    const cEl = document.getElementById('v3-popout-citations');
    if (!cEl) return;
    const docHtml = (Array.isArray(citations) ? citations : []).map((c) => {
      const id = typeof c === 'string' ? c : (c.chunkId || c.id || '');
      const ok = typeof c === 'object' ? c.valid !== false : true;
      const docPath = String(id).split('#')[0];
      const anchor = String(id).split('#')[1] || '';
      return '<button type="button" class="' + (ok ? 'v3-badge-intact' : 'v3-badge-latched') + '" style="font-size:0.72rem;padding:2px 6px;border-radius:999px;cursor:pointer;" data-doc-path="' + escHtml(docPath) + '" data-doc-anchor="' + escHtml(anchor) + '" onclick="v3OpenDocViewer(this.dataset.docPath, this.dataset.docAnchor)">doc: ' + escHtml(id) + '</button>';
    });
    const stateHtml = (Array.isArray(receipts) ? receipts : []).map((rc) => (
      '<span class="v3-badge-ambig" style="font-size:0.72rem;padding:2px 6px;border-radius:999px;">live_state: ' + escHtml(rc.tool || '') + ' · ' + Number(rc.count || 0) + ' match(es) · redacted</span>'
    ));
    cEl.innerHTML = docHtml.concat(stateHtml).join('');
  }

  window.v3PopoutAsk = async function v3PopoutAsk() {
    const q = String(document.getElementById('v3-popout-input')?.value || '').trim();
    const sEl = document.getElementById('v3-popout-status');
    const oEl = document.getElementById('v3-popout-output');
    const cEl = document.getElementById('v3-popout-citations');
    const fEl = document.getElementById('v3-popout-followups');
    if (!q || !sEl || !oEl) return;
    sEl.textContent = 'Reading state / searching docs…';
    if (cEl) cEl.innerHTML = '';
    if (fEl) fEl.innerHTML = '';
    try {
      const r = await fetch('/api/assistant/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, slots: v3PopoutSlots, timeZone: v3TimeZone() }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.status === 404 && data.error === 'assistant_not_configured') {
        sEl.textContent = 'Assistant is not configured yet (404 assistant_not_configured). Use Search docs for offline lookup or click Open in System to Auto-configure.';
        return;
      }
      if (!r.ok) {
        sEl.textContent = 'Error: ' + (data.error || r.status);
        return;
      }
      if (data.slots && typeof data.slots === 'object') {
        v3PopoutSlots = { ...v3PopoutSlots, ...data.slots };
      }
      if (data.status === 'live_state') {
        sEl.textContent = 'Live state (0 LLM tokens)';
        v3PopoutThread.push({
          q,
          status: 'live_state',
          provenance: 'live_state',
          a: data.answer || '',
          summary: data.summary || null,
          rows: Array.isArray(data.rows) ? data.rows : [],
        });
        v3SavePopoutState();
        v3RenderPopoutThread();
        v3RenderPopoutProvenance([], data.liveStateReceipts || []);
        v3RenderPopoutFollowUps(data.followUpChips || []);
        return;
      }
      if (data.degraded === 'search_only' || data.status === 'search_only') {
        const why = data.decision?.reason ? ' (' + data.decision.reason + ')' : '';
        const hits = (data.chunks || []).map((c) => {
          const docPath = String(c.doc || String(c.chunkId || '').split('#')[0] || '');
          const anchor = String(c.chunkId || '').split('#')[1] || '';
          const snippet = String(c.snippet || c.text || '').replace(/\\s+/g, ' ').trim().slice(0, 220);
          return '[' + c.chunkId + '] **' + (c.heading || docPath) + '**' + (snippet ? '\\n' + snippet : '');
        }).join('\\n\\n');
        sEl.textContent = 'Search-only fallback' + why;
        v3PopoutThread.push({
          q,
          status: 'search_only',
          provenance: data.liveStateStrip ? 'hybrid' : 'docs',
          a: hits || 'No matching chunks.',
          liveStateStrip: data.liveStateStrip || '',
        });
        v3SavePopoutState();
        v3RenderPopoutThread();
        v3RenderPopoutProvenance(data.chunks || [], data.liveStateReceipts || []);
        v3RenderPopoutFollowUps(data.followUpChips || ['Open troubleshooting.md', 'Check live cooldowns']);
        return;
      }
      if (data.insufficient || data.status === 'insufficient_context') {
        sEl.textContent = 'Not covered by the documentation';
        v3PopoutThread.push({ q, status: 'ok', provenance: 'docs', a: String(data.message || 'The SUB/SWITCH documentation does not answer this.') });
        v3SavePopoutState();
        v3RenderPopoutThread();
        return;
      }
      const unverified = data.citationVerified === false;
      const reason = unverified ? (data.unverifiedReason || 'citation check failed') : '';
      sEl.textContent = unverified ? ('Citations unverified (' + reason + ')') : 'Citations verified';
      sEl.title = reason;
      v3PopoutThread.push({
        q,
        status: 'ok',
        provenance: data.provenance || (data.liveStateStrip ? 'hybrid' : 'docs'),
        a: String(data.answer || ''),
        liveStateStrip: data.liveStateStrip || '',
        citationVerified: data.citationVerified,
        answerCheck: data.answerCheck,
        unverifiedReason: reason,
      });
      v3SavePopoutState();
      v3RenderPopoutThread();
      v3RenderPopoutProvenance(data.citations || [], data.liveStateReceipts || []);
      v3RenderPopoutFollowUps(data.followUpChips || ['Active cooldowns', 'Last 10 errors', 'Config summary']);
    } catch {
      sEl.textContent = 'Request failed.';
    }
  };

  let v3AssistantPendingPatch = null;
  function v3SetAssistantState(status, text, citations, diffText, canApply, useMarkdown, unverifiedReason) {
    const sEl = document.getElementById('v3-assistant-status');
    const oEl = document.getElementById('v3-assistant-output');
    const cEl = document.getElementById('v3-assistant-citations');
    const dEl = document.getElementById('v3-assistant-diff');
    const applyBtn = document.getElementById('v3-assistant-apply-btn');
    if (sEl) {
      sEl.textContent = status || '';
      sEl.title = unverifiedReason || '';
    }
    if (oEl) {
      if (useMarkdown && text) {
        oEl.innerHTML = renderSafeMarkdown(text);
      } else {
        oEl.textContent = text || '';
      }
    }
    if (cEl) {
      cEl.innerHTML = (Array.isArray(citations) ? citations : []).map((c) => {
        const id = typeof c === 'string' ? c : (c.chunkId || c.id || '');
        const ok = typeof c === 'object' ? c.valid !== false : true;
        const docPath = String(id).split('#')[0];
        const anchor = String(id).split('#')[1] || '';
        return '<button type="button" class="' + (ok ? 'v3-badge-intact' : 'v3-badge-latched') + '" style="font-size:0.75rem;padding:2px 6px;border-radius:999px;cursor:pointer;" data-doc-path="' + escHtml(docPath) + '" data-doc-anchor="' + escHtml(anchor) + '" onclick="v3OpenDocViewer(this.dataset.docPath, this.dataset.docAnchor)">' + escHtml(id) + '</button>';
      }).join('');
    }
    if (dEl) {
      if (diffText) {
        dEl.hidden = false;
        dEl.textContent = diffText;
      } else {
        dEl.hidden = true;
        dEl.textContent = '';
      }
    }
    if (applyBtn) applyBtn.disabled = !canApply;
  }

  window.v3AssistantAsk = async function v3AssistantAsk() {
    const q = String(document.getElementById('v3-assistant-input')?.value || '').trim();
    if (!q) return;
    v3AssistantPendingPatch = null;
    v3SetAssistantState('Searching docs & asking assistant…', '', [], '', false, false, '');
    try {
      const r = await fetch('/api/assistant/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, timeZone: v3TimeZone() }),
      });
      const data = await r.json();
      if (!r.ok) {
        v3SetAssistantState('Error: ' + (data.error || r.status), '', [], '', false, false, '');
        return;
      }
      if (data.status === 'live_state') {
        const rows = (Array.isArray(data.rows) ? data.rows : []).map((row) => '- ' + (row.compact || [row.statusCode || '', row.lane || '', row.model || ''].filter(Boolean).join(' · ')));
        const text = data.answer || ('Total errors: ' + Number(data.summary?.total || 0));
        v3SetAssistantState('Live state (0 LLM tokens)', [text].concat(data.answer ? [] : rows).join('\\n'), [], '', false, true, '');
        return;
      }
      if (data.degraded === 'search_only' || data.status === 'search_only') {
        const hits = (data.chunks || []).map((c) => '[' + c.chunkId + '] **' + (c.heading || '') + '**').join('\\n');
        v3SetAssistantState('Search-only fallback (upstream unavailable)', hits || 'No matching chunks.', data.chunks || [], '', false, true, '');
        return;
      }
      if (data.insufficient || data.status === 'insufficient_context') {
        v3SetAssistantState('Not covered by the documentation', data.message || '', data.chunks || [], '', false, false, data.unverifiedReason || '');
        return;
      }
      const unverified = data.citationVerified === false;
      const reason = unverified ? (data.unverifiedReason || 'citation check failed') : '';
      const badgeText = unverified ? ('Citations unverified (' + reason + ')') : 'Citations verified';
      v3SetAssistantState(badgeText, data.answer || '', data.citations || [], '', false, true, reason);
    } catch {
      v3SetAssistantState('Request failed.', '', [], '', false, false, '');
    }
  };

  window.v3AssistantSuggest = async function v3AssistantSuggest() {
    const q = String(document.getElementById('v3-assistant-input')?.value || '').trim();
    if (!q) return;
    v3AssistantPendingPatch = null;
    v3SetAssistantState('Generating & validating config patch…', '', [], '', false);
    try {
      const r = await fetch('/api/assistant/suggest-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: q }),
      });
      const data = await r.json();
      if (!r.ok) {
        v3SetAssistantState('Error: ' + (data.error || r.status), '', [], '', false);
        return;
      }
      const vOk = Boolean(data.ok && data.validation?.ok === true);
      const canApply = vOk && data.degraded !== 'search_only' && data.citationVerified !== false;
      if (!vOk) {
        const errs = (data.validation?.errors || []).join('; ') || 'Patch validation failed.';
        v3SetAssistantState('Validation failed (Apply disabled)', errs, data.chunks || [], data.diff || '', false);
        return;
      }
      if (data.applyEnabled !== true) {
        v3SetAssistantState('Suggestion only (beta)', 'Nothing was saved. Check the suggestion below. If it is right, make the change yourself under Full Config.' + ((data.notes || []).length ? '\\n\\nPlease check:\\n- ' + data.notes.join('\\n- ') : ''), data.chunks || [], data.diff || '', false);
        return;
      }
      const applyBtnOn = document.getElementById('v3-assistant-apply-btn');
      if (applyBtnOn) applyBtnOn.hidden = false;
      v3AssistantPendingPatch = data.suggestion;
      const warns = (data.validation?.warnings || []).length;
      v3SetAssistantState('Validated patch ready' + (warns ? ' (' + warns + ' warning(s))' : ''), 'Review the diff below and click Apply to save.' + ((data.notes || []).length ? '\\n\\nPlease check:\\n- ' + data.notes.join('\\n- ') : ''), data.chunks || [], data.diff || '', canApply);
    } catch {
      v3SetAssistantState('Request failed.', '', [], '', false);
    }
  };

  window.v3AssistantApply = async function v3AssistantApply() {
    if (!v3AssistantPendingPatch) return;
    const applyBtn = document.getElementById('v3-assistant-apply-btn');
    if (applyBtn) applyBtn.disabled = true;
    try {
      const curRes = await fetch('/api/config');
      const rawCur = await curRes.json();
      const cur = (rawCur && typeof rawCur === 'object' && rawCur.config && typeof rawCur.config === 'object') ? rawCur.config : (rawCur || {});
      const merged = { ...cur, ...v3AssistantPendingPatch };
      const r = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(merged),
      });
      const out = await r.json();
      if (r.ok) {
        v3AssistantPrevConfigSnapshot = v3SanitizeSnapshot(cur);
        v3AssistantPendingPatch = null;
        try { localStorage.removeItem('subswitch_dismiss_assistant_pill'); } catch {}
        v3SetAssistantState('Applied config patch.', 'Saved to /api/config.', [], '', false);
        showToast('Config patch applied');
        await v3RefreshStatus();
        v3RenderSystem();
      } else {
        v3SetAssistantState('Apply failed: ' + (out.error || r.status), '', [], '', false);
      }
    } catch {
      v3SetAssistantState('Apply failed.', '', [], '', false);
    }
  };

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
      ['Capacity', d.capacity ? d.capacity.reachable + '/' + d.capacity.listed + ' ready' : 'n/a', d.capacity ? d.capacity.exhausted + ' exhausted · reset ' + String(d.capacity.nextUtcResetAt || '').slice(11, 16) + 'Z' : '', ''],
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
