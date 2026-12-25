import { resolveRoute } from './router.mjs';

/**
 * Compute target capabilities merged from global config and channel-level overrides.
 */
function getMergedCapabilities(config, lane, rawModel) {
  const globalCaps = config?.modelCapabilities && typeof config.modelCapabilities === 'object' ? config.modelCapabilities : {};
  const laneCaps = lane?.modelCapabilities && typeof lane.modelCapabilities === 'object' ? lane.modelCapabilities : {};
  const colon = String(rawModel || '').indexOf(':');
  const upstreamModel = colon > 0 ? String(rawModel).slice(colon + 1) : String(rawModel || '');
  return {
    ...(globalCaps[rawModel] || {}),
    ...(globalCaps[upstreamModel] || {}),
    ...(laneCaps[rawModel] || {}),
    ...(laneCaps[upstreamModel] || {}),
  };
}

/**
 * Compute channel context floor (Math.min across targets, or null if any target is unknown).
 */
function computeChannelContextFloor(config, lane) {
  if (Number.isFinite(Number(lane?.contextFloor)) && Number(lane.contextFloor) > 0) {
    return Math.round(Number(lane.contextFloor));
  }
  const models = Array.isArray(lane?.models) ? lane.models : [];
  if (models.length === 0) return null;
  let floor = Infinity;
  for (const m of models) {
    const win = Number(getMergedCapabilities(config, lane, m)?.contextWindow);
    if (!Number.isFinite(win) || win <= 0) return null;
    if (win < floor) floor = win;
  }
  return Number.isFinite(floor) ? Math.round(floor) : null;
}

/**
 * Evaluate decisionMatch strictly from a captured record's decision.inputs snapshot
 * without consulting live server state.
 */
function evaluateDecisionFromInputs(decision) {
  if (!decision || typeof decision !== 'object') return true;
  const inputs = decision.inputs && typeof decision.inputs === 'object' ? decision.inputs : null;
  if (!inputs) return true;

  const expectedModel = decision.selected?.model ? String(decision.selected.model) : null;
  const expectedStrategy = decision.strategy ? String(decision.strategy) : null;
  const recordedStrategy = inputs.strategy?.name ? String(inputs.strategy.name) : null;
  const strategyMatch = !expectedStrategy || !recordedStrategy || expectedStrategy === recordedStrategy;

  const cooldowns = Array.isArray(inputs.cooldowns) ? inputs.cooldowns : [];
  const coolingModels = new Set();
  for (const cd of cooldowns) {
    const parts = String(cd?.key || '').split('|');
    if (parts.length >= 2 && (Number(cd?.remainingSeconds) || 0) > 0) {
      coolingModels.add(parts[1]);
    }
  }

  const candidates = Array.isArray(inputs.candidates) ? inputs.candidates : [];
  let replayedModel = null;
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const status = String(c.status || '').toLowerCase();
    const skipped = Boolean(c.skipReason) || (status && status !== 'eligible' && status !== 'ready');
    if (skipped) continue;
    const modelName = String(c.model || '');
    const qualified = c.provider && modelName && !modelName.includes(':') ? `${c.provider}:${modelName}` : modelName;
    if (coolingModels.has(modelName) || coolingModels.has(qualified)) continue;
    replayedModel = modelName;
    break;
  }

  const modelMatch = !expectedModel || replayedModel === expectedModel;
  const cooldownsValid = Array.isArray(inputs.cooldowns);
  return Boolean(modelMatch && strategyMatch && cooldownsValid);
}

/**
 * Offline replay of captured JSONL request records against a SUB/SWITCH config.
 * Makes zero network calls and never mutates config/state.
 *
 * Accepts lines from `LOG_FORMAT=jsonl`, Monitor Export JSONL, or synthetic fixtures:
 * `{ path?, pathLaneId?, headers?, body?, requestBody?, channel?, expectedChannel?, requestId?, decision? }`
 */
export function replayJsonlRecords(config, jsonlText, { bypassedModels = new Set() } = {}) {
  const lines = String(jsonlText || '').split(/\r?\n/);
  const results = [];
  let matched = 0;
  let mismatched = 0;
  let skippedInvalid = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let rec;
    try {
      rec = JSON.parse(raw);
    } catch {
      skippedInvalid += 1;
      continue;
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      skippedInvalid += 1;
      continue;
    }

    const routePath = String(rec.path || '');
    const pathMatch = routePath.match(/^\/(?:v1\/)?lanes\/([^/]+)\/(?:chat\/completions|messages|responses)$/);
    const pathLaneId = pathMatch
      ? decodeURIComponent(pathMatch[1])
      : String(rec.pathLaneId || '');
    const body = (rec.body && typeof rec.body === 'object')
      ? rec.body
      : (rec.requestBody && typeof rec.requestBody === 'object' ? rec.requestBody : {});
    const headers = (rec.headers && typeof rec.headers === 'object') ? rec.headers : {};
    const expectedChannel = String(rec.expectedChannel || rec.channel || rec.lane || '').trim() || null;

    const route = resolveRoute(
      config,
      { pathLaneId, headers, body },
      {
        buildCandidateChain: (ch, reqCaps) => {
          const outputMargin = Math.max(0, Number(body.max_completion_tokens ?? body.max_tokens ?? 0) || 0);
          const totalEstimated = (reqCaps?.estimatedTokens || 0) + outputMargin;
          return (ch.models || []).map((m, idx) => {
            const caps = getMergedCapabilities(config, ch, m);
            const win = Number(caps?.contextWindow);
            const contextSkipped = Number.isFinite(win) && win > 0 && totalEstimated > win;
            const bypassed = bypassedModels.has(m);
            const compatible =
              !contextSkipped &&
              !(reqCaps?.requiresTools && caps.supportsTools === false) &&
              !(reqCaps?.requiresJson && caps.supportsJson === false);
            return {
              index: idx,
              model: m,
              bypassed,
              contextSkipped,
              compatible,
              contextWindow: Number.isFinite(win) && win > 0 ? win : null,
            };
          });
        },
      }
    );

    const selectedId = route.selectedChannel ? route.selectedChannel.id : null;
    const channelMatch = expectedChannel ? selectedId === expectedChannel : true;
    const decisionMatch = evaluateDecisionFromInputs(rec.decision);
    if (channelMatch && decisionMatch) matched += 1;
    else mismatched += 1;

    const firstReady = (route.candidateChain || []).find((c) => !c.bypassed && c.compatible) || null;
    results.push({
      line: i + 1,
      requestId: rec.requestId || null,
      channel: selectedId,
      matchedBy: route.matchedBy,
      expectedChannel,
      channelMatch,
      decisionMatch,
      contextFloor: route.selectedChannel ? computeChannelContextFloor(config, route.selectedChannel) : null,
      firstReadyCandidate: firstReady ? firstReady.model : null,
      capabilities: route.capabilities,
      candidateChain: route.candidateChain,
    });
  }

  return {
    total: results.length,
    matched,
    mismatched,
    skippedInvalid,
    results,
  };
}
