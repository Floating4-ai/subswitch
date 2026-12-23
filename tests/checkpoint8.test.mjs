import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { normalizeLane } from '../src/config.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function makeJsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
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
          resolve({ status: res.statusCode, headers: res.headers, text, json: JSON.parse(text) });
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('Checkpoint 8: normalizeLane preserves valid static cost rails and drops invalid values', () => {
  const lane = normalizeLane({
    id: 'cost-lane',
    models: ['openai:cheap', 'openai:expensive'],
    modelPricing: {
      'openai:cheap': { inputPer1M: 0.1, outputPer1M: 0.4 },
      'openai:free': { inputPer1M: 0, outputPer1M: 0 },
      'openai:bad': { inputPer1M: -5, outputPer1M: 'abc' },
    },
    maxAttempts: 3.9,
    maxChainSpend: 0.01,
    maxFallbackCostMultiple: 2.5,
  });

  assert.deepEqual(lane.modelPricing, {
    'openai:cheap': { inputPer1M: 0.1, outputPer1M: 0.4 },
    'openai:free': { inputPer1M: 0, outputPer1M: 0 },
  });
  assert.equal(lane.maxAttempts, 3);
  assert.equal(lane.maxChainSpend, 0.01);
  assert.equal(lane.maxFallbackCostMultiple, 2.5);

  const invalid = normalizeLane({
    id: 'invalid-lane',
    models: ['openai:cheap'],
    maxAttempts: 0,
    maxChainSpend: -1,
    maxFallbackCostMultiple: 0,
  });
  assert.equal(invalid.maxAttempts, undefined);
  assert.equal(invalid.maxChainSpend, undefined);
  assert.equal(invalid.maxFallbackCostMultiple, undefined);
});

test('Checkpoint 8: maxAttempts hard-caps total attempts across credential pool and fallback chain', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return makeJsonResponse(503, { error: { message: 'overloaded' } });
  };

  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [
        {
          id: 'p1',
          label: 'P1',
          type: 'openai',
          baseUrl: 'https://p1.example/v1',
          apiKeys: [
            { id: 'k1', key: 'secret-1' },
            { id: 'k2', key: 'secret-2' },
          ],
        },
        {
          id: 'p2',
          label: 'P2',
          type: 'openai',
          baseUrl: 'https://p2.example/v1',
          apiKeys: [{ id: 'k3', key: 'secret-3' }],
        },
      ],
      lanes: [
        {
          id: 'capped',
          label: 'Capped',
          isDefault: true,
          models: ['p1:m1', 'p2:m2'],
          maxAttempts: 2,
          onExhausted: 'return_503',
        },
      ],
    },
    initialSecrets: {},
    fetchImpl,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.status, 503);
    assert.equal(calls, 2);
  } finally {
    otlpExporter?.close?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Checkpoint 8: maxFallbackCostMultiple fails closed with fallback_cost_limit_exceeded', async () => {
  const calledModels = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calledModels.push(body.model);
    return makeJsonResponse(503, { error: { message: 'primary down' } });
  };

  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] },
      ],
      lanes: [
        {
          id: 'budget',
          label: 'Budget',
          isDefault: true,
          models: ['p1:cheap', 'p1:pricey'],
          modelPricing: {
            cheap: { inputPer1M: 1, outputPer1M: 1 },
            pricey: { inputPer1M: 10, outputPer1M: 10 },
          },
          maxFallbackCostMultiple: 2,
        },
      ],
    },
    initialSecrets: {},
    fetchImpl,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      messages: [{ role: 'user', content: 'hello world' }],
      max_tokens: 1000,
    });
    assert.equal(res.status, 502);
    assert.equal(res.json.error.type, 'fallback_cost_limit_exceeded');
    assert.equal(res.headers['x-switch-degraded-reason'], 'fallback_cost_limit_exceeded');
    assert.deepEqual(calledModels, ['cheap']);
  } finally {
    otlpExporter?.close?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Checkpoint 8: maxChainSpend skips expensive fallback and succeeds on free-tier target', async () => {
  const calledModels = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calledModels.push(body.model);
    if (body.model === 'primary') {
      return makeJsonResponse(503, { error: { message: 'busy' } });
    }
    return makeJsonResponse(200, {
      id: 'chatcmpl-free',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    });
  };

  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] },
      ],
      lanes: [
        {
          id: 'spend-cap',
          label: 'Spend Cap',
          isDefault: true,
          models: ['p1:primary', 'p1:too-expensive', 'p1:free-local'],
          modelPricing: {
            primary: { inputPer1M: 1, outputPer1M: 1 },
            'too-expensive': { inputPer1M: 50, outputPer1M: 50 },
            'free-local': { inputPer1M: 0, outputPer1M: 0 },
          },
          maxChainSpend: 0.005,
        },
      ],
    },
    initialSecrets: {},
    fetchImpl,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      messages: [{ role: 'user', content: 'hello world' }],
      max_tokens: 1000,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-switch-model-used'], 'p1:free-local');
    assert.deepEqual(calledModels, ['primary', 'free-local']);
  } finally {
    otlpExporter?.close?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
