import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeCascadeConfig } from './cascade.mjs';

export const SAFE_LABEL_RE = /^[a-z][a-z0-9._-]{0,23}$/i;
export const KEY_PREFIX_RE = /^(sk-|sk_|gsk_|sk-ant-|sk-or-|AIza|cf-|hf_|glpat-)/i;

function hashCredentialMaterial(val) {
  return `k_${crypto.createHash('sha256').update(String(val)).digest('hex').slice(0, 8)}`;
}

/**
 * Layer 2 sanitizer: preserve safe operator labels, hash everything else deterministically.
 */
export function safeCredentialId(val) {
  const s = String(val || '').trim();
  if (!s) return 'default';
  if (SAFE_LABEL_RE.test(s) && !KEY_PREFIX_RE.test(s)) return s;
  return hashCredentialMaterial(s);
}

/**
 * Layer 1 credential ID derivation: explicit IDs go through safeCredentialId();
 * raw API keys always hash to k_<sha256[:8]>.
 */
export function deriveCredentialId(apiKey, explicitId = '') {
  const cleanId = String(explicitId || '').trim();
  if (cleanId) return safeCredentialId(cleanId);
  const raw = String(apiKey || '').trim();
  if (!raw) return 'default';
  return hashCredentialMaterial(raw);
}

/**
 * Clamp and strip disallowed characters from session affinity keys before logging/export.
 */
export function sanitizeAffinityKey(val) {
  return String(val || '')
    .replace(/[^a-zA-Z0-9._ -]/g, '')
    .trim()
    .slice(0, 64);
}

export const BUILTIN_PROVIDERS = [
  {
    id: 'gemini',
    label: 'Gemini',
    type: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GOOGLE_GENERATIVE_AI_API_KEY',
    color: '#60a5fa',
    quirks: {},
  },
  {
    id: 'groq',
    label: 'Groq',
    type: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    color: '#fb923c',
    quirks: { dropResponseFormatWithTools: true },
  },
  {
    id: 'openai',
    label: 'OpenAI',
    type: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    color: '#34d399',
    quirks: {},
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    type: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    color: '#c084fc',
    quirks: {},
  },
  {
    id: 'cloudflare',
    label: 'Cloudflare',
    type: 'cloudflare',
    baseUrl: '',
    apiKeyEnv: 'CLOUDFLARE_API_TOKEN',
    accountIdEnv: 'CLOUDFLARE_ACCOUNT_ID',
    color: '#f59e0b',
    quirks: {},
  },
];

export function readEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const result = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    result[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return result;
}

export function writeEnvFile(filePath, updates) {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').split(/\r?\n/) : [];
  const seen = new Set();
  const out = [];
  for (const line of existing) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || eq === -1) {
      out.push(line);
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    if (Object.hasOwn(updates, key)) {
      out.push(`${key}=${updates[key]}`);
      seen.add(key);
    } else {
      out.push(line);
    }
  }
  for (const [key, val] of Object.entries(updates)) {
    if (!seen.has(key)) out.push(`${key}=${val}`);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${out.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readJsonFile(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function normalizeSlug(value, fallback = 'lane') {
  const s = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || fallback;
}

export function normalizeOllamaBaseUrl(url) {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.endsWith('/v1') || clean.includes('/v1/')) return clean;
  return `${clean}/v1`;
}

function normalizeStrategy(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'priority') return 'priority';
  if (s === 'round_robin') return 'round_robin';
  if (s === 'cheapest_healthy') return 'cheapest_healthy';
  if (s === 'fastest_healthy') return 'fastest_healthy';
  if (s === 'quota_headroom') return 'quota_headroom';
  if (s === 'cascade') return 'cascade';
  return 'auto';
}

function normalizeOnExhausted(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'return_503' || s === '503') return 'return_503';
  return 'fallback_local';
}

function normalizeCapabilityPolicy(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'strict') return 'strict';
  return 'best-effort';
}

function normalizeModelCapabilities(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [model, caps] of Object.entries(raw)) {
    const key = String(model || '').trim();
    if (!key || !caps || typeof caps !== 'object') continue;
    const entry = {};
    if (typeof caps.supportsTools === 'boolean') entry.supportsTools = caps.supportsTools;
    if (typeof caps.supportsJson === 'boolean') entry.supportsJson = caps.supportsJson;
    if (Number.isFinite(Number(caps.contextWindow)) && Number(caps.contextWindow) > 0) {
      entry.contextWindow = Math.round(Number(caps.contextWindow));
    }
    if (Object.keys(entry).length > 0) out[key] = entry;
  }
  return out;
}

