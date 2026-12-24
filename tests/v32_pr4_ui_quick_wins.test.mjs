import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { explainRequest, toCsv, V3_SCRIPT } from '../src/ui_v3.mjs';

test('PR4: toCsv follows RFC 4180 escaping for commas, quotes, and newlines', () => {
  const csv = toCsv([
    { id: '1', msg: 'hello, "world"', note: 'line1\nline2', empty: null },
    { id: '2', msg: 'plain', note: 'ok', empty: '' },
  ]);
  assert.ok(csv.startsWith('id,msg,note,empty\n'));
  assert.ok(csv.includes('1,"hello, ""world""","line1\nline2",'));
  assert.ok(csv.endsWith('2,plain,ok,\n'));
  assert.equal(toCsv([]), '');
  assert.equal(toCsv([], ['a', 'b']), 'a,b\n');
});

test('PR4: explainRequest includes client and cachedTokens with estimated saving', () => {
  const text = explainRequest({
    lane: 'default',
    model: 'claude-sonnet',
    ms: 320,
    tokens: 1500,
    client: 'n8n-prod',
    cachedTokens: 1200,
    cacheSavingsUsd: 0.0036,
    continuity: 'preserved',
  });
  assert.ok(text.includes('Client: n8n-prod.'));
  assert.ok(text.includes('Cached: 1200 tokens (est. $0.0036 saved).'));

  const noSave = explainRequest({ model: 'm1', cachedTokens: 500 });
  assert.ok(noSave.includes('Cached: 500 tokens.'));
  assert.ok(!noSave.includes('NaN'));
});

test('PR4 UI contract: Requests rescued copy, saved views, CSV export, affinity, client, quotaWindow, and costPreview', () => {
  const proxySrc = fs.readFileSync(new URL('../src/proxy.mjs', import.meta.url), 'utf8');
  // Quick Win 1: Requests rescued copy
  assert.ok(proxySrc.includes('<div class="stat-label">Requests rescued</div>'));
  assert.ok(proxySrc.includes("'Requests rescued & Errors'"));
  // Quick Win 2: Saved views (URLSearchParams + localStorage)
  assert.ok(V3_SCRIPT.includes('subswitch_saved_view_v1'));
  assert.ok(V3_SCRIPT.includes('URLSearchParams'));
  assert.ok(V3_SCRIPT.includes('v3SaveView'));
  // Quick Win 3: CSV export
  assert.ok(proxySrc.includes('onclick="exportInspectedCsv()"'));
  assert.ok(proxySrc.includes('subswitch-events.csv'));
  assert.ok(V3_SCRIPT.includes('window.v3ToCsv = toCsv'));
  // Second-tier UI wiring
  assert.ok(proxySrc.includes('client: '));
  assert.ok(proxySrc.includes('affinity: '));
  assert.ok(proxySrc.includes('daily quota reset'));
  assert.ok(proxySrc.includes('per-minute'));
  assert.ok(V3_SCRIPT.includes('v3-aff-badge'));
  assert.ok(V3_SCRIPT.includes('costPreview'));
  assert.ok(V3_SCRIPT.includes('for this request'));
});
