import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './idempotency.mjs';

export const DEFAULT_LEDGER_MAX_ENTRIES = 2000;
export const DEFAULT_LEDGER_TTL_MS = 3_600_000;

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input ?? '')).digest('hex');
}

/**
 * Derive conversation lineage in precedence order:
 * 1. x-switch-conversation-id header
 * 2. prompt_cache_key body field
 * 3. sha256(messageHistoryPrefix)
 */
export function deriveLineage({ headers = {}, body = {} } = {}) {
  const convId = String(headers?.['x-switch-conversation-id'] || '').trim();
  if (convId) return `conv_${sha256Hex(convId).slice(0, 16)}`;
  const cacheKey = String(body?.prompt_cache_key || '').trim();
  if (cacheKey) return `cache_${sha256Hex(cacheKey).slice(0, 16)}`;
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const prefix = msgs.filter((m) => m && m.role !== 'tool').slice(0, 2);
  return `hist_${sha256Hex(canonicalJson(prefix)).slice(0, 16)}`;
}

/**
 * Deduplicate role:"tool" messages by tool_call_id before forwarding.
 * - Identical duplicate results: keep first, increment dedupedCount.
 * - Conflicting duplicate results: flag conflict so caller fails closed (AMBIGUOUS).
 */
export function dedupeToolResults(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: true, messages: messages || [], dedupedCount: 0, conflicts: [] };
  }
  const seen = new Map(); // tool_call_id -> { hash, content }
  const out = [];
  const conflicts = [];
  let dedupedCount = 0;

  for (const msg of messages) {
    if (!msg || msg.role !== 'tool' || !msg.tool_call_id) {
      out.push(msg);
      continue;
    }
    const id = String(msg.tool_call_id);
    const contentNorm = canonicalJson(msg.content ?? '');
    const hash = sha256Hex(contentNorm);
    const prev = seen.get(id);
    if (!prev) {
      seen.set(id, { hash, content: contentNorm });
      out.push(msg);
    } else if (prev.hash === hash) {
      dedupedCount += 1;
    } else {
      conflicts.push({ tool_call_id: id, firstHash: prev.hash, conflictingHash: hash });
    }
  }

  return {
    ok: conflicts.length === 0,
    messages: out,
    dedupedCount,
    conflicts,
  };
}

/**
 * Create a bounded in-memory tool-call observation ledger with optional append-only JSONL.
 * Note: Observing a tool_call does not guarantee exactly-once side-effect execution
 * without client cooperation.
 */
