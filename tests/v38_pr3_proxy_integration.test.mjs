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

test('v3.8 PR3: policy warn mode emits x-switch-policy-warning and records decision.inputs.policy', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      policy: {
        version: '1',
        mode: 'warn',
        rules: { deniedProviders: ['p1'] },
      },
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
      providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] }],
    },
    initialSecrets: { K1: 'k1' },
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'c1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-switch-policy-warning'), 'deniedProviders');
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.match(health.system.version, /^(3\.(8|9)|4\.(0|1))\.\d+$/);
    const ev = (health.recentEvents || []).find((e) => e.type === 'success');
    assert.ok(ev?.decision?.inputs?.policy?.policyHash);
    assert.equal(ev.decision.inputs.policy.mode, 'warn');
  } finally {
    server.close();
  }
});

test('v3.8 PR3: policy enforce mode fails closed with 403 and x-switch-policy-violation', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      policy: {
        version: '1',
        mode: 'enforce',
        rules: { deniedProviders: ['p1'] },
      },
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
      providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] }],
    },
    initialSecrets: { K1: 'k1' },
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'c1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('x-switch-policy-violation'), 'deniedProviders');
    const body = await res.json();
    assert.equal(body.error.type, 'policy_violation');
  } finally {
    server.close();
  }
});

test('v3.8 PR3: /v1/images/generations returns 501 by default and forwards verbatim when opted in', async () => {
  const srvOff = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:img1'] }],
      providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['img1'] }],
    },
    initialSecrets: { K1: 'k1' },
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  const baseOff = await listen(srvOff.server);
  try {
    const r = await fetch(`${baseOff}/v1/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'a cat' }),
    });
    assert.equal(r.status, 501);
  } finally {
    srvOff.server.close();
  }

  let capturedUrl = '';
  let capturedBody = '';
  const srvOn = createSwitchProxy({
    initialConfig: {
      features: { imagesPassthrough: true },
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:img1'] }],
      providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['img1'] }],
    },
    initialSecrets: { K1: 'k1' },
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedBody = init.body;
      return new Response(JSON.stringify({ data: [{ url: 'https://img.invalid/1.png' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const baseOn = await listen(srvOn.server);
  try {
    const r = await fetch(`${baseOn}/v1/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'a cat', size: '1024x1024' }),
    });
    assert.equal(r.status, 200);
    assert.equal(capturedUrl, 'https://p1.invalid/v1/images/generations');
    assert.equal(capturedBody, JSON.stringify({ prompt: 'a cat', size: '1024x1024' }));
  } finally {
    srvOn.server.close();
  }
});

test('v3.8 PR3: /api/health exposes canaryStatus and /metrics emits subswitch_canary_pass', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
      providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] }],
    },
    initialSecrets: { K1: 'k1' },
    initialCanaryState: {
      targets: {
        'p1:m1': { provider: 'p1', model: 'm1', pass: true, drifted: false, baselineHash: 'abc' },
      },
    },
  });
  const base = await listen(server);
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.canaryStatus['p1:m1'].pass, true);
    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.match(prom, /subswitch_canary_pass\{provider="p1",model="m1"\} 1/);
  } finally {
    server.close();
  }
});
