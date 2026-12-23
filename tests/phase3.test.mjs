import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';
import { validateConfig } from '../src/validate.mjs';

function makeBaseConfig(overrides = {}) {
  return {
    schemaVersion: 2,
    defaultCooldownMs: 60_000,
    cooldownOn503: true,
    cooldown503Ms: 30_000,
    maxEvents: 50,
    providers: [
      {
        id: 'mock',
        label: 'Mock',
        type: 'openai',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKeyEnv: 'MOCK_API_KEY',
      },
    ],
    localFallback: { enabled: false, baseUrl: '', model: '' },
    alerts: { enabled: false },
    lanes: [
      {
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['mock:m1', 'mock:m2'],
        strategy: 'priority',
        onExhausted: 'return_503',
        timeoutMs: 5000,
      },
    ],
    taskRules: [],
    ...overrides,
  };
}

function listenOnEphemeralPort(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function makeSseResponse(chunks, { failAfter = -1, errorMessage = 'boom' } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (failAfter >= 0 && idx === failAfter) {
        controller.error(new Error(errorMessage));
        return;
      }
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[idx]));
      idx += 1;
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

test('validateConfig emits capability guardrail soft warnings', () => {
  const cfg = makeBaseConfig({
    lanes: [
      {
        id: 'agent-ops',
        label: 'Agent Ops',
        isDefault: true,
        models: ['mock:small'],
        strategy: 'priority',
        onExhausted: 'return_503',
      },
      {
        id: 'mood-tagger',
        label: 'Mood Tagger',
        models: ['mock:tiny'],
        strategy: 'priority',
        onExhausted: 'return_503',
      },
    ],
    modelCapabilities: {
      'mock:small': { supportsTools: false },
      'mock:tiny': { supportsJson: false },
    },
  });

  const res = validateConfig(cfg, { env: { MOCK_API_KEY: 'sk-test' } });
  assert.equal(res.ok, true);
  assert.ok(res.warnings.some((w) => w.includes('agent-ops') && w.toLowerCase().includes('tool')));
  assert.ok(res.warnings.some((w) => w.includes('mood-tagger') && w.toLowerCase().includes('json')));
});

