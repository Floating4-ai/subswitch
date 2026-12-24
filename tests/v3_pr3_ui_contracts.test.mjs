import test from 'node:test';
import assert from 'node:assert/strict';
import { explainRequest, V3_MARKUP, V3_SCRIPT } from '../src/ui_v3.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

test('v3 PR3: explainRequest formats full and partial records without undefinedms or $NaN', () => {
  const full = explainRequest({
    laneLabel: 'Coding Agents',
    matchedBy: 'header',
    attempts: [{ model: 'gemini-2.5-flash', ok: false, errorClass: 'RATE_LIMIT', cooldownSec: 30 }],
    model: 'groq:llama-3.3-70b-versatile',
    ms: 412.4,
    tokens: 320,
    estimatedCostUsd: 0.0004,
    degraded: true,
    degradedReason: 'reasoning_state_dropped',
  });
  assert.ok(full.includes('Coding Agents'));
  assert.ok(full.includes('header'));
  assert.ok(full.includes('RATE_LIMIT'));
  assert.ok(full.includes('cooldown 30s'));
  assert.ok(full.includes('412ms'));
  assert.ok(full.includes('320 tokens'));
  assert.ok(full.includes('~$0.0004'));
  assert.ok(full.includes('reasoning_state_dropped'));
  assert.ok(!full.includes('undefined'));
  assert.ok(!full.includes('NaN'));

  const partial = explainRequest({ model: 'ollama:qwen2.5' });
  assert.equal(partial, 'Served by ollama:qwen2.5.');
  assert.ok(!partial.includes('undefinedms'));
  assert.ok(!partial.includes('$NaN'));

  assert.equal(explainRequest(null), 'No request details available.');
});

test('v3 PR3: dashboard HTML serves v3.0 Live/Routes/Connect/System navigation, Request Inspector drawer, Ledger panel, Audit verify, and shortcuts', async () => {
  const cfg = normalizeConfig({
    providers: [{ id: 'mock', label: 'Mock', type: 'openai', baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'K' }],
    lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['mock:m1'] }],
  });
  const { server } = createSwitchProxy({ initialConfig: cfg, initialSecrets: { K: 'v' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 200);
    const html = await res.text();

    // Pinned status bar & 3 primary tabs + System
    assert.ok(html.includes('id="v3-status-bar"'));
    assert.ok(html.includes('data-v3-tab="live"'));
    assert.ok(html.includes('data-v3-tab="routes"'));
    assert.ok(html.includes('data-v3-tab="connect"'));
    assert.ok(html.includes('data-v3-tab="system"'));

    // Connect snippet tabs & browser probe
    assert.ok(html.includes('OpenAI SDK (Python)'));
    assert.ok(html.includes('OpenAI SDK (Node)'));
    assert.ok(html.includes('Test from this browser'));

    // System Ledger (no Replay button!) & Audit verify
    assert.ok(html.includes('id="v3-ledger-orphans"'));
    assert.ok(html.includes('Orphans only'));
    assert.ok(html.includes('Verify chain'));
    assert.ok(html.includes('id="v3-inspector-drawer"'));
    assert.ok(html.includes('v3-shortcuts-modal'));

    // Verify no automatic replay button in Ledger markup
    assert.ok(!V3_MARKUP.includes('Replay entry'));
    assert.ok(V3_SCRIPT.includes('v3ResolveEntry'));
  } finally {
    server.close();
  }
});
