import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';

async function withServer(fn) {
  let saves = 0;
  const s = createSwitchProxy({ initialConfig: { lanes: [{ id: 'dj', isDefault: true, models: ['gemini:a', 'gemini:b'] }] }, initialSecrets: {}, onSaveConfig: () => { saves += 1; } });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${s.server.address().port}`;
  const get = async () => (await (await fetch(`${base}/api/config`)).json()).config;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try { await fn({ base, get, post, saves: () => saves }); } finally { s.server.close(); }
}
const withWeak = (c) => ({ ...c, lanes: c.lanes.map((l) => ({ ...l, weakModels: ['gemini:b'] })) });

test('an older window cannot overwrite newer settings', async () => {
  await withServer(async ({ get, post, saves }) => {
    const [phone, computer] = [await get(), await get()];
    assert.equal((await post('/api/config', { ...withWeak(computer) })).status, 200);
    for (const body of [{ ...phone, defaultCooldownMs: 90_000 }, { config: { ...phone, defaultCooldownMs: 90_000 } }]) {
      const late = await post('/api/config', body);
      assert.equal(late.status, 409);
      const out = await late.json();
      assert.equal(out.code, 'config_changed');
      assert.match(out.error, /another window/);
    }
    assert.equal(saves(), 1);
    assert.deepEqual((await get()).lanes[0].weakModels, ['gemini:b']);
    assert.equal((await post('/api/config', { ...(await get()), defaultCooldownMs: 90_000 })).status, 200, 'after a reload it works');
  });
});

test('a script that sends no mark can still save, and the mark is never stored', async () => {
  await withServer(async ({ base, get, post }) => {
    const { baseRevision, ...plain } = await get();
    assert.match(baseRevision, /^[0-9a-f]{16}$/);
    assert.equal((await post('/api/config', { lanes: plain.lanes })).status, 200);
    assert.equal((await get()).baseRevision, baseRevision, 'saving the same settings changes nothing');
    assert.equal((await (await fetch(`${base}/health?format=json`)).json()).config.baseRevision, baseRevision);
    const check = await (await post('/api/config/validate', { config: { ...plain, baseRevision } })).json();
    assert.doesNotMatch(JSON.stringify(check.diff || ''), /baseRevision/);
  });
});