test('POST /api/debug/route explains routing precedence and compatibility', async () => {
  const cfg = makeBaseConfig({
    lanes: [
      {
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['mock:m1'],
        strategy: 'priority',
        onExhausted: 'return_503',
      },
      {
        id: 'coding',
        label: 'Coding',
        models: ['mock:no-tools', 'mock:with-tools'],
        strategy: 'priority',
        onExhausted: 'return_503',
      },
    ],
    modelCapabilities: {
      'mock:no-tools': { supportsTools: false },
      'mock:with-tools': { supportsTools: true, contextWindow: 128000 },
    },
  });

  const { server } = createSwitchProxy({
    initialConfig: cfg,
    initialSecrets: { MOCK_API_KEY: 'sk-test' },
    logger: { log() {}, warn() {}, error() {} },
  });
  const baseUrl = await listenOnEphemeralPort(server);
  try {
    const res = await fetch(`${baseUrl}/api/debug/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/v1/lanes/coding/chat/completions',
        headers: { 'x-switch-lane': 'default' },
        body: {
          model: 'default',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ type: 'function', function: { name: 'ping', parameters: {} } }],
        },
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.selectedChannel, 'coding');
    assert.equal(data.matchedBy, 'path');
    assert.equal(data.capabilities.requiresTools, true);
    assert.equal(data.candidateChain.length, 2);
    assert.equal(data.candidateChain[0].compatible, false);
    assert.deepEqual(data.candidateChain[0].incompatibleReasons, ['missing_tool_support']);
    assert.equal(data.candidateChain[1].compatible, true);
  } finally {
    await closeServer(server);
  }
});

test('capabilityPolicy strict returns 503 while best-effort serves with degraded header', async () => {
  const fetchMock = async () => new Response(JSON.stringify({
    id: 'cmpl-1',
    model: 'm1',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const strictCfg = makeBaseConfig({
    lanes: [
      {
        id: 'strict-lane',
        label: 'Strict',
        isDefault: true,
        models: ['mock:m1'],
        strategy: 'priority',
        onExhausted: 'return_503',
        capabilityPolicy: 'strict',
      },
      {
        id: 'best-effort-lane',
        label: 'Best Effort',
        models: ['mock:m1'],
        strategy: 'priority',
        onExhausted: 'return_503',
        capabilityPolicy: 'best-effort',
      },
    ],
    modelCapabilities: {
      'mock:m1': { supportsTools: false },
    },
  });

  const { server } = createSwitchProxy({
    initialConfig: strictCfg,
    initialSecrets: { MOCK_API_KEY: 'sk-test' },
    fetchImpl: fetchMock,
    logger: { log() {}, warn() {}, error() {} },
  });
  const baseUrl = await listenOnEphemeralPort(server);
  const reqBody = JSON.stringify({
    messages: [{ role: 'user', content: 'use tool' }],
    tools: [{ type: 'function', function: { name: 'doThing', parameters: {} } }],
  });

  try {
    const strictRes = await fetch(`${baseUrl}/v1/lanes/strict-lane/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: reqBody,
    });
    assert.equal(strictRes.status, 503);
    assert.ok(strictRes.headers.get('retry-after'));
    assert.equal(strictRes.headers.get('x-switch-degraded'), 'true');
    assert.equal(strictRes.headers.get('x-switch-degraded-reason'), 'missing_tool_support');

    const beRes = await fetch(`${baseUrl}/v1/lanes/best-effort-lane/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: reqBody,
    });
    assert.equal(beRes.status, 200);
    assert.equal(beRes.headers.get('x-switch-degraded'), 'true');
    assert.equal(beRes.headers.get('x-switch-degraded-reason'), 'missing_tool_support');
  } finally {
    await closeServer(server);
  }
});

test('SSE streaming boundary fails over on pre-commit error and terminates mid-stream error without [DONE]', async () => {
  let callNum = 0;
  const fetchMock = async () => {
    callNum += 1;
    if (callNum === 1) {
      return makeSseResponse([], { failAfter: 0, errorMessage: 'early reset' });
    }
    return makeSseResponse(
      ['data: {"choices":[{"delta":{"content":"hello "}}]}\n\n'],
      { failAfter: 1, errorMessage: 'mid-stream drop' }
    );
  };

  const { server } = createSwitchProxy({
    initialConfig: makeBaseConfig(),
    initialSecrets: { MOCK_API_KEY: 'sk-test' },
    fetchImpl: fetchMock,
    logger: { log() {}, warn() {}, error() {} },
  });
  const baseUrl = await listenOnEphemeralPort(server);
  try {
    // First candidate throws before commit -> fails over to second candidate, which commits "hello " then drops mid-stream
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-switch-fallback'), 'true');
    assert.equal(res.headers.get('x-switch-degraded-reason'), 'stream_error_pre_chunk');
    const body = await res.text();
    assert.ok(body.includes('"content":"hello "'));
    assert.ok(body.includes('event: error'));
    assert.ok(!body.includes('data: [DONE]'), 'mid-stream error must not emit [DONE]');
    assert.ok(body.includes('upstream_failed_mid_stream'));
    assert.ok(body.includes('"retryable":false'));
    assert.equal(callNum, 2);
  } finally {
    await closeServer(server);
  }
});

test('LOG_FORMAT=jsonl emits valid JSONL with attempts[] and omits request body by default', async () => {
  const logs = [];
  let callNum = 0;
  const fetchMock = async () => {
    callNum += 1;
    if (callNum === 1) {
      return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '5' },
      });
    }
    return new Response(JSON.stringify({
      id: 'ok-1',
      model: 'm2',
      choices: [{ index: 0, message: { role: 'assistant', content: 'done' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const { server } = createSwitchProxy({
    initialConfig: makeBaseConfig(),
    initialSecrets: {
      MOCK_API_KEY: 'sk-super-secret',
      LOG_FORMAT: 'jsonl',
      LOG_BODIES: 'false',
    },
    fetchImpl: fetchMock,
    logger: {
      log(line) { logs.push(line); },
      warn() {},
      error() {},
    },
  });
  const baseUrl = await listenOnEphemeralPort(server);
  try {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sk-should-not-appear',
      },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'sensitive prompt text' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-switch-fallback'), 'true');
    assert.equal(res.headers.get('x-switch-chain-index'), '1');
    assert.equal(logs.length, 1);

    const parsed = JSON.parse(logs[0]);
    assert.equal(parsed.channel, 'default');
    assert.equal(parsed.fallback, true);
    assert.equal(parsed.modelUsed, 'mock:m2');
    assert.equal(Array.isArray(parsed.attempts), true);
    assert.equal(parsed.attempts.length, 2);
    assert.equal(parsed.attempts[0].errorClass, 'RATE_LIMIT');
    assert.equal(parsed.attempts[0].cooldownTriggered, true);
    assert.equal(parsed.attempts[1].status, 200);
    assert.equal(parsed.requestBody, undefined);
    assert.ok(!logs[0].includes('sensitive prompt text'));
    assert.ok(!logs[0].includes('sk-super-secret'));
    assert.ok(!logs[0].includes('sk-should-not-appear'));
  } finally {
    await closeServer(server);
  }
});
