/**
 * Grounded documentation assistant helpers for SUB/SWITCH v4.0.
 *
 * Pure functions only — no network calls, no database, no new credentials.
 * Reuses the proxy's existing executeLaneRequest() and validateConfig().
 */
import { normalizeCitations, verifyCitations } from './citation_check.mjs';
import { validateConfig } from './validate.mjs';
import { asksFor, lostOnSave, mergePolicy, mergeTaskRules, schemaProblem, scopeProblem, directionProblem, whereItBelongs, unaskedLaneChange } from './suggest_guard.mjs';

export const ASSISTANT_SYSTEM_PROMPT = [
  'You are the SUB/SWITCH documentation assistant.',
  'Answer ONLY from the provided documentation context chunks.',
  'The reader is an administrator, not a developer. Use 2 to 5 short, plain sentences. Start with the direct answer.',
  'Do not turn a statement into its opposite, and never name a button, setting or feature that the context does not contain.',
  'Names, models and values in examples belong to the documentation, not to the reader. Never present them as the settings of the reader. If the question names a lane, use that name.',
  'If the context is about a neighbouring topic and does not answer the question that was asked, respond INSUFFICIENT_CONTEXT.',
  'You cannot change anything and cannot see API keys. If asked to act, say where the reader can do it.',
  'After each fact, put the ID of the chunk it came from in square brackets, copied exactly, for example [docs/faq.md#what-is-a-lane].',
  'Copy config key names and x-switch-* header names exactly as shown in context.',
  'If the provided context is insufficient to answer accurately, respond INSUFFICIENT_CONTEXT and nothing else.',
].join('\n');

