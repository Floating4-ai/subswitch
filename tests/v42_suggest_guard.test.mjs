import test from 'node:test';
import assert from 'node:assert/strict';
import { applyScopedConfigPatch, precheckSuggestRequest } from '../src/assistant.mjs';
import { verifyCitations } from '../src/citation_check.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';
import { buildLiveAnswer } from '../src/assistant_live.mjs';
import { classifyOperatorQuery } from '../src/assistant_state.mjs';

const Q = 'ollama:qwen3:4b-instruct';
const cfg = (x = {}) => normalizeConfig({
  providers: [{ id: 'gemini', apiKeyEnv: 'K' }, { id: 'groq', baseUrl: 'https://g.invalid/v1', apiKeyEnv: 'K' }, { id: 'ollama', baseUrl: 'http://o.invalid/v1' }, { id: 'openrouter', baseUrl: 'https://r.invalid/v1', apiKeyEnv: 'K' }],
  lanes: [
    { id: 'live-dj', label: 'Live DJ', isDefault: true, models: ['groq:a', Q], strategy: 'priority', onExhausted: 'return_503' },
    { id: 'coder', label: 'Coder', models: ['groq:b', Q], strategy: 'priority', onExhausted: 'return_503' },
    { id: 'assistant', label: 'Assistant', models: [Q], strategy: 'priority', onExhausted: 'return_503' },
  ], ...x,
});
const run = (description, patch, c = cfg()) => {
  const early = precheckSuggestRequest(description, c);
  return early ? { ok: false, validation: { errors: [early] }, early: true } : applyScopedConfigPatch(c, patch, { description });
};
const refused = (d, p, re, c) => { const r = run(d, p, c); assert.equal(r.ok, false, d); assert.match(r.validation.errors[0], re, d); };
const works = (d, p, c) => { const r = run(d, p, c); assert.equal(r.ok, true, `${d}: ${r.validation.errors}`); return r; };

test('policy: examples from the docs are left out and blocked lanes are named', () => {
  const r = works('Add a deniedProviders: ["openrouter"] policy rule in enforce mode.', { policy: { mode: 'enforce', rules: { maxCostPerRequestUsd: 0.05, requireDiversity: true, allowedProviders: ['groq', 'gemini', 'openrouter'], deniedProviders: ['example-denied', 'openrouter'], allowedRegions: ['us', 'eu'] } } });
  assert.deepEqual(r.candidate.policy, { version: '1', mode: 'enforce', rules: { deniedProviders: ['openrouter'] } });
  assert.match(r.notes.join(' '), /Left out/);
  const w = works('Add an allowedProviders policy rule allowing only groq and gemini.', { policy: { mode: 'enforce', rules: { allowedProviders: ['groq', 'gemini'] } } });
  assert.equal(w.candidate.policy.mode, 'warn');
  assert.match(w.notes.join(' '), /blocks nothing/);
  const e = works('enforce that only groq and gemini are allowed', { policy: { mode: 'enforce', rules: { allowedProviders: ['groq', 'gemini'] } } });
  assert.match(e.notes.join(' '), /WARNING: lane "assistant" would stop working/);
});

test('policy: existing rules survive a new one', () => {
  const c = cfg({ policy: { version: '1', mode: 'enforce', rules: { deniedProviders: ['groq'], maxCostPerRequestUsd: 0.1 } } });
  const r = works('also deny openrouter', { policy: { mode: 'warn', rules: { deniedProviders: ['openrouter'] } } }, c);
  assert.deepEqual(r.candidate.policy, { version: '1', mode: 'enforce', rules: { deniedProviders: ['groq', 'openrouter'], maxCostPerRequestUsd: 0.1 } });
});

