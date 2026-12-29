import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createSwitchProxy } from '../src/proxy.mjs';
import * as ui from '../src/ui_v3.mjs';
import { classifyOperatorQuery } from '../src/assistant_state.mjs';

async function ask(query, fetchImpl) {
  const s = createSwitchProxy({
    initialConfig: { lanes: [{ id: 'live-dj', isDefault: true, models: ['gemini:m1'] }, { id: 'assistant', models: ['gemini:m1'], onExhausted: 'return_503' }] },
    initialSecrets: { GOOGLE_GENERATIVE_AI_API_KEY: 'k' }, fetchImpl,
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${s.server.address().port}/api/assistant/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
    return await r.json();
  } finally { s.server.close(); }
}
const down = async () => new Response('{"error":{"message":"overloaded"}}', { status: 503 });

test('a change to a lane that does not exist gets the list of lanes, without a model', async () => {
  const out = await ask('change the timeout of the banana lane to 30 seconds', async () => { throw new Error('no model needed'); });
  assert.match(out.answer, /no lane called "banana".*live-dj, assistant/);
  for (const q of ['set up a new lane for vision', 'set the timeout for every lane to 30s', 'change the first model of the default lane', 'rename the live-dj lane to dj', 'change the timeout of the live-dj lane to 40 seconds']) {
    assert.equal(classifyOperatorQuery(q, {}, ['live-dj', 'assistant'], []), null, q);
  }
});

test('when the model does not answer, one fitting FAQ entry is shown and no search list', async () => {
  const out = await ask('change the timeout of the live-dj lane to 40 seconds', down);
  assert.notEqual(out.degraded, 'search_only');
  assert.match(out.answer, /did not answer.*How do I change the request timeout of a lane/s);
  assert.match(out.answer, /timeoutMs/);
  assert.equal(out.liveStateStrip, null);
});

test('a question that no FAQ entry fits still falls back to the search list', async () => {
  assert.equal((await ask('timeout zebra gateway telescope failover', down)).degraded, 'search_only');
});

// Runs the real chat window code with a minimal page.
function chatWindow() {
  const html = Object.values(ui).filter((v) => typeof v === 'string').join('\n') + Object.values(ui).filter((v) => typeof v === 'function' && v.length === 0).map((f) => { try { return String(f()); } catch { return ''; } }).join('\n');
  const js = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((c) => c.includes('v3ClearPopoutChat')) || html;
  const els = new Map();
  const el = (id) => {
    if (!els.has(id)) els.set(id, new Proxy({ id, value: '', innerHTML: '', textContent: '', style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }, { get: (t, k) => (k in t ? t[k] : (k === 'querySelectorAll' ? () => [] : () => {})), set: (t, k, v) => { t[k] = v; return true; } }));
    return els.get(id);
  };
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const ctx = { document: { getElementById: el, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => el('new'), body: el('body'), documentElement: el('html') }, sessionStorage: storage, localStorage: storage, location: { hash: '', origin: 'http://x', href: 'http://x', search: '' }, navigator: {}, URLSearchParams, URL, setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, clearInterval() {}, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), console, fetch: async () => ({ ok: true, status: 200, json: async () => ctx.reply || {} }) };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(js, ctx);
  return { ctx, el };
}

test('the chat shows the live state as text, and Clear chat empties the question', async () => {
  const { ctx, el } = chatWindow();
  ctx.reply = { status: 'ok', provenance: 'hybrid', answer: 'Hello', citations: [], liveStateStrip: { coolingCount: 1, cooling: [], recentErrorCount: 1, recentErrors: [{ compact: '429 · live-dj' }] } };
  el('v3-popout-input').value = 'why the timeout?';
  await ctx.v3PopoutAsk();
  assert.match(el('v3-popout-output').innerHTML, /1 model cooling down\. Latest error: 429 · live-dj/);
  assert.doesNotMatch(el('v3-popout-output').innerHTML, /object Object/);
  ctx.v3ClearPopoutChat();
  assert.equal(el('v3-popout-input').value, '');
  assert.equal(el('v3-popout-output').innerHTML, '');
});

test('the "Suggest config patch" button opens Suggest Config with the last question', async () => {
  const { ctx, el } = chatWindow();
  ctx.reply = { status: 'ok', answer: 'Hello', citations: [] };
  el('v3-popout-input').value = 'change the timeout of the live-dj lane to 40 seconds';
  await ctx.v3PopoutAsk();
  ctx.v3PopoutFollowUp('Suggest config patch');
  assert.equal(el('v3-assistant-input').value, 'change the timeout of the live-dj lane to 40 seconds');
});

test('a live answer under System is not marked as unverified', async () => {
  const { ctx, el } = chatWindow();
  ctx.reply = { status: 'live_state', answer: 'live-dj uses gemini:m1', citationVerified: false, unverifiedReason: null };
  el('v3-assistant-input').value = 'what models are configured on the live-dj lane?';
  await ctx.v3AssistantAsk();
  assert.match(el('v3-assistant-status').textContent, /Live state/);
  assert.match(el('v3-assistant-output').innerHTML, /live-dj uses/);
});
