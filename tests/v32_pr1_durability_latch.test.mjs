import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSwitchProxy } from '../src/proxy.mjs';
import { createIdempotencyLedger, computeRecordChecksum } from '../src/idempotency.mjs';
import { V3_TOP_BAR, V3_MARKUP, V3_SCRIPT } from '../src/ui_v3.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function makeTempDir(prefix = 'subswitch-pr1-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBaseConfig() {
  return {
    lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['mock-model'] }],
    providers: [{ id: 'mock', baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'MOCK_KEY' }],
  };
}

function makeOkFetch() {
  return async () => new Response(JSON.stringify({
    id: 'chatcmpl-pr1',
    object: 'chat.completion',
    model: 'mock-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('PR1 P1-3: persisted Idempotency-Key survives proxy restart', async () => {
  const dir = makeTempDir();
  const idempPath = path.join(dir, 'idempotency.jsonl');
  const fetchImpl = makeOkFetch();

  try {
    const p1 = createSwitchProxy({
      initialConfig: makeBaseConfig(),
      initialSecrets: { MOCK_KEY: 'test-key' },
      fetchImpl,
      idempotencyFilePath: idempPath,
    });
    const base1 = await listen(p1.server);
    try {
      const r1 = await fetch(`${base1}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'restart-key-1',
        },
        body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hello' }] }),
      });
      assert.equal(r1.status, 200);
      assert.ok(fs.existsSync(idempPath));
    } finally {
      p1.server.close();
    }

    const p2 = createSwitchProxy({
      initialConfig: makeBaseConfig(),
      initialSecrets: { MOCK_KEY: 'test-key' },
      fetchImpl,
      idempotencyFilePath: idempPath,
    });
    const base2 = await listen(p2.server);
    try {
      // Same key + different payload must return 422 after restart
      const r2 = await fetch(`${base2}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'restart-key-1',
        },
        body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'DIFFERENT' }] }),
      });
      assert.equal(r2.status, 422);
      const body2 = await r2.json();
      assert.equal(body2.error.type, 'idempotency_key_reused_with_different_payload');
    } finally {
      p2.server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR1: idempotency JSONL verifies sha256, flags legacy_unverified, and skips corrupt lines', () => {
  const dir = makeTempDir();
  const filePath = path.join(dir, 'idempotency.jsonl');
  const nowMs = Date.now();
  try {
    const legacyRec = {
      scopedKey: 'anon|default|/v1/chat/completions|legacy-1',
      idempotencyKey: 'legacy-1',
      channelId: 'default',
      endpoint: '/v1/chat/completions',
      fingerprint: 'fp1',
      requestId: 'req-1',
      transportState: 'complete',
      inferenceState: 'complete',
      clientDeclared: true,
      source: 'client',
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    const validBase = {
      scopedKey: 'anon|default|/v1/chat/completions|valid-1',
      idempotencyKey: 'valid-1',
      channelId: 'default',
      endpoint: '/v1/chat/completions',
      fingerprint: 'fp2',
      requestId: 'req-2',
      transportState: 'complete',
      inferenceState: 'complete',
      clientDeclared: true,
      source: 'client',
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    const validRec = { ...validBase, sha256: computeRecordChecksum(validBase) };
    const corruptRec = { ...validBase, scopedKey: 'anon|default|/v1/chat/completions|corrupt-1', idempotencyKey: 'corrupt-1', sha256: 'deadbeef' };

    fs.writeFileSync(
      filePath,
      [JSON.stringify(legacyRec), JSON.stringify(validRec), JSON.stringify(corruptRec), '{bad-json'].join('\n') + '\n',
      'utf8',
    );

    const warnings = [];
    const ledger = createIdempotencyLedger({
      filePath,
      now: () => nowMs,
      onWarning: (msg) => warnings.push(msg),
    });

    assert.equal(ledger.size(), 2);
    assert.ok(ledger.get(legacyRec.scopedKey));
    assert.ok(ledger.get(validRec.scopedKey));
    assert.equal(ledger.get(corruptRec.scopedKey), null);
    assert.ok(warnings.some((w) => w.includes('legacy_unverified')));
    assert.ok(warnings.some((w) => w.includes('corrupted/checksum-mismatched')));

    // After startup compaction, lines should now carry sha256
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    for (const l of lines) {
      assert.equal(typeof l.sha256, 'string');
      assert.equal(l.sha256, computeRecordChecksum(l));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR1: compaction trigger runs automatically and compaction failure trips latch hook', () => {
  const dir = makeTempDir();
  const filePath = path.join(dir, 'idempotency.jsonl');
  try {
    let latchCalls = 0;
    const ledger = createIdempotencyLedger({
      filePath,
      compactMaxBytes: 4096,
      onPersistError: () => { latchCalls += 1; },
    });

    // Trigger compaction by exceeding lineCount >= 20 && lineCount > active * 2
    const r = ledger.begin({
      authIdentity: 'anon',
      channelId: 'default',
      endpoint: '/v1/chat/completions',
      idempotencyKey: 'k1',
      payload: { a: 1 },
      requestId: 'req-1',
    });
    for (let i = 0; i < 22; i += 1) {
      ledger.update(r.scopedKey, { transportState: `step_${i}` });
    }
    const statusOk = ledger.getStatus();
    assert.equal(statusOk.status, 'intact');
    assert.ok(statusOk.lineCount < 23, `expected automatic compaction to shrink lineCount below 23, got ${statusOk.lineCount}`);
    assert.equal(latchCalls, 0);

    // Force compact failure by replacing file path with a directory
    fs.rmSync(filePath, { force: true });
    fs.mkdirSync(filePath);
    const ok = ledger.compact();
    assert.equal(ok, false);
    assert.equal(latchCalls, 1);
    assert.equal(ledger.getStatus().status, 'latched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR1: persistent write failure latches sticky 503, exposes degraded header, flips /health/ready, and keeps read-only endpoints up', async () => {
  const dir = makeTempDir();
  // Create a directory at idempotencyFilePath so appendFileSync throws EISDIR
  const badIdempPath = path.join(dir, 'idemp-as-dir');
  fs.mkdirSync(badIdempPath);

  const proxy = createSwitchProxy({
    initialConfig: makeBaseConfig(),
    initialSecrets: { MOCK_KEY: 'test-key' },
    fetchImpl: makeOkFetch(),
    idempotencyFilePath: badIdempPath,
  });
  const base = await listen(proxy.server);
  try {
    // Initially ready
    const ready0 = await fetch(`${base}/health/ready`);
    assert.equal(ready0.status, 200);

    // First Idempotency-Key request hits EISDIR -> trips latch & returns 503
    const r1 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'trip-latch-key',
      },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 503);
    assert.equal(r1.headers.get('x-switch-degraded-reason'), 'ledger_persist_failed');
    assert.ok((r1.headers.get('access-control-expose-headers') || '').includes('x-switch-degraded-reason'));

    // Subsequent tool-call-bearing turn is also refused with 503
    const rTool = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'default',
        messages: [{ role: 'user', content: 'call tool' }],
        tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object' } } }],
      }),
    });
    assert.equal(rTool.status, 503);
    assert.equal(rTool.headers.get('x-switch-degraded-reason'), 'ledger_persist_failed');

    // /health/ready flips to 503
    const ready1 = await fetch(`${base}/health/ready`);
    assert.equal(ready1.status, 503);
    const readyBody = await ready1.json();
    assert.equal(readyBody.status, 'durability_latched');
    assert.equal(readyBody.reason, 'ledger_persist_failed');

    // Read-only diagnostics remain available
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.durability.latched, true);

    const statusRes = await fetch(`${base}/api/ledger/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.durability.latched, true);
    assert.equal(statusBody.durability.idempotencyLedger.status, 'latched');

    const live = await fetch(`${base}/health/liveness`);
    assert.equal(live.status, 200);

    // Fix the disk path; latch MUST stay sticky until restart
    fs.rmSync(badIdempPath, { recursive: true, force: true });
    const readyStillLatched = await fetch(`${base}/health/ready`);
    assert.equal(readyStillLatched.status, 503);
    assert.equal(proxy.durabilityLatch.latched, true);
  } finally {
    proxy.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR1: memory-only deployment never trips durability latch', () => {
  const ledger = createIdempotencyLedger({ filePath: '' });
  const status = ledger.getStatus();
  assert.equal(status.persistent, false);
  assert.equal(status.status, 'memory');
  assert.equal(status.latched, false);
});

test('PR1 UI contract: undismissable durability banner, two-column Ledger, and latched readiness text', () => {
  assert.ok(V3_TOP_BAR.includes('id="v3-durability-banner"'));
  assert.ok(V3_SCRIPT.includes('Durability compromised · ledger writes failing ('));
  assert.ok(V3_SCRIPT.includes('requests that depend on the tool/idempotency ledger are being refused · restart after fixing disk'));
  assert.ok(V3_MARKUP.includes('v3-ledger-grid'));
  assert.ok(V3_MARKUP.includes('Tool-Call Ledger'));
  assert.ok(V3_MARKUP.includes('Idempotency Ledger'));
  assert.ok(V3_MARKUP.includes('v3CompactLedger(\'idempotency\')'));
  assert.ok(V3_SCRIPT.includes('Ready · durability latched (tool calls will be refused)'));
  assert.ok(V3_SCRIPT.includes('\'Not ready\''));
});
