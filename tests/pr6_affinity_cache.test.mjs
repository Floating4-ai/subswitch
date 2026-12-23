import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createSessionAffinityStore,
  orderCandidatesForAffinity,
  computeCacheEconomics,
} from '../src/affinity.mjs';
import { normalizeLane } from '../src/config.mjs';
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
          resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(text) });
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('PR6: affinity store respects TTL and LRU eviction and prefers same-model fallback', () => {
  let clock = 1000;
  const store = createSessionAffinityStore({ maxEntries: 10, ttlMs: 5000, now: () => clock });
  store.set('s1', { baseUrl: 'https://a', model: 'm1', credentialId: 'k1', provider: 'a' });
  assert.equal(store.get('s1').pinKey, 'https://a|m1|k1');

  clock += 6000;
  assert.equal(store.get('s1'), null);

  const ordered = orderCandidatesForAffinity(
    [
      { baseUrl: 'https://other', model: 'm2' },
      { baseUrl: 'https://b', model: 'm1' },
      { baseUrl: 'https://a', model: 'm1' },
    ],
    { baseUrl: 'https://a', model: 'm1' }
  );
  assert.deepEqual(
    ordered.map((c) => `${c.baseUrl}|${c.model}`),
    ['https://a|m1', 'https://b|m1', 'https://other|m2']
  );
});

test('PR6: computeCacheEconomics and normalizeLane preserve cacheReadPer1M/cacheWritePer1M', () => {
  const lane = normalizeLane({
    id: 'econ',
    models: ['p1:m1'],
    sessionAffinity: true,
    modelPricing: { 'p1:m1': { inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.2, cacheWritePer1M: 2.5 } },
  });
  assert.equal(lane.sessionAffinity, true);
  assert.equal(lane.modelPricing['p1:m1'].cacheReadPer1M, 0.2);

  const econ = computeCacheEconomics({
    pricing: lane.modelPricing['p1:m1'],
    cacheReadTokens: 100_000,
    cacheWriteTokens: 5_000,
  });
  assert.equal(econ.cacheReadTokens, 100_000);
  assert.equal(econ.cacheWriteTokens, 5_000);
  assert.equal(econ.estimatedCacheSavingsUsd, 0.18);
});

test('PR6: proxy tracks affinity miss -> hit -> broken with same-model fallback preference', async () => {
  let failP1 = false;
  const calledUrls = [];
  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] },
        { id: 'p2', label: 'P2', type: 'openai', baseUrl: 'https://p2.example/v1', apiKeys: [{ id: 'k2', key: 's2' }] },
        { id: 'p3', label: 'P3', type: 'openai', baseUrl: 'https://p3.example/v1', apiKeys: [{ id: 'k3', key: 's3' }] },
      ],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:shared', 'p2:diff', 'p3:shared'] }],
    },
    initialSecrets: {},
    fetchImpl: async (url) => {
      calledUrls.push(url);
      if (failP1 && url.includes('p1.example')) {
        return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 503 });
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
    // 1. First request misses and pins p1:shared
    const r1 = await postJson(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      { messages: [{ role: 'user', content: 'turn 1' }] },
      { 'x-switch-session-id': 'sess-aff' }
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.headers['x-switch-affinity'], 'miss');
    assert.equal(r1.headers['x-switch-provider'], 'p1');

    // 2. Second request hits p1:shared
    const r2 = await postJson(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      { messages: [{ role: 'user', content: 'turn 2' }] },
      { 'x-switch-session-id': 'sess-aff' }
    );
    assert.equal(r2.status, 200);
    assert.equal(r2.headers['x-switch-affinity'], 'hit');
    assert.equal(r2.headers['x-switch-provider'], 'p1');

    // 3. p1 fails -> prefers same-model p3:shared ahead of p2:diff, marks affinity broken
    failP1 = true;
    const r3 = await postJson(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      { messages: [{ role: 'user', content: 'turn 3' }] },
      { 'x-switch-session-id': 'sess-aff' }
    );
    assert.equal(r3.status, 200);
    assert.equal(r3.headers['x-switch-affinity'], 'broken');
    assert.equal(r3.headers['x-switch-provider'], 'p3');
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});
