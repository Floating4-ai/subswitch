import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { canonicalJson } from './idempotency.mjs';

export const FORBIDDEN_CALLER_KEYS = new Set([
  'api_base',
  'base_url',
  'baseurl',
  'apibase',
  'api_key',
  'apikey',
  'api_keys',
  'apikeys',
  'credential_name',
  'credentialname',
  'credential_id',
  'credentialid',
  'fallbacks',
  'model_list',
  'modellist',
  'endpoint_url',
  'upstream_url',
]);

const FORBIDDEN_HEADER_NAMES = new Set([
  'api-base',
  'api_base',
  'x-api-base',
  'base-url',
  'base_url',
  'x-base-url',
  'x-upstream-url',
  'x-endpoint-url',
  'x-credential-name',
  'credential-name',
  'x-api-key-override',
]);

const URL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)/i;
const BRACKET_KEY_RE = /\[([^\]]+)\]/g;
const GENESIS_HASH = '0'.repeat(64);

/**
 * Extract normalized key segments including bracket notation (e.g. "metadata[api_base]").
 */
function extractKeyTokens(rawKey) {
  const s = String(rawKey || '').trim().toLowerCase();
  if (!s) return [];
  const out = [s];
  const base = s.split('[')[0].trim();
  if (base) out.push(base);
  let m;
  BRACKET_KEY_RE.lastIndex = 0;
  while ((m = BRACKET_KEY_RE.exec(s)) !== null) {
    const inner = m[1].trim().toLowerCase();
    if (inner) out.push(inner);
  }
  return out;
}

export function isForbiddenCallerKey(rawKey) {
  for (const tok of extractKeyTokens(rawKey)) {
    if (FORBIDDEN_CALLER_KEYS.has(tok)) return true;
  }
  return false;
}

/**
 * Reject URL-valued model identifiers (e.g. "http://attacker.tld/v1", "//host/model").
 */
export function isUrlValuedModel(model) {
  const s = String(model || '').trim();
  if (!s) return false;
  return URL_SCHEME_RE.test(s);
}

/**
 * Pure recursive scanner across JSON body objects/arrays, query params, path segments, and headers.
 * Returns { ok: boolean, violations: Array<{ surface, path, key }> }.
 */
