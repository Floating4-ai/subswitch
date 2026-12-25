import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';
import {
  anthropicRequestToOpenAI,
  openAIContentToAnthropic,
} from '../src/anthropic.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function makeAnthropicSseResponse(frames) {
  const text = frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
  return new Response(text, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function makeOpenAiSseResponse(content) {
  const sse = [
    `data: ${JSON.stringify({ id: 'chatcmpl-fb', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-fb', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  return new Response(sse, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function anthropicThenFallbackConfig() {
  return {
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['anthropic:claude-1', 'backup:m2'] }],
      providers: [
        { id: 'anthropic', type: 'openai', baseUrl: 'https://mock-a.invalid/v1', apiKeyEnv: 'A1_KEY', models: ['claude-1'] },
        { id: 'backup', type: 'openai', baseUrl: 'https://mock-b.invalid/v1', apiKeyEnv: 'A2_KEY', models: ['m2'] },
      ],
    },
    initialSecrets: { A1_KEY: 'sk-ant-1', A2_KEY: 'sk-b-2' },
  };
}

// --- Gap 1: Native Anthropic-Upstream SSE Probe ---

test('v3.3.2 Gap 1: Anthropic-native streaming thinking-only prefix followed by error fails over', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    ...anthropicThenFallbackConfig(),
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (calls.length === 1) {
        return makeAnthropicSseResponse([
          ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm...' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_abc' } }],
          ['error', { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } }],
        ]);
      }
      return makeOpenAiSseResponse('Recovered!');
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2, 'should have failed over from upstream 1 to upstream 2');
    const body = await res.text();
    assert.ok(body.includes('Recovered!'));
    assert.ok(body.includes('event: message_stop'));
  } finally {
    server.close();
  }
});

test('v3.3.2 Gap 1: Anthropic-native streaming text_delta followed by error terminates without message_stop', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    ...anthropicThenFallbackConfig(),
    fetchImpl: async (url) => {
      calls.push(String(url));
      return makeAnthropicSseResponse([
        ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial ' } }],
        ['error', { type: 'error', error: { type: 'api_error', message: 'boom after commit' } }],
      ]);
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1, 'should commit on text_delta and not fail over');
    const body = await res.text();
    assert.ok(body.includes('Partial '));
    assert.ok(body.includes('event: error'));
    assert.equal(body.includes('event: message_stop'), false, 'must not emit synthetic message_stop after post-commit error');
  } finally {
    server.close();
  }
});

test('v3.3.2 Gap 1: Anthropic-native streaming input_json_delta commits stream', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    ...anthropicThenFallbackConfig(),
    fetchImpl: async (url) => {
      calls.push(String(url));
      return makeAnthropicSseResponse([
        ['message_start', { type: 'message_start', message: { id: 'msg_tool', type: 'message', role: 'assistant', content: [] } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ping', input: {} } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"host":' } }],
        ['error', { type: 'error', error: { type: 'api_error', message: 'mid-tool-error' } }],
      ]);
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'ping' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1, 'should commit on input_json_delta and not fail over');
    const body = await res.text();
    assert.ok(body.includes('input_json_delta'));
    assert.ok(body.includes('event: error'));
    assert.equal(body.includes('event: message_stop'), false, 'must not emit synthetic message_stop');
  } finally {
    server.close();
  }
});

test('v3.3.2 Gap 1: Anthropic-native ping keepalives do not prematurely commit', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    ...anthropicThenFallbackConfig(),
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (calls.length === 1) {
        return makeAnthropicSseResponse([
          ['ping', { type: 'ping' }],
          ['ping', { type: 'ping' }],
          ['error', { type: 'error', error: { type: 'overloaded_error', message: 'fail after pings' } }],
        ]);
      }
      return makeOpenAiSseResponse('After ping failover');
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2, 'ping keepalives must not commit stream');
    const body = await res.text();
    assert.ok(body.includes('After ping failover'));
  } finally {
    server.close();
  }
});

// --- Gap 2: Byte-for-Byte cache_control Preservation (Anthropic -> Anthropic) ---

test('v3.3.2 Gap 2: Anthropic -> Anthropic preserves cache_control byte-for-byte across system, tools, and messages', async () => {
  let capturedUrl = '';
  let capturedBody = null;
  let capturedHeaders = null;

  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['anthropic:claude-sonnet-4'] }],
      providers: [{ id: 'anthropic', type: 'openai', baseUrl: 'https://mock-a.invalid/v1', apiKeyEnv: 'A_KEY', models: ['claude-sonnet-4'] }],
    },
    initialSecrets: { A_KEY: 'sk-ant-test' },
    fetchImpl: async (url, init) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(init.body);
      capturedHeaders = init.headers;
      return new Response(JSON.stringify({
        id: 'msg_cc',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [{ type: 'text', text: 'cached ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 8 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const inboundPayload = {
    model: 'default',
    max_tokens: 128,
    system: [
      { type: 'text', text: 'You are concise.', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ],
    tools: [
      {
        name: 'lookup',
        description: 'Lookup record',
        input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Find item 42', cache_control: { type: 'ephemeral', ttl: '1h' } },
        ],
      },
    ],
  };

  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(inboundPayload),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-switch-cache-control'), null, 'must not mark cache_control as dropped on Anthropic passthrough');
    assert.ok(capturedUrl.endsWith('/v1/messages'));
    assert.equal(capturedHeaders['x-api-key'], 'sk-ant-test');
    assert.equal(capturedHeaders['anthropic-version'], '2023-06-01');
    assert.deepStrictEqual(capturedBody.system, inboundPayload.system);
    assert.deepStrictEqual(capturedBody.tools, inboundPayload.tools);
    assert.deepStrictEqual(capturedBody.messages, inboundPayload.messages);

    const health = await (await fetch(`${base}/api/health`)).json();
    const lastEv = (health.recentEvents || []).find((e) => e.type === 'success' || e.type === 'request');
    const attempts = lastEv?.inspect?.attempts || [];
    for (const att of attempts) {
      assert.notEqual(att.cache_control, 'dropped');
    }
  } finally {
    server.close();
  }
});

// --- Gap 3: Bidirectional Multimodal Image Translation ---

test('v3.3.2 Gap 3: Anthropic -> OpenAI translates base64 image block to data URI image_url', () => {
  const { payload } = anthropicRequestToOpenAI({
    model: 'claude-test',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this screenshot' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
    }],
  });
  assert.deepStrictEqual(payload.messages[0].content, [
    { type: 'text', text: 'Describe this screenshot' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
  ]);
});

test('v3.3.2 Gap 3: Anthropic -> OpenAI translates URL image block preserving mixed text and tool_use turns', () => {
  const { payload } = anthropicRequestToOpenAI({
    model: 'claude-test',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check diagram' },
          { type: 'image', source: { type: 'url', url: 'https://mock.invalid/arch.png' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Inspecting now' },
          { type: 'tool_use', id: 'toolu_img', name: 'ocr', input: { lang: 'en' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_img', content: 'Diagram text' },
        ],
      },
    ],
  });
  assert.deepStrictEqual(payload.messages[0].content, [
    { type: 'text', text: 'Check diagram' },
    { type: 'image_url', image_url: { url: 'https://mock.invalid/arch.png' } },
  ]);
  assert.equal(payload.messages[1].role, 'assistant');
  assert.equal(payload.messages[1].content, 'Inspecting now');
  assert.equal(payload.messages[1].tool_calls[0].id, 'toolu_img');
  assert.equal(payload.messages[2].role, 'tool');
  assert.equal(payload.messages[2].tool_call_id, 'toolu_img');
});

test('v3.3.2 Gap 3: OpenAI -> Anthropic translates data URI image_url to base64 image block', () => {
  const converted = openAIContentToAnthropic([
    { type: 'text', text: 'What is here?' },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
  ]);
  assert.deepStrictEqual(converted, [
    { type: 'text', text: 'What is here?' },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4AAQ' } },
  ]);
});

test('v3.3.2 Gap 3: OpenAI -> Anthropic translates HTTPS image_url to url image block', () => {
  const converted = openAIContentToAnthropic([
    { type: 'image_url', image_url: { url: 'https://mock.invalid/photo.webp' } },
    { type: 'text', text: 'Summarize' },
  ]);
  assert.deepStrictEqual(converted, [
    { type: 'image', source: { type: 'url', url: 'https://mock.invalid/photo.webp' } },
    { type: 'text', text: 'Summarize' },
  ]);
});

test('v3.3.2 Gap 3: unsupported document/file_id blocks throw explicit errors instead of silent mangling', () => {
  assert.throws(
    () => anthropicRequestToOpenAI({ messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64' } }] }] }),
    /Unsupported Anthropic content block type: document/
  );
  assert.throws(
    () => openAIContentToAnthropic([{ type: 'file', file_id: 'file_123' }]),
    /Unsupported OpenAI content block type: file/
  );
});