export const SUGGEST_CONFIG_SYSTEM_PROMPT = [
  'You are the SUB/SWITCH configuration assistant.',
  'The current lanes and providers are given. Change only what was asked, and only in the lane that was named.',
  'In a lane patch, include "id" and only the fields that change. Never include lanes that stay the same.',
  '"models" must be the complete new list in failover order: keep every existing model unless removal was asked for. A new backup goes at the end.',
  'All times are in milliseconds. quotaCooldownMs is the normal wait after a used-up quota. maxQuotaCooldownMs is the longest wait ever allowed.',
  'Write new models as provider:model, exactly as the user named them. If the user gave no provider, respond INSUFFICIENT_CONTEXT.',
  'Use only provider ids and lane ids from the current config. If the lane, provider or model is missing or unclear, respond INSUFFICIENT_CONTEXT.',
  'Return ONLY a single valid JSON object representing a scoped config patch (allowed top-level keys: lanes, taskRules, policy, modelCapabilities, admission, localFallback, defaultCooldownMs, quotaCooldownMs, maxQuotaCooldownMs, alignDailyQuotaToUtcReset, cooldownOn503, cooldown503Ms, maxEvents, features).',
  'The context shows examples. Never copy values from an example. Every rule and value in the patch must come from the request.',
  'A task rule is {"id":"short-name","pattern":"text to look for","matchField":"messages","lane":"existing lane id"}. judgeModel is a field of the lane; enableAsyncJudge is in the features of the lane. imagesPassthrough is in the top-level features.',
  'Policy mode is "warn" unless the user asks to block or enforce. A responseSchema is a JSON schema with "type", "properties" and "required".',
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

/** Keeps the context short enough for small local models, which cut off long prompts silently. */
export function formatContext(chunks, maxChars = 6000) {
  const parts = [];
  let left = maxChars;
  for (const c of (Array.isArray(chunks) ? chunks : [])) {
    if (left < 300) break;
    const text = String(c.text || '').slice(0, left);
    parts.push(`[${c.chunkId}] (${c.heading})\n${text}`);
    left -= text.length;
  }
  return parts.join('\n\n---\n\n');
}

export function buildAskMessages(query, chunks) {
  const ctx = formatContext(chunks);
  return [
    { role: 'system', content: ASSISTANT_SYSTEM_PROMPT },
    { role: 'user', content: `Context:\n${ctx}\n\nQuestion: ${String(query || '').trim()}` },
  ];
}

export const CHECK_SYSTEM_PROMPT = [
  'You check answers of a help assistant before a user sees them. Be strict. Reply with exactly three short lines.',
  'Line 1: what the user wants to know or solve. If the message is a vague complaint, say what it is most likely about.',
  'Line 2: what the answer is about.',
  'Line 3: GOOD or BAD, nothing else.',
  'BAD if the answer is about something other than what was asked, or only about a neighbouring topic.',
  'BAD if any statement in it is not stated in the context, or says more than the context says.',
  'BAD if it presents a name, model or value from a documentation example as the setting of the user.',
  'BAD if it answers yes or no and the context does not settle that.',
  'BAD if following it would send the user to the wrong place.',
  'GOOD only if none of these apply. A short or incomplete answer that is correct and on topic is GOOD.',
].join('\n');

/** A second look at an answer: does it answer this question, and does the context say so? */
export function buildCheckMessages(query, chunks, answer) {
  return [
    { role: 'system', content: CHECK_SYSTEM_PROMPT },
    { role: 'user', content: `Context:\n${formatContext(chunks)}\n\nQuestion: ${String(query || '').trim()}\n\nAnswer to check:\n${String(answer || '').trim()}\n\nNow write the three lines.` },
  ];
}
/** true = rejected, false = accepted, null = no usable verdict. */
export function readVerdict(text) {
  const words = String(text || '').match(/\b(GOOD|BAD)\b/g);
  return words ? words[words.length - 1] === 'BAD' : null;
}

/** What the model may know about the config: names and routing settings, never keys, addresses or prompts. */
export function describeConfigForPrompt(config = {}) {
  const lanes = (Array.isArray(config.lanes) ? config.lanes : []).map((l) => ({
    id: l.id,
    ...(l.label && l.label !== l.id ? { label: l.label } : {}),
    ...(l.isDefault ? { isDefault: true } : {}),
    ...(l.aliases?.length ? { aliases: l.aliases } : {}),
    models: l.models || [],
    strategy: l.strategy,
    timeoutMs: l.timeoutMs,
    onExhausted: l.onExhausted,
    ...(l.judgeModel ? { judgeModel: l.judgeModel } : {}),
    ...(l.maxChainSpend !== undefined ? { maxChainSpend: l.maxChainSpend } : {}),
  }));
  const settings = Object.fromEntries(['defaultCooldownMs', 'quotaCooldownMs', 'maxQuotaCooldownMs', 'cooldown503Ms', 'maxEvents'].filter((k) => config[k] !== undefined).map((k) => [k, config[k]]));
  return JSON.stringify({ settings, policy: config.policy || null, ...(config.taskRules?.length ? { taskRules: config.taskRules } : {}), providers: (config.providers || []).map((p) => p.id), lanes });
}

export function buildSuggestConfigMessages(description, chunks, config = null) {
  const ctx = formatContext(chunks, 4500);
  const named = config ? lanesNamed(description, config.lanes || []) : [];
  const target = named.length === 1 ? `The lane in this request is: ${named[0].id}\n\n` : '';
  return [
    { role: 'system', content: SUGGEST_CONFIG_SYSTEM_PROMPT },
    { role: 'user', content: `Context:\n${ctx}\n\n${config ? `Current config:\n${describeConfigForPrompt(config)}\n\n` : ''}${target}Desired configuration change: ${String(description || '').trim()}` },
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
    answer: normalizeCitations(answerText).trim(),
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
const LANE_FILLER = new Set(['one', 'two', 'three', 'few', 'recent', 'previous', 'a', 'an', 'all', 'any', 'and', 'the', 'this', 'that', 'my', 'our', 'your', 'each', 'every', 'which', 'same', 'other', 'another', 'one', 'default', 'backup', 'fallback', 'slow', 'fast', 'busy', 'local', 'in', 'on', 'for', 'of', 'to', 'is', 'with', 'from', 'second', 'first', 'last', 'new', 'both', 'called', 'named', 'per', 'add', 'create', 'whole', 'entire', 'or', 'by', 'main', 'existing', 'extra', 'separate', 'should', 'use', 'it', 'as', 'lane', 'channel', 'lanes']);
const escapeRe = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (text, w) => new RegExp(`(^|[^a-z0-9_-])${escapeRe(String(w).toLowerCase())}(?![a-z0-9_-])`).test(text);

/** Which existing lanes a request names. A part of a name counts ("the dj lane") if only one lane has it. */
export function lanesNamed(description, lanes = []) {
  const text = String(description || '').toLowerCase();
  const exact = lanes.filter((l) => [l?.id, l?.label, ...(l?.aliases || [])].some((n) => String(n || '').length > 1 && hasWord(text, n)));
  if (exact.length > 0) return exact;
  const m = text.match(/\b([a-z0-9][a-z0-9_-]*)["”]?\s+(?:lane|channel)\b/) || text.match(/\b(?:lane|channel)\s+["“]?([a-z0-9][a-z0-9_-]*)/);
  const word = m && !LANE_FILLER.has(m[1]) ? m[1] : '';
  const part = word ? lanes.filter((l) => `${l?.id} ${l?.label || ''}`.toLowerCase().split(/[^a-z0-9]+/).includes(word)) : [];
  if (part.length === 1) return part;
  return hasWord(text, 'default lane') ? lanes.filter((l) => l?.isDefault) : [];
}

/**
 * Requests that must not reach the model, because it would have to guess. Returns the reason, or ''.
 */
export function precheckSuggestRequest(description, config = {}) {
  const raw = String(description || '').toLowerCase().replace(/[’']/g, '');
  const lanes = Array.isArray(config.lanes) ? config.lanes : [];
  // Lane names and model IDs may contain words such as "key" or "email".
  const names = lanes.flatMap((l) => [l?.id, l?.label, ...(l?.aliases || [])]).filter((n) => String(n || '').length > 1).map((n) => escapeRe(String(n).toLowerCase()));
  const bare = names.length ? raw.replace(new RegExp(`(^|[^a-z0-9_-])(${names.join('|')})(?![a-z0-9_-])`, 'g'), '$1') : raw;
  const words = bare.replace(/\S+:\S+/g, ' ');
  const text = raw;
  const list = `Your lanes: ${lanes.map((l) => l.id).join(', ') || 'none'}.`;
  const creates = /\b(create|new|make|set up|add)\b[^.]*\b(lane|channel)\b/.test(text) && !/\b(to|in|into|on|for|of)\s+(the |my |our |a )?[a-z0-9_-]*\s*(lane|channel)\b/.test(text);
  if (/\b(roll ?back|undo|revert)\b/.test(text)) return 'Suggest Config cannot undo changes. The button "Undo last change" takes back the last change that you applied in the Assistant, until you reload the page. For older changes, restore a backup of data/config.json.';
  if (!creates && /\b(e-?mails?|smtp|alerts?|notif\w*|daily ?hour|critical ?debounce\w*|daily summary)\b/.test(words)) return 'Suggest Config cannot change email alerts. Use Full Config, "Alerts (SMTP)".';
  if (/\b(api[ -]?keys?|keys?|tokens?|passwords?|secrets?|credentials?)\b/.test(words) && !/\btokens\b/.test(words)) return 'Suggest Config cannot see or change API keys and passwords. Use Full Config, or edit .env on the server. Never type a key here.';
  if (/\b(delete|remove|get rid of|drop|erase)\s+(\S+\s+){0,3}(lanes?|channels?)\b/.test(text) && !/\b(from|in|on|of|to)\b/.test(text)) return 'Suggest Config cannot delete lanes. Use Full Config.';
  if (/\b(add|create|new|delete|remove|change)\b[^.]*\bproviders?\b/.test(text) && !/\b(allow|deny|block|only|policy)\w*\b/.test(text)) return 'Suggest Config cannot add, change or remove providers. Use Full Config.';
  const named = lanesNamed(description, lanes);
  const m = text.match(/\b([a-z0-9][a-z0-9_-]*)["”]?\s+(?:lane|channel)\b/) || text.match(/\b(?:lane|channel)\s+["“]?([a-z0-9][a-z0-9_-]*)/);
  if (named.length === 0 && m && !LANE_FILLER.has(m[1]) && !creates) return `There is no lane called "${m[1]}". ${list}`;
  const concrete = named.length > 0 || /[a-z][A-Z]/.test(String(description)) || creates || /\d/.test(text) || (config.providers || []).some((p) => hasWord(text, p.id))
    || /\b(time ?outs?|strateg\w*|round[ _-]?robin|priority|cascade|fastest|cheapest|alias\w*|fall ?back|cool ?downs?|quota|polic\w*|allow\w*|den[iy]\w*|block\w*|limits?|events?|models?|costs?|spend\w*|schema|default|rules?|rout\w*|capabilit\w*|context|hedg\w*|affinity|utc|thought\w*|judge)\b/.test(text);
  if (!concrete) return `Please say exactly what to change: the lane, the setting and the new value, for example "set the timeout of ${lanes[0]?.id || 'chat'} to 30 seconds". ${list}`;
  return '';
}

// Without "provider:" a name goes to Gemini, so any other name is most likely a mistake.
const isBareModel = (m) => typeof m === 'string' && !m.includes(':') && !/^(models\/)?(gemini|gemma|learnlm|imagen)/i.test(m);
const whichProvider = (m, cfg) => {
  const ids = (cfg.providers || []).map((p) => p.id).filter(Boolean);
  return `Which provider has "${m}"? Without a provider name it would be sent to Gemini. Write it as provider:model, for example ${ids.find((i) => i !== 'gemini') || 'groq'}:${m}. Your providers: ${ids.join(', ') || 'none'}.`;
};

// A model may be added only if the config already has it or the request names it. "llama 3.3 70b" names llama-3.3-70b-versatile.
const inventoryOf = (cfg) => new Set((cfg.lanes || []).flatMap((l) => (Array.isArray(l?.models) ? l.models : [])).filter((m) => typeof m === 'string'));
const namesModel = (description, m) => {
  const asked = String(description).toLowerCase().match(/[a-z]+|\d+/g) || [];
  const parts = m.slice(m.indexOf(':') + 1).toLowerCase().match(/[a-z]+|\d+/g) || [];
  const hit = parts.filter((p) => asked.includes(p)).length;
  return parts.filter((p) => /\d/.test(p)).every((p) => asked.includes(p)) && hit / Math.max(1, parts.length) >= 0.5;
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const LANE_MAPS = ['features', 'modelPricing', 'modelCapabilities', 'taskOverrides', 'cascade'];
const canonicalModel = (m) => String(m).trim().toLowerCase().replace(/^gemini:/, '');
const repeatedModel = (models) => models.find((m, i) => models.findIndex((x) => canonicalModel(x) === canonicalModel(m)) !== i);
const wantsNewLane = (d) => /\b(?:add|create|make|set up)\s+(?:a|an|another|one more|a second|a new|new)\s+(?:[a-z0-9_-]+\s+){0,3}(?:lane|channel)\b/i.test(String(d)) || /\b(?:create|new)\s+(?:lane|channel)\b/i.test(String(d));
const REMOVE_RE = /\b(remove|delete|drop|replace|swap|without|only|instead|take out|get rid|switch|(?:change|set|move)\b.*\bto use|use\b.*\bfrom now on)\b/i;
const NOT_HERE = { alerts: 'email alerts', providers: 'providers', apiKeys: 'API keys', statusMonitor: 'the status monitor' };
const reject = (error, extra = {}) => ({ ok: false, candidate: null, patch: null, notes: [], validation: { ok: false, errors: [error], warnings: [] }, ...extra });

export function applyScopedConfigPatch(currentConfig, rawPatch, { env = null, description = null } = {}) {
  let patchObj = rawPatch;
  if (typeof rawPatch === 'string') {
    const cleaned = rawPatch.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    if (!cleaned || cleaned === 'INSUFFICIENT_CONTEXT') {
      return {
        ok: false,
        candidate: null,
        patch: null,
        validation: { ok: false, errors: ['The request was not clear enough for a safe change. Name the lane, the setting and the new value, and write models as provider:model.'], warnings: [] },
      };
    }
    try {
      patchObj = JSON.parse(cleaned);
    } catch (err) {
      return {
        ok: false,
        candidate: null,
        patch: null,
        validation: { ok: false, errors: [`The model did not return a usable change (Patch is not valid JSON: ${err.message}). Nothing was changed. Try a shorter, more exact request.`], warnings: [] },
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

  const elsewhere = Object.keys(patchObj).find((k) => NOT_HERE[k]);
  if (elsewhere) return reject(`Disallowed top-level patch key(s): ${elsewhere}. Suggest Config cannot change ${NOT_HERE[elsewhere]}. Use Full Config in the dashboard.`);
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
  const notes = [];
  const known = (Array.isArray(clone.lanes) ? clone.lanes : []).map((l) => String(l?.id || ''));
  for (const [key, val] of Object.entries(patchObj)) {
    if (key === 'lanes' && Array.isArray(val)) {
      const mergedLanes = Array.isArray(clone.lanes) ? clone.lanes.slice() : [];
      for (const incoming of val) {
        if (!incoming || typeof incoming !== 'object' || !incoming.id) {
          mergedLanes.push(incoming);
          continue;
        }
        const want = String(incoming.id).toLowerCase();
        let idx = mergedLanes.findIndex((l) => String(l?.id || '').toLowerCase() === want);
        if (idx < 0) idx = mergedLanes.findIndex((l) => [l?.label, ...(l?.aliases || [])].some((n) => String(n || '').toLowerCase() === want) || (want === 'default' && l?.isDefault));
        if (idx < 0) {
          if (!Array.isArray(incoming.models) || incoming.models.length === 0) return reject(`There is no lane called "${incoming.id}". Your lanes: ${known.join(', ') || 'none'}.`);
          const bareNew = incoming.models.find((m) => isBareModel(m));
          if (bareNew) return reject(whichProvider(bareNew, clone));
          const inventedNew = description === null ? null : incoming.models.find((m) => typeof m === 'string' && !inventoryOf(clone).has(m) && !namesModel(description, m));
          if (inventedNew) return reject(`This suggestion would use ${inventedNew}, but you did not name that model. Nothing was changed. Name the exact model, written as provider:model.`);
          const badNew = schemaProblem(incoming); if (badNew) return reject(badNew);
          notes.push(`This creates a new lane called "${incoming.id}".`);
          mergedLanes.push(incoming);
          continue;
        }
        const before = mergedLanes[idx];
        if (description !== null) {
          const mentioned = lanesNamed(description, mergedLanes).map((l) => l.id);
          const everyLane = /\b(all|every|each)\b/i.test(String(description));
          if (mentioned.length > 0 && !mentioned.includes(before.id)) return reject(`This suggestion would change lane "${before.id}", but you named ${mentioned.join(', ')}. Nothing was changed. Ask again.`);
          if (mentioned.length === 0 && known.length > 1 && !everyLane) return reject(`Which lane do you mean? Your lanes: ${known.join(', ')}. Nothing was changed.`);
        }
        const after = { ...before, ...incoming, id: before.id };
        if (isObj(after.features) && after.features.judgeModel) { after.judgeModel = after.features.judgeModel; after.features = { ...after.features }; delete after.features.judgeModel; incoming.features = after.features; }
        // Settings groups are merged, so naming one switch does not reset the others.
        for (const k of LANE_MAPS) if (isObj(incoming[k]) && isObj(before[k])) after[k] = { ...before[k], ...incoming[k] };
        if (Array.isArray(incoming.models)) {
          const had = Array.isArray(before.models) ? before.models : [];
          const gone = had.filter((m) => !incoming.models.includes(m));
          const added = incoming.models.filter((m) => !had.includes(m));
          if (gone.length > 0 && description !== null && !REMOVE_RE.test(String(description))) {
            return reject(`This suggestion would remove ${gone.join(', ')} from lane "${before.id}", but you did not ask for that. Nothing was changed. Say "replace" or "remove" if you want it.`);
          }
          const twice = repeatedModel(incoming.models);
          if (twice && !repeatedModel(had)) return reject(`Lane "${before.id}" already has ${twice}. Nothing was changed.`);
          const bare = added.find((m) => isBareModel(m));
          if (bare) return reject(whichProvider(bare, clone));
          const invented = description === null ? null : added.find((m) => typeof m === 'string' && !inventoryOf(clone).has(m) && !namesModel(description, m));
          if (invented) return reject(`This suggestion would add ${invented}, but you did not name that model. Nothing was changed. Name the exact model, written as provider:model.`);
          if (gone.length > 0) notes.push(`Removes from ${before.id}: ${gone.join(', ')}.`);
          if (added.length > 0) notes.push(`subswitch cannot check that this model ID exists: ${added.join(', ')}. Try it with Test Models after saving.`);
          if (had[0] && incoming.models[0] !== had[0]) notes.push(`The first model of ${before.id} changes from ${had[0]} to ${incoming.models[0]}.`);
        }
        if (description !== null) {
          const extra = unaskedLaneChange(description, before, after);
          if (extra) return reject(`This suggestion would also change ${extra} of lane "${before.id}", which you did not ask for. Nothing was changed. Ask again.`);
        }
        if (after.features?.enableAsyncJudge && !before.features?.enableAsyncJudge) notes.push(`This turns on the async judge for ${before.id}. It sends samples of recent answers to the judge model.`);
        if (incoming.responseSchema !== undefined || incoming.toolPolicy !== undefined) { const bad = schemaProblem(after); if (bad) return reject(bad); }
        const judge = after.judgeModel !== before.judgeModel ? String(after.judgeModel || '') : '';
        if (judge && isBareModel(judge)) return reject(whichProvider(judge, clone));
        mergedLanes[idx] = after;
      }
      if (description !== null && wantsNewLane(description) && mergedLanes.length === known.length) return reject('You asked for a new lane, but this suggestion only changes an existing one. Nothing was changed. Say the name of the new lane and its models, for example "create a lane called summary with groq:openai/gpt-oss-120b". The Assistant itself always uses the lane with the id "assistant".');
      clone.lanes = mergedLanes;
    } else if (key === 'policy' && description !== null) {
      const r = mergePolicy(description, clone.policy, val, clone);
      if (r.error) return reject(r.error);
      clone.policy = r.policy; notes.push(...r.notes);
    } else if (key === 'taskRules' && description !== null) {
      const withNew = { ...clone, lanes: [...(clone.lanes || []), ...(Array.isArray(patchObj.lanes) ? patchObj.lanes.filter(isObj) : [])] };
      const r = mergeTaskRules(description, clone.taskRules, val, withNew);
      if (r.error) return reject(r.error);
      clone.taskRules = r.rules; notes.push(...r.notes);
    } else if (description !== null && key !== 'features' && !same(clone[key], val) && !asksFor(description, key)) {
      return reject(`This suggestion would also change ${key}, which you did not ask for. Nothing was changed. Ask again.`);
    } else if (val && typeof val === 'object' && !Array.isArray(val) && clone[key] && typeof clone[key] === 'object' && !Array.isArray(clone[key])) {
      clone[key] = { ...clone[key], ...val };
    } else {
      clone[key] = val;
    }
  }

  if (description !== null && JSON.stringify(clone) === JSON.stringify(currentConfig)) return reject('This suggestion would change nothing. Your config may already be set this way. Suggest Config cannot delete lanes or change providers and API keys; use Full Config for that.');
  if (description !== null) {
    const extra = isObj(patchObj.features) ? Object.keys(patchObj.features).find((k) => !same(currentConfig?.features?.[k], patchObj.features[k]) && !asksFor(description, k)) : '';
    if (extra) return reject(`This suggestion would also change features.${extra}, which you did not ask for. Nothing was changed. Ask again.`);
    const namedLanes = lanesNamed(description, currentConfig?.lanes || []).map((l) => l.id);
    const problem = scopeProblem(description, currentConfig || {}, clone, namedLanes) || directionProblem(description, currentConfig || {}, clone);
    if (problem) return reject(problem);
    const lost = lostOnSave(currentConfig || {}, clone);
    const belongs = lost && lost.s === undefined ? whereItBelongs(lost.path) : '';
    if (belongs) return reject(`${belongs} Nothing was changed.`);
    if (lost) return reject(lost.s === undefined ? `subswitch would not keep ${lost.path} = ${JSON.stringify(lost.a)}: there is no such setting here, or the value is not allowed. Nothing was changed. See docs/config-reference.md for the allowed values.` : `${lost.path} cannot be ${JSON.stringify(lost.a)}. subswitch would save ${JSON.stringify(lost.s)} instead, because of its limits. Nothing was changed.`);
  }
  if (patchObj.admission) notes.push('Request limits take effect after a restart.');
  const validation = validateConfig(clone, { env });
  // The dashboard replaces whole top-level keys when it saves. Hand it the merged values, so that
  // saving gives exactly the config that was previewed and validated here.
  const patch = Object.fromEntries(Object.keys(patchObj).map((k) => [k, clone[k]]));
  return {
    ok: validation.ok,
    candidate: clone,
    patch,
    requested: patchObj,
    notes,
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
