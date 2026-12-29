/**
 * Checks what the model proposes in Suggest Config against what the user asked for.
 * Pure functions, zero dependencies outside this project.
 */
import { normalizeConfig } from './config.mjs';
import { lintSchema } from './schema.mjs';

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const REMOVE = /\b(remove|delete|drop|replace|swap|without|only|just|instead|take out|get rid)\b/i;

/** Words that show that a setting was asked for. Settings that are not listed need part of their own name in the request. */
const ASKED = {
  timeoutMs: /time ?-?outs?|\bslow|\bwait|\bseconds?\b|\bminutes?\b/, strategy: /strateg|priority|round|cheap|fast|\bauto\b|cascade|headroom|\border\b|spread|turns?\b|balanc|escalat/,
  aliases: /alias|\bnames?\b|\bcalled\b/, label: /label|\bnames?\b|renam|\bcalled\b/, onExhausted: /exhaust|\b503\b|fall ?back|\bfails?\b|nothing|all models/, isDefault: /default/,
  maxChainSpend: /spend|cost|budget|\$|dollar/, maxFallbackCostMultiple: /multiple|times|cost/, modelPricing: /pric|cost|free/, responseSchema: /schema|json/, hedgeAfterMs: /hedg/, cascade: /cascade|escalat/,
  contextFloor: /context|floor/, maxAttempts: /attempt|tries|retr/, toolPolicy: /tool/, judgeModel: /judge/, continuityPolicy: /continuity|preserve|best-effort|stateless/, taskOverrides: /override|task/, sessionAffinity: /affinity|sticky|session/,
  defaultCooldownMs: /cool|pause/, quotaCooldownMs: /quota/, maxQuotaCooldownMs: /quota/, cooldownOn503: /503/, cooldown503Ms: /503/, alignDailyQuotaToUtcReset: /utc|align|midnight|reset/, maxEvents: /events?|history/,
  admission: /flight|queue|concurren|admission|limit|parallel|at once|at the same time/, localFallback: /fall ?back|local|ollama/, modelCapabilities: /capabilit|context|window|tools?|json|vision|image/,
  allowedProviders: /allow|\bonly\b|permit|\bjust\b/, deniedProviders: /\bden(y|ied|ies)|block|forbid|\bban\b|never|exclude|\bstop\b|\bnot\b/, maxCostPerRequestUsd: /cost|spend|\$|dollar|cent|expens|budget/, requireDiversity: /divers|different/, allowedRegions: /region|\beu\b|\bus\b|europe|countr/, requireDeterministicCascadeOnly: /determin/, maxAbandonedCostRatio: /abandon|waste/,
  stripThoughtTags: /thought|think|reason/, spokenCleanup: /spoken|speech|clean/, enableAsyncJudge: /judge/, imagesPassthrough: /image/,
};
const parts = (k) => String(k).split(/(?=[A-Z])|[_\d]+/).map((p) => p.toLowerCase()).filter((p) => p.length > 3 && !['model', 'enable', 'default'].includes(p));
export function asksFor(description, key) {
  const text = String(description || '').toLowerCase();
  return text.includes(String(key).toLowerCase()) || (ASKED[key] ? ASKED[key].test(text) : parts(key).some((p) => text.includes(p)));
}

export const GLOBAL_KEYS = ['policy', 'modelCapabilities', 'admission', 'localFallback', 'defaultCooldownMs', 'quotaCooldownMs', 'maxQuotaCooldownMs', 'alignDailyQuotaToUtcReset', 'cooldownOn503', 'cooldown503Ms', 'maxEvents', 'features'];
const POLICY_RULES = ['maxCostPerRequestUsd', 'maxFallbackCostMultiple', 'requireDiversity', 'allowedProviders', 'deniedProviders', 'allowedRegions', 'requireDeterministicCascadeOnly', 'maxAbandonedCostRatio'];
const WHOLE_LANE = ['timeoutMs', 'maxAttempts', 'hedgeAfterMs', 'maxChainSpend', 'maxFallbackCostMultiple', 'sessionAffinity', 'contextFloor', 'onExhausted', 'strategy', 'responseSchema'];
const names = (text, id) => new RegExp(`(^|[^a-z0-9_:-])${String(id).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_:-])`).test(text);

