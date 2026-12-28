/**
 * Grounded documentation assistant helpers for SUB/SWITCH v4.0.
 *
 * Pure functions only — no network calls, no database, no new credentials.
 * Reuses the proxy's existing executeLaneRequest() and validateConfig().
 */
import { verifyCitations } from './citation_check.mjs';
import { validateConfig } from './validate.mjs';

export const ASSISTANT_SYSTEM_PROMPT = [
  'You are the SUB/SWITCH documentation assistant.',
  'Answer ONLY from the provided documentation context chunks.',
  'Cite chunk IDs verbatim in square brackets as [chunkId].',
  'Copy config key names and x-switch-* header names exactly as shown in context.',
  'If the provided context is insufficient to answer accurately, respond INSUFFICIENT_CONTEXT and nothing else.',
].join('\n');

export const SUGGEST_CONFIG_SYSTEM_PROMPT = [
  'You are the SUB/SWITCH configuration assistant.',
  'Return ONLY a single valid JSON object representing a scoped config patch (allowed top-level keys: lanes, taskRules, policy, modelCapabilities, admission, localFallback, defaultCooldownMs, quotaCooldownMs, maxQuotaCooldownMs, alignDailyQuotaToUtcReset, cooldownOn503, cooldown503Ms, maxEvents, features).',
  'Do not include markdown code fences, prose, or secret API key values.',
  'If the context is insufficient to produce a valid patch, respond INSUFFICIENT_CONTEXT and nothing else.',
].join('\n');

const ALLOWED_PATCH_KEYS = new Set([
  'lanes',
  'taskRules',
  'policy',
  'modelCapabilities',
  'admission',
  'localFallback',
  'defaultCooldownMs',
  'quotaCooldownMs',
  'maxQuotaCooldownMs',
  'alignDailyQuotaToUtcReset',
  'cooldownOn503',
  'cooldown503Ms',
  'maxEvents',
  'features',
]);

export function buildAskMessages(query, chunks) {
  const ctx = (Array.isArray(chunks) ? chunks : []).map((c) => (
    `[${c.chunkId}] (${c.heading})\n${c.text}`
  )).join('\n\n---\n\n');
  return [
    { role: 'system', content: ASSISTANT_SYSTEM_PROMPT },
    { role: 'user', content: `Context:\n${ctx}\n\nQuestion: ${String(query || '').trim()}` },
  ];
}

export function buildSuggestConfigMessages(description, chunks) {
  const ctx = (Array.isArray(chunks) ? chunks : []).map((c) => (
    `[${c.chunkId}] (${c.heading})\n${c.text}`
  )).join('\n\n---\n\n');
  return [
    { role: 'system', content: SUGGEST_CONFIG_SYSTEM_PROMPT },
    { role: 'user', content: `Context:\n${ctx}\n\nDesired configuration change: ${String(description || '').trim()}` },
  ];
}

export function shapeAskResponse({ answerText, chunks, index, decision = {}, cost = {}, degraded = 'none' }) {
  const publicChunks = (Array.isArray(chunks) ? chunks : []).map((c) => ({
    chunkId: c.chunkId,
    score: c.score,
    heading: c.heading,
    path: c.path,
    kind: c.kind,
    text: c.text,
  }));

  if (degraded === 'search_only') {
    return {
      status: 'search_only',
      answer: null,
      strippedAnswer: null,
      citations: [],
      citationVerified: false,
      unverifiedReason: null,
      insufficient: false,
      degraded: 'search_only',
      chunks: publicChunks,
      decision,
      cost,
    };
  }

  const check = verifyCitations(answerText, chunks, index);
  if (check.insufficient) {
    return {
      status: 'insufficient_context',
      answer: null,
      strippedAnswer: null,
      citations: [],
      citationVerified: false,
      unverifiedReason: 'insufficient_context',
      insufficient: true,
      degraded,
      chunks: publicChunks,
      decision,
      cost,
    };
  }

  return {
    status: 'ok',
    answer: String(answerText || '').trim(),
    strippedAnswer: check.strippedAnswer,
    citations: check.citations,
    citationVerified: check.verified,
    unverifiedReason: check.unverifiedReason || null,
    insufficient: false,
    degraded,
    chunks: publicChunks,
    decision,
    cost,
  };
}

/**
 * Apply a scoped JSON patch onto a deep clone of `currentConfig` and validate atomically
 * via `validateConfig()`. Never mutates `currentConfig`.
 */
