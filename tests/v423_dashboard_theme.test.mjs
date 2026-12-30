import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';

async function withServer(adminPassword, fn) {
  const s = createSwitchProxy({ initialConfig: { lanes: [{ id: 'main', isDefault: true, models: ['gemini:secret-model'] }] }, initialSecrets: {}, adminPassword });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${s.server.address().port}`); } finally { s.server.close(); }
}

test('the dashboard is dark, whatever the device prefers', async () => {
  await withServer('', async (base) => {
    const html = await (await fetch(base)).text();
    assert.match(html, /<meta name="color-scheme" content="dark" \/>/);
    assert.doesNotMatch(html, /prefers-color-scheme/);
  });
});

test('with an admin password the open health check shows no lanes, models or events', async () => {
  await withServer('pw', async (base) => {
    const open = await fetch(`${base}/health?format=json`);
    assert.equal(open.status, 200);
    const body = await open.json();
    assert.equal(body.ok, true);
    assert.deepEqual(Object.keys(body), ['ok', 'system']);
    assert.deepEqual(Object.keys(body.system), ['name', 'version']);
    const full = await (await fetch(`${base}/health?format=json`, { headers: { authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}` } })).json();
    assert.equal(full.lanes[0].id, 'main');
    assert.equal((await fetch(`${base}/api/config`)).status, 401);
  });
  await withServer('', async (base) => assert.ok((await (await fetch(`${base}/health?format=json`)).json()).lanes));
});