/** The request limits a change to one lane or provider, but the setting reaches further. Returns the reason, or ''. */
export function scopeProblem(description, before, after, laneIds = []) {
  const text = String(description || '').toLowerCase();
  const everywhere = /\b(all|every|each|everywhere|global(ly)?|whole)\b/.test(text);
  const providers = (before.providers || []).map((p) => String(p.id)).filter((id) => names(text, id));
  for (const k of GLOBAL_KEYS) {
    if (same(before[k], after[k]) || everywhere) continue;
    const what = k === 'features' ? Object.keys(after.features || {}).find((f) => !same(before.features?.[f], after.features[f])) || k : k;
    if (laneIds.length) return `${what === 'policy' ? 'The policy' : what} applies to all lanes, not only to ${laneIds.join(', ')}. Nothing was changed. If you want it for all lanes, ask again without the lane name and say "for all lanes".`;
    if (providers.length && !['policy', 'localFallback', 'modelCapabilities'].includes(k)) return `${what} applies to all providers, not only to ${providers.join(', ')}. Nothing was changed. If you want that, ask again and say "for all providers".`;
  }
  if (providers.length && !everywhere) {
    for (const l of after.lanes || []) {
      const b = (before.lanes || []).find((x) => x.id === l.id);
      const k = b && same(b.models, l.models) && WHOLE_LANE.find((x) => !same(b[x], l[x]));
      if (k) return `${k} applies to the whole lane "${l.id}", not only to ${providers.join(', ')}. Nothing was changed. If you want it for the whole lane, ask again without the provider name.`;
    }
  }
  return '';
}

/** "Raise X to 12h" while X is 24h: the user has a wrong idea of the current value. */
export function directionProblem(description, before, after) {
  const text = String(description || '').toLowerCase();
  const up = /\b(raise|increase|extend|lengthen)\b/.test(text), down = /\b(lower|reduce|decrease|shorten|drop|cut)\b/.test(text);
  if (up === down) return '';
  const check = (b, a) => { for (const k of Object.keys(a || {})) if (typeof a[k] === 'number' && typeof b?.[k] === 'number' && (up ? a[k] < b[k] : a[k] > b[k])) return `You asked to ${up ? 'raise' : 'lower'} ${k}, but it is ${b[k]} now, so ${a[k]} would ${up ? 'lower' : 'raise'} it. Nothing was changed. To set it anyway, ask again with "set ${k} to ${a[k]}".`; return ''; };
  for (const l of after.lanes || []) { const b = (before.lanes || []).find((x) => x.id === l.id); const r = b && check(b, l); if (r) return r; }
  return check(before, after);
}

/** A better reason when a setting for all lanes was put into one lane. */
export function whereItBelongs(path) {
  const k = String(path).split('.').pop();
  if (POLICY_RULES.includes(k)) return `${k} is a policy rule. The policy applies to all lanes, so it cannot be set for one lane.`;
  if (GLOBAL_KEYS.includes(k)) return `${k} applies to all lanes, so it cannot be set for one lane.`;
  return '';
}

/** Settings of a lane, or groups inside it, that would change although nobody asked. */
export function unaskedLaneChange(description, before, after) {
  for (const k of Object.keys(after)) {
    if (k === 'id' || k === 'models' || same(before[k], after[k])) continue;
    if (k === 'features') {
      const f = Object.keys(after.features || {}).find((x) => !same(before.features?.[x], after.features[x]) && !asksFor(description, x));
      if (f) return f;
    } else if (!asksFor(description, k)) return k;
  }
  return '';
}