export function scanCallerRequest({
  body = null,
  query = null,
  pathSegments = [],
  headers = null,
  maxDepth = 16,
  maxNodes = 2000,
} = {}) {
  const violations = [];
  let visited = 0;

  function scanValue(val, curPath, depth) {
    if (val === null || val === undefined || typeof val !== 'object') return;
    if (depth > maxDepth || visited >= maxNodes) return;
    visited += 1;

    if (Array.isArray(val)) {
      for (let i = 0; i < val.length && visited < maxNodes; i += 1) {
        scanValue(val[i], `${curPath}[${i}]`, depth + 1);
      }
      return;
    }

    for (const [k, v] of Object.entries(val)) {
      if (isForbiddenCallerKey(k)) {
        violations.push({ surface: 'body', path: curPath ? `${curPath}.${k}` : k, key: k });
      }
      scanValue(v, curPath ? `${curPath}.${k}` : k, depth + 1);
    }
  }

  if (body && typeof body === 'object') {
    if (typeof body.model === 'string' && isUrlValuedModel(body.model)) {
      violations.push({ surface: 'body', path: 'model', key: 'model_url_scheme' });
    }
    scanValue(body, '', 0);
  }

  if (query && typeof query === 'object') {
    const entries = query instanceof URLSearchParams ? Array.from(query.entries()) : Object.entries(query);
    for (const [k] of entries) {
      if (isForbiddenCallerKey(k)) {
        violations.push({ surface: 'query', path: k, key: k });
      }
    }
  }

  if (Array.isArray(pathSegments)) {
    for (let i = 0; i < pathSegments.length; i += 1) {
      const seg = String(pathSegments[i] || '');
      let decoded = seg;
      try { decoded = decodeURIComponent(seg); } catch {}
      if (isForbiddenCallerKey(decoded) || isUrlValuedModel(decoded)) {
        violations.push({ surface: 'path', path: `segment[${i}]`, key: decoded });
      }
    }
  }

  if (headers && typeof headers === 'object') {
    for (const rawName of Object.keys(headers)) {
      const lower = String(rawName || '').trim().toLowerCase();
      if (FORBIDDEN_HEADER_NAMES.has(lower) || isForbiddenCallerKey(lower)) {
        violations.push({ surface: 'header', path: lower, key: rawName });
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Strip forbidden destination/credential-shaped keys recursively from an object copy.
 */
export function stripForbiddenCallerKeys(value, { maxDepth = 16 } = {}, depth = 0) {
  if (value === null || value === undefined || typeof value !== 'object' || depth > maxDepth) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenCallerKeys(item, { maxDepth }, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isForbiddenCallerKey(k)) continue;
    out[k] = stripForbiddenCallerKeys(v, { maxDepth }, depth + 1);
  }
  return out;
}

/**
 * Classify whether an IPv4 or IPv6 literal belongs to loopback, RFC1918,
 * link-local, unspecified, or IPv6 unique-local ranges.
 */
export function isPrivateOrSpecialIp(ip) {
  const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return true;

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1)
  if (raw.startsWith('::ffff:')) {
    const mapped = raw.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateOrSpecialIp(mapped);
  }

  if (net.isIPv4(raw)) {
    const parts = raw.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // RFC1918 10.0.0.0/8
    if (a === 127) return true; // loopback 127.0.0.0/8
    if (a === 169 && b === 254) return true; // link-local 169.254.0.0/16
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
    if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
    return false;
  }

  if (net.isIPv6(raw)) {
    if (raw === '::' || raw === '::1') return true;
    if (raw.startsWith('fc') || raw.startsWith('fd')) return true; // fc00::/7 ULA
    if (/^fe[89ab]/.test(raw)) return true; // fe80::/10 link-local
    return false;
  }

  return true;
}

export function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (net.isIP(h)) return isPrivateOrSpecialIp(h);
  return false;
}

/**
 * Create a DNS-pinning http/https Agent whose lookup resolves once, validates the IP
 * when allowPrivate is false, and pins the connection to that single IP to prevent
 * DNS rebinding TOCTOU. Host header and TLS SNI remain intact.
 */
export function createPinnedAgent({
  protocol = 'https:',
  allowPrivate = false,
  lookupImpl = dns.lookup,
  keepAlive = true,
} = {}) {
  const lookup = (hostname, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'object' && opts !== null ? { ...opts, all: false } : { all: false };
    lookupImpl(hostname, options, (err, address, family) => {
      if (err) return callback(err);
      const addr = typeof address === 'string' ? address : address?.address;
      const fam = typeof address === 'object' && address?.family ? address.family : family;
      if (!allowPrivate && isPrivateOrSpecialIp(addr)) {
        const blocked = new Error(`Blocked outbound connection to private/special IP: ${addr}`);
        blocked.code = 'SSRF_BLOCKED_PRIVATE_IP';
        return callback(blocked);
      }
      return callback(null, addr, fam);
    });
  };
  return protocol === 'http:'
    ? new http.Agent({ keepAlive, lookup })
    : new https.Agent({ keepAlive, lookup });
}

/**
 * Create a hash-chained append-only audit log for security-relevant mutations.
 * Each line: { ts, actor, action, target, details?, prevHash, hash }
 * hash = sha256(prevHash + canonicalJson(entryWithoutHash))
 */
export function createAuditLog({
  filePath = '',
  now = () => Date.now(),
  maxMemoryEntries = 500,
} = {}) {
  const memoryEntries = [];
  let prevHash = GENESIS_HASH;

  if (filePath && fs.existsSync(filePath)) {
    try {
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && typeof rec.hash === 'string') {
            prevHash = rec.hash;
            memoryEntries.push(rec);
            if (memoryEntries.length > maxMemoryEntries) memoryEntries.shift();
          }
        } catch {}
      }
    } catch {}
  }

  function record({ actor = 'system', action = '', target = '', details = null } = {}) {
    const base = {
      ts: new Date(now()).toISOString(),
      actor: String(actor || 'system'),
      action: String(action || ''),
      target: String(target || ''),
      ...(details && typeof details === 'object' ? { details } : {}),
      prevHash,
    };
    const hash = crypto
      .createHash('sha256')
      .update(prevHash + canonicalJson(base))
      .digest('hex');
    const entry = { ...base, hash };
    prevHash = hash;
    memoryEntries.push(entry);
    if (memoryEntries.length > maxMemoryEntries) memoryEntries.shift();

    if (filePath) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {}
    }
    return entry;
  }

  function verifyChain(entries = memoryEntries) {
    let expectedPrev = GENESIS_HASH;
    for (let i = 0; i < entries.length; i += 1) {
      const rec = entries[i];
      if (!rec || typeof rec !== 'object') return { ok: false, brokenAt: i, reason: 'invalid_entry' };
      if (rec.prevHash !== expectedPrev) return { ok: false, brokenAt: i, reason: 'prev_hash_mismatch' };
      const { hash, ...withoutHash } = rec;
      const computed = crypto
        .createHash('sha256')
        .update(expectedPrev + canonicalJson(withoutHash))
        .digest('hex');
      if (hash !== computed) return { ok: false, brokenAt: i, reason: 'hash_mismatch' };
      expectedPrev = hash;
    }
    return { ok: true, count: entries.length, headHash: expectedPrev };
  }

  return {
    record,
    verifyChain,
    getEntries: () => memoryEntries.slice(),
    headHash: () => prevHash,
  };
}

