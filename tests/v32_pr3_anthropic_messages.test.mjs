import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSwitchProxy } from '../src/proxy.mjs';
import {
  anthropicRequestToOpenAI,
  openAIResponseToAnthropic,
  validateToolArgsAgainstSchema,
  stripCacheControl,
  createOpenAIToAnthropicStreamTranslator,
} from '../src/anthropic.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function makeTempDir(prefix = 'subswitch-pr3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('PR3: anthropicRequestToOpenAI translates system, tools, tool_use/tool_result, thinking, and strips cache_control explicitly', () => {
  const input = {
    model: 'claude-test',
    max_tokens: 256,
    system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'get_weather', description: 'Weather lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    tool_choice: { type: 'tool', name: 'get_weather' },
    stop_sequences: ['STOP'],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Weather in Lisbon?', cache_control: { type: 'ephemeral' } }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'Need tool.' }, { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Lisbon' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '21C sunny' }] },
    ],
  };

  const { payload, cacheControlDropped } = anthropicRequestToOpenAI(input);
  assert.equal(cacheControlDropped, true);
  assert.equal(payload.max_tokens, 256);
  assert.deepEqual(payload.stop, ['STOP']);
  assert.deepEqual(payload.tool_choice, { type: 'function', function: { name: 'get_weather' } });
  assert.equal(payload.messages[0].role, 'system');
  assert.equal(payload.messages[0].content, 'Be brief.');
  assert.equal(payload.messages[2].reasoning_content, 'Need tool.');
  assert.equal(payload.messages[2].tool_calls[0].id, 'toolu_1');
  assert.equal(payload.messages[3].role, 'tool');
  assert.equal(payload.messages[3].tool_call_id, 'toolu_1');
  // Original input must remain untouched (no silent mutation)
  assert.deepEqual(input.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(JSON.stringify(payload).includes('cache_control'), false);
  assert.equal(stripCacheControl({ a: 1, cache_control: { type: 'ephemeral' } }).dropped, true);
});

