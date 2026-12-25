import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function makeChatOk(content = 'ok', model = 'm2') {
  return new Response(JSON.stringify({
    id: 'chatcmpl-ok',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

test('PR2: HTTP failover records both abandoned and winning attempt cost', async () => {
  let calls = 0;
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'prov', label: 'Prov', type: 'openai', baseUrl: 'https://mock-p.invalid/v1', apiKeyEnv: 'P_KEY' },
      ],
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['prov:first', 'prov:second'],
        modelPricing: {
          'prov:first': { inputPer1M: 10.0, outputPer1M: 20.0 },
          'prov:second': { inputPer1M: 2.0, outputPer1M: 4.0 },
        },
      }],
    },
    initialSecrets: { P_KEY: 'sk-p' },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      return makeChatOk('rescued', 'second');
    },
  });

  const base = await listen(proxy.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'Hello world' }] }),
    });
    assert.equal(res.status, 200);

    const health = proxy.buildHealthPayload();
    const ls = health.lanes[0].stats;
    assert.ok(ls.abandonedAttemptCostUsd > 0, 'expected abandonedAttemptCostUsd > 0');
    assert.ok(ls.attemptCostUsdTotal > ls.abandonedAttemptCostUsd, 'expected total > abandoned');
    assert.equal(ls.costPerSuccessUsd, ls.attemptCostUsdTotal);

    const ev = health.recentEvents.find((e) => e.type === 'failover');
    assert.ok(ev?.costBreakdown, 'expected costBreakdown on failover event');
    assert.ok(ev.costBreakdown.abandonedCostUsd > 0);
    assert.ok(ev.costBreakdown.chainTotalCostUsd > ev.costBreakdown.abandonedCostUsd);

    const metrics = await (await fetch(`${base}/metrics`)).text();
    for (const fam of [
      'subswitch_cost_per_success_usd',
      'subswitch_attempt_cost_usd_total',
      'subswitch_abandoned_attempt_cost_usd_total',
      'subswitch_failed_request_cost_usd_total',
    ]) {
      assert.ok(metrics.includes(`# HELP ${fam}`), `missing # HELP for ${fam}`);
      assert.ok(metrics.includes(`# TYPE ${fam}`), `missing # TYPE for ${fam}`);
    }
    assert.match(metrics, /subswitch_attempt_cost_usd_total\{[^}]*outcome="failover"/);
    assert.match(metrics, /subswitch_attempt_cost_usd_total\{[^}]*outcome="success"/);
  } finally {
    proxy.server.close();
  }
});

test('PR2: pre-commit SSE failover counts abandoned attempt cost', async () => {
  let calls = 0;
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'prov', label: 'Prov', type: 'openai', baseUrl: 'https://mock-sse.invalid/v1', apiKeyEnv: 'P_KEY' },
      ],
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['prov:first', 'prov:second'],
        modelPricing: {
          'prov:first': { inputPer1M: 8.0, outputPer1M: 16.0 },
          'prov:second': { inputPer1M: 1.0, outputPer1M: 2.0 },
        },
      }],
    },
    initialSecrets: { P_KEY: 'sk-p' },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        const sseErr = 'data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\nevent: error\ndata: {"error":{"message":"dropped"}}\n\n';
        return new Response(sseErr, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const sseOk = 'data: {"choices":[{"delta":{"content":"Recovered"}}]}\n\ndata: [DONE]\n\n';
      return new Response(sseOk, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
  });

  const base = await listen(proxy.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', stream: true, messages: [{ role: 'user', content: 'Stream test' }] }),
    });
    assert.equal(res.status, 200);
    await res.text();
    const ls = proxy.buildHealthPayload().lanes[0].stats;
    assert.ok(ls.abandonedAttemptCostUsd > 0, 'pre-commit SSE failover must record abandonedAttemptCostUsd');
  } finally {
    proxy.server.close();
  }
});

test('PR2: fully failed request records failedRequestCostUsd and keeps costPerSuccessUsd at 0', async () => {
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'prov', label: 'Prov', type: 'openai', baseUrl: 'https://mock-f.invalid/v1', apiKeyEnv: 'P_KEY' },
      ],
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['prov:only'],
        modelPricing: { 'prov:only': { inputPer1M: 5.0, outputPer1M: 10.0 } },
      }],
    },
    initialSecrets: { P_KEY: 'sk-p' },
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'down' } }), { status: 500, headers: { 'Content-Type': 'application/json' } }),
  });

  const base = await listen(proxy.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'Fail me' }] }),
    });
    assert.equal(res.status, 500);
    const ls = proxy.buildHealthPayload().lanes[0].stats;
    assert.ok(ls.failedRequestCostUsd > 0, 'expected failedRequestCostUsd > 0');
    assert.equal(ls.costPerSuccessUsd, 0);
    const metrics = await (await fetch(`${base}/metrics`)).text();
    assert.match(metrics, /subswitch_attempt_cost_usd_total\{[^}]*outcome="failed"/);
  } finally {
    proxy.server.close();
  }
});
