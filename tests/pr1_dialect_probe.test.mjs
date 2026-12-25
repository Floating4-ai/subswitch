import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy, probeSseBeforeCommit } from '../src/proxy.mjs';

function makeSse(frames) {
  const text = frames.map(([event, data]) => (event ? `event: ${event}\n` : '') + `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('');
  return new Response(text, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('probeSseBeforeCommit(openai-responses): reasoning_summary_text.delta does not commit before error', async () => {
  const res = makeSse([
    ['response.created', { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }],
    ['response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', delta: 'thinking...' }],
    ['error', { type: 'error', error: { message: 'upstream dropped' } }],
  ]);
  const probe = await probeSseBeforeCommit(res, { dialect: 'openai-responses' });
  assert.equal(probe.committed, false);
  assert.equal(probe.reason, 'stream_error_pre_chunk');
  assert.equal(probe.reasoningDropped, true);
  try { await probe.reader?.cancel?.(); } catch {}
});

test('probeSseBeforeCommit(openai-responses): response.output_text.delta commits', async () => {
  const res = makeSse([
    ['response.created', { type: 'response.created', response: { id: 'resp_2', status: 'in_progress' } }],
    ['response.output_text.delta', { type: 'response.output_text.delta', delta: 'Hello' }],
    ['response.completed', { type: 'response.completed', response: { id: 'resp_2', status: 'completed' } }],
  ]);
  const probe = await probeSseBeforeCommit(res, { dialect: 'openai-responses' });
  assert.equal(probe.committed, true);
  assert.equal(probe.dialect, 'openai-responses');
  try { await probe.reader?.cancel?.(); } catch {}
});

test('probeSseBeforeCommit(openai-responses): output_item.added function_call commits', async () => {
  const res = makeSse([
    ['response.created', { type: 'response.created', response: { id: 'resp_3', status: 'in_progress' } }],
    ['response.output_item.added', { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'call_1', name: 'ping' } }],
    ['error', { type: 'error', error: { message: 'post-commit error' } }],
  ]);
  const probe = await probeSseBeforeCommit(res, { dialect: 'openai-responses' });
  assert.equal(probe.committed, true);
  assert.equal(probe.dialect, 'openai-responses');
  try { await probe.reader?.cancel?.(); } catch {}
});

test('probeSseBeforeCommit(anthropic-messages): content_block_start tool_use commits', async () => {
  const res = makeSse([
    ['message_start', { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } }],
    ['error', { type: 'error', error: { message: 'after tool start' } }],
  ]);
  const probe = await probeSseBeforeCommit(res, { dialect: 'anthropic-messages' });
  assert.equal(probe.committed, true);
  assert.equal(probe.dialect, 'anthropic-messages');
  try { await probe.reader?.cancel?.(); } catch {}
});

test('x-switch-inbound-dialect and x-switch-translated headers are exposed and accurate', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'anthropic', label: 'Anthropic', type: 'openai', baseUrl: 'https://mock-ant.invalid/v1', apiKeyEnv: 'ANT_KEY' },
        { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock-groq.invalid/v1', apiKeyEnv: 'GROQ_KEY' },
      ],
      lanes: [
        { id: 'default', label: 'Default', isDefault: true, models: ['groq:llama-3.3'] },
        { id: 'claude', label: 'Claude', models: ['anthropic:claude-sonnet-4'] },
      ],
    },
    initialSecrets: { ANT_KEY: 'sk-ant', GROQ_KEY: 'sk-groq' },
    fetchImpl: async (url) => {
      if (String(url).includes('mock-ant.invalid')) {
        return new Response(JSON.stringify({
          id: 'msg_nat',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4',
          content: [{ type: 'text', text: 'native' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 4, output_tokens: 2 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl_1',
        object: 'chat.completion',
        model: 'llama-3.3',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const base = await listen(server);
  try {
    const rChat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rChat.status, 200);
    assert.equal(rChat.headers.get('x-switch-inbound-dialect'), 'openai-chat');
    assert.equal(rChat.headers.get('x-switch-translated'), 'false');
    assert.match(rChat.headers.get('access-control-expose-headers') || '', /x-switch-inbound-dialect/);
    assert.match(rChat.headers.get('access-control-expose-headers') || '', /x-switch-translated/);

    const rAntNative = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rAntNative.status, 200);
    assert.equal(rAntNative.headers.get('x-switch-inbound-dialect'), 'anthropic-messages');
    assert.equal(rAntNative.headers.get('x-switch-translated'), 'false');

    const rAntTrans = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rAntTrans.status, 200);
    assert.equal(rAntTrans.headers.get('x-switch-inbound-dialect'), 'anthropic-messages');
    assert.equal(rAntTrans.headers.get('x-switch-translated'), 'true');

    const rRespTrans = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', input: 'hi', store: false }),
    });
    assert.equal(rRespTrans.status, 200);
    assert.equal(rRespTrans.headers.get('x-switch-inbound-dialect'), 'openai-responses');
    assert.equal(rRespTrans.headers.get('x-switch-translated'), 'true');
  } finally {
    server.close();
  }
});
