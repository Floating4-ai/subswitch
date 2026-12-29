import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSwitchProxy } from '../src/proxy.mjs';
import { getErrorSummary } from '../src/assistant_state.mjs';

const J = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...h } });
const answer = (finish = 'stop') => J({ choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: finish }], usage: { prompt_tokens: 1000, completion_tokens: 500 } });
const stream = () => new Response(['{"choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}', '{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}', '{"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":500}}', '[DONE]'].map((x) => `data: ${x}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const price = { inputPer1M: 1, outputPer1M: 10 };
const messages = [{ role: 'user', content: 'x' }];

async function withProxy({ lane = {}, top = {}, fetchImpl, options = {} }, fn) {
  const s = createSwitchProxy({
    initialConfig: { providers: [{ id: 'pa', baseUrl: 'https://pa.invalid/v1', apiKeyEnv: 'K' }], lanes: [{ id: 'main', isDefault: true, models: ['pa:m1', 'pa:m2', 'pa:m3', 'pa:m4'], strategy: 'priority', onExhausted: 'return_503', modelPricing: { 'pa:m1': price, 'pa:m2': price }, ...lane }], ...top },
    initialSecrets: { K: 'k' }, fetchImpl, ...options,
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${s.server.address().port}`;
  const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); await r.text(); return r; };
  const health = async () => (await fetch(`${base}/api/health`)).json();
  const events = async () => { const h = await health(); return h.recentEvents || h.events || []; };
  try { return await fn({ base, post, health, events }); } finally { s.server.close(); }
}

test('the real token counts set the cost on all three APIs, streamed or not', async () => {
  for (const [path, body] of [['/v1/chat/completions', { messages }], ['/v1/messages', { max_tokens: 50, messages }], ['/v1/responses', { input: 'x' }]]) {
    for (const streamed of [false, true]) {
      await withProxy({ fetchImpl: async () => (streamed ? stream() : answer()) }, async ({ post, events, health }) => {
        for (let i = 0; i < 2; i += 1) await post(path, { model: 'main', stream: streamed, ...body });
        await new Promise((r) => setTimeout(r, 30));
        const ev = (await events()).find((e) => e.costBreakdown);
        assert.deepEqual([ev.costBreakdown.basis, ev.costBreakdown.attemptCostUsd], ['actual', 0.006], `${path} ${streamed}`);
        const total = Number(JSON.stringify(await health()).match(/"attemptCostUsdTotal":([\d.e-]+)/)[1]);
        assert.ok(Math.abs(total - 0.012) < 1e-9, `${path} ${streamed}: ${total}`);
      });
    }
  }
});

test('without token counts the cost stays an estimate', async () => {
  await withProxy({ fetchImpl: async () => J({ choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }) }, async ({ post, events }) => {
    await post('/v1/chat/completions', { model: 'main', messages });
    assert.equal((await events()).find((e) => e.costBreakdown).costBreakdown.basis, 'estimated');
  });
});

test('a used-up daily quota changes the order of an auto lane only if that is switched on', async () => {
  for (const [flag, expected] of [[undefined, 1], [false, 1], [true, 2]]) {
    const fetchImpl = async (u, o) => (['m1', 'm2'].includes(JSON.parse(o.body).model) ? J({ error: { message: 'free_tier quota exceeded: requests per day', code: 'insufficient_quota' } }, 429, { 'retry-after': '70000' }) : answer());
    await withProxy({ lane: { strategy: 'auto' }, top: flag === undefined ? {} : { countDailyQuotaAsStress: flag }, fetchImpl }, async ({ post }) => {
      const used = new Set();
      for (let i = 0; i < 6; i += 1) used.add((await post('/v1/chat/completions', { model: 'main', messages })).headers.get('x-switch-model-used'));
      assert.equal(used.size, expected, String(flag));
    });
  }
});

test('Explain names the cause of a policy block, a cut-off answer, an unknown provider and a wrong key', async () => {
  const cases = [
    ['policy_blocked', { top: { policy: { mode: 'enforce', rules: { deniedProviders: ['pa'] } } }, fetchImpl: async () => answer() }],
    ['output_truncated', { fetchImpl: async () => answer('length') }],
    ['unknown_provider', { lane: { models: ['nope:m1', 'pa:m2'] }, fetchImpl: async () => answer() }],
    ['auth_rejected', { lane: { models: ['pa:m1', 'pa:m2'] }, fetchImpl: async (u, o) => (JSON.parse(o.body).model === 'm1' ? J({ error: { message: 'Incorrect API key' } }, 401) : answer()) }],
    ['context_window_exceeded', { fetchImpl: async () => J({ error: { message: 'maximum context length is 8192 tokens', code: 'context_length_exceeded' } }, 400) }],
  ];
  for (const [cause, setup] of cases) {
    await withProxy(setup, async ({ base, post, events }) => {
      await post('/v1/chat/completions', { model: 'main', messages });
      const ev = (await events()).find((e) => e.type === 'error');
      const j = await (await fetch(`${base}/api/explain?${new URLSearchParams({ requestId: ev.requestId, eventId: ev.id })}`)).json();
      assert.equal(j.root_cause, cause);
    });
  }
});

test('Explain needs the admin login', async () => {
  await withProxy({ fetchImpl: async () => answer(), options: { adminPassword: 'pw' } }, async ({ base }) => {
    assert.equal((await fetch(`${base}/api/explain?requestId=x`)).status, 401);
  });
});

test('a cut-off answer is not counted as an error', () => {
  const events = [{ type: 'error', errorClass: 'OUTPUT_TRUNCATED', status: 200, lane: 'main', model: 'pa:m1', timestamp: new Date().toISOString() }];
  assert.equal(getErrorSummary({ events }).total, 0);
});

test('the version is the same everywhere', () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const v = JSON.parse(read('package.json')).version;
  for (const f of ['src/proxy.mjs', 'src/server.mjs']) assert.match(read(f), new RegExp(`APP_VERSION = '${v.replace(/\./g, '\\.')}'`));
  assert.match(read('CHANGELOG.md'), new RegExp(`## \\[${v.replace(/\./g, '\\.')}\\]`));
});
