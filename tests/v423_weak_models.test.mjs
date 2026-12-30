import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { getErrorSummary, getRecentErrors } from '../src/assistant_state.mjs';

const models = ['cf:best', 'cf:b2', 'cf:b3', 'cf:weak1', 'cf:weak2'];
async function run({ strategy = 'auto', weakModels, paused = [], fail = [], failFirst, n = 6, messages, pin = false }) {
  const seen = [];
  let answered = 0;
  const until = Date.now() + 120_000;
  const s = createSwitchProxy({
    initialConfig: { providers: [{ id: 'cf', baseUrl: 'https://cf.invalid/v1', apiKeyEnv: 'K' }], lanes: [{ id: 'dj', isDefault: true, strategy, models, weakModels, onExhausted: 'return_503', features: { pinToolCallModel: pin } }] },
    initialSecrets: { K: 'k' }, initialCooldowns: Object.fromEntries(paused.map((m) => [`https://cf.invalid/v1|cf:${m}`, until])),
    fetchImpl: async (_u, init) => {
      const { model } = JSON.parse(init.body);
      seen.push(model);
      if (fail.includes(model) || (failFirst && !answered && failFirst.includes(model))) return new Response('{"error":{"message":"down"}}', { status: 500 });
      answered += 1;
      const message = pin && answered === 1 ? { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] } : { content: 'x' };
      return new Response(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
    },
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  try {
    for (let i = 0; i < n; i += 1) {
      const r = await fetch(`http://127.0.0.1:${s.server.address().port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'dj', messages: messages?.[i] || [{ role: 'user', content: `n${i}` }] }) });
      await r.text();
    }
    return seen;
  } finally { s.server.close(); }
}

test('auto still takes turns after two pauses, but only among the normal models', async () => {
  const p = ['weak1', 'b2'];
  assert.deepEqual(await run({ paused: p, weakModels: ['cf:weak1', 'cf:weak2'] }), ['best', 'b3', 'best', 'b3', 'best', 'b3']);
  assert.deepEqual(await run({ paused: p, n: 3 }), ['best', 'b3', 'weak2'], 'without a mark nothing changes');
});

test('weaker models answer when no normal model can', async () => {
  assert.deepEqual(await run({ strategy: 'round_robin', paused: ['best', 'b2', 'b3'], weakModels: ['cf:weak1', 'cf:weak2'], n: 2 }), ['weak1', 'weak2']);
  assert.deepEqual(await run({ strategy: 'round_robin', fail: ['best', 'b2', 'b3'], weakModels: ['cf:weak1', 'cf:weak2'], n: 1 }), ['best', 'b2', 'b3', 'weak1']);
  assert.deepEqual(await run({ strategy: 'priority', fail: ['b2', 'b3'], weakModels: ['cf:best'], n: 1 }), ['b2', 'b3', 'weak1']);
});

test('a tool conversation stays with the weaker model that started it', async () => {
  const history = [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'ok' }];
  const seen = await run({ strategy: 'priority', pin: true, failFirst: ['best', 'b2', 'b3'], weakModels: ['cf:weak1', 'cf:weak2'], n: 2, messages: [undefined, history] });
  assert.deepEqual(seen, ['best', 'b2', 'b3', 'weak1', 'weak1'], 'weak1 answers first in the second step, although the others work again');
});

test('only models of the lane can be marked, and the mark survives a save', () => {
  const lane = normalizeConfig({ lanes: [{ id: 'dj', models: ['cf:a', 'cf:b'], weakModels: ['cf:b', 'cf:gone'] }] }).lanes[0];
  assert.deepEqual(lane.weakModels, ['cf:b']);
  assert.deepEqual(normalizeConfig({ lanes: [lane] }).lanes[0].weakModels, ['cf:b']);
  assert.equal('weakModels' in normalizeConfig({ lanes: [{ id: 'dj', models: ['cf:a'] }] }).lanes[0], false);
});

test('a Gemini model without a prefix counts as gemini in error lists', () => {
  const events = [{ timestamp: new Date().toISOString(), type: 'error', lane: 'dj', model: 'gemini-3.1-flash-lite', status: 400 }];
  assert.equal(getErrorSummary({ events }).rows[0].provider, 'gemini');
  assert.equal(getRecentErrors({ events, provider: 'gemini' }).rows.length, 1);
});
