import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { classifyOperatorQuery } from '../src/assistant_state.mjs';
import { buildLiveAnswer } from '../src/assistant_live.mjs';
import { applyScopedConfigPatch, buildSuggestConfigMessages, precheckSuggestRequest } from '../src/assistant.mjs';
import { closestFaq, matchFaq, faqText } from '../src/faq_match.mjs';
import { verifyCitations } from '../src/citation_check.mjs';
import { validateConfig } from '../src/validate.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

const LANES = ['live-dj', 'coder', 'assistant'];
const PROV = ['groq', 'gemini', 'ollama'];
const plan = (q, slots = {}) => classifyOperatorQuery(q, slots, LANES, PROV);
const index = JSON.parse(fs.readFileSync(new URL('../docs/index.json', import.meta.url), 'utf8'));
const cfg = () => ({
  providers: [{ id: 'groq', baseUrl: 'https://g.invalid/v1', apiKeyEnv: 'K', apiKey: 'SECRET' }, { id: 'ollama', baseUrl: 'http://o.invalid/v1' }],
  lanes: [
    { id: 'live-dj', label: 'DJ', isDefault: true, models: ['groq:a', 'ollama:b'], strategy: 'priority', onExhausted: 'return_503', features: { stripThoughtTags: true, spokenCleanup: true } },
    { id: 'coder', label: 'Coder', models: ['ollama:b'], strategy: 'priority', onExhausted: 'return_503' },
  ],
});

test('how-to questions about live topics go to the docs', () => {
  for (const q of ['How do cooldowns work?', 'How do I reset cooldowns without restarting?', 'Why is a cooldown 24 hours? What is maxQuotaCooldownMs?', 'What is 529 shedding and x-switch-shed?', 'How do I see the last errors in the dashboard?', 'Why do I get errors after changing providers?', 'How many lanes should I have?', 'How many cooldowns can a model have before it is removed?', 'Does clearing cooldowns reset stats?', 'Where is the Undo toast for clearing cooldowns?', 'How do I know if a provider is down vs cooling down?']) assert.equal(plan(q), null, q);
});

test('questions about current values are answered live, with the filters that were asked for', () => {
  const p = plan('show the last 5 errors on live-dj, but only 503s');
  assert.deepEqual([p.tool, p.args.limit, p.args.lane, p.args.statusCode], ['get_recent_errors', 5, 'live-dj', 503]);
  assert.equal(plan('how many errors for today?').args.lane, undefined);
  assert.equal(plan('how many errors in total?').args.lane, undefined);
  assert.equal(plan('last 5 errors for groq').args.provider, 'groq');
  assert.equal(plan('which lane has the most errors?').tool, 'get_error_summary');
  assert.equal(plan('is anything queued right now?').tool, 'get_admission_stats');
  assert.equal(plan("what's wrong with live-dj?").tool, 'lane_status');
  assert.equal(plan('last errors on the radio lane').tool, 'unknown_lane');
});

test('follow-ups keep the earlier filters', () => {
  const events = [{ type: 'error', status: 401, lane: 'live-dj', provider: 'groq', model: 'groq:a', errorClass: 'AUTH_CONFIG', timestamp: new Date().toISOString() }];
  const ask = (q, slots) => buildLiveAnswer({ plan: plan(q, slots), events, health: { lanes: [] }, config: { lanes: LANES.map((id) => ({ id })) }, slots });
  const first = ask('show the last 5 errors on live-dj', {});
  assert.deepEqual(plan('and for the coder lane?', first.slots).args.lane, 'coder');
  assert.equal(plan('Count by lane', first.slots).tool, 'get_error_summary');
  assert.equal(plan('Show raw rows', first.slots).tool, 'get_recent_errors');
  assert.equal(plan('Filter to 503 only', first.slots).args.statusCode, 503);
  assert.match(ask('how do I fix that?', first.slots).answer, /refused the API key[\s\S]*Clear Cooldowns/);
  assert.equal(plan('reset the filters', first.slots).tool, 'reset_filters');
});

test('error counts say when the event list is too short', () => {
  const now = Date.now();
  const events = Array.from({ length: 80 }, (_, i) => ({ type: 'error', status: 503, lane: 'live-dj', timestamp: new Date(now - i * 30_000).toISOString() }));
  const r = buildLiveAnswer({ plan: plan('how many errors in the last 24 hours?'), events, config: { maxEvents: 80, lanes: [] }, slots: {}, nowMs: now });
  assert.match(r.answer, /not complete/);
});