function splitCsv(val) {
  if (Array.isArray(val)) return val.map((s) => String(s || '').trim()).filter(Boolean);
  return String(val || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function normalizeTaskRule(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const pattern = String(raw.pattern || '').trim();
  if (!pattern) return null;
  const id = normalizeSlug(raw.id || raw.label || `rule-${idx + 1}`, `rule-${idx + 1}`);
  const matchField = ['system', 'messages', 'tools', 'any'].includes(String(raw.matchField || '').trim())
    ? String(raw.matchField).trim()
    : 'messages';
  return {
    id,
    pattern,
    lane: String(raw.lane || '').trim(),
    label: String(raw.label || '').trim(),
    matchField,
    ...(raw.regex === true ? { regex: true } : {}),
    enabled: raw.enabled !== false,
  };
}

export function normalizeTestPreset(p, idx = 0) {
  if (!p || typeof p !== 'object') return null;
  const id = normalizeSlug(p.id || p.label || `preset-${idx + 1}`, `preset-${idx + 1}`);
  const label = String(p.label || id).trim();
  const payload = p.payload && typeof p.payload === 'object' ? p.payload : null;
  if (!payload) return null;
  return { id, label, payload };
}

export const PROVIDER_COLOR_PALETTE = [
  '#2dd4bf',
  '#f472b6',
  '#a78bfa',
  '#38bdf8',
  '#4ade80',
  '#fbbf24',
  '#f87171',
  '#818cf8',
];

const RESERVED_STATUS_HUE_BANDS = [
  [0, 14],
  [348, 360],
  [34, 56],
  [140, 168],
];

function circularHueDistance(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Extract HSL hue (0-360) from a #rrggbb/#rgb hex string, or null if invalid/achromatic. */
export function hexToHue(hex) {
  const raw = String(hex || '').trim().replace(/^#/, '');
  if (!/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw)) return null;
  const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta < 0.08) return null;
  let h = 0;
  if (max === r) h = ((g - b) / delta) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h = Math.round(h * 60);
  return h < 0 ? h + 360 : h;
}

/** Convert HSL (h: 0-360, s/l: 0-100) to #rrggbb hex. */
export function hslToHex(h, s, l) {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(100, s)) / 100;
  const lig = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  let r = 0; let g = 0; let b = 0;
  if (hue < 60) { r = c; g = x; }
  else if (hue < 120) { r = x; g = c; }
  else if (hue < 180) { g = c; b = x; }
  else if (hue < 240) { g = x; b = c; }
  else if (hue < 300) { r = x; b = c; }
  else { r = c; b = x; }
  const toHex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function isInReservedStatusBand(hue) {
  return RESERVED_STATUS_HUE_BANDS.some(([lo, hi]) => hue >= lo && hue <= hi);
}

export const CHANNEL_COLOR_PALETTE = [
  '#38bdf8', // sky blue
  '#f472b6', // rose pink
  '#a78bfa', // violet
  '#2dd4bf', // teal
  '#fb7185', // coral
  '#818cf8', // indigo
  '#e879f9', // orchid
  '#67e8f9', // cyan
  '#f9a8d4', // blush
  '#93c5fd', // ice blue
];

/**
 * Pick a dark-theme readable color that is perceptually distinct from already-assigned
 * colors, preferring curated non-status palette entries before falling back to HSL spacing.
 */
export function pickDistinctColor(existingColors = [], { saturation = 72, lightness = 68 } = {}) {
  const usedHues = [];
  const usedSet = new Set();
  for (const c of existingColors) {
    const clean = String(c || '').trim().toLowerCase();
    if (clean) usedSet.add(clean);
    const h = hexToHue(c);
    if (h !== null) usedHues.push(h);
  }
  if (usedHues.length === 0) return CHANNEL_COLOR_PALETTE[0];

  const unused = CHANNEL_COLOR_PALETTE.filter((c) => !usedSet.has(c.toLowerCase()));
  if (unused.length > 0) {
    let bestColor = unused[0];
    let bestMinDist = -1;
    for (const hex of unused) {
      const ch = hexToHue(hex);
      if (ch === null) continue;
      let minDist = 180;
      for (const uh of usedHues) {
        const d = circularHueDistance(ch, uh);
        if (d < minDist) minDist = d;
      }
      if (minDist > bestMinDist) {
        bestMinDist = minDist;
        bestColor = hex;
      }
    }
    return bestColor;
  }

  let bestHue = 205;
  let bestScore = -Infinity;
  for (let candidate = 0; candidate < 360; candidate += 5) {
    let minDist = 180;
    for (const uh of usedHues) {
      const d = circularHueDistance(candidate, uh);
      if (d < minDist) minDist = d;
    }
    const penalty = isInReservedStatusBand(candidate) ? 35 : 0;
    const score = minDist - penalty;
    if (score > bestScore) {
      bestScore = score;
      bestHue = candidate;
    }
  }
  return hslToHex(bestHue, saturation, lightness);
}

export function generateProviderColor(id, existingColors = []) {
  if (Array.isArray(existingColors) && existingColors.length > 0) {
    return pickDistinctColor(existingColors);
  }
  const s = String(id || '').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < s.length; i += 1) {
    hash = ((hash << 5) - hash) + s.charCodeAt(i);
    hash |= 0;
  }
  return PROVIDER_COLOR_PALETTE[Math.abs(hash) % PROVIDER_COLOR_PALETTE.length];
}

function normalizeApiKeys(rawKeys) {
  if (!Array.isArray(rawKeys)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawKeys.length; i += 1) {
    const entry = rawKeys[i];
    if (!entry || typeof entry !== 'object') continue;
    const id = normalizeSlug(entry.id || `key-${i + 1}`, `key-${i + 1}`);
    const env = typeof entry.env === 'string' ? entry.env.trim() : '';
    const key = typeof entry.key === 'string' ? entry.key.trim() : '';
    if (!env && !key) continue;
    const dedup = `${id}|${env}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push({ id, ...(env ? { env } : {}), ...(key ? { key } : {}) });
  }
  return out;
}

function normalizeModelPricing(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [model, entry] of Object.entries(raw)) {
    const key = String(model || '').trim();
    if (!key || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const inputPer1M = Number(entry.inputPer1M);
    const outputPer1M = Number(entry.outputPer1M);
    const cacheReadPer1M = Number(entry.cacheReadPer1M);
    const cacheWritePer1M = Number(entry.cacheWritePer1M);
    const hasIn = entry.inputPer1M !== undefined && Number.isFinite(inputPer1M) && inputPer1M >= 0;
    const hasOut = entry.outputPer1M !== undefined && Number.isFinite(outputPer1M) && outputPer1M >= 0;
    const hasCacheRead = entry.cacheReadPer1M !== undefined && Number.isFinite(cacheReadPer1M) && cacheReadPer1M >= 0;
    const hasCacheWrite = entry.cacheWritePer1M !== undefined && Number.isFinite(cacheWritePer1M) && cacheWritePer1M >= 0;
    if (!hasIn && !hasOut && !hasCacheRead && !hasCacheWrite) continue;
    out[key] = {
      inputPer1M: hasIn ? inputPer1M : 0,
      outputPer1M: hasOut ? outputPer1M : 0,
      ...(hasCacheRead ? { cacheReadPer1M } : {}),
      ...(hasCacheWrite ? { cacheWritePer1M } : {}),
    };
  }
  return out;
}

export function normalizeProvider(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = normalizeSlug(raw.id || raw.label, '');
  if (!id) return null;
  const builtin = BUILTIN_PROVIDERS.find((b) => b.id === id);
  const type = raw.type || builtin?.type || 'openai';
  const rawColor = String(raw.color || '').trim();
  const color = (rawColor && rawColor !== '#9aa4b2')
    ? rawColor
    : (builtin?.color || generateProviderColor(id));
  const apiKeys = normalizeApiKeys(raw.apiKeys);
  const maxCredentialAttempts = Number.isFinite(Number(raw.maxCredentialAttempts)) && Number(raw.maxCredentialAttempts) >= 1
    ? Math.floor(Number(raw.maxCredentialAttempts))
    : undefined;
  return {
    id,
    label: String(raw.label || builtin?.label || id).trim(),
    type: ['gemini', 'cloudflare', 'openai'].includes(type) ? type : 'openai',
    baseUrl: String(raw.baseUrl ?? builtin?.baseUrl ?? '').trim().replace(/\/+$/, ''),
    apiKeyEnv: String(raw.apiKeyEnv ?? builtin?.apiKeyEnv ?? `${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`).trim(),
    ...(apiKeys.length > 0 ? { apiKeys } : {}),
    ...(maxCredentialAttempts ? { maxCredentialAttempts } : {}),
    ...(raw.quotaLimits && typeof raw.quotaLimits === 'object' && !Array.isArray(raw.quotaLimits)
      ? { quotaLimits: raw.quotaLimits }
      : {}),
    accountIdEnv: raw.accountIdEnv || builtin?.accountIdEnv || '',
    color,
    quirks: {
      dropResponseFormatWithTools: Boolean(raw.quirks?.dropResponseFormatWithTools ?? builtin?.quirks?.dropResponseFormatWithTools),
    },
  };
}

function normalizeToolPolicy(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw)
    ? raw
    : (typeof raw === 'object' && raw.name ? [raw] : []);
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim();
    if (!name) continue;
    const entry = { name };
    if (item.argsSchema && typeof item.argsSchema === 'object' && !Array.isArray(item.argsSchema)) {
      entry.argsSchema = item.argsSchema;
    }
    if (item.replay === 'cached' || item.replay === 'off') entry.replay = item.replay;
    out.push(entry);
  }
  return out;
}

export function normalizeLane(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const id = normalizeSlug(raw.id || raw.label || `lane-${idx + 1}`, `lane-${idx + 1}`);
  const label = String(raw.label || id).trim();
  const models = splitCsv(raw.models);
  const aliases = splitCsv(raw.aliases).filter((a) => a.toLowerCase() !== id.toLowerCase());
  const f = raw.features && typeof raw.features === 'object' ? raw.features : {};
  const taskOverrides = {};
  if (raw.taskOverrides && typeof raw.taskOverrides === 'object') {
    for (const [k, v] of Object.entries(raw.taskOverrides)) {
      const mk = String(k || '').trim();
      const mv = String(v || '').trim();
      if (mk && mv) taskOverrides[mk] = mv;
    }
  }
  const testPresets = Array.isArray(raw.testPresets)
    ? raw.testPresets.map((p, i) => normalizeTestPreset(p, i)).filter(Boolean)
    : [];

  return {
    id,
    label,
    bus: String(raw.bus || '').trim(),
    color: String(raw.color || '').trim(),
    isDefault: Boolean(raw.isDefault),
    aliases,
    models,
    strategy: normalizeStrategy(raw.strategy),
    onExhausted: normalizeOnExhausted(raw.onExhausted),
    capabilityPolicy: normalizeCapabilityPolicy(raw.capabilityPolicy),
    modelCapabilities: normalizeModelCapabilities(raw.modelCapabilities),
    ...(raw.responseSchema && typeof raw.responseSchema === 'object' && !Array.isArray(raw.responseSchema)
      ? { responseSchema: raw.responseSchema }
      : {}),
    ...(Number.isFinite(Number(raw.contextFloor)) && Number(raw.contextFloor) > 0
      ? { contextFloor: Math.round(Number(raw.contextFloor)) }
      : {}),
    ...(Object.keys(normalizeModelPricing(raw.modelPricing)).length > 0
      ? { modelPricing: normalizeModelPricing(raw.modelPricing) }
      : {}),
    ...(Number.isFinite(Number(raw.maxAttempts)) && Number(raw.maxAttempts) >= 1
      ? { maxAttempts: Math.floor(Number(raw.maxAttempts)) }
      : {}),
    ...(raw.maxChainSpend !== undefined && Number.isFinite(Number(raw.maxChainSpend)) && Number(raw.maxChainSpend) >= 0
      ? { maxChainSpend: Number(raw.maxChainSpend) }
      : {}),
    ...(raw.maxFallbackCostMultiple !== undefined && Number.isFinite(Number(raw.maxFallbackCostMultiple)) && Number(raw.maxFallbackCostMultiple) > 0
      ? { maxFallbackCostMultiple: Number(raw.maxFallbackCostMultiple) }
      : {}),
    ...(raw.cascade && typeof raw.cascade === 'object' ? { cascade: normalizeCascadeConfig(raw.cascade) } : {}),
    ...(Number.isFinite(Number(raw.hedgeAfterMs)) && Number(raw.hedgeAfterMs) > 0 ? { hedgeAfterMs: Math.round(Number(raw.hedgeAfterMs)) } : {}),
    ...(raw.sessionAffinity === true ? { sessionAffinity: true } : {}),
    ...(splitCsv(raw.weakModels).some((m) => models.includes(m)) ? { weakModels: splitCsv(raw.weakModels).filter((m) => models.includes(m)) } : {}),
    ...(typeof raw.continuityPolicy === 'string' && ['preserve', 'best-effort', 'stateless-only'].includes(raw.continuityPolicy.toLowerCase())
      ? { continuityPolicy: raw.continuityPolicy.toLowerCase() }
      : {}),
    ...(normalizeToolPolicy(raw.toolPolicy).length > 0
      ? { toolPolicy: normalizeToolPolicy(raw.toolPolicy) }
      : {}),
    timeoutMs: Number.isFinite(Number(raw.timeoutMs)) && Number(raw.timeoutMs) >= 1000 ? Number(raw.timeoutMs) : 120_000,
    judgeModel: String(raw.judgeModel || '').trim(),
    features: {
      stripThoughtTags: f.stripThoughtTags !== false,
      spokenCleanup: Boolean(f.spokenCleanup),
      stripCloudflareResponseFormat: Boolean(f.stripCloudflareResponseFormat),
      normalizeResponseModel: Boolean(f.normalizeResponseModel),
      pinToolCallModel: Boolean(f.pinToolCallModel),
      enableAsyncJudge: Boolean(f.enableAsyncJudge),
    },
    taskOverrides,
    testPresets,
  };
}

export const MAX_QUOTA_COOLDOWN_TTL_MS = 86_400_000;

export function normalizeConfig(raw = {}) {
  const seenProv = new Set();
  const providers = [];
  for (const p of [...(Array.isArray(raw.providers) ? raw.providers : []), ...BUILTIN_PROVIDERS]) {
    const norm = normalizeProvider(p);
    if (!norm || seenProv.has(norm.id)) continue;
    seenProv.add(norm.id);
    providers.push(norm);
  }

  const seenLane = new Set();
  const lanes = [];
  const rawLanes = Array.isArray(raw.lanes) ? raw.lanes : [];
  for (let i = 0; i < rawLanes.length; i += 1) {
    const norm = normalizeLane(rawLanes[i], i);
    if (!norm || seenLane.has(norm.id)) continue;
    seenLane.add(norm.id);
    lanes.push(norm);
  }
  if (lanes.length === 0) {
    lanes.push(normalizeLane({
      id: 'default',
      label: 'Default',
      color: '#60a5fa',
      isDefault: true,
      models: ['gemini-3.1-flash-lite'],
      strategy: 'auto',
      onExhausted: 'fallback_local',
      timeoutMs: 120_000,
    }));
  }
  const hasDefault = lanes.some((l) => l.isDefault);
  if (!hasDefault) lanes[0].isDefault = true;
  let defaultSeen = false;
  for (const l of lanes) {
    if (l.isDefault) {
      if (defaultSeen) l.isDefault = false;
      defaultSeen = true;
    }
  }

  const assignedLaneColors = [];
  for (const l of lanes) {
    const rawC = String(l.color || '').trim();
    if (rawC && rawC !== '#9aa4b2') {
      assignedLaneColors.push(rawC);
    }
  }
  const provColors = providers.map((p) => p.color).filter(Boolean);
  for (const l of lanes) {
    const rawC = String(l.color || '').trim();
    if (!rawC || rawC === '#9aa4b2') {
      l.color = pickDistinctColor([...provColors, ...assignedLaneColors]);
      assignedLaneColors.push(l.color);
    }
  }

  const taskRules = Array.isArray(raw.taskRules)
    ? raw.taskRules.map((r, i) => normalizeTaskRule(r, i)).filter(Boolean)
    : [];
  const lf = raw.localFallback && typeof raw.localFallback === 'object' ? raw.localFallback : {};
  const al = raw.alerts && typeof raw.alerts === 'object' ? raw.alerts : {};
  const rawAdm = raw.admission && typeof raw.admission === 'object' && !Array.isArray(raw.admission) ? raw.admission : {};
  const toNonNegInt = (v, fb = 0) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : fb);
  const admission = {
    maxGlobal: toNonNegInt(rawAdm.maxGlobal, 0),
    maxStream: toNonNegInt(rawAdm.maxStream, 0),
    maxNonStream: toNonNegInt(rawAdm.maxNonStream, 0),
    maxPerChannel: toNonNegInt(rawAdm.maxPerChannel, 0),
    maxQueueDepth: toNonNegInt(rawAdm.maxQueueDepth, 0),
    maxQueueWaitMs: Number.isFinite(Number(rawAdm.maxQueueWaitMs)) && Number(rawAdm.maxQueueWaitMs) >= 0
      ? Math.round(Number(rawAdm.maxQueueWaitMs))
      : 1000,
  };

  return {
    schemaVersion: 2,
    defaultCooldownMs: Number.isFinite(Number(raw.defaultCooldownMs)) && Number(raw.defaultCooldownMs) >= 1000
      ? Number(raw.defaultCooldownMs)
      : 60_000,
    quotaCooldownMs: Number.isFinite(Number(raw.quotaCooldownMs)) && Number(raw.quotaCooldownMs) >= 1000
      ? Math.round(Number(raw.quotaCooldownMs))
      : 3_600_000,
    maxQuotaCooldownMs: Number.isFinite(Number(raw.maxQuotaCooldownMs)) && Number(raw.maxQuotaCooldownMs) >= 1000
      ? Math.min(MAX_QUOTA_COOLDOWN_TTL_MS, Math.round(Number(raw.maxQuotaCooldownMs)))
      : MAX_QUOTA_COOLDOWN_TTL_MS,
    alignDailyQuotaToUtcReset: Boolean(raw.alignDailyQuotaToUtcReset),
    countDailyQuotaAsStress: Boolean(raw.countDailyQuotaAsStress),
    cooldownOn503: raw.cooldownOn503 !== false,
    cooldown503Ms: Number.isFinite(Number(raw.cooldown503Ms)) && Number(raw.cooldown503Ms) >= 1000
      ? Math.min(3_600_000, Math.round(Number(raw.cooldown503Ms)))
      : 30_000,
    maxEvents: Number.isFinite(Number(raw.maxEvents)) && Number(raw.maxEvents) >= 20
      ? Math.min(500, Math.round(Number(raw.maxEvents)))
      : 80,
    toolLedgerMaxEntries: Number.isFinite(Number(raw.toolLedgerMaxEntries)) && Number(raw.toolLedgerMaxEntries) >= 10
      ? Math.min(50_000, Math.round(Number(raw.toolLedgerMaxEntries)))
      : 2000,
    toolLedgerTtlMs: Number.isFinite(Number(raw.toolLedgerTtlMs)) && Number(raw.toolLedgerTtlMs) >= 1000
      ? Math.round(Number(raw.toolLedgerTtlMs))
      : 3_600_000,
    toolLedgerOrphanThresholdMs: Number.isFinite(Number(raw.toolLedgerOrphanThresholdMs)) && Number(raw.toolLedgerOrphanThresholdMs) >= 1000
      ? Math.round(Number(raw.toolLedgerOrphanThresholdMs))
      : 120_000,
    providers,
    localFallback: {
      enabled: lf.enabled !== false,
      baseUrl: normalizeOllamaBaseUrl(lf.baseUrl || ''),
      model: String(lf.model || '').trim(),
    },
    alerts: {
      enabled: Boolean(al.enabled),
      smtpHost: String(al.smtpHost || '').trim(),
      smtpPort: Number.isFinite(Number(al.smtpPort)) && Number(al.smtpPort) > 0 ? Number(al.smtpPort) : 587,
      smtpUser: String(al.smtpUser || '').trim(),
      from: String(al.from || '').trim(),
      to: String(al.to || '').trim(),
      dailyHour: Number.isFinite(Number(al.dailyHour)) ? Math.min(23, Math.max(0, Math.round(Number(al.dailyHour)))) : 8,
      criticalDebounceMin: Number.isFinite(Number(al.criticalDebounceMin)) ? Math.max(1, Math.round(Number(al.criticalDebounceMin))) : 30,
    },
    lanes,
    taskRules,
    admission,
    modelCapabilities: normalizeModelCapabilities(raw.modelCapabilities),
    ...(raw.catalogProvenance && typeof raw.catalogProvenance === 'object' ? { catalogProvenance: raw.catalogProvenance } : {}),
    ...(raw.statusMonitor && typeof raw.statusMonitor === 'object' ? { statusMonitor: raw.statusMonitor } : {}),
    ...(raw.policy && typeof raw.policy === 'object' && !Array.isArray(raw.policy) ? { policy: raw.policy } : {}),
    ...(raw.features && typeof raw.features === 'object' && !Array.isArray(raw.features) ? { features: raw.features } : {}),
  };
}

export function buildDefaultConfig() {
  return normalizeConfig({
    schemaVersion: 2,
    defaultCooldownMs: 60_000,
    cooldownOn503: true,
    countDailyQuotaAsStress: false,
    cooldown503Ms: 30_000,
    maxEvents: 80,
    providers: BUILTIN_PROVIDERS,
    localFallback: { enabled: false, baseUrl: '', model: '' },
    alerts: {
      enabled: false,
      smtpHost: '',
      smtpPort: 587,
      smtpUser: '',
      from: '',
      to: '',
      dailyHour: 8,
      criticalDebounceMin: 30,
    },
    taskRules: [],
    lanes: [
      {
        id: 'default',
        label: 'Default',
        bus: '',
        color: '#60a5fa',
        isDefault: true,
        aliases: [],
        models: ['gemini-3.1-flash-lite'],
        strategy: 'auto',
        onExhausted: 'fallback_local',
        timeoutMs: 120_000,
        features: {
          stripThoughtTags: true,
          spokenCleanup: false,
          stripCloudflareResponseFormat: false,
          normalizeResponseModel: false,
          pinToolCallModel: true,
          enableAsyncJudge: false,
        },
        taskOverrides: {},
        testPresets: [],
      },
    ],
  });
}

export function hasLegacyEnv(env = {}) {
  return Boolean(
    env.GEMINI_MODELS ||
    env.TAGGING_MODELS ||
    env.MUSIC_WATCH_MODELS ||
    env.CALL_ROUTING_JSON ||
    env.ROUTING_STRATEGY ||
    env.OLLAMA_BASE_URL ||
    env.SMTP_HOST ||
    env.ALERT_EMAIL_TO
  );
}

export function migrateLegacyEnvToConfig(env = {}) {
  const get = (k, fallback = '') => (env[k] !== undefined && env[k] !== '' ? env[k] : fallback);
  const requestTimeoutMs = Number(get('REQUEST_TIMEOUT_MS', 120_000)) || 120_000;
  const defaultCooldownMs = Number(get('DEFAULT_COOLDOWN_MS', 60_000)) || 60_000;

  let callRouting = {};
  const rawCr = get('CALL_ROUTING_JSON', '');
  if (rawCr.trim()) {
    try { callRouting = JSON.parse(rawCr); } catch {}
  }

  const liveModels = splitCsv(get('GEMINI_MODELS', 'gemini-3.1-flash-lite,gemini-3.5-flash,gemini-3.6-flash,gemini-3.8-flash'));
  const tagModels = splitCsv(get('TAGGING_MODELS', 'gemma-4-26b-a4b-it,gemma-4-31b-it'));
  const mwModels = splitCsv(get('MUSIC_WATCH_MODELS', 'gemini-3.8-flash,gemma-4-31b-it,gemini-3.5-flash-lite,gemini-3.1-flash-lite,cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast'));

  const smtpPass = get('SMTP_PASS', '');
  const alertsEnabledRaw = env.ALERTS_ENABLED;
  const alertsEnabled = alertsEnabledRaw !== undefined ? alertsEnabledRaw !== 'false' : Boolean(smtpPass);

  const livePresets = [
    {
      id: 'shortlist',
      label: 'djShortlistPick (JSON)',
      payload: {
        messages: [
          { role: 'system', content: 'You are selecting the best candidate from a JSON shortlist. Reply in JSON.' },
          { role: 'user', content: 'Candidates: [{"id":"1","artist":"Khruangbin","title":"White Gloves"},{"id":"2","artist":"Four Tet","title":"Two Thousand and Seventeen"}]. Pick the best ID.' },
        ],
        response_format: { type: 'json_object' },
      },
    },
    {
      id: 'tools',
      label: 'djAgentPick (Tools)',
      payload: {
        messages: [
          { role: 'system', content: 'Call searchLibrary to find a chill track.' },
          { role: 'user', content: 'Pick a chill morning track.' },
        ],
        tools: [{
          type: 'function',
          function: {
            name: 'searchLibrary',
            description: 'Search the music library by query',
            parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          },
        }],
        tool_choice: 'auto',
      },
    },
    {
      id: 'intro',
      label: 'generateIntro (Spoken)',
      payload: {
        messages: [
          { role: 'system', content: 'Output ONLY 1 short spoken sentence introducing the next track.' },
          { role: 'user', content: 'Introduce "White Gloves" by Khruangbin.' },
        ],
        temperature: 0.7,
      },
    },
  ];

  const taggingPresets = [
    {
      id: 'tagging',
      label: 'libraryTagging (Mood/Energy JSON)',
      payload: {
        messages: [
          { role: 'system', content: 'Classify track moods and energy (low/medium/high). Reply in JSON.' },
          { role: 'user', content: 'Track: "White Gloves" by Khruangbin, 92 BPM.' },
        ],
        response_format: { type: 'json_object' },
      },
    },
  ];

  const lanes = [
    {
      id: 'live-dj',
      label: 'Live DJ',
      color: '#60a5fa',
      isDefault: true,
      aliases: ['djShortlistPick', 'djAgentPick', 'djAgentSegment', 'generateIntro', 'generateStationId', 'generateHourlyTime'],
      models: liveModels,
      strategy: get('ROUTING_STRATEGY', 'auto'),
      onExhausted: 'fallback_local',
      timeoutMs: requestTimeoutMs,
      judgeModel: get('JUDGE_MODEL', ''),
      features: {
        stripThoughtTags: true,
        spokenCleanup: get('TTS_CLEAN', 'true') !== 'false',
        stripCloudflareResponseFormat: false,
        normalizeResponseModel: false,
        pinToolCallModel: true,
        enableAsyncJudge: get('COOLDOWN_JUDGE_ENABLED', 'true') !== 'false',
      },
      taskOverrides: callRouting,
      testPresets: livePresets,
    },
    {
      id: 'mood-tagging',
      label: 'Mood Tagging',
      color: '#9aa4b2',
      isDefault: false,
      aliases: ['libraryTagging'],
      models: tagModels,
      strategy: 'priority',
      onExhausted: 'fallback_local',
      timeoutMs: requestTimeoutMs,
      judgeModel: '',
      features: {
        stripThoughtTags: true,
        spokenCleanup: false,
        stripCloudflareResponseFormat: false,
        normalizeResponseModel: false,
        pinToolCallModel: false,
        enableAsyncJudge: false,
      },
      taskOverrides: {},
      testPresets: taggingPresets,
    },
  ];

  if (mwModels.length > 0) {
    lanes.push({
      id: 'music-watch',
      label: 'MusicWatch',
      color: '#2dd4bf',
      isDefault: false,
      aliases: ['musicWatch'],
      models: mwModels,
      strategy: 'priority',
      onExhausted: 'return_503',
      timeoutMs: Math.max(requestTimeoutMs, 180_000),
      judgeModel: '',
      features: {
        stripThoughtTags: true,
        spokenCleanup: false,
        stripCloudflareResponseFormat: true,
        normalizeResponseModel: true,
        pinToolCallModel: false,
        enableAsyncJudge: false,
      },
      taskOverrides: {},
      testPresets: [],
    });
  }

  return normalizeConfig({
    schemaVersion: 2,
    defaultCooldownMs,
    maxEvents: 80,
    providers: BUILTIN_PROVIDERS,
    localFallback: {
      enabled: Boolean(get('OLLAMA_BASE_URL', '') && get('OLLAMA_MODEL', '')),
      baseUrl: get('OLLAMA_BASE_URL', ''),
      model: get('OLLAMA_MODEL', ''),
    },
    alerts: {
      enabled: alertsEnabled,
      smtpHost: get('SMTP_HOST', ''),
      smtpPort: Number(get('SMTP_PORT', 587)) || 587,
      smtpUser: get('SMTP_USER', ''),
      from: get('ALERT_EMAIL_FROM', get('SMTP_USER', '')),
      to: get('ALERT_EMAIL_TO', ''),
      dailyHour: Number(get('ALERT_DAILY_HOUR', 8)),
      criticalDebounceMin: Number(get('ALERT_CRITICAL_DEBOUNCE_MIN', 30)),
    },
    lanes,
  });
}

export function loadOrMigrateConfig({ configFilePath, fileEnv, dryRun = false }) {
  const existing = readJsonFile(configFilePath, null);
  if (existing && typeof existing === 'object' && Array.isArray(existing.lanes)) {
    return { config: normalizeConfig(existing), migrated: false, created: false };
  }
  const mergedEnv = { ...process.env, ...fileEnv };
  const isLegacy = hasLegacyEnv(mergedEnv);
  const config = isLegacy ? migrateLegacyEnvToConfig(mergedEnv) : buildDefaultConfig();
  if (!dryRun) {
    writeJsonFile(configFilePath, config);
  }
  return { config, migrated: isLegacy, created: !isLegacy };
}