test('task rules must be able to match and must keep the existing ones', () => {
  const d = 'Add a taskRule that routes requests containing paperless to a lane called docs.';
  for (const rule of [{ match: 'paperless', lane: 'docs' }, { pattern: 'paperless', lane: 'docs' }]) refused(d, { taskRules: [rule] }, /no lane called "docs"/);
  refused(d, { taskRules: [{ id: 'x', condition: { value: 'paperless' }, action: { lane: 'docs' } }] }, /never match/);
  const c = cfg({ taskRules: [{ id: 'old', pattern: 'you are a dj', lane: 'live-dj', matchField: 'system' }] });
  const r = works('Add a taskRule that sends requests containing paperless to coder', { taskRules: [{ match: 'paperless', lane: 'coder' }] }, c);
  assert.deepEqual(r.candidate.taskRules.map((x) => x.pattern), ['you are a dj', 'paperless']);
});

test('a schema that would make every answer fail is refused', () => {
  const d = 'Set responseSchema on the coder lane to require {"answer": "string"}.';
  refused(d, { lanes: [{ id: 'coder', responseSchema: { answer: 'string' } }] }, /not a valid JSON schema/);
  works(d, { lanes: [{ id: 'coder', responseSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } }] });
});

test('a value that subswitch would change on saving is refused', () => {
  refused('Set maxQuotaCooldownMs to 48 hours.', { maxQuotaCooldownMs: 172800000 }, /cannot be 172800000.*86400000/);
  refused('keep 5000 events', { maxEvents: 5000 }, /500/);
  refused('set maxTokens of the coder lane to 400', { lanes: [{ id: 'coder', maxTokens: 400 }] }, /would not keep maxTokens/);
  works('Set maxQuotaCooldownMs to 6 hours.', { maxQuotaCooldownMs: 21600000 });
});

test('changes that were not asked for are refused', () => {
  refused('set the timeout of the coder lane to 45 seconds', { lanes: [{ id: 'coder', timeoutMs: 45000, strategy: 'round_robin' }] }, /also change strategy/);
  refused('set the timeout of the coder lane to 45 seconds', { lanes: [{ id: 'coder', timeoutMs: 45000 }], maxEvents: 300 }, /also change maxEvents/);
});

test('reasonable requests work', () => {
  assert.equal(works('Increase timeoutMs to 600000 for the default lane.', { lanes: [{ id: 'default', timeoutMs: 600000 }] }).candidate.lanes[0].timeoutMs, 600000);
  assert.equal(works('Turn on imagesPassthrough.', { features: { imagesPassthrough: true } }).candidate.features.imagesPassthrough, true);
  assert.deepEqual(works('Change the assistant lane to use ollama:llama3.1.', { lanes: [{ id: 'assistant', models: ['ollama:llama3.1'] }] }).candidate.lanes[2].models, ['ollama:llama3.1']);
  const j = works('Set judgeModel of coder to gemini-2.5-flash and enable the async judge.', { lanes: [{ id: 'coder', features: { enableAsyncJudge: true, judgeModel: 'gemini-2.5-flash' } }] }).candidate.lanes[1];
  assert.equal(j.judgeModel, 'gemini-2.5-flash'); assert.equal(j.features.enableAsyncJudge, true);
  works('Make the default lane use cheapest_healthy.', { lanes: [{ id: 'live-dj', strategy: 'cheapest_healthy' }] });
  works('Set maxChainSpend to 0.02 on the coder lane.', { lanes: [{ id: 'coder', maxChainSpend: 0.02 }] });
  works('Change defaultCooldownMs to 30 seconds.', { defaultCooldownMs: 30000 });
  works('Add a new lane called vision with gemini:gemini-2.5-pro and groq:llama-4-scout, strategy priority.', { lanes: [{ id: 'vision', label: 'Vision', models: ['gemini:gemini-2.5-pro', 'groq:llama-4-scout'], strategy: 'priority' }] });
  works('use round robin for the coder lane', { lanes: [{ id: 'coder', strategy: 'round_robin' }] });
  works('give the coder lane the alias dev', { lanes: [{ id: 'coder', aliases: ['dev'] }] });
  works('add groq llama-3.3-70b-versatile as a backup to coder', { lanes: [{ id: 'coder', models: ['groq:b', Q, 'groq:llama-3.3-70b-versatile'] }] });
  works('turn off thoughts for coder', { lanes: [{ id: 'coder', features: { stripThoughtTags: false } }] });
});

