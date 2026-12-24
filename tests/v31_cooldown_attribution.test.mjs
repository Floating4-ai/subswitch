import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createSwitchProxy, extractClientLabel } from '../src/proxy.mjs';
import { loadOrMigrateConfig, normalizeConfig } from '../src/config.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('extractClientLabel prefers x-switch-client, falls back to safe User-Agent prefix, and degrades cleanly', () => {
  assert.equal(extractClientLabel({ headers: { 'x-switch-client': 'n8n-prod' } }), 'n8n-prod');
  assert.equal(extractClientLabel({ headers: { 'x-switch-client': 'Open WebUI!@#', 'user-agent': 'ignored/1.0' } }), 'Open WebUI');
  assert.equal(extractClientLabel({ headers: { 'user-agent': 'OpenWebUI/0.5.0 (Linux)' } }), 'OpenWebUI');
  assert.equal(extractClientLabel({ headers: { 'user-agent': 'curl/8.4.0' } }), '');
  assert.equal(extractClientLabel({ headers: {} }), '');
});

test('P0: GET /api/config is auth-gated and POST /api/config accepts flat and wrapped shapes', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['gemini-a', 'gemini-b'] }],
      providers: [{ id: 'gemini', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'GEMINI_KEY' }],
    },
    initialSecrets: { GEMINI_KEY: 'test-key' },
    adminPassword: 'secret',
  });
  const base = await listen(server);
  try {
    const unauth = await fetch(`${base}/api/config`);
    assert.equal(unauth.status, 401);

    const authHeaders = {
      Authorization: `Bearer secret`,
      'Content-Type': 'application/json',
    };
    const getRes = await fetch(`${base}/api/config`, { headers: authHeaders });
    assert.equal(getRes.status, 200);
    const getData = await getRes.json();
    assert.deepEqual(getData.config.lanes[0].models, ['gemini-a', 'gemini-b']);

    // Flat shape
    const flatRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['gemini-b', 'gemini-a'] }],
      }),
    });
    assert.equal(flatRes.status, 200);
    const afterFlat = await (await fetch(`${base}/api/config`, { headers: authHeaders })).json();
    assert.deepEqual(afterFlat.config.lanes[0].models, ['gemini-b', 'gemini-a']);

    // Wrapped shape + admission block (P2-3)
    const wrapRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        config: {
          lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['gemini-a', 'gemini-b'] }],
          admission: { maxGlobal: 8, maxQueueDepth: 12 },
        },
      }),
    });
    assert.equal(wrapRes.status, 200);
    const afterWrap = await (await fetch(`${base}/api/config`, { headers: authHeaders })).json();
    assert.deepEqual(afterWrap.config.lanes[0].models, ['gemini-a', 'gemini-b']);
    assert.equal(afterWrap.config.admission.maxGlobal, 8);
    assert.equal(afterWrap.config.admission.maxQueueDepth, 12);
  } finally {
    server.close();
  }
});

