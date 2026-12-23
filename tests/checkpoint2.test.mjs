import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { classifyUpstreamError, ERROR_CLASSES } from '../src/errors.mjs';
import { normalizeProvider } from '../src/config.mjs';
import { createSwitchProxy, deriveCredentialId } from '../src/proxy.mjs';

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
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('classifyUpstreamError classifies 402 and quota keywords as QUOTA_EXHAUSTED', () => {
  const c402 = classifyUpstreamError({ status: 402, bodyText: 'Payment required' });
  assert.equal(c402.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED);
  assert.equal(c402.cooldownKind, 'credential');
  assert.equal(c402.shouldFailover, true);

  for (const kw of ['free_quota', 'plan_limit_reached', 'insufficient_balance', 'insufficient_quota']) {
    const c = classifyUpstreamError({ status: 429, bodyText: `error: ${kw}` });
    assert.equal(c.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED, `Expected QUOTA_EXHAUSTED for ${kw}`);
    assert.equal(c.cooldownKind, 'credential');
  }
});

test('deriveCredentialId uses explicit label or non-secret sha256 prefix', () => {
  assert.equal(deriveCredentialId('sk-super-secret-123', 'primary'), 'primary');
  const hashed = deriveCredentialId('sk-super-secret-123', '');
  assert.match(hashed, /^k_[0-9a-f]{8}$/);
  assert.equal(hashed.includes('sk-super'), false);
  assert.equal(deriveCredentialId('', ''), 'default');
});

test('normalizeProvider supports apiKeys pool and maxCredentialAttempts while staying backwards compatible', () => {
  const prov = normalizeProvider({
    id: 'groq',
    label: 'Groq',
    apiKeys: [{ id: 'k1', env: 'GROQ_KEY_1' }, { id: 'k2', env: 'GROQ_KEY_2' }],
    maxCredentialAttempts: 2,
  });
  assert.equal(prov.apiKeys.length, 2);
  assert.equal(prov.maxCredentialAttempts, 2);
  assert.equal(prov.apiKeyEnv, 'GROQ_API_KEY');
});

test('credential pool rotates on QUOTA_EXHAUSTED and keeps healthy key uncooled', async () => {
  const fakeNow = 1_700_000_000_000;
  const seenAuth = [];
  const fetchImpl = async (_url, opts = {}) => {
    const auth = opts.headers?.Authorization || '';
    seenAuth.push(auth);
    if (auth === 'Bearer key-a') {
      return new Response(JSON.stringify({ error: { message: 'insufficient_balance' } }), { status: 402, headers: { 'retry-after': '120' } });
    }
    if (auth === 'Bearer key-b') {
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok from key-b' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 500 });
  };

  const { server, cooldownUntil } = createSwitchProxy({
    initialConfig: {
      providers: [
        {
          id: 'groq',
          label: 'Groq',
          type: 'openai',
          baseUrl: 'https://mock.groq/v1',
          apiKeys: [{ id: 'key-a', key: 'key-a' }, { id: 'key-b', key: 'key-b' }],
        },
      ],
      lanes: [
        { id: 'main', label: 'Main', isDefault: true, models: ['groq:model-1'], strategy: 'priority', onExhausted: 'return_503' },
      ],
    },
    fetchImpl,
    now: () => fakeNow,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const res = await postJson(`http://127.0.0.1:${port}/v1/chat/completions`, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-switch-credential-id'], 'key-b');
    assert.equal(res.headers['x-switch-fallback'], 'true');
    assert.deepEqual(seenAuth, ['Bearer key-a', 'Bearer key-b']);

    // Only key-a is cooled; model aggregate key is NOT cooled
    assert.equal(cooldownUntil.has('https://mock.groq/v1|groq:model-1|key-a'), true);
    assert.equal(cooldownUntil.has('https://mock.groq/v1|groq:model-1|key-b'), false);
    assert.equal(cooldownUntil.has('https://mock.groq/v1|groq:model-1'), false);
  } finally {
    server.close();
  }
});

test('all credentials cooling promotes aggregate cooldown to earliest credential expiry', async () => {
  const fakeNow = 1_700_000_000_000;
  const fetchImpl = async (_url, opts = {}) => {
    const auth = opts.headers?.Authorization || '';
    if (auth === 'Bearer key-a') {
      return new Response(JSON.stringify({ error: { message: 'free_quota' } }), { status: 402, headers: { 'retry-after': '120' } });
    }
    return new Response(JSON.stringify({ error: { message: 'plan_limit_reached' } }), { status: 402, headers: { 'retry-after': '60' } });
  };

  const { server, cooldownUntil } = createSwitchProxy({
    initialConfig: {
      providers: [
        {
          id: 'groq',
          label: 'Groq',
          type: 'openai',
          baseUrl: 'https://mock.groq/v1',
          apiKeys: [{ id: 'key-a', key: 'key-a' }, { id: 'key-b', key: 'key-b' }],
        },
      ],
      lanes: [
        { id: 'main', label: 'Main', isDefault: true, models: ['groq:model-1'], strategy: 'priority', onExhausted: 'return_503' },
      ],
    },
    fetchImpl,
    now: () => fakeNow,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const res = await postJson(`http://127.0.0.1:${port}/v1/chat/completions`, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 503);
    const expA = cooldownUntil.get('https://mock.groq/v1|groq:model-1|key-a');
    const expB = cooldownUntil.get('https://mock.groq/v1|groq:model-1|key-b');
    const agg = cooldownUntil.get('https://mock.groq/v1|groq:model-1');
    assert.ok(expA > fakeNow && expB > fakeNow);
    assert.equal(agg, Math.min(expA, expB));
  } finally {
    server.close();
  }
});

test('half-open probe allows one canary request while concurrent request skips to fallback', async () => {
  let fakeNow = 1_700_000_000_000;
  let releasePrimary;
  const primaryEntered = new Promise((r) => {
    releasePrimary = r;
  });
  let finishPrimary;
  const primaryGate = new Promise((r) => {
    finishPrimary = r;
  });
  const calls = [];

  const fetchImpl = async (_url, opts = {}) => {
    const body = JSON.parse(opts.body || '{}');
    calls.push(body.model);
    if (body.model === 'model-1') {
      releasePrimary();
      await primaryGate;
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'recovered' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'fallback' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const { server, cooldownUntil } = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeys: [{ id: 'k1', key: 'key-1' }] },
      ],
      lanes: [
        { id: 'main', label: 'Main', isDefault: true, models: ['groq:model-1', 'groq:model-2'], strategy: 'priority', onExhausted: 'return_503' },
      ],
    },
    fetchImpl,
    now: () => fakeNow,
  });

  // Seed an active cooldown, then advance clock past expiry so next request is a half-open probe
  cooldownUntil.set('https://mock.groq/v1|groq:model-1|k1', fakeNow + 1000);
  fakeNow += 2000;

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const req1 = postJson(`http://127.0.0.1:${port}/v1/chat/completions`, { messages: [{ role: 'user', content: 'canary' }] });
    await primaryEntered;
    const res2 = await postJson(`http://127.0.0.1:${port}/v1/chat/completions`, { messages: [{ role: 'user', content: 'concurrent' }] });
    assert.equal(res2.status, 200);
    assert.equal(res2.headers['x-switch-model-used'], 'groq:model-2');

    finishPrimary();
    const res1 = await req1;
    assert.equal(res1.status, 200);
    assert.equal(res1.headers['x-switch-model-used'], 'groq:model-1');
    assert.deepEqual(calls, ['model-1', 'model-2']);
  } finally {
    server.close();
  }
});
