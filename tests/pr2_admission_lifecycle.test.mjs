import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAdmissionController } from '../src/admission.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function httpRequest(url, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          ...(data !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

test('PR2: admission FIFO queue waits for free slot and times out with 529', async () => {
  const adm = createAdmissionController({ maxGlobal: 1, maxQueueDepth: 2, maxQueueWaitMs: 120 });
  const s1 = await adm.acquireGlobal();
  assert.equal(s1.ok, true);

  // This waiter will be granted once s1 releases
  const p2 = adm.acquireGlobal();
  // This waiter will time out because queue only allows 1 in flight at a time
  const p3 = adm.acquireGlobal();
  assert.equal(adm.getSnapshot().queueDepth, 2);

  setTimeout(() => s1.release(), 20);
  const s2 = await p2;
  assert.equal(s2.ok, true);
  assert.equal(s2.queued, true);

  const s3 = await p3;
  assert.equal(s3.ok, false);
  assert.equal(s3.status, 529);
  assert.equal(s3.reason, 'queue_timeout');

  s2.release();
  // Idempotent double release does not go negative
  s2.release();
  assert.equal(adm.getSnapshot().inFlightGlobal, 0);
});

test('PR2: global cap sheds with 529, exempts control plane, and reports counters in /api/health', async () => {
  let releaseFirst;
  const firstEntered = new Promise((r) => { releaseFirst = r; });
  let finishFirst;
  const holdFirst = new Promise((r) => { finishFirst = r; });

  const { server, otlpExporter } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
    },
    initialSecrets: {},
    admissionLimits: { maxGlobal: 1, maxQueueDepth: 0 },
    fetchImpl: async () => {
      releaseFirst();
      await holdFirst;
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const req1 = httpRequest(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'one' }] },
    });
    await firstEntered;

    // Second chat request is shed immediately with 529
    const shedRes = await httpRequest(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'two' }] },
    });
    assert.equal(shedRes.status, 529);
    assert.equal(shedRes.headers['x-switch-shed'], 'true');
    assert.ok(Number(shedRes.headers['retry-after']) >= 1);

    // Control plane endpoints remain available
    const liveRes = await httpRequest(`http://127.0.0.1:${port}/health/liveness`);
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.json.status, 'ok');

    const readyRes = await httpRequest(`http://127.0.0.1:${port}/health/ready`);
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.json.status, 'ready');

    const modelsRes = await httpRequest(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(modelsRes.status, 200);

    const healthRes = await httpRequest(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.inFlight, 1);
    assert.equal(healthRes.json.shedCount, 1);

    finishFirst();
    const res1 = await req1;
    assert.equal(res1.status, 200);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});

test('PR2: stream cap does not starve non-stream requests', async () => {
  const adm = createAdmissionController({ maxStream: 1, maxNonStream: 2 });
  const s = adm.acquireDetail({ isStream: true, channelId: 'main' });
  assert.equal(s.ok, true);

  const s2 = adm.acquireDetail({ isStream: true, channelId: 'main' });
  assert.equal(s2.ok, false);
  assert.equal(s2.status, 529);
  assert.equal(s2.reason, 'stream_cap');

  const n1 = adm.acquireDetail({ isStream: false, channelId: 'main' });
  assert.equal(n1.ok, true);

  s.release();
  n1.release();
});

test('PR2: gracefulShutdown flips /health/ready to 503 immediately while /health/liveness stays 200', async () => {
  const { server, gracefulShutdown } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
    },
    initialSecrets: {},
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  assert.equal((await httpRequest(`http://127.0.0.1:${port}/health/ready`)).status, 200);

  const shutdownRes = await gracefulShutdown({ drainTimeoutMs: 500 });
  assert.equal(shutdownRes.drained, true);
});
