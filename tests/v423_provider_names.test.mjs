import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createSwitchProxy } from '../src/proxy.mjs';

// Runs the real functions of the dashboard page.
async function page(state) {
  const s = createSwitchProxy({ initialConfig: { lanes: [{ id: 'main', isDefault: true, models: ['gemini:m'] }] }, initialSecrets: {} });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  let html;
  try { html = await (await fetch(`http://127.0.0.1:${s.server.address().port}/`)).text(); } finally { s.server.close(); }
  const start = html.indexOf('const BUILTIN_PROVIDER_IDS');
  const js = html.slice(start, html.indexOf('function removeProvider(', start)).replace('const BUILTIN', 'var BUILTIN');
  const ctx = { ...state, document: { getElementById: () => ({}) }, renderLanesEditor() {}, syncDiscoverSelects() {} };
  vm.createContext(ctx);
  vm.runInContext(js, ctx);
  return ctx;
}

test('a renamed provider keeps its models in lanes, rules, policy and capabilities', async () => {
  const m = 'custom-6:qwen3:4b';
  const p = await page({
    draftProviders: [{ id: 'gemini' }, { id: 'custom-6', savedId: 'custom-6' }],
    draftLanes: [{ models: ['gemini-x', m, 'custom-60:other'], weakModels: [m], judgeModel: m, taskOverrides: { chat: m }, modelPricing: { [m]: { in: 1 } } }],
    draftTaskRules: [],
    lastHealth: { config: { policy: { mode: 'enforce', rules: { deniedProviders: ['custom-6', 'openai'] } }, modelCapabilities: { [m]: { contextWindow: 1 } } } },
  });
  p.setProvId(1, 'Ollama-QWEN', false);
  const n = 'ollama-qwen:qwen3:4b';
  const plain = (x) => JSON.parse(JSON.stringify(x));
  assert.deepEqual(plain(p.draftLanes[0]), { models: ['gemini-x', n, 'custom-60:other'], weakModels: [n], judgeModel: n, taskOverrides: { chat: n }, modelPricing: { [n]: { in: 1 } } });
  assert.deepEqual(plain(p.renamedSettings()), { policy: { mode: 'enforce', rules: { deniedProviders: ['ollama-qwen', 'openai'] } }, modelCapabilities: { [n]: { contextWindow: 1 } } });
});

test('a new provider is called by its label, never by a name that is taken', async () => {
  const p = await page({ draftProviders: [{ id: 'mine' }, { id: 'custom-2', followLabel: true }], draftLanes: [], draftTaskRules: [], lastHealth: { config: {} } });
  for (const [label, id] of [['Ollama Backup', 'ollama-backup'], ['Mine', 'mine-2'], ['Groq', 'groq-2']]) {
    p.setProvLabel(1, label);
    assert.equal(p.draftProviders[1].id, id);
  }
  p.setProvId(1, 'fixed', false);
  p.setProvLabel(1, 'Another label');
  assert.equal(p.draftProviders[1].id, 'fixed', 'a short name that was typed stays');
});
