import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSwitchProxy } from '../src/proxy.mjs';
import {
  computeHistogram,
  computeCacheEconomics,
  buildExploreTable,
  renderTokenStackSvg,
} from '../src/explore.mjs';
import { V3_MARKUP, V3_SCRIPT } from '../src/ui_v3.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('v3.3: computeHistogram computes configurable buckets and p95', () => {
  const h = computeHistogram([20, 40, 80, 120, 600, 1200], [50, 100, 500, 1000]);
  assert.equal(h.count, 6);
  assert.equal(h.p95, 1200);
  assert.equal(h.buckets[0].le, 50);
  assert.equal(h.buckets[0].count, 2);
  assert.equal(h.buckets[1].le, 100);
  assert.equal(h.buckets[1].count, 1);
  assert.equal(h.buckets[4].le, Infinity);
  assert.equal(h.buckets[4].count, 1);
});

test('v3.3: computeCacheEconomics computes token-weighted hit rate and estimated savings', () => {
  const econ = computeCacheEconomics({
    cacheReadTokens: 800_000,
    cacheWriteTokens: 0,
    uncachedInputTokens: 200_000,
    outputTokens: 50_000,
    inputPer1M: 3,
    cacheReadPer1M: 0.3,
    cacheWritePer1M: 3.75,
  });
  assert.equal(econ.totalInputTokens, 1_000_000);
  assert.equal(Number(econ.hitRate.toFixed(2)), 0.8);
  assert.equal(Number(econ.savingsUsd.toFixed(2)), 2.16);
});

test('v3.3: renderTokenStackSvg produces ClaudeScope-style stacked inline SVG bar', () => {
  const svg = renderTokenStackSvg({
    cacheReadTokens: 500,
    cacheWriteTokens: 100,
    uncachedInputTokens: 300,
    outputTokens: 100,
  });
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('Cache read: 500'));
  assert.ok(svg.includes('Cache write: 100'));
  assert.ok(svg.includes('Uncached input: 300'));
  assert.ok(svg.includes('Output: 100'));
});

test('v3.3: buildExploreTable aggregates events by route, client, and error_class, separating rate_limit from errors', () => {
  const events = [
    { type: 'success', lane: 'default', client: 'n8n', ms: 100, tokens: 50 },
    { type: 'failover', lane: 'default', client: 'n8n', ms: 300, tokens: 70 },
    { type: 'error', lane: 'fast', client: 'web', errorClass: 'rate_limit' },
    { type: 'rate_limit', lane: 'fast', client: 'web', errorClass: 'rate_limit' },
  ];
  const byRoute = buildExploreTable(events, 'route');
  assert.equal(byRoute[0].key, 'default');
  assert.equal(byRoute[0].requests, 2);
  assert.equal(byRoute[0].rescued, 1);
  assert.equal(byRoute[0].avgLatencyMs, 200);
  assert.equal(byRoute[0].rateLimits, 0);

  const fastRoute = byRoute.find((r) => r.key === 'fast');
  assert.equal(fastRoute.errors, 1);
  assert.equal(fastRoute.rateLimits, 1);

  const byClient = buildExploreTable(events, 'client');
  assert.equal(byClient[0].key, 'n8n');
  assert.equal(byClient[0].requests, 2);

  const byErr = buildExploreTable(events, 'error_class');
  assert.ok(byErr.some((r) => r.key === 'rate_limit' && r.errors === 1 && r.rateLimits === 1));
});