test('a suggestion for one lane keeps every other lane when it is applied', () => {
  const cur = cfg();
  const r = applyScopedConfigPatch(cur, { lanes: [{ id: 'coder', timeoutMs: 45000 }] }, { description: 'set the coder timeout to 45 seconds' });
  assert.ok(r.ok, r.validation.errors.join());
  const saved = { ...cur, ...r.patch }; // what the Apply button sends
  assert.deepEqual(saved.lanes, r.candidate.lanes);
  assert.equal(saved.lanes.length, 2);
  assert.deepEqual(saved.lanes[1].models, ['ollama:b']);
});

test('a suggestion cannot quietly remove models, reset switches or change another lane', () => {
  const s = (patch, description) => applyScopedConfigPatch(cfg(), { lanes: [patch] }, { description });
  assert.match(s({ id: 'live-dj', models: ['groq:c'] }, 'add groq c as a backup to live-dj').validation.errors[0], /would remove groq:a, ollama:b/);
  assert.ok(s({ id: 'live-dj', models: ['groq:c'] }, 'replace all models of live-dj with groq c').ok);
  assert.ok(s({ id: 'live-dj', models: ['groq:a', 'ollama:b', 'groq:c'] }, 'add groq c as a backup to live-dj').ok);
  assert.equal(s({ id: 'live-dj', features: { spokenCleanup: false } }, 'spoken cleanup off for live-dj').candidate.lanes[0].features.stripThoughtTags, true);
  assert.match(s({ id: 'live-dj', timeoutMs: 5000 }, 'set the coder timeout to 5 seconds').validation.errors[0], /you named coder/);
  assert.match(s({ id: 'radio', timeoutMs: 5000 }, 'radio timeout').validation.errors[0], /no lane called "radio"/);
  assert.match(applyScopedConfigPatch(cfg(), { lanes: [] }, { description: 'delete all lanes' }).validation.errors[0], /change nothing/);
  assert.match(applyScopedConfigPatch(cfg(), { alerts: { enabled: true } }).validation.errors[0], /Full Config/);
});

test('the model sees the current lanes but no secrets', () => {
  const text = JSON.stringify(buildSuggestConfigMessages('x', [], cfg()));
  assert.ok(text.includes('live-dj') && text.includes('groq:a'));
  assert.ok(!text.includes('SECRET') && !text.includes('g.invalid'));
});

test('FAQ answers are used only for a clear match', () => {
  const m = matchFaq(index, 'Can two lanes share the same alias?');
  assert.match(faqText(m.chunk), /unique/);
  for (const q of ["What's the difference between priority and auto?", "What's the weather in Lisbon?", 'How do I delete a lane?', 'does clear cooldowns fix a wrong api key', 'Can I turn off the audit log?', 'how do I turn off JSONL logs', 'How do I disable email alerts?']) assert.equal(matchFaq(index, q), null, q);
});

async function withProxy(config, fn) {
  const calls = [];
  const srv = createSwitchProxy({ initialConfig: config, initialSecrets: { K: 'k' }, fetchImpl: async (url) => { calls.push(String(url)); return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } }); } });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  try { await fn((body) => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), calls); } finally { srv.server.close(); }
}
const msg = { model: 'main', messages: [{ role: 'user', content: 'hi' }] };
const provs = [{ id: 'gemini', type: 'gemini', baseUrl: 'https://gem.invalid/v1', apiKeyEnv: 'K' }, { id: 'pa', baseUrl: 'https://pa.invalid/v1', apiKeyEnv: 'K' }, { id: 'pb', baseUrl: 'https://pb.invalid/v1', apiKeyEnv: 'K' }];

test('an unknown provider prefix is never sent to Gemini', async () => {
  await withProxy({ providers: provs, lanes: [{ id: 'main', isDefault: true, models: ['custom-6:x', 'pa:y'], strategy: 'priority' }] }, async (post, calls) => {
    const r = await post(msg);
    assert.equal(r.status, 200);
    assert.deepEqual(calls, ['https://pa.invalid/v1/chat/completions']);
  });
  assert.equal(validateConfig({ providers: provs, lanes: [{ id: 'main', isDefault: true, models: ['custom-6:x'] }] }).ok, false);
});