test('PR3: POST /v1/messages non-streaming translates response, accepts x-api-key, preserves cache usage, and writes tool_use.id to shared ledger', async () => {
  let capturedUpstream = null;
  const fetchImpl = async (_url, init) => {
    capturedUpstream = JSON.parse(init.body);
    return new Response(JSON.stringify({
      id: 'chatcmpl-123',
      object: 'chat.completion',
      model: 'mock:m1',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'toolu_abc', type: 'function', function: { name: 'ping', arguments: '{"host":"localhost"}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: {
        prompt_tokens: 40,
        completion_tokens: 12,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 5,
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const { server, toolLedger } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['mock:m1'] }],
      providers: [{ id: 'mock', baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'M_KEY', models: ['m1'] }],
    },
    initialSecrets: { M_KEY: 'up-key' },
    proxyApiKey: 'client-key',
    fetchImpl,
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'client-key',
        'x-switch-conversation-id': 'conv-pr3',
      },
      body: JSON.stringify({
        model: 'default',
        max_tokens: 128,
        system: [{ type: 'text', text: 'Sys', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'ping localhost' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-switch-cache-control'), 'dropped');
    assert.equal(JSON.stringify(capturedUpstream).includes('cache_control'), false);

    const body = await res.json();
    assert.equal(body.type, 'message');
    assert.equal(body.role, 'assistant');
    assert.equal(body.stop_reason, 'tool_use');
    assert.equal(body.content[0].type, 'tool_use');
    assert.equal(body.content[0].id, 'toolu_abc');
    assert.deepEqual(body.content[0].input, { host: 'localhost' });
    assert.equal(body.usage.cache_read_input_tokens, 30);
    assert.equal(body.usage.cache_creation_input_tokens, 5);

    const lineage = res.headers.get('x-switch-lineage');
    const entry = toolLedger.getByToolCallId('toolu_abc', { lineage });
    assert.ok(entry, 'expected toolu_abc in shared toolLedger namespace');
    assert.equal(entry.state, 'EMITTED');
  } finally {
    server.close();
  }
});

test('PR3: streaming POST /v1/messages translates OpenAI SSE chunks into Anthropic SSE events after probeSseBeforeCommit', async () => {
  const fetchImpl = async () => {
    const sse = [
      'data: {"id":"chatcmpl-s1","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello "},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-s1","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"cache_read_input_tokens":8}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['mock:m1'] }],
      providers: [{ id: 'mock', baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'M_KEY', models: ['m1'] }],
    },
    initialSecrets: { M_KEY: 'up-key' },
    fetchImpl,
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'default',
        stream: true,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    const text = await res.text();
    assert.ok(text.includes('event: message_start'));
    assert.ok(text.includes('event: content_block_start'));
    assert.ok(text.includes('event: content_block_delta'));
    assert.ok(text.includes('"text":"Hello "'));
    assert.ok(text.includes('"text":"world"'));
    assert.ok(text.includes('event: content_block_stop'));
    assert.ok(text.includes('event: message_delta'));
    assert.ok(text.includes('"stop_reason":"end_turn"'));
    assert.ok(text.includes('"cache_read_input_tokens":8'));
    assert.ok(text.includes('event: message_stop'));
  } finally {
    server.close();
  }
});

test('PR3: validateToolArgsAgainstSchema rejects MALFORMED_TOOL_ARGS before committing to ledger', () => {
  const schema = {
    lookup: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
  };
  assert.equal(validateToolArgsAgainstSchema('lookup', '{bad', schema).errorCode, 'MALFORMED_TOOL_ARGS');
  assert.equal(validateToolArgsAgainstSchema('lookup', '{}', schema).errorCode, 'MALFORMED_TOOL_ARGS');
  assert.equal(validateToolArgsAgainstSchema('lookup', '{"id":123}', schema).errorCode, 'MALFORMED_TOOL_ARGS');
  assert.equal(validateToolArgsAgainstSchema('lookup', '{"id":"ok"}', schema).ok, true);
});

test('PR3: durability latch refuses tool-bearing POST /v1/messages with 503 and ledger_persist_failed', async () => {
  const dir = makeTempDir();
  const badIdempPath = path.join(dir, 'idemp-dir');
  fs.mkdirSync(badIdempPath);
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['mock:m1'] }],
      providers: [{ id: 'mock', baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'M_KEY', models: ['m1'] }],
    },
    initialSecrets: { M_KEY: 'up-key' },
    idempotencyFilePath: badIdempPath,
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  const base = await listen(server);
  try {
    // Trip latch via Idempotency-Key failure
    const rTrip = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trip' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rTrip.status, 503);

    const rMsg = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'default',
        max_tokens: 32,
        tools: [{ name: 'ping', input_schema: { type: 'object' } }],
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    assert.equal(rMsg.status, 503);
    assert.equal(rMsg.headers.get('x-switch-degraded-reason'), 'ledger_persist_failed');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR3: openAIResponseToAnthropic and stream translator map thinking and stop_reason accurately', () => {
  const res = openAIResponseToAnthropic({
    id: 'chatcmpl-t1',
    model: 'm1',
    choices: [{
      message: { role: 'assistant', reasoning_content: 'Step 1', content: 'Answer' },
      finish_reason: 'length',
    }],
    usage: { prompt_tokens: 5, completion_tokens: 7 },
  });
  assert.equal(res.stop_reason, 'max_tokens');
  assert.equal(res.content[0].type, 'thinking');
  assert.equal(res.content[1].type, 'text');

  const tr = createOpenAIToAnthropicStreamTranslator({ messageId: 'msg_1', model: 'm1' });
  const f1 = tr.pushChunk({ choices: [{ delta: { reasoning_content: 'Hmm' }, finish_reason: null }] });
  const f2 = tr.pushChunk({ choices: [{ delta: { content: 'Done' }, finish_reason: 'stop' }] });
  const f3 = tr.finish();
  assert.ok(f1.join('').includes('thinking_delta'));
  assert.ok(f2.join('').includes('text_delta'));
  assert.ok(f3.join('').includes('message_stop'));
});
