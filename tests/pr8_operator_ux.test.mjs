import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSwitchProxy } from '../src/proxy.mjs';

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

test('PR8: POST /api/debug/test-target returns exact 6-class error taxonomy and success', async () => {
  let mode = 'ok';
  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
    },
    initialSecrets: {},
    fetchImpl: async () => {
      if (mode === 'ok') return new Response('{}', { status: 200 });
      if (mode === 'auth') return new Response('{}', { status: 401 });
      if (mode === 'model_not_found') return new Response('{}', { status: 404 });
      if (mode === 'protocol_mismatch') return new Response('{}', { status: 400 });
      if (mode === 'rate_limited') return new Response('{}', { status: 429 });
      if (mode === 'upstream_error') return new Response('{}', { status: 500 });
      throw new Error('ECONNREFUSED');
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const okRes = await httpRequest(`http://127.0.0.1:${port}/api/debug/test-target`, {
      method: 'POST',
      body: { target: 'p1:m1' },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.ok, true);

    for (const cls of ['auth', 'model_not_found', 'protocol_mismatch', 'rate_limited', 'upstream_error', 'unreachable']) {
      mode = cls;
      const r = await httpRequest(`http://127.0.0.1:${port}/api/debug/test-target`, {
        method: 'POST',
        body: { provider: 'p1', model: 'm1' },
      });
      assert.equal(r.json.ok, false);
      assert.equal(r.json.errorClass, cls);
      assert.ok(r.json.hint.length > 0);
    }

    // Rejects unknown/unconfigured provider
    const missing = await httpRequest(`http://127.0.0.1:${port}/api/debug/test-target`, {
      method: 'POST',
      body: { provider: 'attacker', model: 'x' },
    });
    assert.equal(missing.status, 404);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});

test('PR8: POST /api/debug/route returns explanationText and dashboard HTML includes a11y & DEGRADED pills', async () => {
  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
    },
    initialSecrets: {},
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const dbg = await httpRequest(`http://127.0.0.1:${port}/api/debug/route`, {
      method: 'POST',
      body: { body: { messages: [{ role: 'user', content: 'hi' }] } },
    });
    assert.equal(dbg.status, 200);
    assert.match(dbg.json.explanationText, /Matched channel "Main"/);

    const html = await httpRequest(`http://127.0.0.1:${port}/`);
    assert.equal(html.status, 200);
    assert.match(html.text, /role="tablist"/);
    assert.match(html.text, /role="tab"/);
    assert.match(html.text, /aria-selected="true"/);
    assert.match(html.text, /aria-label="Custom hex color"/);
    assert.match(html.text, /aria-label="Auto color"/);
    assert.match(html.text, /aria-label="Inspect request /);
    assert.match(html.text, /DEGRADED · /);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});
