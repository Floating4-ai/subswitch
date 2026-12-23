import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { canonicalJson, fingerprintPayload } from '../src/idempotency.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function reqJson(method, url, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method,
        headers: {
          ...(data !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

test('canonicalJson and fingerprintPayload are key-order independent', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(fingerprintPayload({ b: 1, a: 2 }), fingerprintPayload({ a: 2, b: 1 }));
  assert.notEqual(fingerprintPayload({ a: 1 }), fingerprintPayload({ a: 2 }));
});

test('Idempotency-Key returns 409 on duplicate and 422 on different payload', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:m1'], strategy: 'priority', onExhausted: 'return_503' }],
    },
    initialSecrets: { GROQ_KEY: 'test' },
    fetchImpl,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r1 = await reqJson('POST', `${base}/v1/chat/completions`, { messages: [{ role: 'user', content: 'hello' }] }, { 'Idempotency-Key': 'k-123' });
    assert.equal(r1.status, 200);
    const origId = r1.headers['x-switch-request-id'];
    assert.ok(origId);

    const r2 = await reqJson('POST', `${base}/v1/chat/completions`, { messages: [{ role: 'user', content: 'hello' }] }, { 'Idempotency-Key': 'k-123' });
    assert.equal(r2.status, 409);
    assert.equal(r2.headers['x-switch-request-id'], origId);
    const b2 = JSON.parse(r2.body);
    assert.equal(b2.error.type, 'duplicate_request');
    assert.equal(b2.error.inferenceState, 'complete');
    assert.equal(b2.error.transportState, 'complete');

    const r3 = await reqJson('POST', `${base}/v1/chat/completions`, { messages: [{ role: 'user', content: 'DIFFERENT' }] }, { 'Idempotency-Key': 'k-123' });
    assert.equal(r3.status, 422);
    assert.equal(JSON.parse(r3.body).error.type, 'idempotency_key_reused_with_different_payload');

    assert.equal(calls, 1, 'upstream should only be called once');
  } finally {
    server.close();
  }
});

test('Idempotency-Key records UNKNOWN state on network drop and does not silently retry', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error('ECONNRESET after send');
  };
  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:m1', 'groq:m2'], strategy: 'priority', onExhausted: 'return_503' }],
    },
    initialSecrets: { GROQ_KEY: 'test' },
    fetchImpl,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r1 = await reqJson('POST', `${base}/v1/chat/completions`, { messages: [{ role: 'user', content: 'pay' }] }, { 'Idempotency-Key': 'k-drop' });
    assert.equal(r1.status, 502);
    const b1 = JSON.parse(r1.body);
    assert.equal(b1.error.type, 'upstream_state_unknown');
    assert.equal(b1.error.inferenceState, 'unknown');
    assert.equal(calls, 1, 'must not silently retry to m2 when Idempotency-Key is set');

    const r2 = await reqJson('POST', `${base}/v1/chat/completions`, { messages: [{ role: 'user', content: 'pay' }] }, { 'Idempotency-Key': 'k-drop' });
    assert.equal(r2.status, 409);
    assert.equal(JSON.parse(r2.body).error.inferenceState, 'unknown');
    assert.equal(calls, 1);
  } finally {
    server.close();
  }
});

test('/v1/models advertises chain-floor context_length and omits when any target is unknown', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      modelCapabilities: {
        'groq:small': { contextWindow: 8192 },
        'groq:large': { contextWindow: 131072 },
      },
      lanes: [
        { id: 'known', label: 'Known', isDefault: true, models: ['groq:small', 'groq:large'] },
        { id: 'mixed', label: 'Mixed', models: ['groq:small', 'groq:unknown'] },
        { id: 'override', label: 'Override', models: ['groq:small', 'groq:unknown'], contextFloor: 4096 },
      ],
    },
    initialSecrets: { GROQ_KEY: 'test' },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await reqJson('GET', `${base}/v1/models`);
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body).data;
    assert.equal(data.find((d) => d.id === 'known').context_length, 8192);
    assert.equal('context_length' in data.find((d) => d.id === 'mixed'), false);
    assert.equal(data.find((d) => d.id === 'override').context_length, 4096);
  } finally {
    server.close();
  }
});

test('routing-time context skip skips smaller window target before dispatch', async () => {
  const seen = [];
  const fetchImpl = async (_url, opts = {}) => {
    seen.push(JSON.parse(opts.body || '{}').model);
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'fit' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      modelCapabilities: {
        'groq:small': { contextWindow: 100 },
        'groq:large': { contextWindow: 10000 },
      },
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:small', 'groq:large'], strategy: 'priority', onExhausted: 'return_503' }],
    },
    initialSecrets: { GROQ_KEY: 'test' },
    fetchImpl,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await reqJson('POST', `${base}/v1/chat/completions`, {
      max_tokens: 200,
      messages: [{ role: 'user', content: 'hello' }],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['large']);
  } finally {
    server.close();
  }
});
