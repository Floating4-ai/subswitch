import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createOtlpExporter } from '../src/otlp.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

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

test('OTLP exporter is no-op when endpoint is empty', async () => {
  const exp = createOtlpExporter({ endpoint: '' });
  assert.equal(exp.enabled, false);
  assert.equal(exp.recordRequestTrace({ requestId: 'r1' }), null);
  const res = await exp.flush();
  assert.equal(res.sent, 0);
  exp.close();
});

test('OTLP exporter emits SERVER root + sibling CLIENT spans and drops oldest on overflow', async () => {
  const sentBodies = [];
  const exp = createOtlpExporter({
    endpoint: 'http://otlp.local:4318',
    maxQueueSize: 10,
    flushIntervalMs: 0,
    fetchImpl: async (url, opts) => {
      assert.equal(url, 'http://otlp.local:4318/v1/traces');
      sentBodies.push(JSON.parse(opts.body));
      return new Response('', { status: 200 });
    },
  });
  exp.recordRequestTrace({
    requestId: 'req-1',
    channel: 'main',
    matchedBy: 'default',
    startTimeMs: 1000,
    endTimeMs: 1120,
    status: 200,
    attempts: [
      { provider: 'groq', model: 'm1', status: 500, errorClass: 'TRANSIENT_UPSTREAM', latencyMs: 50 },
      { provider: 'groq', model: 'm2', status: 200, latencyMs: 70 },
    ],
  });
  const flushed = await exp.flush();
  assert.equal(flushed.sent, 3);
  assert.equal(flushed.ok, true);
  const spans = sentBodies[0].resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 3);
  const root = spans[0];
  assert.equal(root.kind, 2);
  assert.equal(spans[1].kind, 3);
  assert.equal(spans[2].kind, 3);
  assert.equal(spans[1].traceId, root.traceId);
  assert.equal(spans[2].traceId, root.traceId);
  assert.equal(spans[1].parentSpanId, root.spanId);
  assert.equal(spans[2].parentSpanId, root.spanId);

  // Overflow drops oldest
  for (let i = 0; i < 15; i += 1) {
    exp.recordRequestTrace({ requestId: `r-${i}` });
  }
  assert.equal(exp.queueSize(), 10);
  assert.equal(exp.droppedCount(), 5);
  exp.close();
});

test('OTLP exporter fails safely when collector is unreachable', async () => {
  const exp = createOtlpExporter({
    endpoint: 'http://dead.collector:4318',
    flushIntervalMs: 0,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  exp.recordRequestTrace({ requestId: 'req-dead' });
  const res = await exp.flush();
  assert.equal(res.ok, false);
  assert.equal(res.sent, 0);
  exp.close();
});

test('createSwitchProxy records OTLP traces on failover requests', async () => {
  const otlpBatches = [];
  const fetchImpl = async (_url, opts = {}) => {
    const model = JSON.parse(opts.body || '{}').model;
    if (model === 'm1') return new Response('boom', { status: 500 });
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeyEnv: 'GROQ_KEY' }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:m1', 'groq:m2'] }],
    },
    initialSecrets: { GROQ_KEY: 'test' },
    fetchImpl,
    otlpEndpoint: 'http://otlp.local:4318',
    otlpFetchImpl: async (_url, opts) => {
      otlpBatches.push(JSON.parse(opts.body));
      return new Response('', { status: 200 });
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { messages: [{ role: 'user', content: 'trace me' }] });
    assert.equal(res.status, 200);
    await otlpExporter.flush();
    assert.equal(otlpBatches.length, 1);
    const spans = otlpBatches[0].resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans.length, 3);
    assert.equal(spans[0].kind, 2);
    assert.equal(spans[1].kind, 3);
    assert.equal(spans[2].kind, 3);
  } finally {
    otlpExporter.close();
    server.close();
  }
});