test('a denied provider never receives the prompt, and the next allowed model answers', async () => {
  const policy = { version: '1', mode: 'enforce', rules: { deniedProviders: ['pa'] } };
  await withProxy({ policy, providers: provs, lanes: [{ id: 'main', isDefault: true, models: ['pa:x', 'pb:y'], strategy: 'priority' }] }, async (post, calls) => {
    assert.equal((await post(msg)).status, 200);
    assert.deepEqual(calls, ['https://pb.invalid/v1/chat/completions']);
  });
  await withProxy({ policy, providers: provs, lanes: [{ id: 'main', isDefault: true, models: ['pa:x'], strategy: 'priority' }] }, async (post, calls) => {
    assert.equal((await post(msg)).status, 403);
    assert.deepEqual(calls, []);
  });
});

test('every FAQ entry is in the index', () => {
  const titles = [...fs.readFileSync(new URL('../docs/faq.md', import.meta.url), 'utf8').matchAll(/^### (.+)$/gm)].map((m) => m[1]);
  const have = new Set(index.chunks.filter((c) => c.path === 'docs/faq.md').map((c) => c.heading));
  assert.deepEqual(titles.filter((t) => !have.has(t)), []);
  assert.match(faqText(matchFaq(index, 'Can I send alerts to multiple recipients?')?.chunk || closestFaq(index, 'Can I send alerts to multiple recipients?')), /commas/);
});

test('citations with small spelling differences count, wrong ones do not', () => {
  const c = [{ chunkId: 'docs/faq.md#a', text: 'x' }, { chunkId: 'docs/policy-dsl.md#b', text: 'y' }];
  for (const t of ['It works [chunkId:docs/faq.md#a].', 'It works [chunkId: docs/faq.md#a].', 'It works [docs/faq.md#a, docs/policy-dsl.md#b].', 'It works [policy-dsl.md#b].']) assert.equal(verifyCitations(t, c).verified, true, t);
  assert.equal(verifyCitations('It works [docs/other.md#a].', c).verified, false);
});

test('an answer that admits it does not know is treated as not covered', () => {
  const c = [{ chunkId: 'docs/faq.md#a', text: 'x' }];
  for (const t of ['INSUFFICIENT_CONTEXT', 'The provided context does not mention that. [docs/faq.md#a] INSUFFICIENT_CONTEXT', 'The provided context does not mention support for this [docs/faq.md#a].']) assert.equal(verifyCitations(t, c).insufficient, true, t);
  assert.equal(verifyCitations('SUB/SWITCH does not support this [docs/faq.md#a].', c).insufficient, false);
});

test('Suggest Config refuses requests that it would have to guess', () => {
  const c = cfg(); c.lanes.push({ id: 'chat', label: 'Chat', models: ['ollama:b'] }, { id: 'email', label: 'Email', models: ['ollama:b'] });
  for (const q of ['change the timeout of the radio lane to 30 seconds', 'turn on email alerts', 'my openai key is wrong, fix it', 'make it faster', 'delete all lanes', 'delete the coder lane', 'add a provider called mistral']) assert.ok(precheckSuggestRequest(q, c), q);
  for (const q of ['set the timeout of the coder lane to 45 seconds', 'remove groq:test-key from live-dj', 'keep 300 events', 'create a new lane called summary that uses ollama', 'set the timeout of the email lane to 30 seconds', 'drop the timeout of the coder lane to 30 seconds', 'raise the timeout on every lane to 60 seconds']) assert.equal(precheckSuggestRequest(q, c), '', q);
  const bare = applyScopedConfigPatch(c, { lanes: [{ id: 'chat', models: ['ollama:b', 'mistral-large'] }] }, { description: 'add mistral-large to the chat lane' });
  assert.match(bare.validation.errors[0], /Which provider/);
  const invented = applyScopedConfigPatch(c, { lanes: [{ id: 'chat', models: ['ollama:b', 'groq:some-model-9b'] }] }, { description: 'add a backup to the chat lane' });
  assert.match(invented.validation.errors[0], /did not name that model/);
  assert.equal(applyScopedConfigPatch(c, { lanes: [{ id: 'coder', timeoutMs: 30000 }] }, { description: 'set the timeout to 30 seconds' }).ok, false);
  assert.equal(applyScopedConfigPatch(c, { lanes: [{ id: 'chat', models: ['ollama:b', 'groq:llama-3.3-70b-versatile'] }] }, { description: 'add groq llama 3.3 70b to the chat lane' }).ok, true);
});