test('P1-1: loadOrMigrateConfig dryRun and CLI --check do not write data/config.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-check-'));
  const cfgPath = path.join(tmpDir, 'data', 'config.json');
  try {
    const res = loadOrMigrateConfig({ configFilePath: cfgPath, fileEnv: {}, dryRun: true });
    assert.equal(res.created, true);
    assert.equal(fs.existsSync(cfgPath), false);

    const out = execFileSync(process.execPath, [path.resolve('src/server.mjs'), '--check'], {
      env: { ...process.env, CONFIG_FILE_PATH: cfgPath, ENV_FILE_PATH: path.join(tmpDir, '.env') },
      encoding: 'utf8',
    });
    assert.match(out, /would create from defaults/);
    assert.equal(fs.existsSync(cfgPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QUOTA_EXHAUSTED honors longer Retry-After and fallback cooldown without changing transient RATE_LIMIT', async () => {
  let step = 0;
  const fixedNow = 1_700_000_000_000;
  const { server, cooldownUntil, buildHealthPayload } = createSwitchProxy({
    initialConfig: normalizeConfig({
      defaultCooldownMs: 60_000,
      quotaCooldownMs: 7_200_000,
      maxQuotaCooldownMs: 86_400_000,
      lanes: [{
        id: 'shared',
        label: 'Shared',
        isDefault: true,
        models: ['gemini-daily', 'gemini-min', 'gemini-ok'],
        onExhausted: 'return_503',
      }],
      providers: [{ id: 'gemini', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'GEMINI_KEY' }],
    }),
    initialSecrets: { GEMINI_KEY: 'test-key' },
    now: () => fixedNow,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      step += 1;
      if (body.model === 'gemini-daily') {
        return new Response(
          JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Daily limit exceeded (RPD)' } }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '10800' } }
        );
      }
      if (body.model === 'gemini-min') {
        return new Response(
          JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Requests per minute (RPM) exceeded' } }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7200' } }
        );
      }
      return new Response(
        JSON.stringify({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'hi' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-switch-client': 'n8n-bot' },
      body: JSON.stringify({ model: 'shared', messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(res.status, 200);
    assert.ok(step >= 3);

    const dailyKey = Array.from(cooldownUntil.keys()).find((k) => k.includes('gemini-daily|'));
    const minKey = Array.from(cooldownUntil.keys()).find((k) => k.includes('gemini-min|'));
    assert.ok(dailyKey && minKey);
    // Daily quota with Retry-After: 10800 (3h) MUST exceed the 1h transient cap
    assert.ok(cooldownUntil.get(dailyKey) - fixedNow >= 10_800_000);
    // Transient per-minute 429 MUST remain clamped to 1h (3_600_000ms)
    assert.ok(cooldownUntil.get(minKey) - fixedNow <= 3_600_000);

    const health = buildHealthPayload();
    const rlEvents = health.recentEvents.filter((e) => e.type === 'rate_limit');
    assert.ok(rlEvents.some((e) => e.client === 'n8n-bot' && /daily quota reset/.test(e.message)));
    assert.ok(rlEvents.some((e) => e.client === 'n8n-bot' && /per-minute rate limit/.test(e.message)));
    assert.ok(rlEvents.some((e) => e.message.includes('· n8n-bot]')));
  } finally {
    server.close();
  }
});

test('P1-4, P2-6: CORS expose headers include x-switch-continuity-reason and x-switch-shed', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['gemini-ok'] }],
      providers: [{ id: 'gemini', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'GEMINI_KEY' }],
    },
    initialSecrets: { GEMINI_KEY: 'test-key' },
    fetchImpl: async () => new Response(
      JSON.stringify({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    ),
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });
    const expose = res.headers.get('access-control-expose-headers') || '';
    assert.match(expose, /x-switch-continuity-reason/);
    assert.match(expose, /x-switch-shed/);
  } finally {
    server.close();
  }
});

test('P1-5: streaming tool-call response without Idempotency-Key emits SSE idempotency_token tail', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['gemini-ok'] }],
      providers: [{ id: 'gemini', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'GEMINI_KEY' }],
    },
    initialSecrets: { GEMINI_KEY: 'test-key' },
    fetchImpl: async () => {
      const sse = [
        'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"getWeather","arguments":"{\\"city\\":\\"Porto\\"}"}}]}}]}\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', stream: true, messages: [{ role: 'user', content: 'weather' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /event: idempotency_token/);
    assert.match(body, /"token":"syn_[0-9a-f]{24}"/);
    const tokenIdx = body.indexOf('event: idempotency_token');
    const doneIdx = body.indexOf('data: [DONE]');
    assert.ok(tokenIdx !== -1 && doneIdx !== -1, 'Expected both idempotency_token event and [DONE] terminator');
    assert.ok(tokenIdx < doneIdx, 'Expected event: idempotency_token to appear before data: [DONE]');
  } finally {
    server.close();
  }
});

test('P1-5: streaming tool-call response with streamError omits trailing data: [DONE]', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['gemini-ok'],
        toolPolicy: [{
          name: 'getWeather',
          argsSchema: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        }],
      }],
      providers: [{ id: 'gemini', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'GEMINI_KEY' }],
    },
    initialSecrets: { GEMINI_KEY: 'test-key' },
    fetchImpl: async () => {
      const sse = [
        'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_bad","type":"function","function":{"name":"getWeather","arguments":"{}"}}]}}]}\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', stream: true, messages: [{ role: 'user', content: 'weather' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /event: error/);
    assert.match(body, /MALFORMED_TOOL_ARGS/);
    assert.equal(body.includes('data: [DONE]'), false, 'Expected no trailing data: [DONE] on streamError');
    assert.equal(body.includes('event: idempotency_token'), false, 'Expected no idempotency_token on streamError');
  } finally {
    server.close();
  }
});
