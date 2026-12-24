import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 2000;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 3_600_000; // 1h

/**
 * Deterministic canonical JSON serializer (sorted object keys recursively).
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * Compute a sha256 payload fingerprint from canonical JSON.
 */
export function fingerprintPayload(payload) {
  return crypto.createHash('sha256').update(canonicalJson(payload ?? {})).digest('hex');
}

/**
 * Compute a non-secret auth identity scope string (never stores raw API keys).
 */
export function deriveAuthIdentity(authHeader) {
  const raw = String(authHeader || '').trim();
  if (!raw) return 'anon';
  const token = raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw;
  if (!token) return 'anon';
  return `a_${crypto.createHash('sha256').update(token).digest('hex').slice(0, 12)}`;
}

/**
 * Create a bounded in-memory opt-in idempotency ledger with optional append-only JSONL persistence.
 *
 * Separate state fields:
 * - transportState: 'not_connected' | 'sent' | 'first_byte' | 'complete'
 * - inferenceState: 'unknown' | 'generating' | 'complete' | 'failed'
 * - sideEffectState: client-declared hint only (proxy never claims to observe it)
 */
export function createIdempotencyLedger({
  maxEntries = DEFAULT_IDEMPOTENCY_MAX_ENTRIES,
  ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
  filePath = '',
  now = () => Date.now(),
} = {}) {
  const entries = new Map();
  const limit = Math.max(10, Number(maxEntries) || DEFAULT_IDEMPOTENCY_MAX_ENTRIES);
  const ttl = Math.max(1000, Number(ttlMs) || DEFAULT_IDEMPOTENCY_TTL_MS);

  function sweep(currentTime = now()) {
    for (const [k, rec] of entries.entries()) {
      if (!rec || currentTime - rec.updatedAt > ttl) entries.delete(k);
    }
    while (entries.size > limit) {
      entries.delete(entries.keys().next().value);
    }
  }

  function appendLine(rec) {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(rec)}\n`, 'utf8');
    } catch {}
  }

  let compacting = false;
  function compactFile() {
    if (!filePath || compacting) return false;
    compacting = true;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const lines = Array.from(entries.values()).map((r) => JSON.stringify(r)).join('\n');
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, lines ? `${lines}\n` : '', 'utf8');
      fs.renameSync(tmp, filePath);
      return true;
    } catch {
      return false;
    } finally {
      compacting = false;
    }
  }

  if (filePath && fs.existsSync(filePath)) {
    try {
      const currentTime = now();
      const rawLines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
      for (const line of rawLines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && rec.scopedKey && currentTime - Number(rec.updatedAt || 0) <= ttl) {
            entries.set(rec.scopedKey, rec);
          }
        } catch {}
      }
      sweep(currentTime);
      compactFile();
    } catch {}
  }

  function makeScopedKey({ authIdentity = 'anon', channelId = '', endpoint = '', idempotencyKey = '' }) {
    return `${authIdentity}|${channelId}|${endpoint}|${idempotencyKey}`;
  }

  /**
   * Check whether a scoped key is already recorded.
   * Returns { action: 'proceed' | 'conflict_payload' | 'duplicate', record? }.
   */
  function begin({ authIdentity, channelId, endpoint, idempotencyKey, payload, requestId, sideEffectState = null, clientDeclared = true, source = 'client' }) {
    const currentTime = now();
    sweep(currentTime);
    const scopedKey = makeScopedKey({ authIdentity, channelId, endpoint, idempotencyKey });
    const fingerprint = fingerprintPayload(payload);
    const existing = entries.get(scopedKey);
    if (existing) {
      // Synthetic tool-ledger bridge entries never trigger 409 conflict/duplicate errors
      if (clientDeclared === false || existing.clientDeclared === false) {
        return { action: 'proceed_synthetic', scopedKey, record: existing };
      }
      if (existing.fingerprint !== fingerprint) {
        return { action: 'conflict_payload', scopedKey, record: existing };
      }
      return { action: 'duplicate', scopedKey, record: existing };
    }
    const record = {
      scopedKey,
      idempotencyKey,
      channelId,
      endpoint,
      fingerprint,
      requestId,
      transportState: 'not_connected',
      inferenceState: 'generating',
      clientDeclared: Boolean(clientDeclared),
      source: String(source || (clientDeclared ? 'client' : 'tool_ledger')),
      ...(sideEffectState ? { sideEffectState: String(sideEffectState).slice(0, 64) } : {}),
      createdAt: currentTime,
      updatedAt: currentTime,
    };
    entries.set(scopedKey, record);
    if (entries.size > limit) sweep(currentTime);
    appendLine(record);
    return { action: 'proceed', scopedKey, record };
  }

  function update(scopedKey, patch = {}) {
    const existing = entries.get(scopedKey);
    if (!existing) return null;
    const next = {
      ...existing,
      ...patch,
      updatedAt: now(),
    };
    entries.set(scopedKey, next);
    appendLine(next);
    return next;
  }

  function get(scopedKey) {
    sweep(now());
    return entries.get(scopedKey) || null;
  }

  function deriveSyntheticToken({ lineage = '', tool_call_id = '', args_hash = '' }) {
    return `syn_${crypto.createHash('sha256').update(`${lineage}|${tool_call_id}|${args_hash}`).digest('hex').slice(0, 24)}`;
  }

  return {
    begin,
    update,
    get,
    makeScopedKey,
    deriveSyntheticToken,
    compact: compactFile,
    size: () => entries.size,
  };
}
