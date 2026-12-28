/**
 * Pure 5-step routing precedence resolver and request capability inspector.
 *
 * Resolution order (most explicit wins):
 *   1. URL path   (/v1/lanes/<id>/chat/completions)
 *   2. HTTP header (x-switch-lane: <id>)
 *   3. Body model  (only when matching a configured Channel ID or alias)
 *   4. taskRules   (first-match-wins in array order)
 *   5. Default Channel
 */

export const MATCHED_BY = Object.freeze({
  PATH: 'path',
  HEADER: 'header',
  BODY_MODEL: 'body_model',
  TASK_RULE: 'task_rule',
  DEFAULT: 'default',
});

/**
 * Inspect an OpenAI chat completion payload for capability requirements.
 * Pure Node.js heuristic — zero LLM calls.
 */
export function inspectRequestCapabilities(payload) {
  if (!payload || typeof payload !== 'object') {
    return { requiresTools: false, requiresJson: false, estimatedTokens: 0 };
  }
  const requiresTools = Array.isArray(payload.tools) && payload.tools.length > 0;
  const rfType = String(payload.response_format?.type || '').toLowerCase();
  const requiresJson = rfType === 'json_object' || rfType === 'json_schema';

  let charCount = 0;
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.content === 'string') {
      charCount += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part?.text === 'string') charCount += part.text.length;
      }
    }
    if (Array.isArray(m.tool_calls)) {
      try {
        charCount += JSON.stringify(m.tool_calls).length;
      } catch {}
    }
  }
  if (requiresTools) {
    try {
      charCount += JSON.stringify(payload.tools).length;
    } catch {}
  }

  return {
    requiresTools,
    requiresJson,
    estimatedTokens: Math.ceil(charCount / 4),
  };
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return String(Array.isArray(v) ? v[0] : (v ?? '')).trim();
    }
  }
  return '';
}

