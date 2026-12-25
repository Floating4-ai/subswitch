import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSwitchProxy,
  extractSalientTokens,
  computeStructuralCpr,
  computeContinuityLatencyOverheadMs,
} from '../src/proxy.mjs';
import { explainRequest, V3_SCRIPT } from '../src/ui_v3.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('PR3: computeStructuralCpr scores coherent failovers >= 0.5 and incoherent failovers < 0.5', () => {
  const prior = 'Refactor PostgreSQL pool_manager in ServiceAlpha for port 5432 with "retry_budget" enabled.';
  const coherent = 'ServiceAlpha updates pool_manager for PostgreSQL port 5432 with "retry_budget" enabled.';
  const incoherent = 'Bananas grow well in tropical climates during monsoon rainfall seasons.';

  const tokens = extractSalientTokens(prior);
  assert.ok(tokens.has('5432'));
  assert.ok(tokens.has('pool_manager'));
  assert.ok(tokens.has('servicealpha'));
  assert.ok(tokens.has('retry_budget'));

  const ok = computeStructuralCpr(prior, coherent, 0.5);
  assert.ok(ok.cpr_score >= 0.5, `expected coherent score >= 0.5, got ${ok.cpr_score}`);
  assert.equal(ok.cpr_outcome, 'preserved');
  assert.equal(ok.cpr_threshold, 0.5);

  const bad = computeStructuralCpr(prior, incoherent, 0.5);
  assert.ok(bad.cpr_score < 0.5, `expected incoherent score < 0.5, got ${bad.cpr_score}`);
  assert.equal(bad.cpr_outcome, 'degraded');

  // Empty salient token set yields score 0
  const empty = computeStructuralCpr('hi ok', 'yes no', 0.5);
  assert.equal(empty.cpr_score, 0);
  assert.equal(empty.cpr_outcome, 'degraded');
});

test('PR3: computeContinuityLatencyOverheadMs sums only failed attempts preceding winning attempt', () => {
  const clo = computeContinuityLatencyOverheadMs([
    { model: 'p1:m1', ok: false, latencyMs: 120 },
    { model: 'p2:m2', ok: false, latencyMs: 280 },
    { model: 'p3:m3', ok: true, latencyMs: 500 },
    { model: 'p4:m4', ok: false, latencyMs: 999 },
  ]);
  assert.equal(clo, 400);
  assert.equal(computeContinuityLatencyOverheadMs([{ model: 'p1:m1', ok: true, latencyMs: 300 }]), 0);
});

test('PR3: failover populates CPR/CLO and /metrics exposes all continuity families; non-failover sets cpr_score to null', async () => {
  let failFirst = false;
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['p1:m1', 'p2:m2'],
        cprThreshold: 0.5,
      }],
      providers: [
        { id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] },
        { id: 'p2', baseUrl: 'https://p2.invalid/v1', apiKeyEnv: 'K2', models: ['m2'] },
      ],
    },
    initialSecrets: { K1: 'key-1', K2: 'key-2' },
    fetchImpl: async (url) => {
      if (failFirst && String(url).includes('p1.invalid')) {
        return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl-cpr',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: 'ServiceAlpha pool_manager PostgreSQL 5432 "retry_budget"',
          },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const base = await listen(server);
  try {
    // 1. Non-failover request: cpr_score must be null
    const okRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'default',
        messages: [{ role: 'user', content: 'ServiceAlpha pool_manager PostgreSQL 5432 "retry_budget"' }],
      }),
    });
    assert.equal(okRes.status, 200);
    await okRes.text();

    let health = await (await fetch(`${base}/api/health`)).json();
    const okEv = (health.recentEvents || []).find((e) => e.type === 'success');
    assert.ok(okEv, 'expected a success event');
    assert.equal(okEv.cpr_score, null);

    // 2. Failover request: p1 returns 429, p2 succeeds with coherent overlap
    failFirst = true;
    const foRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'default',
        messages: [{ role: 'user', content: 'ServiceAlpha pool_manager PostgreSQL 5432 "retry_budget"' }],
      }),
    });
    assert.equal(foRes.status, 200);
    await foRes.text();

    health = await (await fetch(`${base}/api/health`)).json();
    const foEv = (health.recentEvents || []).find((e) => e.type === 'failover');
    assert.ok(foEv, 'expected a failover event');
    assert.ok(typeof foEv.cpr_score === 'number' && foEv.cpr_score >= 0.5, `expected cpr_score >= 0.5, got ${foEv.cpr_score}`);
    assert.equal(foEv.cpr_outcome, 'preserved');
    assert.equal(foEv.cpr_threshold, 0.5);
    assert.ok(typeof foEv.cloMs === 'number' && foEv.cloMs >= 0);

    assert.equal(health.metricsSummary.cprTotalCount, 1);
    assert.equal(health.metricsSummary.cprPreservedCount, 1);
    assert.equal(health.metricsSummary.cprRate, 1);

    // 3. Prometheus /metrics exposes all PR 3 families
    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.ok(prom.includes('docs/continuity-heuristic.md'));
    assert.ok(prom.includes('subswitch_continuity_preservation_rate_structural{route="default"} 1.0000'));
    assert.ok(prom.includes('subswitch_continuity_threshold_info{route="default"} 0.5000'));
    assert.ok(prom.includes('subswitch_continuity_latency_overhead_seconds_total{route="default"}'));
    assert.ok(prom.includes('subswitch_continuity_latency_overhead_seconds_count 1'));
  } finally {
    server.close();
  }
});

test('PR3: explainRequest appends continuity heuristic note on failover events only and UI renders Continuity card', () => {
  const nonFailover = explainRequest({
    type: 'success',
    laneLabel: 'default',
    model: 'p1:m1',
    ms: 120,
    cpr_score: 0.9,
    cloMs: 50,
  });
  assert.ok(!nonFailover.includes('Continuity heuristic:'));

  const failover = explainRequest({
    type: 'failover',
    laneLabel: 'default',
    model: 'p2:m2',
    ms: 250,
    attempts: [{ model: 'p1:m1', ok: false, status: 429, latencyMs: 140 }],
    cpr_score: 0.72,
    cpr_outcome: 'preserved',
    cpr_threshold: 0.5,
    cloMs: 140,
  });
  assert.ok(failover.includes('Continuity heuristic: preserved (score 0.72) · +140ms overhead.'));
  assert.ok(V3_SCRIPT.includes("'Continuity'"));
  assert.ok(V3_SCRIPT.includes('CLO median '));
});