/**
 * Build the Section 3 trust-boundary report for `node src/server.mjs --check`.
 */
export function buildTrustBoundaryReport(config = {}, { env = process.env } = {}) {
  const providers = Array.isArray(config.providers) ? config.providers : [];
  const lanes = Array.isArray(config.lanes) ? config.lanes : [];
  const taskRules = Array.isArray(config.taskRules) ? config.taskRules : [];

  const credentialBearingTargets = [];
  const privateNetworkTargets = [];

  for (const prov of providers) {
    if (!prov || typeof prov !== 'object') continue;
    const baseUrl = String(prov.baseUrl || '').trim();
    const keySources = [];
    if (Array.isArray(prov.apiKeys) && prov.apiKeys.length > 0) {
      for (const k of prov.apiKeys) {
        if (k?.env) keySources.push(k.env);
        else if (k?.key) keySources.push(`inline:${k.id || 'key'}`);
      }
    } else if (prov.apiKeyEnv) {
      keySources.push(prov.apiKeyEnv);
    }

    const configuredKeys = keySources.filter((src) => src.startsWith('inline:') || Boolean(env?.[src]));
    if (keySources.length > 0) {
      credentialBearingTargets.push({
        provider: prov.id,
        baseUrl: baseUrl || '(unset)',
        keySources,
        configuredCount: configuredKeys.length,
      });
    }

    if (baseUrl) {
      try {
        const u = new URL(baseUrl);
        if (isPrivateOrLocalHostname(u.hostname)) {
          privateNetworkTargets.push({
            provider: prov.id,
            hostname: u.hostname,
            baseUrl,
            note: 'operator-declared config target (allowed)',
          });
        }
      } catch {}
    }
  }

  const callerInfluencableRoutes = lanes.map((lane) => ({
    channel: lane.id,
    aliases: Array.isArray(lane.aliases) ? lane.aliases : [],
    taskOverridesCount: lane.taskOverrides && typeof lane.taskOverrides === 'object'
      ? Object.keys(lane.taskOverrides).length
      : 0,
  }));

  return {
    credentialBearingTargets,
    callerInfluencableRoutes,
    taskRulesCount: taskRules.length,
    privateNetworkTargets,
  };
}

/**
 * Stream-verify a hash-chained audit JSONL file line-by-line.
 * Returns { ok, exitCode, count, brokenAt?, reason?, error? }.
 * Exit codes: 0 = valid, 1 = tamper/chain break, 2 = unreadable/corrupt.
 */
export function verifyAuditLogFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, exitCode: 2, count: 0, error: `Audit file not found: ${filePath || '(empty)'}` };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { ok: false, exitCode: 2, count: 0, error: `Cannot read audit file: ${err?.message || err}` };
  }
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let expectedPrev = GENESIS_HASH;
  for (let i = 0; i < lines.length; i += 1) {
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch {
      return { ok: false, exitCode: 2, count: i, brokenAt: i, reason: 'invalid_json' };
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      return { ok: false, exitCode: 1, count: i, brokenAt: i, reason: 'invalid_entry' };
    }
    if (rec.prevHash !== expectedPrev) {
      return { ok: false, exitCode: 1, count: i, brokenAt: i, reason: 'prev_hash_mismatch' };
    }
    const { hash, ...withoutHash } = rec;
    const computed = crypto
      .createHash('sha256')
      .update(expectedPrev + canonicalJson(withoutHash))
      .digest('hex');
    if (hash !== computed) {
      return { ok: false, exitCode: 1, count: i, brokenAt: i, reason: 'hash_mismatch' };
    }
    expectedPrev = hash;
  }
  return { ok: true, exitCode: 0, count: lines.length, lastHash: expectedPrev };
}