export function createToolLedger({
  maxEntries = DEFAULT_LEDGER_MAX_ENTRIES,
  ttlMs = DEFAULT_LEDGER_TTL_MS,
  filePath = '',
  now = () => Date.now(),
} = {}) {
  const entries = new Map(); // key = `${lineage}|${toolCallId}` -> record
  const byToolCallId = new Map(); // latest record per tool_call_id for GET /api/tool-calls/:id
  const limit = Math.max(10, Number(maxEntries) || DEFAULT_LEDGER_MAX_ENTRIES);
  const ttl = Math.max(1000, Number(ttlMs) || DEFAULT_LEDGER_TTL_MS);

  function makeKey(lineage, toolCallId) {
    return `${lineage}|${toolCallId}`;
  }

  function sweep(currentTime = now()) {
    for (const [k, rec] of entries.entries()) {
      if (!rec || currentTime - Number(rec.updatedAt || rec.emitted_at || 0) > ttl) {
        entries.delete(k);
        if (byToolCallId.get(rec?.tool_call_id) === rec) {
          byToolCallId.delete(rec.tool_call_id);
        }
      }
    }
    while (entries.size > limit) {
      const oldestKey = entries.keys().next().value;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (oldest && byToolCallId.get(oldest.tool_call_id) === oldest) {
        byToolCallId.delete(oldest.tool_call_id);
      }
    }
  }

  function appendLine(rec) {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(rec)}\n`, 'utf8');
    } catch {}
  }

  if (filePath && fs.existsSync(filePath)) {
    try {
      const currentTime = now();
      for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec?.lineage && rec?.tool_call_id && currentTime - Number(rec.updatedAt || 0) <= ttl) {
            const k = makeKey(rec.lineage, rec.tool_call_id);
            entries.set(k, rec);
            byToolCallId.set(rec.tool_call_id, rec);
          }
        } catch {}
      }
      sweep(currentTime);
    } catch {}
  }

  function recordEmitted({ lineage, tool_call_id, name = '', args = '', synthetic = false }) {
    if (!lineage || !tool_call_id) return null;
    const t = now();
    sweep(t);
    const k = makeKey(lineage, tool_call_id);
    const existing = entries.get(k);
    if (existing && (existing.state === 'RESULT_OBSERVED' || existing.state === 'RESOLVED')) {
      return existing;
    }
    const rec = {
      lineage,
      tool_call_id: String(tool_call_id),
      name: String(name || existing?.name || ''),
      args_hash: sha256Hex(typeof args === 'string' ? args : canonicalJson(args ?? '')),
      state: 'EMITTED',
      emitted_at: existing?.emitted_at || t,
      first_seen: existing?.first_seen || new Date(t).toISOString(),
      result_seen: existing?.result_seen || null,
      result_hash: existing?.result_hash || null,
      synthetic: Boolean(synthetic),
      updatedAt: t,
    };
    entries.set(k, rec);
    byToolCallId.set(rec.tool_call_id, rec);
    appendLine(rec);
    return rec;
  }

  function recordResultObserved({ lineage, tool_call_id, content = '', synthetic = false }) {
    if (!lineage || !tool_call_id) return null;
    const t = now();
    sweep(t);
    const k = makeKey(lineage, tool_call_id);
    const existing = entries.get(k);
    const resultHash = sha256Hex(typeof content === 'string' ? content : canonicalJson(content ?? ''));
    if (existing && existing.state === 'RESULT_OBSERVED' && existing.result_hash && existing.result_hash !== resultHash) {
      const amb = { ...existing, state: 'AMBIGUOUS', updatedAt: t };
      entries.set(k, amb);
      byToolCallId.set(amb.tool_call_id, amb);
      appendLine(amb);
      return amb;
    }
    const rec = {
      lineage,
      tool_call_id: String(tool_call_id),
      name: existing?.name || '',
      args_hash: existing?.args_hash || '',
      state: 'RESULT_OBSERVED',
      emitted_at: existing?.emitted_at || t,
      first_seen: existing?.first_seen || new Date(t).toISOString(),
      result_seen: new Date(t).toISOString(),
      result_hash: resultHash,
      synthetic: Boolean(synthetic || existing?.synthetic),
      updatedAt: t,
    };
    entries.set(k, rec);
    byToolCallId.set(rec.tool_call_id, rec);
    appendLine(rec);
    return rec;
  }

  function markAmbiguous({ lineage, tool_call_id, reason = '' }) {
    if (!lineage || !tool_call_id) return null;
    const t = now();
    sweep(t);
    const k = makeKey(lineage, tool_call_id);
    const existing = entries.get(k);
    const rec = {
      lineage,
      tool_call_id: String(tool_call_id),
      name: existing?.name || '',
      args_hash: existing?.args_hash || '',
      state: 'AMBIGUOUS',
      emitted_at: existing?.emitted_at || t,
      first_seen: existing?.first_seen || new Date(t).toISOString(),
      result_seen: existing?.result_seen || null,
      result_hash: existing?.result_hash || null,
      reason: String(reason || ''),
      synthetic: Boolean(existing?.synthetic),
      updatedAt: t,
    };
    entries.set(k, rec);
    byToolCallId.set(rec.tool_call_id, rec);
    appendLine(rec);
    return rec;
  }

  function resolveEntry({ tool_call_id, resolution = 'resolved', note = '' }) {
    const id = String(tool_call_id || '').trim();
    if (!id) return null;
    const existing = byToolCallId.get(id);
    if (!existing) return null;
    const t = now();
    const rec = {
      ...existing,
      state: 'RESOLVED',
      resolution: String(resolution || 'resolved'),
      resolutionNote: String(note || ''),
      resolvedAt: new Date(t).toISOString(),
      updatedAt: t,
    };
    entries.set(makeKey(rec.lineage, rec.tool_call_id), rec);
    byToolCallId.set(rec.tool_call_id, rec);
    appendLine(rec);
    return rec;
  }

  function getByToolCallId(toolCallId) {
    sweep(now());
    const rec = byToolCallId.get(String(toolCallId || ''));
    if (!rec) return null;
    return {
      tool_call_id: rec.tool_call_id,
      state: rec.state,
      lineage: rec.lineage,
      name: rec.name,
      args_hash: rec.args_hash,
      first_seen: rec.first_seen,
      result_seen: rec.result_seen,
      synthetic: rec.synthetic,
      ...(rec.resolution ? { resolution: rec.resolution } : {}),
      ...(rec.resolutionNote ? { resolutionNote: rec.resolutionNote } : {}),
    };
  }

  return {
    recordEmitted,
    recordResultObserved,
    markAmbiguous,
    resolveEntry,
    getByToolCallId,
    size: () => entries.size,
  };
}