export function applyScopedConfigPatch(currentConfig, rawPatch, { env = null } = {}) {
  let patchObj = rawPatch;
  if (typeof rawPatch === 'string') {
    const cleaned = rawPatch.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    if (!cleaned || cleaned === 'INSUFFICIENT_CONTEXT') {
      return {
        ok: false,
        candidate: null,
        patch: null,
        validation: { ok: false, errors: ['Model returned INSUFFICIENT_CONTEXT or empty patch.'], warnings: [] },
      };
    }
    try {
      patchObj = JSON.parse(cleaned);
    } catch (err) {
      return {
        ok: false,
        candidate: null,
        patch: null,
        validation: { ok: false, errors: [`Patch is not valid JSON: ${err.message}`], warnings: [] },
      };
    }
  }

  if (!patchObj || typeof patchObj !== 'object' || Array.isArray(patchObj)) {
    return {
      ok: false,
      candidate: null,
      patch: null,
      validation: { ok: false, errors: ['Config patch must be a plain JSON object.'], warnings: [] },
    };
  }

  const disallowed = Object.keys(patchObj).filter((k) => !ALLOWED_PATCH_KEYS.has(k));
  if (disallowed.length > 0) {
    return {
      ok: false,
      candidate: null,
      patch: null,
      validation: { ok: false, errors: [`Disallowed top-level patch key(s): ${disallowed.join(', ')}`], warnings: [] },
    };
  }

  const clone = JSON.parse(JSON.stringify(currentConfig || {}));
  for (const [key, val] of Object.entries(patchObj)) {
    if (key === 'lanes' && Array.isArray(val)) {
      const mergedLanes = Array.isArray(clone.lanes) ? clone.lanes.slice() : [];
      for (const incoming of val) {
        if (!incoming || typeof incoming !== 'object' || !incoming.id) {
          mergedLanes.push(incoming);
          continue;
        }
        const idx = mergedLanes.findIndex((l) => String(l?.id || '').toLowerCase() === String(incoming.id).toLowerCase());
        if (idx >= 0) mergedLanes[idx] = { ...mergedLanes[idx], ...incoming };
        else mergedLanes.push(incoming);
      }
      clone.lanes = mergedLanes;
    } else if (val && typeof val === 'object' && !Array.isArray(val) && clone[key] && typeof clone[key] === 'object' && !Array.isArray(clone[key])) {
      clone[key] = { ...clone[key], ...val };
    } else {
      clone[key] = val;
    }
  }

  const validation = validateConfig(clone, { env });
  return {
    ok: validation.ok,
    candidate: clone,
    patch: patchObj,
    validation,
  };
}

function stripTransientFields(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const clone = JSON.parse(JSON.stringify(obj));
  if (clone.alerts && typeof clone.alerts === 'object') {
    delete clone.alerts.hasSmtpPass;
    delete clone.alerts.maskedSmtpPass;
    delete clone.alerts.smtpPass;
  }
  return clone;
}

/**
 * Deterministic LCS-based diff between two JSON objects (no external deps).
 * Strips UI-only masked alert fields so unrelated lines never shift.
 */
export function renderJsonDiff(beforeObj, afterObj) {
  const beforeLines = JSON.stringify(stripTransientFields(beforeObj), null, 2).split('\n');
  const afterLines = JSON.stringify(stripTransientFields(afterObj), null, 2).split('\n');
  const n = beforeLines.length;
  const m = afterLines.length;

  let prefix = 0;
  while (prefix < n && prefix < m && beforeLines[prefix] === afterLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && beforeLines[n - 1 - suffix] === afterLines[m - 1 - suffix]) suffix += 1;

  const aMid = beforeLines.slice(prefix, n - suffix);
  const bMid = afterLines.slice(prefix, m - suffix);
  if (aMid.length === 0 && bMid.length === 0) {
    return '--- current/config.json\n+++ suggested/config.json\n(no changes)';
  }

  const out = ['--- current/config.json', '+++ suggested/config.json'];
  if (prefix > 0) {
    const start = Math.max(0, prefix - 2);
    for (let i = start; i < prefix; i += 1) out.push(`  ${beforeLines[i]}`);
  }

  const rows = aMid.length;
  const cols = bMid.length;
  const dp = Array.from({ length: rows + 1 }, () => new Uint16Array(cols + 1));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      if (aMid[i] === bMid[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (aMid[i] === bMid[j]) {
      out.push(`  ${aMid[i]}`);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push(`- ${aMid[i]}`);
      i += 1;
    } else {
      out.push(`+ ${bMid[j]}`);
      j += 1;
    }
  }
  while (i < rows) { out.push(`- ${aMid[i]}`); i += 1; }
  while (j < cols) { out.push(`+ ${bMid[j]}`); j += 1; }

  if (suffix > 0) {
    const end = Math.min(suffix, 2);
    for (let k = 0; k < end; k += 1) out.push(`  ${beforeLines[n - suffix + k]}`);
  }
  return out.join('\n');
}