test('v3.3: GET /api/explore returns JSON and CSV, and GET /api/events/stream sends SSE snapshot', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['mock:m1'], maxChainSpend: 1.0 }],
      providers: [{ id: 'mock', baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'M_KEY', models: ['m1'] }],
    },
    initialSecrets: { M_KEY: 'up-key' },
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'chatcmpl-v33',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  const base = await listen(server);
  try {
    // Generate one event
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });

    const jsonRes = await fetch(`${base}/api/explore?groupBy=route`);
    assert.equal(jsonRes.status, 200);
    const jsonBody = await jsonRes.json();
    assert.equal(jsonBody.ok, true);
    assert.equal(jsonBody.groupBy, 'route');
    assert.ok(Array.isArray(jsonBody.rows) && jsonBody.rows.length > 0);

    const csvRes = await fetch(`${base}/api/explore?groupBy=route&format=csv`);
    assert.equal(csvRes.status, 200);
    assert.ok((csvRes.headers.get('content-type') || '').includes('text/csv'));
    const csvText = await csvRes.text();
    assert.ok(csvText.startsWith('group,key,requests,ok,rescued,errors,rateLimits,avgLatencyMs,totalTokens,estimatedCostUsd\n'));

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.ok(health.metricsSummary);
    assert.ok(health.metricsSummary.latencyHistogram);
    assert.ok(health.metricsSummary.cacheEconomics);

    // SSE stream sends snapshot immediately
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events/stream`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') || '').includes('text/event-stream'));
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.ok(chunk.includes('event: snapshot'));
    ac.abort();
    await reader.cancel().catch(() => {});
  } finally {
    server.close();
  }
});

test('v3.3 UI contract: System Metrics panel, 6 headline cards, /metrics link, Explore table, and EventSource', () => {
  const proxySrc = fs.readFileSync(new URL('../src/proxy.mjs', import.meta.url), 'utf8');
  assert.ok(V3_MARKUP.includes('id="v3-sys-metrics-panel"'));
  assert.ok(V3_MARKUP.includes('href="/metrics"'));
  assert.ok(V3_MARKUP.includes('id="v3-explore-groupby"'));
  assert.ok(V3_MARKUP.includes('v3ExportExploreCsv()'));
  assert.ok(V3_SCRIPT.includes('Success rate'));
  assert.ok(V3_SCRIPT.includes('Requests rescued'));
  assert.ok(V3_SCRIPT.includes('Cost per success'));
  assert.ok(V3_SCRIPT.includes('p95 TTFT'));
  assert.ok(V3_SCRIPT.includes('Cache hit rate'));
  assert.ok(V3_SCRIPT.includes('Cost per Route'));
  assert.ok(V3_SCRIPT.includes(' of $'));
  assert.ok(proxySrc.includes("new EventSource('/api/events/stream')"));
  assert.ok(proxySrc.includes('startFallbackPolling'));
});

test('patch: Cloudflare target flattens text-only content arrays to string while preserving multimodal arrays', async () => {
  const seenBodies = [];
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['cf:m1'], maxChainSpend: 1.0 }],
      providers: [{ id: 'cf', type: 'cloudflare', baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'CF_KEY', models: ['m1'] }],
    },
    initialSecrets: { CF_KEY: 'cf-key', CLOUDFLARE_ACCOUNT_ID: 'acct-test' },
    fetchImpl: async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({
        id: 'chatcmpl-cf',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  const base = await listen(server);
  try {
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'default',
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }] },
          { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] },
        ],
      }),
    });
    assert.equal(seenBodies.length, 1);
    assert.equal(seenBodies[0].messages[0].content, 'line1\nline2');
    assert.ok(Array.isArray(seenBodies[0].messages[1].content));
    assert.equal(seenBodies[0].messages[1].content.length, 2);
  } finally {
    server.close();
  }
});

test('patch: daily quota exhaustion enforces minimum cooldown floor over short Retry-After header', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['p1:m1', 'p2:m2'], maxChainSpend: 1.0 }],
      providers: [
        { id: 'p1', baseUrl: 'https://mock1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] },
        { id: 'p2', baseUrl: 'https://mock2.invalid/v1', apiKeyEnv: 'K2', models: ['m2'] },
      ],
    },
    initialSecrets: { K1: 'key1', K2: 'key2' },
    fetchImpl: async (url) => {
      if (String(url).includes('mock1.invalid')) {
        return new Response(JSON.stringify({
          error: { message: 'Rate limit reached for model on tokens per day (TPD)' },
        }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
        });
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl-fallback',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const health = await (await fetch(`${base}/api/health`)).json();
    const rlEvent = (health.recentEvents || []).find((ev) => ev.type === 'rate_limit');
    assert.ok(rlEvent, 'expected a rate_limit event');
    assert.equal(rlEvent.quotaWindow, 'daily');
    assert.ok(
      rlEvent.message.includes('cooldown 15m'),
      `expected daily cooldown floor of 15m, got: ${rlEvent.message}`
    );
  } finally {
    server.close();
  }
});

test('usability build: save/delete test preset API and Copy/Delete/Reset UI controls', async () => {
  const proxySrc = fs.readFileSync(new URL('../src/proxy.mjs', import.meta.url), 'utf8');
  assert.ok(proxySrc.includes('id="test-copy-btn"'));
  assert.ok(proxySrc.includes('id="test-delete-preset-btn"'));
  assert.ok(proxySrc.includes('function removeProvider('));
  assert.ok(proxySrc.includes('function resetLiveFilters()'));
  assert.ok(V3_MARKUP.includes('Copy output'));
  assert.ok(V3_MARKUP.includes('Copy JSON'));
  assert.ok(V3_MARKUP.includes('Probe output copied'));

  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['mock:m1'], maxChainSpend: 1.0 }],
      providers: [{ id: 'mock', baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'M_KEY', models: ['m1'] }],
    },
    initialSecrets: { M_KEY: 'up-key' },
  });
  const base = await listen(server);
  try {
    const saveRes = await fetch(`${base}/api/save-preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        laneId: 'default',
        label: 'smoke-test',
        payload: { messages: [{ role: 'user', content: 'ping' }] },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.ok, true);
    const presetId = saved.preset.id;

    const delRes = await fetch(`${base}/api/delete-preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ laneId: 'default', id: presetId }),
    });
    assert.equal(delRes.status, 200);
    const deleted = await delRes.json();
    assert.equal(deleted.ok, true);
    assert.equal(deleted.deletedId, presetId);
    const lane = deleted.health.lanes.find((l) => l.id === 'default');
    assert.ok(!(lane.testPresets || []).some((p) => p.id === presetId));
  } finally {
    server.close();
  }
});
