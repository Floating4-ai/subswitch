import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { validateJsonAgainstSchema, lintSchema } from '../src/schema.mjs';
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

test('schema validator enforces allow-list, budgets, and constraints', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'score'],
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 10 },
      score: { type: 'number', minimum: 0, maximum: 100 },
      grade: { enum: ['A', 'B', 'C'] },
    },
  };
  assert.equal(validateJsonAgainstSchema({ name: 'Ada', score: 98, grade: 'A' }, schema).ok, true);
  assert.equal(validateJsonAgainstSchema({ name: 'A', score: 98 }, schema).ok, false);
  assert.equal(validateJsonAgainstSchema({ name: 'Ada', score: 150 }, schema).ok, false);
  assert.equal(validateJsonAgainstSchema({ name: 'Ada', score: 90, extra: true }, schema).ok, false);
  assert.equal(validateJsonAgainstSchema({ name: 'Ada', score: 90, grade: 'Z' }, schema).ok, false);

  // Fail closed on remote $ref / unsupported keywords
  const refCheck = lintSchema({ type: 'object', $ref: 'https://evil.example/schema.json' });
  assert.equal(refCheck.ok, false);
  assert.equal(validateJsonAgainstSchema({}, { $ref: 'https://evil.example/s.json' }).reason, 'unsupported_schema');

  // maxBytes budget
  const big = validateJsonAgainstSchema({ name: 'x'.repeat(200), score: 1 }, { type: 'object' }, { maxBytes: 100 });
  assert.equal(big.ok, false);
  assert.equal(big.reason, 'schema_budget_exceeded');
});

test('finish_reason length sets x-switch-degraded-reason: length without repairing', async () => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '{"trunc' } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{
        id: 'main',
        label: 'Main',
        isDefault: true,
        models: ['groq:m1'],
        responseSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
      }],
    },
    initialSecrets: { GROQ_KEY: 'test' },
    fetchImpl,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-switch-degraded'], 'true');
    assert.equal(res.headers['x-switch-degraded-reason'], 'length');
  } finally {
    server.close();
  }
});

test('local JSON Schema validator returns 502 on invalid JSON and mismatch, 200 on valid', async () => {
  let step = 0;
  const fetchImpl = async () => {
    step += 1;
    const content = step === 1 ? 'not json' : step === 2 ? '{"ok":"nope"}' : '{"ok":true}';
    return new Response(
      JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{
        id: 'main',
        label: 'Main',
        isDefault: true,
        models: ['groq:m1'],
        responseSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
      }],
    },
    initialSecrets: { GROQ_KEY: 'test' },
    fetchImpl,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  try {
    const r1 = await postJson(url, { messages: [{ role: 'user', content: '1' }] });
    assert.equal(r1.status, 502);
    assert.equal(JSON.parse(r1.body).error.type, 'response_invalid_json');

    const r2 = await postJson(url, { messages: [{ role: 'user', content: '2' }] });
    assert.equal(r2.status, 502);
    assert.equal(JSON.parse(r2.body).error.type, 'response_schema_mismatch');

    const r3 = await postJson(url, { messages: [{ role: 'user', content: '3' }] });
    assert.equal(r3.status, 200);
  } finally {
    server.close();
  }
});

test('SSE tool_calls[].index collision guard records MALFORMED_TOOL_CALL on invalid accumulated JSON', async () => {
  const fetchImpl = async () => {
    const stream = makeSseStream([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"a\\":1}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"b\\":2}"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const { server, buildHealthPayload } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:m1'] }],
    },
    initialSecrets: { GROQ_KEY: 'test' },
    fetchImpl,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { stream: true, messages: [{ role: 'user', content: 'tool' }] });
    assert.equal(res.status, 200);
    const events = buildHealthPayload().recentEvents;
    assert.ok(events.some((e) => e.errorClass === 'MALFORMED_TOOL_CALL'));
  } finally {
    server.close();
  }
});