/** Merges a policy patch: only rules that were asked for, and never losing the rules that exist. */
export function mergePolicy(description, before, incoming, config) {
  const notes = [];
  const text = String(description || '').toLowerCase();
  const old = isObj(before) ? before : {};
  const rules = { ...(isObj(old.rules) ? old.rules : {}) };
  const dropped = []; let used = 0;
  const providerIds = (config.providers || []).map((p) => String(p.id).toLowerCase());
  for (const [k, v] of Object.entries(isObj(incoming?.rules) ? incoming.rules : {})) {
    if (same(rules[k], v)) continue;
    if (!asksFor(description, k)) { dropped.push(k); continue; }
    if (Array.isArray(v)) {
      const had = Array.isArray(rules[k]) ? rules[k] : [];
      const list = [...new Set(v.map((x) => String(x).toLowerCase()))].filter((x) => had.includes(x) || new RegExp(`(^|[^a-z0-9_-])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`).test(text));
      if (!list.length) return { error: `The suggestion for ${k} did not match what you named. Nothing was changed. Name the exact ids.` };
      const unknown = /Providers$/.test(k) && list.find((x) => !providerIds.includes(x));
      if (unknown) return { error: `There is no provider called "${unknown}". Your providers: ${providerIds.join(', ')}.` };
      rules[k] = REMOVE.test(text) ? list : [...new Set([...had, ...list])];
      const lost = had.filter((x) => !rules[k].includes(x));
      if (lost.length) notes.push(`Removes from ${k}: ${lost.join(', ')}.`);
    } else rules[k] = v;
    used += 1;
  }
  if (REMOVE.test(text)) {
    for (const k of Object.keys(rules)) if (isObj(incoming?.rules) && !(k in incoming.rules) && asksFor(description, k)) { delete rules[k]; used += 1; notes.push(`Removes the rule ${k}.`); }
  }
  let mode = old.mode || 'warn';
  const want = String(incoming?.mode || '').toLowerCase();
  const modeAsked = /enforc|\bblock|forbid|\bstop\b|\bnever\b|refuse|reject|strict|really/.test(text);
  if (want === 'enforce' && modeAsked) mode = 'enforce';
  if (want === 'warn' && /\bwarn|only report|do not block|dont block|don't block|just tell/.test(text)) mode = 'warn';
  if (!used && mode === (old.mode || 'warn')) return { error: 'The suggestion did not match a policy rule that you asked for. Nothing was changed. Name the rule and its value, or use Full Config.' };
  if (dropped.length) notes.push(`Left out rules that you did not ask for: ${dropped.join(', ')}.`);
  if (mode === 'warn') notes.push('The policy is in warn mode: it only adds a warning and blocks nothing. To really block, ask for "enforce mode".');
  else {
    const allow = Array.isArray(rules.allowedProviders) && rules.allowedProviders.length ? rules.allowedProviders : null;
    const deny = Array.isArray(rules.deniedProviders) ? rules.deniedProviders : [];
    const provider = (m) => { const p = String(m).split(':')[0].toLowerCase(); return String(m).includes(':') && providerIds.includes(p) ? p : 'gemini'; };
    const blocked = (m) => (allow && !allow.includes(provider(m))) || deny.includes(provider(m));
    for (const l of config.lanes || []) {
      const models = Array.isArray(l.models) ? l.models : [];
      const off = models.filter(blocked);
      if (off.length && off.length === models.length) notes.push(`WARNING: lane "${l.id}" would stop working. All its models are blocked: ${off.join(', ')}.`);
      else if (off.length) notes.push(`Lane "${l.id}" would no longer use: ${off.join(', ')}.`);
    }
  }
  return { policy: { version: '1', ...old, mode, rules }, notes };
}

/** Task rules: adds to the rules that exist and accepts only rules that can match. */
export function mergeTaskRules(description, before, incoming, config) {
  const old = Array.isArray(before) ? before : [];
  if (!Array.isArray(incoming)) return { error: 'The suggested task rules are not a list. Nothing was changed.' };
  const text = String(description || '').toLowerCase();
  const notes = [];
  const out = old.slice();
  const lanes = new Set((config.lanes || []).flatMap((l) => [l.id, ...(l.aliases || [])]).map((x) => String(x).toLowerCase()));
  for (const r of incoming) {
    if (!isObj(r)) return { error: 'A suggested task rule is not usable. Nothing was changed.' };
    const rule = { ...r };
    if (!rule.pattern && typeof rule.match === 'string') { rule.pattern = rule.match; delete rule.match; }
    const i = out.findIndex((x) => (rule.id && x.id === rule.id) || (x.pattern === rule.pattern && x.lane === rule.lane));
    if (i >= 0 && Object.keys(rule).every((k) => same(out[i][k], rule[k]))) continue;
    const pattern = String(rule.pattern || '').trim();
    if (!pattern) return { error: 'The suggested task rule has no text to look for, so it would never match. Nothing was changed. Add it under Full Config with "+ Add Rule".' };
    if (!rule.lane || !lanes.has(String(rule.lane).toLowerCase())) return { error: `There is no lane called "${rule.lane || ''}". Create that lane first, then add the rule. Your lanes: ${(config.lanes || []).map((l) => l.id).join(', ')}.` };
    if (!rule.regex && !text.includes(pattern.toLowerCase())) return { error: `The suggested rule looks for "${pattern}", which you did not name. Nothing was changed. Put the exact text in quotes.` };
    if (rule.matchField && !['system', 'messages', 'tools', 'any'].includes(rule.matchField)) return { error: `A task rule cannot look at "${rule.matchField}", only at the system prompt, the messages or the tools. Nothing was changed. If you meant taskOverrides, set them on the lane: they map a task name to a model, not to a lane.` };
    if (rule.regex) return { error: 'Suggest Config does not write rules with regular expressions. Add it under Full Config or in config.json.' };
    if (i >= 0) out[i] = { ...out[i], ...rule }; else out.push(rule);
    if (!rule.matchField) notes.push(`The rule looks for "${pattern}" in all messages. For the system prompt only, set matchField to system.`);
  }
  if (REMOVE.test(text)) {
    const gone = old.filter((x) => !incoming.some((r) => isObj(r) && (r.id === x.id || (r.pattern === x.pattern && r.lane === x.lane))));
    if (gone.length) { notes.push(`Removes task rules: ${gone.map((x) => x.id || x.pattern).join(', ')}.`); return { rules: out.filter((x) => !gone.includes(x)), notes }; }
  }
  return { rules: out, notes };
}

export function schemaProblem(lane) {
  if (lane.responseSchema !== undefined) {
    const r = lintSchema(lane.responseSchema);
    if (!r.ok || !lane.responseSchema.type) return `The suggested responseSchema is not a valid JSON schema${r.errors?.[0] ? ` (${r.errors[0]})` : ''}. With it, every answer of this lane that is not streamed would fail. Example: {"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}`;
  }
  for (const t of Array.isArray(lane.toolPolicy) ? lane.toolPolicy : []) if (t?.argsSchema && !lintSchema(t.argsSchema).ok) return `The argsSchema of tool "${t.name}" is not a valid JSON schema (${lintSchema(t.argsSchema).errors[0]}).`;
  return '';
}

/**
 * Saving a config cleans it up: unknown settings vanish and values outside the limits are changed.
 * Returns the first requested change that would not survive, so that Apply never does less than it shows.
 */
export function lostOnSave(before, after) {
  const saved = normalizeConfig(JSON.parse(JSON.stringify(after)));
  const walk = (b, a, s, path) => {
    if (same(a, b)) return null;
    if (isObj(a)) {
      if (!isObj(s)) return { path, a, s };
      for (const k of Object.keys(a)) { const r = walk(isObj(b) ? b[k] : undefined, a[k], s[k], path ? `${path}.${k}` : k); if (r) return r; }
      return null;
    }
    return same(a, s) || (typeof a === 'number' && Number(s) === a) ? null : { path, a, s };
  };
  for (const k of Object.keys(after)) {
    if (same(after[k], before[k]) || k === 'policy' || k === 'providers') continue;
    if (k === 'lanes') {
      for (const l of after.lanes) {
        const b = (before.lanes || []).find((x) => x.id === l.id); if (same(b, l)) continue;
        const s = saved.lanes.find((x) => String(x.id).toLowerCase() === String(l.id).toLowerCase());
        const r = walk(b || {}, l, s, ''); if (r && !['color', 'bus', 'id'].includes(r.path)) return r;
      }
    } else if (k === 'taskRules') { for (const r of after.taskRules) { const s = saved.taskRules.find((x) => x.pattern === String(r.pattern || '').trim() && x.lane === String(r.lane || '').trim()); const bad = !s ? 'pattern' : Object.keys(r).find((f) => f !== 'id' && !same(r[f], s[f])); if (bad) return { path: `taskRules.${bad}`, a: r[bad], s: s?.[bad] }; } } else { const r = walk(before[k], after[k], saved[k], k); if (r) return r; }
  }
  return null;
}
