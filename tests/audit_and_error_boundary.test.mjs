import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';
import { normalizeConfig } from '../src/config.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('GET /api/audit/verify returns 200 without AUDIT_LOG_PATH', async () => {
  const { server } = createSwitchProxy({
    initialConfig: normalizeConfig({
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['test-model'] }],
      providers: [{ id: 'groq', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'GROQ_KEY' }],
    }),
    initialSecrets: { GROQ_KEY: 'test-key' },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/api/audit/verify`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(typeof data.count, 'number');
  } finally {
    server.close();
  }
});

test('daily quota 429 honors Retry-After when alignDailyQuotaToUtcReset is on and reset hint is shorter', async () => {
  const fixedNow = 1_700_000_000_000;
  const { server, cooldownUntil } = createSwitchProxy({
    initialConfig: normalizeConfig({
      alignDailyQuotaToUtcReset: true,
      quotaCooldownMs: 7_200_000,
      maxQuotaCooldownMs: 86_400_000,
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['groq-daily', 'groq-ok'],
        onExhausted: 'return_503',
      }],
      providers: [{ id: 'groq', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'GROQ_KEY' }],
    }),
    initialSecrets: { GROQ_KEY: 'test-key' },
    now: () => fixedNow,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.model === 'groq-daily') {
        return new Response(
          JSON.stringify({ error: { message: 'Rate limit reached for tokens per day (TPD)' } }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '3600',
              'x-ratelimit-reset-requests': '180s',
            },
          }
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(res.status, 200);
    const dailyKey = Array.from(cooldownUntil.keys()).find((k) => k.includes('groq-daily|'));
    assert.ok(dailyKey, 'Expected cooldown entry for groq-daily');
    assert.ok(
      cooldownUntil.get(dailyKey) - fixedNow >= 3_600_000,
      `Expected cooldown >= 3600000ms, got ${cooldownUntil.get(dailyKey) - fixedNow}ms`
    );
  } finally {
    server.close();
  }
});

test('unhandled request handler error logs and returns 500 JSON instead of crashing', async () => {
  const errorLogs = [];
  const { server } = createSwitchProxy({
    initialConfig: normalizeConfig({
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['test-model'] }],
      providers: [{ id: 'groq', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'GROQ_KEY' }],
    }),
    initialSecrets: { GROQ_KEY: 'test-key' },
    logger: {
      log() {},
      warn() {},
      error(msg) { errorLogs.push(String(msg)); },
    },
  });

  let statusCode = null;
  let body = '';
  const fakeReq = {
    method: 'GET',
    url: '/health',
    get headers() {
      throw new Error('simulated handler crash');
    },
  };
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const fakeRes = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code) {
      statusCode = code;
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk) body += String(chunk);
      this.writableEnded = true;
      resolveDone();
    },
  };

  server.emit('request', fakeReq, fakeRes);
  await done;

  assert.equal(statusCode, 500);
  const parsed = JSON.parse(body);
  assert.equal(parsed.error.type, 'internal_error');
  assert.ok(errorLogs.some((line) => line.includes('simulated handler crash')));
});
