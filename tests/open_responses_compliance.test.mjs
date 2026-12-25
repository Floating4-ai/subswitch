import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function parseSseEvents(raw) {
  const events = [];
  for (const block of String(raw || '').split(/\n\n+/)) {
    const lines = block.split('\n');
    let event = '';
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (event && dataLines.length > 0) {
      const rawData = dataLines.join('\n');
      let data = rawData;
      try { data = JSON.parse(rawData); } catch {}
      events.push({ event, data });
    }
  }
  return events;
}

function makeProxy(fetchImpl) {
  return createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['mock:m1'],
      }],
      providers: [{
        id: 'mock',
        baseUrl: 'https://mock.invalid/v1',
        apiKeyEnv: 'M_KEY',
        models: ['m1'],
      }],
    },
    initialSecrets: { M_KEY: 'mock-key' },
    fetchImpl,
  });
}

test('Open Responses compliance: non-streaming text response shape and dialect headers', async () => {
  const { server } = makeProxy(async () => new Response(JSON.stringify({
    id: 'chatcmpl-comp-1',
    model: 'm1',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'Compliance check OK.' },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 14, completion_tokens: 4, total_tokens: 18, prompt_tokens_details: { cached_tokens: 6 } },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', input: 'Ping' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-switch-inbound-dialect'), 'openai-responses');
    assert.equal(res.headers.get('x-switch-translated'), 'true');

    const body = await res.json();
    assert.equal(body.object, 'response');
    assert.equal(body.status, 'completed');
    assert.ok(String(body.id || '').startsWith('resp_'));
    assert.equal(typeof body.created_at, 'number');
    assert.equal(body.output_text, 'Compliance check OK.');
    assert.ok(Array.isArray(body.output) && body.output.length === 1);
    assert.equal(body.output[0].type, 'message');
    assert.equal(body.output[0].role, 'assistant');
    assert.equal(body.output[0].status, 'completed');
    assert.equal(body.output[0].content[0].type, 'output_text');
    assert.equal(body.output[0].content[0].text, 'Compliance check OK.');
    assert.deepEqual(body.usage, {
      input_tokens: 14,
      output_tokens: 4,
      total_tokens: 18,
      input_tokens_details: { cached_tokens: 6 },
    });
  } finally {
    server.close();
  }
});

test('Open Responses compliance: instructions, function_call, and function_call_output round-trip', async () => {
  let capturedBody = null;
  const { server } = makeProxy(async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return new Response(JSON.stringify({
      id: 'chatcmpl-comp-2',
      model: 'm1',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_next',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Austin"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'default',
        instructions: 'Be concise.',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check weather' }] },
          { type: 'function_call', call_id: 'call_1', name: 'lookup_city', arguments: '{"zip":"77001"}' },
          { type: 'function_call_output', call_id: 'call_1', output: 'Houston' },
        ],
        tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(capturedBody.messages[0].role, 'system');
    assert.equal(capturedBody.messages[0].content, 'Be concise.');
    assert.equal(capturedBody.messages[2].role, 'assistant');
    assert.equal(capturedBody.messages[2].tool_calls[0].id, 'call_1');
    assert.equal(capturedBody.messages[3].role, 'tool');
    assert.equal(capturedBody.messages[3].tool_call_id, 'call_1');

    const body = await res.json();
    const fc = body.output.find((item) => item.type === 'function_call');
    assert.ok(fc, 'expected function_call output item');
    assert.equal(fc.call_id, 'call_next');
    assert.equal(fc.name, 'get_weather');
    assert.equal(fc.arguments, '{"city":"Austin"}');
    assert.equal(fc.status, 'completed');
  } finally {
    server.close();
  }
});

test('Open Responses compliance: reasoning summary maps to reasoning output item', async () => {
  const { server } = makeProxy(async () => new Response(JSON.stringify({
    id: 'chatcmpl-comp-3',
    model: 'm1',
    choices: [{
      index: 0,
      message: { role: 'assistant', reasoning_content: 'Step 1 check.', content: 'Done.' },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', input: 'Think briefly' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    const rs = body.output.find((item) => item.type === 'reasoning');
    assert.ok(rs, 'expected reasoning output item');
    assert.equal(rs.summary[0].type, 'summary_text');
    assert.equal(rs.summary[0].text, 'Step 1 check.');
    assert.equal(body.output_text, 'Done.');
  } finally {
    server.close();
  }
});

test('Open Responses compliance: streaming SSE lifecycle emits created, item.added, deltas, and completed', async () => {
  const sseChunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-s1', choices: [{ index: 0, delta: { content: 'Hello ' } }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-s1', choices: [{ index: 0, delta: { content: 'world' } }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-s1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_s1', function: { name: 'ping', arguments: '{"ok":' } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-s1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'true}' } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-s1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  const { server } = makeProxy(async () => new Response(sseChunks, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  }));
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', input: 'Stream test', stream: true }),
    });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));

    const events = parseSseEvents(await res.text());
    const names = events.map((e) => e.event);
    assert.equal(names[0], 'response.created');
    assert.ok(names.includes('response.output_item.added'));
    assert.ok(names.includes('response.output_text.delta'));
    assert.ok(names.includes('response.function_call_arguments.delta'));
    assert.equal(names[names.length - 1], 'response.completed');

    const completed = events[events.length - 1].data;
    assert.equal(completed.type, 'response.completed');
    assert.equal(completed.response.status, 'completed');
    assert.equal(completed.response.output_text, 'Hello world');
    assert.equal(completed.response.usage.total_tokens, 12);
    const fc = completed.response.output.find((item) => item.type === 'function_call');
    assert.ok(fc && fc.arguments === '{"ok":true}');
  } finally {
    server.close();
  }
});

test('Open Responses compliance: rejects empty input with 400', async () => {
  const { server } = makeProxy(async () => {
    throw new Error('upstream should not be called for empty input');
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', input: '' }),
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});