test('duplicates, wrong targets and values below the limit are refused', () => {
  const c = cfg(); c.lanes.push({ ...c.lanes[1], id: 'chat', label: 'Chat', aliases: [], models: ['gemini-2.5-flash', Q] });
  refused('add gemini-2.5-flash to the chat lane', { lanes: [{ id: 'chat', models: ['gemini-2.5-flash', Q, 'gemini:gemini-2.5-flash'] }] }, /already has/, c);
  refused('add a second assistant lane so it answers faster', { lanes: [{ id: 'assistant', models: [Q, 'groq:a'] }] }, /asked for a new lane/);
  refused('set maxAttempts to 0 on live-dj', { lanes: [{ id: 'live-dj', maxAttempts: 0 }] }, /would not keep maxAttempts/);
  refused('just make live-dj faster', { lanes: [{ id: 'live-dj', timeoutMs: 60000 }] }, /also change timeoutMs/);
  refused('set dailyHour to 25', {}, /Full Config/);
  assert.equal(works('add allowedProviders for groq, gemini and openrouter', { policy: { mode: 'enforce', rules: { allowedProviders: ['groq', 'gemini', 'openrouter'] } } }).candidate.policy.mode, 'warn');
});

test('a task rule that would be saved differently is refused, and a citation id is not a header', () => {
  refused('add a taskOverride so taskHint=coding uses the coder lane', { taskRules: [{ id: 'c', pattern: 'coding', matchField: 'taskHint', lane: 'coder' }] }, /cannot look at "taskHint"/);
  const c = [{ chunkId: 'docs/faq.md#what-is-x-switch-lane-and-where-do-i-put-it', heading: 'What is x-switch-lane?', text: 'x-switch-lane: a header' }];
  assert.equal(verifyCitations('Set `x-switch-lane` [docs/faq.md#what-is-x-switch-lane-and-where-do-i-put-it].', c).verified, true);
  assert.equal(verifyCitations('Set `x-switch-magic` [docs/faq.md#what-is-x-switch-lane-and-where-do-i-put-it].', c).verified, false);
});

test('a change for one lane or provider may not reach further without a word', () => {
  refused('Enable alignDailyQuotaToUtcReset on gemini.', { alignDailyQuotaToUtcReset: true }, /all providers/);
  refused('Can maxAttempts be set to 2 on models for groq inside live-dj.', { lanes: [{ id: 'live-dj', maxAttempts: 2 }] }, /whole lane/);
  refused('Enable imagesPassthrough for gemini on live-dj.', { features: { imagesPassthrough: true } }, /all lanes/);
  refused('Raise maxQuotaCooldownMs to 12h on live-dj.', { maxQuotaCooldownMs: 43200000 }, /all lanes/);
  refused('Raise maxQuotaCooldownMs to 12h', { maxQuotaCooldownMs: 43200000 }, /would lower it/);
  refused('Add an allowedRegions constraint of us-east to coder in enforce mode.', { policy: { mode: 'enforce', rules: { allowedRegions: ['us-east'] } } }, /policy applies to all lanes/);
  refused('Set cooldownOn503 to false on coder.', { lanes: [{ id: 'coder', features: { cooldownOn503: false } }] }, /applies to all lanes/);
  refused('Set maxCostPerRequestUsd to 0.15 on coder.', { lanes: [{ id: 'coder', maxCostPerRequestUsd: 0.15 }] }, /policy rule/);
  refused('Roll back my last two lane edits.', {}, /cannot undo/);
  works('Lower timeoutMs on coder from 120000 to 25000.', { lanes: [{ id: 'coder', timeoutMs: 25000 }] });
  works('Set maxQuotaCooldownMs to 12 hours for all lanes', { maxQuotaCooldownMs: 43200000 });
  works('Switch coder to use ollama first and groq second.', { lanes: [{ id: 'coder', models: [Q, 'groq:b'] }] });
  works('Point localFallback at http://10.1.0.45:11434 with llama3.2.', { localFallback: { enabled: true, baseUrl: 'http://10.1.0.45:11434/v1', model: 'llama3.2' } });
  assert.equal(classifyOperatorQuery('I renamed a lane in config without updating its alias, do old clients get a 404 or hit live-dj?', {}, ['live-dj'], []), null);
});

