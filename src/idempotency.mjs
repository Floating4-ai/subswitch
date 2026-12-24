import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 2000;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 3_600_000; // 1h
export const DEFAULT_IDEMPOTENCY_COMPACT_MAX_BYTES = 512 * 1024;

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input ?? '')).digest('hex');
}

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

export function computeRecordChecksum(record) {
  const { sha256: _ignored, legacy_unverified: _legacy, ...rest } = record || {};
  return sha256Hex(canonicalJson(rest));
}

/**
 * Compute a sha256 payload fingerprint from canonical JSON.
 */
export function fingerprintPayload(payload) {
  return sha256Hex(canonicalJson(payload ?? {}));
}

/**
 * Compute a non-secret auth identity scope string (never stores raw API keys).
 */
export function deriveAuthIdentity(authHeader) {
  const raw = String(authHeader || '').trim();
  if (!raw) return 'anon';
  const token = raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw;
  if (!token) return 'anon';
  return `a_${sha256Hex(token).slice(0, 12)}`;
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
  compactMaxBytes = DEFAULT_IDEMPOTENCY_COMPACT_MAX_BYTES,
  filePath = '',
  now = () => Date.now(),
  onWarning = null,
  onPersistError = null,
} = {}) {
  const entries = new Map();
  const limit = Math.max(10, Number(maxEntries) || DEFAULT_IDEMPOTENCY_MAX_ENTRIES);
  const ttl = Math.max(1000, Number(ttlMs) || DEFAULT_IDEMPOTENCY_TTL_MS);
  const maxBytes = Math.max(4096, Number(compactMaxBytes) || DEFAULT_IDEMPOTENCY_COMPACT_MAX_BYTES);

  let lineCount = 0;
  let fileBytes = 0;
  let compacting = false;
  let latched = false;
  let lastWriteAt = null;
  let lastError = null;
  let lastErrorCode = null;
  const warnings = [];

  function warn(msg) {
    warnings.push(msg);
    if (typeof onWarning === 'function') {
      try { onWarning(msg); } catch {}
    }
  }

  function recordPersistFailure(err, fallbackCode = 'EIO') {
    if (!filePath) return;
    const code = String(err?.code || fallbackCode || 'EIO');
    const message = String(err?.message || err || 'idempotency ledger write failed');
    latched = true;
    lastError = message;
    lastErrorCode = code;
    warn(`idempotency_ledger write failed (${code}): ${message}`);
    if (typeof onPersistError === 'function') {
      try { onPersistError(err, code); } catch {}
    }
  }

  function serializeWithChecksum(rec) {
    const { sha256: _old, legacy_unverified: _leg, ...clean } = rec || {};
    const checksum = computeRecordChecksum(clean);
    return `${JSON.stringify({ ...clean, sha256: checksum })}\n`;
  }

  function sweep(currentTime = now()) {
    for (const [k, rec] of entries.entries()) {
      if (!rec || currentTime - Number(rec.updatedAt || 0) > ttl) entries.delete(k);
    }
    while (entries.size > limit) {
      entries.delete(entries.keys().next().value);
    }
  }

  function compactFile() {
    if (!filePath || compacting) return false;
    compacting = true;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const active = Array.from(entries.values());
      const content = active.map((r) => serializeWithChecksum(r)).join('');
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, filePath);
      lineCount = active.length;
      fileBytes = Buffer.byteLength(content, 'utf8');
      lastWriteAt = new Date(now()).toISOString();
      return true;
    } catch (err) {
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

  function appendLine(rec) {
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
      recordPersistFailure(err, 'WRITE_FAILED');
      return { ok: false, error: String(err?.message || err), code: String(err?.code || 'WRITE_FAILED') };
    }
  }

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
          const rec = JSON.parse(line);
          if (!rec || !rec.scopedKey) continue;
          if (typeof rec.sha256 === 'string' && rec.sha256.length > 0) {
            const expected = computeRecordChecksum(rec);
            if (rec.sha256 !== expected) {
              corruptCount += 1;
              continue;
            }
          } else {
            rec.legacy_unverified = true;
            legacyCount += 1;
          }
          if (currentTime - Number(rec.updatedAt || 0) <= ttl) {
            entries.set(rec.scopedKey, rec);
          }
        } catch {
          corruptCount += 1;
        }
      }
      if (legacyCount > 0) {
        warn(`idempotency_ledger loaded ${legacyCount} legacy_unverified line(s) without sha256 checksum`);
      }
      if (corruptCount > 0) {
        warn(`idempotency_ledger skipped ${corruptCount} corrupted/checksum-mismatched line(s)`);
      }
      sweep(currentTime);
      if (legacyCount > 0 || corruptCount > 0 || (lineCount >= 20 && lineCount > Math.max(1, entries.size) * 2)) {
        compactFile();
      }
    } catch (err) {
      warn(`idempotency_ledger load failed: ${err?.message || err}`);
    }
  }

  function makeScopedKey({ authIdentity = 'anon', channelId = '', endpoint = '', idempotencyKey = '' }) {
    return `${authIdentity}|${channelId}|${endpoint}|${idempotencyKey}`;
  }

  /**
   * Check whether a scoped key is already recorded.
   * Returns { action: 'proceed' | 'conflict_payload' | 'duplicate' | 'proceed_synthetic', record?, writeOk? }.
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
    const writeRes = appendLine(record);
    if (writeRes.ok) {
      entries.set(scopedKey, record);
      if (entries.size > limit) sweep(currentTime);
    }
    return { action: 'proceed', scopedKey, record, writeOk: writeRes.ok, writeError: writeRes.error, writeErrorCode: writeRes.code };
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
    return `syn_${sha256Hex(`${lineage}|${tool_call_id}|${args_hash}`).slice(0, 24)}`;
  }

  function getStatus() {
    sweep(now());
    return {
      persistent: Boolean(filePath),
      status: !filePath ? 'memory' : latched ? 'latched' : compacting ? 'recovering' : 'intact',
      latched,
      recordCount: entries.size,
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
    begin,
    update,
    get,
    makeScopedKey,
    deriveSyntheticToken,
    compact: compactFile,
    getStatus,
    getWarnings: () => [...warnings],
    size: () => entries.size,
  };
}
