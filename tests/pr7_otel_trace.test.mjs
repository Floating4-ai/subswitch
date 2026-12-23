import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createOtlpExporter, GENAI_SEMCONV_REV, GENAI_ATTRS } from '../src/otlp.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function makeSseStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const ch of chunks) controller.enqueue(encoder.encode(ch));
      controller.close();
    },
  });
}

function httpRequest(url, { method = 'GET', body = null, headers = {} } = {}) {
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
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

test('PR7: OTLP exporter pins GENAI_SEMCONV_REV and emits gen_ai.* and client TTFT/TPOT attributes', async () => {
  const batches = [];
  const exp = createOtlpExporter({
    endpoint: 'http://otlp.local:4318',
    flushIntervalMs: 0,
    fetchImpl: async (_url, opts) => {
      batches.push(JSON.parse(opts.body));
      return new Response('', { status: 200 });
    },
  });
  const fixedTraceId = '0123456789abcdef0123456789abcdef';
  exp.recordRequestTrace({
    traceId: fixedTraceId,
    requestId: 'req-1',
    channel: 'main',
    matchedBy: 'default',
    status: 200,
    attempts: [{ provider: 'groq', model: 'llama', status: 200, latencyMs: 120, ttftMs: 42, tpotMs: 8 }],
  });
  await exp.flush();
  exp.close();

  const resAttrs = Object.fromEntries(batches[0].resourceSpans[0].resource.attributes.map((a) => [a.key, a.value.stringValue]));
  assert.equal(resAttrs['subswitch.semconv.rev'], GENAI_SEMCONV_REV);
  assert.equal(GENAI_SEMCONV_REV, '2026-12');

  const spans = batches[0].resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans[0].traceId, fixedTraceId);
  const clientAttrs = Object.fromEntries(
    spans[1].attributes.map((a) => [a.key, a.value.stringValue ?? Number(a.value.intValue ?? a.value.doubleValue)])
  );
  assert.equal(clientAttrs[GENAI_ATTRS.PROVIDER_NAME], 'groq');
  assert.equal(clientAttrs[GENAI_ATTRS.REQUEST_MODEL], 'llama');
  assert.equal(clientAttrs[GENAI_ATTRS.TTFT_MS], 42);
  assert.equal(clientAttrs[GENAI_ATTRS.TPOT_MS], 8);
});

test('PR7: proxy threads x-switch-trace-id, exposes GET /api/debug/trace/:traceId, emits error traces, and sets x-switch-ttft-ms', async () => {
  const otlpBatches = [];
  let failAll = false;
  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'], onExhausted: 'return_503' }],
    },
    initialSecrets: {},
    otlpEndpoint: 'http://otlp.local:4318',
    otlpFetchImpl: async (_url, opts) => {
      otlpBatches.push(JSON.parse(opts.body));
      return new Response('', { status: 200 });
    },
    fetchImpl: async (_url, init) => {
      if (failAll) return new Response('down', { status: 503 });
      const b = JSON.parse(init.body || '{}');
      if (b.stream) {
        return new Response(
          makeSseStream([
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\n`,
            'data: [DONE]\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        );
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    // 1. Non-stream success with linked traceId
    const r1 = await httpRequest(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'hello' }] },
    });
    assert.equal(r1.status, 200);
    const traceId = r1.headers['x-switch-trace-id'];
    assert.match(traceId, /^[0-9a-f]{32}$/);

    const dbg = await httpRequest(`http://127.0.0.1:${port}/api/debug/trace/${traceId}`);
    assert.equal(dbg.status, 200);
    assert.equal(dbg.json.trace.traceId, traceId);

    // 2. Stream response exposes x-switch-ttft-ms
    const rStream = await httpRequest(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      body: { stream: true, messages: [{ role: 'user', content: 'stream' }] },
    });
    assert.equal(rStream.status, 200);
    assert.ok(rStream.headers['x-switch-ttft-ms'] !== undefined);

    // 3. Exhausted/error path also emits OTLP trace (closes follow-up #3)
    failAll = true;
    const rFail = await httpRequest(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'fail' }] },
    });
    assert.equal(rFail.status, 503);
    await otlpExporter.flush();
    assert.equal(otlpBatches.length >= 1, true);
    const allSpans = otlpBatches.flatMap((b) => b.resourceSpans[0].scopeSpans[0].spans);
    assert.equal(allSpans.some((s) => s.status?.code === 2), true);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});