test('regex task rules keep their flag when a config is saved', () => {
  assert.equal(cfg({ taskRules: [{ id: 'a', pattern: '^x', regex: true, lane: 'coder' }] }).taskRules[0].regex, true);
});

test('counts by lane and raw rows are answered live after any question', () => {
  for (const slots of [{}, { lastTool: 'get_config_summary', lastArgs: {} }]) {
    assert.equal(classifyOperatorQuery('after that, count those by lane', slots, ['coder'], []).tool, 'get_error_summary');
    assert.equal(classifyOperatorQuery('show raw rows', slots, ['coder'], []).tool, 'get_recent_errors');
  }
});

test('questions about the own setup are answered from the config', () => {
  const ids = ['live-dj', 'coder', 'assistant'];
  const c = cfg();
  const ask = (q) => buildLiveAnswer({ plan: classifyOperatorQuery(q, {}, ids, ['groq']), config: c }).answer;
  assert.match(ask('what models are configured on the coder lane?'), /groq:b/);
  assert.match(ask('which lane is the default if I just call /v1/chat/completions?'), /default lane is \*\*live-dj/);
  assert.equal(classifyOperatorQuery('can I show only errors that came from groq?', {}, ids, ['groq']).tool, 'get_recent_errors');
  for (const q of ['does the assistant work if the model behind the assistant lane is down?', 'what models should I use for the coder lane?', 'how do I add a model to the coder lane?', 'how do I set the timeout of coder?']) assert.equal(classifyOperatorQuery(q, {}, ids, ['groq']), null, q);
});

test('an answer that fails the second check is not shown', async () => {
  for (const [verdict, expected, check] of [['It is about routing.\nIt is GOOD at that.\nGOOD', 'ok', 'passed'], ['Wants routing.\nThe answer is about alerts.\nBAD', 'insufficient_context', 'rejected'], ['', 'ok', 'skipped'], ['HANG', 'ok', 'skipped']]) {
    let n = 0;
    const srv = createSwitchProxy({ assistantCheckTimeoutMs: 1000, initialConfig: cfg(), initialSecrets: { K: 'k' }, fetchImpl: async (url, o) => {
      n += 1;
      const u = JSON.parse(o.body).messages.at(-1).content;
      const id = u.match(/\[(docs\/[^\]]+|README[^\]]+)\]/)[1];
      const checking = /write the three lines\.$/.test(u);
      if (checking && verdict === 'HANG') return new Promise((_, no) => o.signal.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError'))));
      return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: checking ? verdict : `It uses the wrong model [${id}].` }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    } });
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
    const j = await (await fetch(`http://127.0.0.1:${srv.server.address().port}/api/assistant/ask`, { method: 'POST', body: JSON.stringify({ query: 'purple elephants route sideways through the ledger window' }) })).json();
    srv.server.close();
    assert.equal(j.status, expected, verdict); assert.equal(j.answerCheck, check, verdict); assert.ok(n >= 2);
  }
});

test('Apply is off unless the operator turns it on', async () => {
  for (const [opt, on] of [[{}, false], [{ assistantApplyEnabled: true }, true]]) {
    const srv = createSwitchProxy({ ...opt, initialConfig: cfg(), initialSecrets: { K: 'k' }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '{"maxEvents":300}' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } }) });
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.server.address().port}`;
    const j = await (await fetch(`${base}/api/assistant/suggest-config`, { method: 'POST', body: JSON.stringify({ description: 'keep 300 events' }) })).json();
    const html = await (await fetch(`${base}/`)).text();
    srv.server.close();
    assert.equal(j.ok, true); assert.equal(j.applyEnabled, on); assert.equal('applyUrl' in j, on);
    assert.match(html, /id="v3-assistant-apply-btn"[^>]*disabled hidden/);
  }
});
