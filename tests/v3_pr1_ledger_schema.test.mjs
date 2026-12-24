import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createToolLedger, deriveLineageWithMeta } from '../src/tool_ledger.mjs';
import { createIdempotencyLedger } from '../src/idempotency.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-v3-pr1-'));
}

async function startServer(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

test('v3 PR1: deriveLineageWithMeta tags lineage_source and separates distinct tool definitions', () => {
  const h = deriveLineageWithMeta({ headers: { 'x-switch-conversation-id': 'abc-123' }, body: {} });
  assert.equal(h.source, 'header');
  assert.ok(h.lineage.startsWith('conv_'));

  const c = deriveLineageWithMeta({ headers: {}, body: { prompt_cache_key: 'pk-1' } });
  assert.equal(c.source, 'cache_key');
  assert.ok(c.lineage.startsWith('cache_'));

  const e = deriveLineageWithMeta({ headers: { 'x-switch-lineage-mode': 'ephemeral' }, body: {} });
  assert.equal(e.source, 'ephemeral');
  assert.ok(e.lineage.startsWith('eph_'));

  const baseMsgs = [{ role: 'user', content: 'Hello' }];
  const t1 = deriveLineageWithMeta({ body: { messages: baseMsgs, tools: [{ type: 'function', function: { name: 'a' } }] } });
  const t2 = deriveLineageWithMeta({ body: { messages: baseMsgs, tools: [{ type: 'function', function: { name: 'b' } }] } });
  assert.equal(t1.source, 'history_hash');
  assert.notEqual(t1.lineage, t2.lineage);
});

test('v3 PR1: tool_ledger verifies sha256 checksums, flags legacy lines, compacts atomically, and tracks multi-lineage collisions', () => {
  const dir = makeTmpDir();
  const fp = path.join(dir, 'ledger.jsonl');
  const nowMs = 1_700_000_000_000;

  // Write a legacy v2.8 line (no sha256) and a tampered line
  const legacyLine = JSON.stringify({
    lineage: 'conv_legacy',
    tool_call_id: 'call_legacy',
    name: 'read_file',
    args_hash: 'aaa',
    state: 'EMITTED',
    emitted_at: nowMs - 200_000,
    updatedAt: nowMs - 200_000,
  });
  const tamperedLine = JSON.stringify({
    lineage: 'conv_bad',
    tool_call_id: 'call_bad',
    name: 'bad',
    state: 'EMITTED',
    emitted_at: nowMs,
    updatedAt: nowMs,
    sha256: 'deadbeef',
  });
  fs.writeFileSync(fp, `${legacyLine}\n${tamperedLine}\n`, 'utf8');

  const ledger = createToolLedger({
    filePath: fp,
    orphanThresholdMs: 120_000,
    now: () => nowMs,
  });

  const warnings = ledger.getWarnings();
  assert.ok(warnings.some((w) => w.includes('legacy_unverified')));
  assert.ok(warnings.some((w) => w.includes('corrupted')));
  assert.equal(ledger.getByToolCallId('call_bad'), null);
  assert.equal(ledger.getByToolCallId('call_legacy')?.legacy_unverified, true);
  assert.equal(ledger.getStartupOrphanCount(), 1);
  assert.equal(ledger.listOrphans().length, 1);

  // Multi-lineage collision on same tool_call_id
  ledger.recordEmitted({ lineage: 'lin_a', lineage_source: 'header', tool_call_id: 'call_shared', name: 'fn', args: { a: 1 } });
  ledger.recordEmitted({ lineage: 'lin_b', lineage_source: 'header', tool_call_id: 'call_shared', name: 'fn', args: { b: 2 } });
  const multi = ledger.getByToolCallId('call_shared');
  assert.equal(multi.ambiguous, true);
  assert.equal(multi.count, 2);
  assert.equal(multi.entries[0].lineage, 'lin_b'); // newest-first via seq tie-break
  assert.equal(ledger.getByToolCallId('call_shared', { lineage: 'lin_a' })?.lineage, 'lin_a');

  // Compact atomically rewrites file with sha256 checksums
  assert.equal(ledger.compact(), true);
  const compactedLines = fs.readFileSync(fp, 'utf8').trim().split('\n');
  assert.equal(compactedLines.length, 3);
  for (const l of compactedLines) {
    assert.ok(JSON.parse(l).sha256);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('v3 PR1: synthetic idempotency tokens never return 409 conflict/duplicate', () => {
  const idem = createIdempotencyLedger();
  const tok = idem.deriveSyntheticToken({ lineage: 'conv_1', tool_call_id: 'call_1', args_hash: 'h1' });
  assert.ok(tok.startsWith('syn_'));
  const r1 = idem.begin({
    authIdentity: 'anon',
    channelId: 'c1',
    endpoint: '/v1/chat/completions',
    idempotencyKey: tok,
    payload: { a: 1 },
    requestId: 'req-1',
    clientDeclared: false,
    source: 'tool_ledger',
  });
  assert.equal(r1.action, 'proceed');
  assert.equal(r1.record.clientDeclared, false);
  assert.equal(r1.record.source, 'tool_ledger');

  const r2 = idem.begin({
    authIdentity: 'anon',
    channelId: 'c1',
    endpoint: '/v1/chat/completions',
    idempotencyKey: tok,
    payload: { a: 2 },
    requestId: 'req-2',
    clientDeclared: false,
    source: 'tool_ledger',
  });
  assert.equal(r2.action, 'proceed_synthetic');
});

test('v3 PR1: proxy enforces toolPolicy.argsSchema (MALFORMED_TOOL_ARGS), emits cooperation headers, and fails closed on unwritable ledger', async () => {
  let mode = 'valid';
  const mockUpstream = http.createServer((req, res) => {
    const args = mode === 'valid' ? JSON.stringify({ path: '/tmp/a.txt' }) : JSON.stringify({ path: 123 });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'mock-model',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_v3_1', type: 'function', function: { name: 'read_file', arguments: args } }],
        },
        finish_reason: 'tool_calls',
      }],
    }));
  });
  const upPort = await startServer(mockUpstream);

  const cfg = normalizeConfig({
    providers: [{ id: 'mock', label: 'Mock', type: 'openai', baseUrl: `http://127.0.0.1:${upPort}`, apiKeyEnv: 'MOCK_KEY' }],
    lanes: [{
      id: 'agent',
      label: 'Agent',
      isDefault: true,
      models: ['mock:mock-model'],
      strategy: 'priority',
      onExhausted: 'return_503',
      toolPolicy: [{
        name: 'read_file',
        argsSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      }],
    }],
  });

  const { server } = createSwitchProxy({ initialConfig: cfg, initialSecrets: { MOCK_KEY: 'k1' } });
  const port = await startServer(server);

  try {
    // Valid args -> 200 with cooperation headers & synthetic idempotency token
    mode = 'valid';
    const okRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-switch-conversation-id': 'conv-v3' },
      body: JSON.stringify({ model: 'agent', messages: [{ role: 'user', content: 'read file' }] }),
    });
    assert.equal(okRes.status, 200);
    assert.ok(okRes.headers.get('x-switch-lineage')?.startsWith('conv_'));
    assert.equal(okRes.headers.get('x-switch-lineage-source'), 'header');
    assert.ok(okRes.headers.get('x-switch-idempotency-token')?.startsWith('syn_'));
    assert.ok(okRes.headers.get('access-control-expose-headers')?.includes('x-switch-lineage'));

    // GET /api/tool-calls list endpoint & /api/health orphaned_tool_calls
    const listRes = await fetch(`http://127.0.0.1:${port}/api/tool-calls?state=EMITTED`);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.count, 1);

    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    const healthJson = await healthRes.json();
    assert.equal(typeof healthJson.orphaned_tool_calls, 'number');

    // Invalid args -> 502 MALFORMED_TOOL_ARGS, NOT recorded in ledger
    mode = 'bad';
    const badRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-switch-conversation-id': 'conv-bad' },
      body: JSON.stringify({ model: 'agent', messages: [{ role: 'user', content: 'read bad' }] }),
    });
    assert.equal(badRes.status, 502);
    const badJson = await badRes.json();
    assert.equal(badJson.error.type, 'MALFORMED_TOOL_ARGS');
    const badLookup = await fetch(`http://127.0.0.1:${port}/api/tool-calls/call_v3_1?lineage=${encodeURIComponent(badRes.headers.get('x-switch-lineage'))}`);
    assert.equal(badLookup.status, 404);
  } finally {
    server.close();
    mockUpstream.close();
  }

  // Unwritable ledger path (directory) -> 503 tool_ledger_write_failed
  const badLedgerDir = makeTmpDir();
  const mockUpstream2 = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-2',
      object: 'chat.completion',
      model: 'mock-model',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_wfail', type: 'function', function: { name: 'noop', arguments: '{}' } }] },
        finish_reason: 'tool_calls',
      }],
    }));
  });
  const upPort2 = await startServer(mockUpstream2);
  const cfg2 = normalizeConfig({
    providers: [{ id: 'mock', label: 'Mock', type: 'openai', baseUrl: `http://127.0.0.1:${upPort2}`, apiKeyEnv: 'MOCK_KEY' }],
    lanes: [{ id: 'agent', label: 'Agent', isDefault: true, models: ['mock:mock-model'], strategy: 'priority', onExhausted: 'return_503' }],
  });
  const { server: s2 } = createSwitchProxy({
    initialConfig: cfg2,
    initialSecrets: { MOCK_KEY: 'k1' },
    toolLedgerFilePath: badLedgerDir, // appending to a directory throws EISDIR
  });
  const port2 = await startServer(s2);
  try {
    const r = await fetch(`http://127.0.0.1:${port2}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'agent', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 503);
    const j = await r.json();
    assert.equal(j.error.type, 'tool_ledger_write_failed');
  } finally {
    s2.close();
    mockUpstream2.close();
    fs.rmSync(badLedgerDir, { recursive: true, force: true });
  }
});