function findChannelByIdentifier(lanes, value) {
  const clean = String(value || '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const byId = lanes.find((l) => String(l.id || '').toLowerCase() === lower);
  if (byId) return byId;
  return lanes.find((l) => (l.aliases || []).some((a) => String(a || '').toLowerCase() === lower)) || null;
}

function getDefaultChannel(lanes) {
  return lanes.find((l) => l.isDefault) || lanes[0] || null;
}

/**
 * Evaluate configured taskRules against a chat payload (first match wins).
 * Supports case-insensitive substring matching and optional regex rules (`regex: true`).
 */
export function matchTaskRule(taskRules, payload) {
  const rules = Array.isArray(taskRules) ? taskRules : [];
  if (!rules.length || !payload || typeof payload !== 'object') return null;

  let systemText = null;
  let msgText = null;
  let toolText = null;
  const extractText = (m) => {
    if (typeof m?.content === 'string') return m.content;
    if (Array.isArray(m?.content)) {
      return m.content.map((p) => (typeof p === 'string' ? p : (typeof p?.text === 'string' ? p.text : ''))).join('\n');
    }
    return '';
  };
  const getSystemText = () => {
    if (systemText !== null) return systemText;
    const msgs = Array.isArray(payload.messages) ? payload.messages : [];
    systemText = msgs
      .filter((m) => {
        const role = String(m?.role || '').toLowerCase();
        return role === 'system' || role === 'developer';
      })
      .map(extractText)
      .join('\n');
    return systemText;
  };
  const getMsgText = () => {
    if (msgText !== null) return msgText;
    const msgs = Array.isArray(payload.messages) ? payload.messages : [];
    msgText = msgs.map(extractText).join('\n');
    return msgText;
  };
  const getToolText = () => {
    if (toolText !== null) return toolText;
    const tools = Array.isArray(payload.tools) ? payload.tools : [];
    toolText = tools.map((t) => String(t?.function?.name || t?.name || '')).join('\n');
    return toolText;
  };

  for (const rule of rules) {
    if (!rule || rule.enabled === false || !rule.pattern) continue;
    const field = rule.matchField || 'messages';
    const checkSystem = field === 'system';
    const checkMsg = field === 'messages' || field === 'any';
    const checkTool = field === 'tools' || field === 'any';

    if (rule.regex) {
      let re;
      try {
        re = new RegExp(rule.pattern, 'i');
      } catch {
        continue;
      }
      if ((checkSystem && re.test(getSystemText())) || (checkMsg && re.test(getMsgText())) || (checkTool && re.test(getToolText()))) {
        return rule;
      }
    } else {
      const needle = String(rule.pattern).toLowerCase();
      if (
        (checkSystem && getSystemText().toLowerCase().includes(needle)) ||
        (checkMsg && getMsgText().toLowerCase().includes(needle)) ||
        (checkTool && getToolText().toLowerCase().includes(needle))
      ) {
        return rule;
      }
    }
  }
  return null;
}

/**
 * Pure 5-step route resolver with full explainability metadata.
 *
 * @param {object} config - Normalized SUB/SWITCH config ({ lanes, taskRules }).
 * @param {object} input
 * @param {string} [input.pathLaneId=''] - Channel ID extracted from `/v1/lanes/<id>/...`.
 * @param {object} [input.headers={}] - Request HTTP headers.
 * @param {object} [input.body={}] - Parsed JSON request body.
 * @param {function} [input.buildCandidateChain] - Optional callback `(channel, capabilities) => Array`.
 * @returns {{
 *   selectedChannel: object|null,
 *   matchedBy: string,
 *   matchedRule: object|null,
 *   taskHint: string,
 *   ignoredSignals: Array<{ source: string, value: string, reason: string }>,
 *   capabilities: { requiresTools: boolean, requiresJson: boolean, estimatedTokens: number },
 *   candidateChain: Array,
 * }}
 */
export function resolveRoute(config, { pathLaneId = '', headers = {}, body = {} } = {}, { buildCandidateChain = null } = {}) {
  const lanes = Array.isArray(config?.lanes) ? config.lanes : [];
  const rawPath = String(pathLaneId || '').trim();
  const rawHeader = getHeaderCaseInsensitive(headers, 'x-switch-lane');
  const rawModel = String(body?.model || '').trim();
  const capabilities = inspectRequestCapabilities(body);

  const explicitSignals = [
    { source: MATCHED_BY.PATH, value: rawPath },
    { source: MATCHED_BY.HEADER, value: rawHeader },
    { source: MATCHED_BY.BODY_MODEL, value: rawModel },
  ];

  const ignoredSignals = [];
  let selectedChannel = null;
  let matchedBy = null;
  let matchedRule = null;
  let taskHint = '';

  for (const sig of explicitSignals) {
    if (!sig.value) continue;
    if (selectedChannel) {
      ignoredSignals.push({
        source: sig.source,
        value: sig.value,
        reason: `overridden_by_${matchedBy}`,
      });
      continue;
    }
    const found = findChannelByIdentifier(lanes, sig.value);
    if (found) {
      selectedChannel = found;
      matchedBy = sig.source;
      taskHint = sig.value;
    } else {
      ignoredSignals.push({
        source: sig.source,
        value: sig.value,
        reason: 'no_matching_channel_or_alias',
      });
    }
  }

  const ruleHit = matchTaskRule(config?.taskRules, body);
  if (selectedChannel) {
    if (ruleHit) {
      ignoredSignals.push({
        source: MATCHED_BY.TASK_RULE,
        value: ruleHit.label || ruleHit.pattern,
        reason: `overridden_by_${matchedBy}`,
      });
    }
  } else if (ruleHit) {
    selectedChannel = (ruleHit.lane && findChannelByIdentifier(lanes, ruleHit.lane)) || getDefaultChannel(lanes);
    matchedBy = MATCHED_BY.TASK_RULE;
    matchedRule = ruleHit;
    taskHint = ruleHit.label || ruleHit.pattern;
  } else {
    selectedChannel = getDefaultChannel(lanes);
    matchedBy = MATCHED_BY.DEFAULT;
    taskHint = rawHeader || '';
  }

  const candidateChain = typeof buildCandidateChain === 'function' && selectedChannel
    ? buildCandidateChain(selectedChannel, capabilities)
    : (selectedChannel?.models || []).map((model, idx) => ({
      index: idx,
      model,
    }));

  return {
    selectedChannel,
    matchedBy,
    matchedRule,
    taskHint,
    ignoredSignals,
    capabilities,
    candidateChain,
  };
}
