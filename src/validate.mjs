/**
 * Pure configuration validator for SUB/SWITCH.
 *
 * Separates hard errors (must block startup, `--check`, or hot reload) from
 * soft warnings (allowed, surfaced in diagnostics and Patch Panel saves).
 */

import { validatePolicyConfig } from './policy.mjs';

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function toModelList(models) {
  if (Array.isArray(models)) return models.map((m) => String(m || '').trim()).filter(Boolean);
  if (typeof models === 'string') return models.split(',').map((m) => m.trim()).filter(Boolean);
  return [];
}

function toAliasList(aliases) {
  if (Array.isArray(aliases)) return aliases.map((a) => String(a || '').trim()).filter(Boolean);
  if (typeof aliases === 'string') return aliases.split(',').map((a) => a.trim()).filter(Boolean);
  return [];
}

/**
 * Validate a raw or normalized SUB/SWITCH configuration object.
 *
 * @param {object} cfg - Candidate configuration object.
 * @param {object} [opts]
 * @param {object} [opts.env={}] - Optional environment/secrets map for soft missing-key warnings.
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validateConfig(cfg, { env = null } = {}) {
  const errors = [];
  const warnings = [];

  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return { ok: false, errors: ['Config must be a JSON object.'], warnings };
  }

  // Numeric global fields
  if (cfg.defaultCooldownMs !== undefined) {
    const n = Number(cfg.defaultCooldownMs);
    if (!Number.isFinite(n) || n < 1000) {
      errors.push('defaultCooldownMs must be a number >= 1000 (1s).');
    }
  }
  if (cfg.cooldown503Ms !== undefined) {
    const n = Number(cfg.cooldown503Ms);
    if (!Number.isFinite(n) || n < 1000) {
      errors.push('cooldown503Ms must be a number >= 1000 (1s).');
    }
  }
  if (cfg.maxEvents !== undefined) {
    const n = Number(cfg.maxEvents);
    if (!Number.isFinite(n) || n < 20 || n > 500) {
      errors.push('maxEvents must be a number between 20 and 500.');
    }
  }
  if (cfg.ingressIdleTimeoutMs !== undefined) {
    const n = Number(cfg.ingressIdleTimeoutMs);
    if (!Number.isFinite(n) || n < 1000) {
      errors.push('ingressIdleTimeoutMs must be a number >= 1000 (1s).');
    }
  }

  // Providers
  const providerIds = new Set();
  if (cfg.providers !== undefined && !Array.isArray(cfg.providers)) {
    errors.push('providers must be an array.');
  } else if (Array.isArray(cfg.providers)) {
    for (let i = 0; i < cfg.providers.length; i += 1) {
      const p = cfg.providers[i];
      if (!p || typeof p !== 'object') {
        errors.push(`providers[${i}] must be an object.`);
        continue;
      }
      const id = String(p.id || '').trim().toLowerCase();
      if (!id) {
        errors.push(`providers[${i}] is missing an id.`);
        continue;
      }
      if (providerIds.has(id)) {
        errors.push(`Duplicate provider id "${id}".`);
        continue;
      }
      providerIds.add(id);

      if (env && p.apiKeyEnv && !isNonEmptyString(env[p.apiKeyEnv])) {
        warnings.push(`Provider "${id}" is missing secret ${p.apiKeyEnv}.`);
      }
      if (env && p.type === 'cloudflare') {
        const acctEnv = p.accountIdEnv || 'CLOUDFLARE_ACCOUNT_ID';
        if (!isNonEmptyString(env[acctEnv])) {
          warnings.push(`Cloudflare provider "${id}" is missing ${acctEnv}.`);
        }
      }
    }
  }

  // Local fallback
  const lf = cfg.localFallback && typeof cfg.localFallback === 'object' ? cfg.localFallback : {};
  const hasLocalFallback = Boolean(lf.enabled && isNonEmptyString(lf.baseUrl) && isNonEmptyString(lf.model));
  if (lf.enabled && !hasLocalFallback) {
    warnings.push('localFallback is enabled but missing baseUrl or model.');
  }

  // Lanes / Channels
  if (!Array.isArray(cfg.lanes)) {
    errors.push('lanes must be an array.');
    return { ok: false, errors, warnings };
  }
  if (cfg.lanes.length === 0) {
    errors.push('At least one channel (lane) is required.');
    return { ok: false, errors, warnings };
  }

  const seenLaneIds = new Set();
  const seenAliases = new Map(); // lower alias -> lane id
  let defaultCount = 0;

  for (let i = 0; i < cfg.lanes.length; i += 1) {
    const lane = cfg.lanes[i];
    if (!lane || typeof lane !== 'object') {
      errors.push(`lanes[${i}] must be an object.`);
      continue;
    }
    const rawId = String(lane.id || '').trim();
    if (!rawId) {
      errors.push(`lanes[${i}] is missing an id.`);
      continue;
    }
    const lowerId = rawId.toLowerCase();
    if (seenLaneIds.has(lowerId)) {
      errors.push(`Duplicate channel id "${rawId}".`);
    } else {
      seenLaneIds.add(lowerId);
    }

    if (lane.isDefault) defaultCount += 1;

    const aliases = toAliasList(lane.aliases);
    for (const alias of aliases) {
      const lowerAlias = alias.toLowerCase();
      if (lowerAlias === lowerId) continue;
      if (seenLaneIds.has(lowerAlias)) {
        errors.push(`Alias "${alias}" on channel "${rawId}" collides with an existing channel id.`);
      } else if (seenAliases.has(lowerAlias)) {
        errors.push(`Duplicate alias "${alias}" across channels "${seenAliases.get(lowerAlias)}" and "${rawId}".`);
      } else {
        seenAliases.set(lowerAlias, rawId);
      }
    }

    const models = toModelList(lane.models);
    if (models.length === 0 && !(lane.onExhausted === 'fallback_local' && hasLocalFallback)) {
      errors.push(`Channel "${rawId}" has an empty model chain with no local fallback.`);
    } else if (models.length === 1 && !(lane.onExhausted === 'fallback_local' && hasLocalFallback)) {
      warnings.push(`Channel "${rawId}" has only 1 model (${models[0]}) and no failover target.`);
    }

    if (lane.onExhausted === 'fallback_local' && !hasLocalFallback) {
      warnings.push(`Channel "${rawId}" uses fallback_local but Ollama localFallback is not configured.`);
    }

    if (lane.timeoutMs !== undefined) {
      const t = Number(lane.timeoutMs);
      if (!Number.isFinite(t) || t < 1000) {
        errors.push(`Channel "${rawId}" timeoutMs must be >= 1000.`);
      }
    }

    if (providerIds.size > 0) {
      for (const m of models) {
        const colon = m.indexOf(':');
        if (colon > 0) {
          const prefix = m.slice(0, colon).toLowerCase();
          if (!providerIds.has(prefix)) {
            const msg = `Channel "${rawId}" references unknown provider prefix "${prefix}" in "${m}".`;
            // With a Gemini provider present, such a model used to be sent to Gemini.
            if (providerIds.has('gemini')) errors.push(`${msg} Add that provider first, or fix the prefix.`);
            else warnings.push(msg);
          }
        }
      }
    }

    // Config-time capability guardrail warnings
    const modelCaps = (cfg.modelCapabilities && typeof cfg.modelCapabilities === 'object') ? cfg.modelCapabilities : {};
    const laneCaps = (lane.modelCapabilities && typeof lane.modelCapabilities === 'object') ? lane.modelCapabilities : {};
    const mergedCaps = { ...modelCaps, ...laneCaps };
    const laneHint = `${rawId} ${lane.label || ''} ${lane.template || ''}`.toLowerCase();
    const expectsTools = /agent|coding|tool/.test(laneHint);
    const expectsJson = /tag|json|struct|extract|triage|classify/.test(laneHint);
    for (const m of models) {
      const caps = mergedCaps[m];
      if (!caps || typeof caps !== 'object') continue;
      if (expectsTools && caps.supportsTools === false) {
        warnings.push(`Channel "${rawId}" pairs a tool-oriented channel with "${m}" (supportsTools: false).`);
      }
      if (expectsJson && caps.supportsJson === false) {
        warnings.push(`Channel "${rawId}" pairs a structured/JSON channel with "${m}" (supportsJson: false).`);
      }
    }
  }

  // Catch alias colliding with a lane ID declared later in the array
  for (const [alias, ownerId] of seenAliases.entries()) {
    if (seenLaneIds.has(alias)) {
      errors.push(`Alias "${alias}" on channel "${ownerId}" collides with channel id "${alias}".`);
    }
  }

  if (defaultCount > 1) {
    errors.push(`Multiple channels (${defaultCount}) are marked isDefault; exactly one is allowed.`);
  }

  if (isNonEmptyString(cfg.defaultChannel) && !seenLaneIds.has(cfg.defaultChannel.trim().toLowerCase())) {
    errors.push(`Dangling defaultChannel "${cfg.defaultChannel}" does not match any channel id.`);
  }
  if (isNonEmptyString(cfg.defaultLane) && !seenLaneIds.has(cfg.defaultLane.trim().toLowerCase())) {
    errors.push(`Dangling defaultLane "${cfg.defaultLane}" does not match any channel id.`);
  }

  // taskRules
  if (cfg.taskRules !== undefined && !Array.isArray(cfg.taskRules)) {
    errors.push('taskRules must be an array.');
  } else if (Array.isArray(cfg.taskRules)) {
    for (let i = 0; i < cfg.taskRules.length; i += 1) {
      const r = cfg.taskRules[i];
      if (!r || typeof r !== 'object') {
        errors.push(`taskRules[${i}] must be an object.`);
        continue;
      }
      const pat = String(r.pattern || '').trim();
      if (!pat) {
        warnings.push(`taskRules[${i}] has an empty pattern and will never match.`);
        continue;
      }
      if (r.regex) {
        try {
          // eslint-disable-next-line no-new
          new RegExp(pat, 'i');
        } catch (err) {
          errors.push(`taskRules[${i}] has invalid regex "${pat}": ${err.message}`);
        }
      }
      if (isNonEmptyString(r.lane)) {
        const lowerLane = r.lane.trim().toLowerCase();
        if (!seenLaneIds.has(lowerLane) && !seenAliases.has(lowerLane)) {
          errors.push(`taskRules[${i}] targets unknown channel or alias "${r.lane}".`);
        }
      }
    }
  }

  // DFS cycle detection across channel aliases / fallback / redirect targets
  const graph = new Map();
  for (const lane of cfg.lanes) {
    if (!lane || typeof lane !== 'object') continue;
    const id = String(lane.id || '').trim().toLowerCase();
    if (!id) continue;
    const edges = [];
    for (const alias of toAliasList(lane.aliases)) {
      const a = alias.toLowerCase();
      if (a && a !== id && seenLaneIds.has(a)) edges.push(a);
    }
    if (isNonEmptyString(lane.fallbackChannel)) {
      const fb = lane.fallbackChannel.trim().toLowerCase();
      if (fb) edges.push(fb);
    }
    if (isNonEmptyString(lane.redirectTo)) {
      const rd = lane.redirectTo.trim().toLowerCase();
      if (rd) edges.push(rd);
    }
    if (lane.taskOverrides && typeof lane.taskOverrides === 'object') {
      for (const target of Object.values(lane.taskOverrides)) {
        const t = String(target || '').trim().toLowerCase();
        if (t && seenLaneIds.has(t)) edges.push(t);
      }
    }
    if (edges.length > 0) graph.set(id, edges);
  }
  const color = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const dfsCycle = (node, trail) => {
    color.set(node, 1);
    for (const next of (graph.get(node) || [])) {
      const state = color.get(next) || 0;
      if (state === 1) {
        const cycleStart = trail.indexOf(next);
        const cyclePath = [...trail.slice(cycleStart >= 0 ? cycleStart : 0), next].join(' -> ');
        errors.push(`Channel routing cycle detected: ${cyclePath}.`);
        return;
      }
      if (state === 0) dfsCycle(next, [...trail, next]);
    }
    color.set(node, 2);
  };
  for (const node of graph.keys()) {
    if ((color.get(node) || 0) === 0) dfsCycle(node, [node]);
  }

  // Ingress idle timeout budget check (soft warning)
  const ingressIdleTimeoutMs = Number(cfg.ingressIdleTimeoutMs);
  if (Number.isFinite(ingressIdleTimeoutMs) && ingressIdleTimeoutMs >= 1000) {
    for (const lane of cfg.lanes) {
      if (!lane || typeof lane !== 'object') continue;
      const laneId = String(lane.id || '').trim();
      const firstByteTimeoutMs = Number(lane.firstByteTimeoutMs ?? lane.timeoutMs ?? 120_000);
      const maxAttempts = Number(lane.maxAttempts ?? toModelList(lane.models).length);
      if (Number.isFinite(firstByteTimeoutMs) && Number.isFinite(maxAttempts) && maxAttempts > 0) {
        const worstCaseMs = firstByteTimeoutMs * maxAttempts;
        if (worstCaseMs >= ingressIdleTimeoutMs) {
          warnings.push(
            `Channel "${laneId}" worst-case timeout (${worstCaseMs}ms = ${firstByteTimeoutMs}ms x ${maxAttempts}) >= ingressIdleTimeoutMs (${ingressIdleTimeoutMs}ms).`
          );
        }
      }
    }
  }

  if (cfg.policy !== undefined && cfg.policy !== null) {
    const pRes = validatePolicyConfig(cfg.policy);
    if (!pRes.ok) {
      for (const e of pRes.errors) errors.push(e);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}
