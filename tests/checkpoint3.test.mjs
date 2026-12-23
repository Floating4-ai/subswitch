import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSwitchProxy } from '../src/proxy.mjs';

function makeSseStream(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

function postJson(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('SSE reasoning-only prefix followed by error fails over to backup candidate', async () => {
  const seen = [];
  const fetchImpl = async (_url, opts = {}) => {
    const model = JSON.parse(opts.body || '{}').model;
    seen.push(model);
    if (model === 'm1') {
      const stream = makeSseStream([
        ': keepalive\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"Thinking..."}}]}\n\n',
        'data: {"error":{"message":"upstream blew up"}}\n\n',
      ]);
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const backup = makeSseStream([
      'data: {"choices":[{"delta":{"content":"hello from backup"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    return new Response(backup, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:m1', 'groq:m2'], strategy: 'priority', onExhausted: 'return_503' }],
    },
    initialSecrets: { GROQ_KEY: 'test-key' },
    fetchImpl,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-switch-model-used'], 'groq:m2');
    assert.equal(res.headers['x-switch-fallback'], 'true');
    assert.ok(res.body.includes('hello from backup'));
    assert.deepEqual(seen, ['m1', 'm2']);
  } finally {
    server.close();
  }
});

test('SSE reasoning-only prefix followed by answer content commits primary and preserves prefix', async () => {
  const seen = [];
  const fetchImpl = async (_url, opts = {}) => {
    const model = JSON.parse(opts.body || '{}').model;
    seen.push(model);
    const stream = makeSseStream([
      'data: {"choices":[{"delta":{"reasoning_content":"Let me think"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Final answer"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:m1', 'groq:m2'], strategy: 'priority', onExhausted: 'return_503' }],
    },
    initialSecrets: { GROQ_KEY: 'test-key' },
    fetchImpl,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-switch-model-used'], 'groq:m1');
    assert.ok(res.body.includes('Let me think'));
    assert.ok(res.body.includes('Final answer'));
    assert.deepEqual(seen, ['m1']);
  } finally {
    server.close();
  }
});

test('SSE zero-content terminal stream fails over to backup candidate', async () => {
  const seen = [];
  const fetchImpl = async (_url, opts = {}) => {
    const model = JSON.parse(opts.body || '{}').model;
    seen.push(model);
    if (model === 'm1') {
      const stream = makeSseStream([
        'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const backup = makeSseStream([
      'data: {"choices":[{"delta":{"content":"real content"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    return new Response(backup, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:m1', 'groq:m2'], strategy: 'priority', onExhausted: 'return_503' }],
    },
    initialSecrets: { GROQ_KEY: 'test-key' },
    fetchImpl,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-switch-model-used'], 'groq:m2');
    assert.ok(res.body.includes('real content'));
    assert.deepEqual(seen, ['m1', 'm2']);
  } finally {
    server.close();
  }
});

test('SSE mid-stream error after commitment emits upstream_failed_mid_stream without [DONE]', async () => {
  const fetchImpl = async () => {
    const stream = makeSseStream([
      'data: {"choices":[{"delta":{"content":"partial answer"}}]}\n\n',
      'data: {"error":{"message":"socket dropped"}}\n\n',
    ]);
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:m1', 'groq:m2'], strategy: 'priority', onExhausted: 'return_503' }],
    },
    initialSecrets: { GROQ_KEY: 'test-key' },
    fetchImpl,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-switch-model-used'], 'groq:m1');
    assert.ok(res.body.includes('partial answer'));
    assert.ok(res.body.includes('event: error'));
    assert.ok(res.body.includes('upstream_failed_mid_stream'));
    assert.ok(res.body.includes('"retryable":false'));
    assert.equal(res.body.includes('data: [DONE]'), false);
  } finally {
    server.close();
  }
});
