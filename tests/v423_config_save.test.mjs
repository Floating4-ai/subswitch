import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';
import { normalizeConfig } from '../src/config.mjs';

const full = {
  providers: [{ id: 'groq', baseUrl: 'https://groq.invalid/v1', apiKeyEnv: 'G' }],
  policy: { mode: 'enforce', rules: { deniedProviders: ['groq'] } },
  features: { imagesPassthrough: true },
  alignDailyQuotaToUtcReset: true,
  countDailyQuotaAsStress: true,
  modelCapabilities: { 'groq:a': { contextWindow: 1000 } },
  statusMonitor: { enabled: false, endpoints: { groq: 'https://status.invalid' } },
  catalogProvenance: { source: 'manual' },
  toolLedgerMaxEntries: 500, toolLedgerTtlMs: 5000, toolLedgerOrphanThresholdMs: 6000,
  defaultCooldownMs: 61000, quotaCooldownMs: 62000, maxQuotaCooldownMs: 63000, cooldownOn503: false, cooldown503Ms: 64000, maxEvents: 90,
  taskRules: [{ id: 'r', pattern: 'x', matchField: 'messages', lane: 'main' }],
  lanes: [{ id: 'main', isDefault: true, models: ['groq:a'], onExhausted: 'return_503' }],
};

async function withServer(fn) {
  const calls = { upstream: 0, saved: null };
  const s = createSwitchProxy({
    initialConfig: full, initialSecrets: { G: 'k' }, onSaveConfig: (c) => { calls.saved = JSON.parse(JSON.stringify(c)); },
    fetchImpl: async () => { calls.upstream += 1; return new Response('{"choices":[{"message":{"content":"hi"}}]}'); },
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${s.server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const save = async (body) => { const r = await post('/api/config', body); assert.equal(r.status, 200, await r.text()); return calls.saved; };
  const get = async () => { const c = await (await fetch(`${base}/api/config`)).json(); return c.config || c; };
  try { await fn({ save, get, post, calls }); } finally { s.server.close(); }
}

test('a save from the dashboard keeps every setting that it does not change', async () => {
  const before = JSON.parse(JSON.stringify(normalizeConfig(full)));
  await withServer(async ({ save, get }) => {
    assert.deepEqual(await save(await get()), before, 'the whole config, unchanged');
    assert.deepEqual(await save({ config: await get() }), before, 'the same, wrapped');
    assert.deepEqual(await save({ lanes: before.lanes }), before, 'only the lanes');
  });
});

test('a blocked provider stays blocked after a save', async () => {
  await withServer(async ({ save, post, calls, get }) => {
    await save({ lanes: (await get()).lanes });
    await (await post('/v1/chat/completions', { model: 'main', messages: [{ role: 'user', content: 'hi' }] })).text();
    assert.equal(calls.upstream, 0);
  });
});

test('these settings can be changed, and null removes one', async () => {
  await withServer(async ({ save }) => {
    const changed = await save({ policy: { mode: 'warn' }, alignDailyQuotaToUtcReset: false });
    assert.deepEqual(changed.policy, { mode: 'warn' });
    assert.equal(changed.alignDailyQuotaToUtcReset, false);
    assert.deepEqual(changed.features, { imagesPassthrough: true });
    assert.equal((await save({ policy: null })).policy, undefined);
  });
});
