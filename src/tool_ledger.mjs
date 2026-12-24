import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './idempotency.mjs';

export const DEFAULT_LEDGER_MAX_ENTRIES = 2000;
export const DEFAULT_LEDGER_TTL_MS = 3_600_000;
export const DEFAULT_ORPHAN_THRESHOLD_MS = 120_000;
export const DEFAULT_COMPACT_MAX_BYTES = 512 * 1024;

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input ?? '')).digest('hex');
}

export function computeRecordChecksum(record) {
  const { sha256: _ignored, legacy_unverified: _legacy, ...rest } = record || {};
  return sha256Hex(canonicalJson(rest));
}

/**
 * Derive conversation lineage and its source tag in precedence order:
 * 1. Explicit ephemeral opt-out (x-switch-lineage-mode: ephemeral or x-switch-conversation-id: ephemeral)
 * 2. x-switch-conversation-id header -> lineage_source: 'header'
 * 3. prompt_cache_key body field -> lineage_source: 'cache_key'
 * 4. Deterministic fallback hash of first N non-tool messages + toolDefinitionsHash -> lineage_source: 'history_hash'
 */
export function deriveLineageWithMeta({ headers = {}, body = {} } = {}) {
  const mode = String(headers?.['x-switch-lineage-mode'] || '').trim().toLowerCase();
  const convId = String(headers?.['x-switch-conversation-id'] || '').trim();
  if (mode === 'ephemeral' || convId.toLowerCase() === 'ephemeral') {
    return {
      lineage: `eph_${crypto.randomBytes(8).toString('hex')}`,
      source: 'ephemeral',
    };
  }
  if (convId) {
    return {
      lineage: `conv_${sha256Hex(convId).slice(0, 16)}`,
      source: 'header',
    };
  }
  const cacheKey = String(body?.prompt_cache_key || '').trim();
  if (cacheKey) {
    return {
      lineage: `cache_${sha256Hex(cacheKey).slice(0, 16)}`,
      source: 'cache_key',
    };
  }
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const prefix = msgs.filter((m) => m && m.role !== 'tool').slice(0, 2);
  const tools = Array.isArray(body?.tools) ? body.tools : null;
  const toolDefinitionsHash = tools && tools.length > 0 ? sha256Hex(canonicalJson(tools)).slice(0, 16) : '';
  const anchor = { prefix, ...(toolDefinitionsHash ? { toolDefinitionsHash } : {}) };
  return {
    lineage: `hist_${sha256Hex(canonicalJson(anchor)).slice(0, 16)}`,
    source: 'history_hash',
  };
}

/**
 * Backward-compatible helper returning only the lineage hash string.
 */
