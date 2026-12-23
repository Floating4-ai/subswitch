/**
 * Zero-dependency opt-in session affinity store and cache economics calculator.
 */
export const DEFAULT_AFFINITY_MAX_ENTRIES = 1000;
export const DEFAULT_AFFINITY_TTL_MS = 30 * 60_000; // 30m

export function createSessionAffinityStore({
  maxEntries = DEFAULT_AFFINITY_MAX_ENTRIES,
  ttlMs = DEFAULT_AFFINITY_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const pins = new Map(); // sessionKey -> { baseUrl, model, credentialId, provider, expiresAt }
  const limit = Math.max(10, Number(maxEntries) || DEFAULT_AFFINITY_MAX_ENTRIES);
  const ttl = Math.max(1000, Number(ttlMs) || DEFAULT_AFFINITY_TTL_MS);

  function sweep(currentTime = now()) {
    for (const [k, v] of pins.entries()) {
      if (!v || v.expiresAt <= currentTime) pins.delete(k);
    }
    while (pins.size > limit) {
      pins.delete(pins.keys().next().value);
    }
  }

  function get(sessionKey) {
    if (!sessionKey) return null;
    const t = now();
    sweep(t);
    const entry = pins.get(sessionKey);
    if (!entry) return null;
    // Refresh LRU order
    pins.delete(sessionKey);
    pins.set(sessionKey, entry);
    return entry;
  }

  function set(sessionKey, { baseUrl = '', model = '', credentialId = '', provider = '' } = {}) {
    if (!sessionKey || !model) return null;
    const t = now();
    sweep(t);
    const entry = {
      baseUrl: String(baseUrl || ''),
      model: String(model || ''),
      credentialId: String(credentialId || ''),
      provider: String(provider || ''),
      pinKey: `${baseUrl}|${model}|${credentialId}`,
      expiresAt: t + ttl,
    };
    pins.delete(sessionKey);
    pins.set(sessionKey, entry);
    if (pins.size > limit) sweep(t);
    return entry;
  }

  function clear(sessionKey) {
    if (!sessionKey) return;
    pins.delete(sessionKey);
  }

  return {
    get,
    set,
    clear,
    size: () => pins.size,
  };
}

/**
 * Reorder candidates when session affinity is active:
 * 1. Exact pinned target (baseUrl + model) first
 * 2. Same-model / different-deployment next
 * 3. Remaining candidates in original chain order
 */
function bareModelName(m) {
  const s = String(m || '');
  return s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
}

export function orderCandidatesForAffinity(candidates = [], pin = null) {
  if (!pin || !Array.isArray(candidates) || candidates.length <= 1) return candidates;
  const pinBare = bareModelName(pin.model);
  const exact = [];
  const sameModel = [];
  const rest = [];
  for (const c of candidates) {
    if (c.model === pin.model && c.baseUrl === pin.baseUrl) exact.push(c);
    else if (bareModelName(c.model) === pinBare) sameModel.push(c);
    else rest.push(c);
  }
  return [...exact, ...sameModel, ...rest];
}

/**
 * Compute per-attempt cache economics from optional static pricing metadata.
 */
export function computeCacheEconomics({
  pricing = null,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
} = {}) {
  const read = Math.max(0, Number(cacheReadTokens) || 0);
  const write = Math.max(0, Number(cacheWriteTokens) || 0);
  let estimatedCacheSavingsUsd = 0;
  if (pricing && typeof pricing === 'object' && read > 0) {
    const inRate = Number.isFinite(Number(pricing.inputPer1M)) && Number(pricing.inputPer1M) >= 0 ? Number(pricing.inputPer1M) : 0;
    const cacheReadRate = Number.isFinite(Number(pricing.cacheReadPer1M)) && Number(pricing.cacheReadPer1M) >= 0 ? Number(pricing.cacheReadPer1M) : inRate;
    const delta = Math.max(0, inRate - cacheReadRate);
    estimatedCacheSavingsUsd = Number(((read * delta) / 1_000_000).toFixed(8));
  }
  return {
    cacheReadTokens: read,
    cacheWriteTokens: write,
    estimatedCacheSavingsUsd,
  };
}
