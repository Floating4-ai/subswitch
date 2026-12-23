import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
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
    req.write(data);
    req.end();
  });
}

test('PR5: preserve policy blocks cross-provider failover on previous_response_id with 409 continuity_unportable', async () => {
  const called = [];
  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] },
        { id: 'p2', label: 'P2', type: 'openai', baseUrl: 'https://p2.example/v1', apiKeys: [{ id: 'k2', key: 's2' }] },
      ],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1', 'p2:m2'] }],
    },
    initialSecrets: {},
    fetchImpl: async (url) => {
      called.push(url);
      if (url.includes('p1.example')) {
        return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 503 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'from p2' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const res = await postJson(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      { previous_response_id: 'resp_abc', messages: [{ role: 'user', content: 'continue' }] },
      { 'x-switch-continuity-policy': 'preserve' }
    );
    assert.equal(res.status, 409);
    assert.equal(res.json.error.type, 'continuity_unportable');
    assert.equal(res.headers['x-switch-continuity'], 'lost');
    assert.equal(res.headers['x-switch-continuity-reason'], 'previous_response_id');
    assert.equal(called.length, 1);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});

test('PR5: best-effort stamps degraded continuity on cross-provider fallback; stateless-only stamps preserved', async () => {
  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] },
        { id: 'p2', label: 'P2', type: 'openai', baseUrl: 'https://p2.example/v1', apiKeys: [{ id: 'k2', key: 's2' }] },
      ],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1', 'p2:m2'] }],
    },
    initialSecrets: {},
    fetchImpl: async (url) => {
      if (url.includes('p1.example')) {
        return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 503 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'from p2' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const rBest = await postJson(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      { previous_response_id: 'resp_xyz', messages: [{ role: 'user', content: 'continue' }] },
      { 'x-switch-continuity-policy': 'best-effort' }
    );
    assert.equal(rBest.status, 200);
    assert.equal(rBest.headers['x-switch-continuity'], 'degraded');
    assert.equal(rBest.headers['x-switch-continuity-reason'], 'previous_response_id');

    const rStateless = await postJson(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      { previous_response_id: 'resp_xyz', messages: [{ role: 'user', content: 'self-contained' }] },
      { 'x-switch-continuity-policy': 'stateless-only' }
    );
    assert.equal(rStateless.status, 200);
    assert.equal(rStateless.headers['x-switch-continuity'], 'preserved');
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});

test('PR5: post-reasoning SSE failover stamps degraded continuity with reasoning_state_dropped', async () => {
  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] },
        { id: 'p2', label: 'P2', type: 'openai', baseUrl: 'https://p2.example/v1', apiKeys: [{ id: 'k2', key: 's2' }] },
      ],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1', 'p2:m2'] }],
    },
    initialSecrets: {},
    fetchImpl: async (url) => {
      if (url.includes('p1.example')) {
        return new Response(
          makeSseStream([
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking hard...' } }] })}\n\n`,
            `data: ${JSON.stringify({ error: { message: 'boom after reasoning' } })}\n\n`,
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        );
      }
      return new Response(
        makeSseStream([
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'backup answer' } }] })}\n\n`,
          'data: [DONE]\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const res = await postJson(`http://127.0.0.1:${port}/v1/chat/completions`, {
      stream: true,
      messages: [{ role: 'user', content: 'reason carefully' }],
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-switch-continuity'], 'degraded');
    assert.equal(res.headers['x-switch-continuity-reason'], 'reasoning_state_dropped');
    assert.match(res.text, /backup answer/);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});
