import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';

const ok = (text) => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
const err = (status, message) => new Response(JSON.stringify({ error: { message } }), { status, headers: { 'content-type': 'application/json' } });
const SIG_ERROR = 'Function call is missing a thought_signature in functionCall parts.';
const toolHistory = [
  { role: 'user', content: 'next track?' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'now_playing', arguments: '{}' } }, { id: 'c2', type: 'function', function: { name: 'weather', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'Song A' }, { role: 'tool', tool_call_id: 'c2', content: 'Sunny' },
];

async function run({ models, messages, reply, cooldowns = {} }) {
  const seen = [];
  const s = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeyEnv: 'K' }, { id: 'cf', baseUrl: 'https://cf.invalid/v1', apiKeyEnv: 'K' }, { id: 'or', baseUrl: 'https://or.invalid/v1', apiKeyEnv: 'K' }],
      lanes: [{ id: 'dj', isDefault: true, strategy: 'priority', models }],
    },
    initialSecrets: { K: 'k', GOOGLE_GENERATIVE_AI_API_KEY: 'k' }, initialCooldowns: cooldowns,
    fetchImpl: async (url, init) => { const body = JSON.parse(init.body); seen.push(body); return reply(body, String(url)); },
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${s.server.address().port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'dj', messages }) });
    return { status: res.status, body: await res.json(), seen };
  } finally { s.server.close(); }
}
const signed = (b) => b.messages[1].tool_calls.map((t) => t.extra_content?.google?.thought_signature);

test('Gemini answers after a tool call of another model, with the placeholder on the first call only', async () => {
  const { status, body, seen } = await run({ models: ['gemini:g1', 'cf:llama'], messages: toolHistory, reply: (b) => (b.model === 'g1' && !signed(b)[0] ? err(400, SIG_ERROR) : ok(`from ${b.model}`)) });
  assert.equal(status, 200);
  assert.equal(body.choices[0].message.content, 'from g1');
  assert.deepEqual(seen.map((b) => b.model), ['g1', 'g1']);
  assert.deepEqual(signed(seen[1]), ['skip_thought_signature_validator', undefined]);
});

test('a real signature is kept', async () => {
  const messages = structuredClone(toolHistory);
  messages[1].tool_calls[0].extra_content = { google: { thought_signature: 'real' } };
  const { seen } = await run({ models: ['gemini:g1', 'cf:llama'], messages, reply: (b) => (b.model === 'g1' ? err(400, SIG_ERROR) : ok('x')) });
  for (const b of seen.filter((x) => x.model === 'g1')) assert.equal(signed(b)[0], 'real');
});

test('if Gemini refuses the placeholder too, it is asked twice only and the next provider answers', async () => {
  const { status, seen } = await run({ models: ['gemini:g1', 'gemini:g2', 'cf:llama'], messages: toolHistory, reply: (b) => (b.model.startsWith('g') ? err(400, SIG_ERROR) : ok('x')) });
  assert.equal(status, 200);
  assert.deepEqual(seen.map((b) => b.model), ['g1', 'g1', 'llama']);
  assert.equal(signed(seen[2])[0], undefined, 'other providers never get the placeholder');
});

test('a refusal by a backup model does not end the request', async () => {
  const { status, body, seen } = await run({ models: ['gemini:g1', 'cf:llama', 'or:free'], messages: [{ role: 'user', content: 'hi' }], reply: (b) => (b.model === 'g1' ? err(503, 'overloaded') : b.model === 'llama' ? err(400, 'Invalid input') : ok('saved')) });
  assert.equal(status, 200);
  assert.equal(body.choices[0].message.content, 'saved');
  assert.deepEqual(seen.map((b) => b.model), ['g1', 'llama', 'free']);
});

test('the first model still fails fast, and the last refusal is returned', async () => {
  const first = await run({ models: ['cf:llama', 'or:free'], messages: [{ role: 'user', content: 'hi' }], reply: () => err(400, 'Invalid input') });
  assert.equal(first.status, 400);
  assert.equal(first.seen.length, 1);
  const last = await run({ models: ['gemini:g1', 'cf:llama'], messages: [{ role: 'user', content: 'hi' }], reply: (b) => (b.model === 'g1' ? err(503, 'x') : err(400, 'Invalid input')) });
  assert.equal(last.status, 400);
});