export function deriveLineage(args = {}) {
  return deriveLineageWithMeta(args).lineage;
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

function formatPublicRecord(rec) {
  return {
    tool_call_id: rec.tool_call_id,
    state: rec.state,
    lineage: rec.lineage,
    ...(rec.lineage_source ? { lineage_source: rec.lineage_source } : {}),
    name: rec.name,
    args_hash: rec.args_hash,
    first_seen: rec.first_seen,
    emitted_at: rec.emitted_at,
    result_seen: rec.result_seen,
    synthetic: rec.synthetic,
    updatedAt: rec.updatedAt,
    ...(rec.legacy_unverified ? { legacy_unverified: true } : {}),
    ...(rec.reason ? { reason: rec.reason } : {}),
    ...(rec.resolution ? { resolution: rec.resolution } : {}),
    ...(rec.resolutionNote ? { resolutionNote: rec.resolutionNote } : {}),
    ...(rec.resolvedAt ? { resolvedAt: rec.resolvedAt } : {}),
  };
}

/**
 * Create a bounded in-memory tool-call observation ledger with optional durable JSONL.
 * Features (v3.0):
 * - Per-line sha256 checksum verification (legacy v2.8 lines flagged legacy_unverified)
 * - Atomic compactFile() with temp-file-rename + in-flight lock
 * - Lineage-scoped secondary index: Map<toolCallId, Set<record>>
 * - Startup orphan detection (listOrphans / getOrphanCount) without auto-mutation
 * - Optional strictWrite mode to fail closed on tool-call persistence errors
 */
export function createToolLedger({
  maxEntries = DEFAULT_LEDGER_MAX_ENTRIES,
  ttlMs = DEFAULT_LEDGER_TTL_MS,
  orphanThresholdMs = DEFAULT_ORPHAN_THRESHOLD_MS,
  compactMaxBytes = DEFAULT_COMPACT_MAX_BYTES,
  filePath = '',
  now = () => Date.now(),
  onWarning = null,
  onPersistError = null,
} = {}) {
  const entries = new Map(); // key = `${lineage}|${toolCallId}` -> record
  const byToolCallId = new Map(); // tool_call_id -> Set<record>
  const limit = Math.max(10, Number(maxEntries) || DEFAULT_LEDGER_MAX_ENTRIES);
  const ttl = Math.max(1000, Number(ttlMs) || DEFAULT_LEDGER_TTL_MS);
  const orphanThreshold = Math.max(1000, Number(orphanThresholdMs) || DEFAULT_ORPHAN_THRESHOLD_MS);
  const maxBytes = Math.max(4096, Number(compactMaxBytes) || DEFAULT_COMPACT_MAX_BYTES);

  let seqCounter = 0;
  let lineCount = 0;
  let fileBytes = 0;
  let compacting = false;
  let latched = false;
  let lastWriteAt = null;
  let lastError = null;
  let lastErrorCode = null;
  const warnings = [];
  let startupOrphans = 0;

  function recordPersistFailure(err, fallbackCode = 'EIO') {
    if (!filePath) return;
    const code = String(err?.code || fallbackCode || 'EIO');
    const message = String(err?.message || err || 'tool_ledger write failed');
    latched = true;
    lastError = message;
    lastErrorCode = code;
    if (typeof onPersistError === 'function') {
      try { onPersistError(err, code); } catch {}
    }
  }

  function warn(msg) {
    warnings.push(msg);
    if (typeof onWarning === 'function') {
      try { onWarning(msg); } catch {}
    }
  }

  function makeKey(lineage, toolCallId) {
    return `${lineage}|${toolCallId}`;
  }

  function indexAdd(rec) {
    if (!rec?.tool_call_id) return;
    let set = byToolCallId.get(rec.tool_call_id);
    if (!set) {
      set = new Set();
      byToolCallId.set(rec.tool_call_id, set);
    }
    set.add(rec);
  }

  function indexRemove(rec) {
    if (!rec?.tool_call_id) return;
    const set = byToolCallId.get(rec.tool_call_id);
    if (!set) return;
    set.delete(rec);
    if (set.size === 0) byToolCallId.delete(rec.tool_call_id);
  }

  function putRecord(k, rec) {
    const prev = entries.get(k);
    if (prev) indexRemove(prev);
    entries.set(k, rec);
    indexAdd(rec);
  }

  function sortNewestFirst(list) {
    return list.sort((a, b) => {
      const dt = Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
      if (dt !== 0) return dt;
      return Number(b.seq || 0) - Number(a.seq || 0);
    });
  }

  function sweep(currentTime = now()) {
    for (const [k, rec] of entries.entries()) {
      if (!rec || currentTime - Number(rec.updatedAt || rec.emitted_at || 0) > ttl) {
        entries.delete(k);
        indexRemove(rec);
      }
    }
    while (entries.size > limit) {
      const oldestKey = entries.keys().next().value;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (oldest) indexRemove(oldest);
    }
  }

  function serializeWithChecksum(rec) {
    const { sha256: _old, legacy_unverified: _leg, ...clean } = rec;
    const checksum = computeRecordChecksum(clean);
    return `${JSON.stringify({ ...clean, sha256: checksum })}\n`;
  }

  function compactFile() {
    if (!filePath || compacting) return false;
    compacting = true;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const active = Array.from(entries.values());
      const content = active.map((r) => serializeWithChecksum(r)).join('');
      const tmpPath = `${filePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, filePath);
      lineCount = active.length;
      fileBytes = Buffer.byteLength(content, 'utf8');
      lastWriteAt = new Date(now()).toISOString();
      return true;
    } catch (err) {
      warn(`tool_ledger compact failed: ${err?.message || err}`);
      recordPersistFailure(err, 'COMPACT_FAILED');
      return false;
    } finally {
      compacting = false;
    }
  }

  function maybeCompact() {
    if (!filePath || compacting) return;
    const active = entries.size;
    if (fileBytes >= maxBytes || (lineCount >= 20 && lineCount > Math.max(1, active) * 2)) {
      compactFile();
    }
  }

  function appendLine(rec, { strict = false } = {}) {
    if (!filePath) return { ok: true };
    const line = serializeWithChecksum(rec);
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, line, 'utf8');
      lineCount += 1;
      fileBytes += Buffer.byteLength(line, 'utf8');
      lastWriteAt = new Date(now()).toISOString();
      maybeCompact();
      return { ok: true };
    } catch (err) {
      const msg = `tool_ledger write failed: ${err?.message || err}`;
      warn(msg);
      recordPersistFailure(err, 'WRITE_FAILED');
      if (strict) {
        const writeErr = new Error(msg);
        writeErr.code = 'tool_ledger_write_failed';
        writeErr.causeCode = err?.code || 'WRITE_FAILED';
        throw writeErr;
      }
      return { ok: false, error: msg };
    }
  }

  // Load & replay existing JSONL with checksum verification
  if (filePath && fs.existsSync(filePath)) {
    try {
      const rawText = fs.readFileSync(filePath, 'utf8');
      fileBytes = Buffer.byteLength(rawText, 'utf8');
      const currentTime = now();
      let legacyCount = 0;
      let corruptCount = 0;
      for (const line of rawText.split(/\r?\n/)) {
        if (!line.trim()) continue;
        lineCount += 1;
        try {
          const parsed = JSON.parse(line);
          if (!parsed?.lineage || !parsed?.tool_call_id) continue;
          if (typeof parsed.sha256 === 'string' && parsed.sha256.length > 0) {
            const expected = computeRecordChecksum(parsed);
            if (parsed.sha256 !== expected) {
              corruptCount += 1;
              continue;
            }
          } else {
            parsed.legacy_unverified = true;
            legacyCount += 1;
          }
          if (currentTime - Number(parsed.updatedAt || parsed.emitted_at || 0) <= ttl) {
            seqCounter += 1;
            const rec = { ...parsed, seq: Number.isFinite(parsed.seq) ? parsed.seq : seqCounter };
            putRecord(makeKey(rec.lineage, rec.tool_call_id), rec);
          }
        } catch {
          corruptCount += 1;
        }
      }
      if (legacyCount > 0) {
        warn(`tool_ledger loaded ${legacyCount} legacy_unverified line(s) without sha256 checksum`);
      }
      if (corruptCount > 0) {
        warn(`tool_ledger skipped ${corruptCount} corrupted/checksum-mismatched line(s)`);
      }
      sweep(currentTime);
      // Startup orphan scan (diagnostic only — never auto-mutate)
      startupOrphans = listOrphans({ nowMs: currentTime }).length;
      if (startupOrphans > 0) {
        warn(`tool_ledger detected ${startupOrphans} orphaned EMITTED tool call(s) on startup`);
      }
    } catch (err) {
      warn(`tool_ledger load failed: ${err?.message || err}`);
    }
  }

  function recordEmitted({
    lineage,
    lineage_source = '',
    tool_call_id,
    name = '',
    args = '',
    synthetic = false,
    strict = false,
  }) {
    if (!lineage || !tool_call_id) return null;
    const t = now();
    sweep(t);
    const k = makeKey(lineage, tool_call_id);
    const existing = entries.get(k);
    if (existing && (existing.state === 'RESULT_OBSERVED' || existing.state === 'RESOLVED')) {
      return existing;
    }
    seqCounter += 1;
    const rec = {
      lineage,
      lineage_source: String(lineage_source || existing?.lineage_source || ''),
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
      seq: seqCounter,
    };
    const writeRes = appendLine(rec, { strict });
    if (writeRes.ok || !strict) {
      putRecord(k, rec);
    }
    return rec;
  }

  function recordResultObserved({ lineage, lineage_source = '', tool_call_id, content = '', synthetic = false }) {
    if (!lineage || !tool_call_id) return null;
    const t = now();
    sweep(t);
    const k = makeKey(lineage, tool_call_id);
    const existing = entries.get(k);
    const resultHash = sha256Hex(typeof content === 'string' ? content : canonicalJson(content ?? ''));
    seqCounter += 1;
    if (existing && existing.state === 'RESULT_OBSERVED' && existing.result_hash && existing.result_hash !== resultHash) {
      const amb = { ...existing, state: 'AMBIGUOUS', updatedAt: t, seq: seqCounter };
      putRecord(k, amb);
      appendLine(amb);
      return amb;
    }
    const rec = {
      lineage,
      lineage_source: String(lineage_source || existing?.lineage_source || ''),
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
      seq: seqCounter,
    };
    putRecord(k, rec);
    appendLine(rec);
    return rec;
  }

  function markAmbiguous({ lineage, lineage_source = '', tool_call_id, reason = '' }) {
    if (!lineage || !tool_call_id) return null;
    const t = now();
    sweep(t);
    const k = makeKey(lineage, tool_call_id);
    const existing = entries.get(k);
    seqCounter += 1;
    const rec = {
      lineage,
      lineage_source: String(lineage_source || existing?.lineage_source || ''),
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
      seq: seqCounter,
    };
    putRecord(k, rec);
    appendLine(rec);
    return rec;
  }

  function resolveEntry({ lineage = '', tool_call_id, resolution = 'resolved', note = '' }) {
    const id = String(tool_call_id || '').trim();
    if (!id) return null;
    let existing = null;
    if (lineage) {
      existing = entries.get(makeKey(lineage, id)) || null;
    } else {
      const set = byToolCallId.get(id);
      if (set && set.size > 0) {
        existing = sortNewestFirst(Array.from(set))[0];
      }
    }
    if (!existing) return null;
    const t = now();
    seqCounter += 1;
    const rec = {
      ...existing,
      state: 'RESOLVED',
      resolution: String(resolution || 'resolved'),
      resolutionNote: String(note || ''),
      resolvedAt: new Date(t).toISOString(),
      updatedAt: t,
      seq: seqCounter,
    };
    putRecord(makeKey(rec.lineage, rec.tool_call_id), rec);
    appendLine(rec);
    return rec;
  }

  /**
   * Look up tool-call entry by ID, optionally scoped to a specific lineage.
   * - With lineage: exact record or null.
   * - Without lineage: 0 -> null, 1 -> single record, >1 -> { ambiguous: true, count, entries }.
   */
  function getByToolCallId(toolCallId, { lineage = '' } = {}) {
    sweep(now());
    const id = String(toolCallId || '');
    if (lineage) {
      const exact = entries.get(makeKey(String(lineage), id));
      return exact ? formatPublicRecord(exact) : null;
    }
    const set = byToolCallId.get(id);
    if (!set || set.size === 0) return null;
    if (set.size === 1) {
      const [only] = set;
      return formatPublicRecord(only);
    }
    const sorted = sortNewestFirst(Array.from(set)).map(formatPublicRecord);
    return {
      ambiguous: true,
      count: sorted.length,
      entries: sorted,
    };
  }

  function listEntries({ state = '', lineage = '', olderThanMs = 0, limit: maxRows = 100, nowMs = now() } = {}) {
    sweep(nowMs);
    const wantState = String(state || '').trim().toUpperCase();
    const wantLineage = String(lineage || '').trim();
    const minAge = Math.max(0, Number(olderThanMs) || 0);
    const rowLimit = Math.max(1, Math.min(500, Number(maxRows) || 100));
    const matched = [];
    for (const rec of entries.values()) {
      if (wantState && rec.state !== wantState) continue;
      if (wantLineage && rec.lineage !== wantLineage) continue;
      if (minAge > 0 && nowMs - Number(rec.emitted_at || rec.updatedAt || 0) < minAge) continue;
      matched.push(rec);
    }
    return sortNewestFirst(matched).slice(0, rowLimit).map(formatPublicRecord);
  }

  function listOrphans({ lineage = '', olderThanMs = orphanThreshold, limit: maxRows = 100, nowMs = now() } = {}) {
    return listEntries({ state: 'EMITTED', lineage, olderThanMs, limit: maxRows, nowMs });
  }

  function getStatus() {
    sweep(now());
    return {
      persistent: Boolean(filePath),
      status: !filePath ? 'memory' : latched ? 'latched' : compacting ? 'recovering' : 'intact',
      latched,
      recordCount: entries.size,
      orphanCount: listOrphans().length,
      ttlMs: ttl,
      fileBytes,
      lineCount,
      lastWriteAt,
      lastError,
      lastErrorCode,
      warningCount: warnings.length,
    };
  }

  return {
    recordEmitted,
    recordResultObserved,
    markAmbiguous,
    resolveEntry,
    getByToolCallId,
    listEntries,
    listOrphans,
    getOrphanCount: () => listOrphans().length,
    getStartupOrphanCount: () => startupOrphans,
    getWarnings: () => [...warnings],
    getStatus,
    compact: compactFile,
    size: () => entries.size,
  };
}
