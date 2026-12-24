import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createAdmissionController } from '../src/admission.mjs';
import { createAuditLog, verifyAuditLogFile } from '../src/security.mjs';
import { createFaultInjectingFetch, FAULT_MODES } from '../src/faults.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { replayJsonlRecords } from '../src/replay.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-v3-pr2-'));
}

test('v3 PR2: admission.stats() returns nested snapshot and stays isolated from mutation', () => {
  const adm = createAdmissionController({ maxGlobal: 4 });
  const s = adm.stats();
  assert.deepEqual(s.inFlight, { global: 0, stream: 0, nonStream: 0 });
  assert.deepEqual(s.byChannel, {});
  assert.equal(s.queueDepth, 0);
  assert.equal(s.shedCount, 0);
  assert.equal(s.shuttingDown, false);
  s.byChannel.hacked = 99;
  assert.deepEqual(adm.stats().byChannel, {});
});

test('v3 PR2: --verify-audit exits 0 on valid chain, 1 on tamper, 2 on missing/corrupt, and supports --json', () => {
  const dir = makeTmpDir();
  const fp = path.join(dir, 'audit.jsonl');
  const log = createAuditLog({ filePath: fp, now: () => 1_700_000_000_000 });
  log.record({ actor: 'admin', action: 'config_reload', target: 'main' });
  log.record({ actor: 'admin', action: 'cooldown_clear', target: 'gemini' });

  const okOut = execFileSync(process.execPath, ['src/server.mjs', '--verify-audit', fp, '--json'], { encoding: 'utf8' });
  const okJson = JSON.parse(okOut.trim());
  assert.equal(okJson.ok, true);
  assert.equal(okJson.count, 2);
  assert.equal(okJson.exitCode, 0);

  // Tamper line 2
  const lines = fs.readFileSync(fp, 'utf8').trim().split('\n');
  const tampered = JSON.parse(lines[1]);
  tampered.target = 'evil';
  lines[1] = JSON.stringify(tampered);
  fs.writeFileSync(fp, `${lines.join('\n')}\n`, 'utf8');

  let tamperCode = 0;
  try {
    execFileSync(process.execPath, ['src/server.mjs', '--verify-audit', fp], { stdio: 'pipe' });
  } catch (err) {
    tamperCode = err.status;
  }
  assert.equal(tamperCode, 1);
  assert.equal(verifyAuditLogFile(path.join(dir, 'missing.jsonl')).exitCode, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('v3 PR2: --init writes starter preset atomically, refuses overwrite without --force, and --check prints plain-English summary', () => {
  const dir = makeTmpDir();
  const cfgPath = path.join(dir, 'config.json');
  const env = { ...process.env, CONFIG_FILE_PATH: cfgPath, ENV_FILE_PATH: path.join(dir, '.env') };

  const initOut = execFileSync(process.execPath, ['src/server.mjs', '--init', 'coding-agent-dual-cloud'], { env, encoding: 'utf8' });
  assert.ok(initOut.includes('Wrote preset "coding-agent-dual-cloud"'));
  assert.ok(initOut.includes('[check] Summary:'));
  assert.ok(fs.existsSync(cfgPath));

  // Refuse overwrite without --force
  let refused = false;
  try {
    execFileSync(process.execPath, ['src/server.mjs', '--init', 'homelab-local-only'], { env, stdio: 'pipe' });
  } catch (err) {
    refused = err.status === 1;
  }
  assert.equal(refused, true);

  // Overwrite allowed with --force
  execFileSync(process.execPath, ['src/server.mjs', '--init', 'homelab-local-only', '--force'], { env, stdio: 'pipe' });
  const written = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(written.lanes[0].id, 'local');

  const chkOut = execFileSync(process.execPath, ['src/server.mjs', '--check'], { env, encoding: 'utf8' });
  assert.ok(chkOut.includes('[check] Summary: Ready with 1 route(s)'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('v3 PR2: fault-injection harness covers all 10 modes and --simulate-fault refuses without SUBSWITCH_DEV_FAULTS=1', async () => {
  assert.equal(FAULT_MODES.length, 10);
  const f429 = createFaultInjectingFetch('pre_chunk_429');
  const r429 = await f429('http://127.0.0.1/v1/chat/completions');
  assert.equal(r429.status, 429);

  const fDns = createFaultInjectingFetch('dns_failure');
  await assert.rejects(() => fDns('http://127.0.0.1/v1'), /ENOTFOUND/);

  const fTls = createFaultInjectingFetch('tls_failure');
  await assert.rejects(() => fTls('http://127.0.0.1/v1'), /certificate/);

  let blocked = false;
  try {
    execFileSync(process.execPath, ['src/server.mjs', '--simulate-fault', 'pre_chunk_429'], { stdio: 'pipe' });
  } catch (err) {
    blocked = err.status === 1;
  }
  assert.equal(blocked, true);
});

test('v3 PR2: golden replay suite, config migration (v2.6/v2.7/v2.8), and costPreview in /api/debug/route', async () => {
  // Golden replay
  const preset = JSON.parse(fs.readFileSync('examples/coding-agent-dual-cloud.json', 'utf8'));
  const cfg = normalizeConfig(preset);
  const goldenText = fs.readFileSync('tests/golden/routing_continuity.jsonl', 'utf8');
  const replayRes = replayJsonlRecords(cfg, goldenText);
  assert.equal(replayRes.mismatched, 0);
  assert.equal(replayRes.matched, 3);

  // Backward-compatible config migration (legacy minimal v2.6 lane with no v2.8/v3.0 fields)
  const migrated = normalizeConfig({
    lanes: [{ id: 'legacy', label: 'Legacy', models: ['gemini-2.5-flash'] }],
  });
  assert.equal(migrated.toolLedgerMaxEntries, 2000);
  assert.equal(migrated.toolLedgerTtlMs, 3_600_000);
  assert.equal(migrated.toolLedgerOrphanThresholdMs, 120_000);
  assert.equal(migrated.lanes[0].strategy, 'auto');

  // costPreview in POST /api/debug/route & admissionStats in /api/health
  const pricedCfg = normalizeConfig({
    providers: [{ id: 'mock', label: 'Mock', type: 'openai', baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'K' }],
    lanes: [{
      id: 'priced',
      label: 'Priced',
      isDefault: true,
      models: ['mock:m1', 'mock:m2'],
      modelPricing: {
        'mock:m1': { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: 0.25 },
        'mock:m2': { inputPer1M: 5, outputPer1M: 10 },
      },
    }],
  });
  const { server } = createSwitchProxy({ initialConfig: pricedCfg, initialSecrets: { K: 'v' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const dr = await fetch(`http://127.0.0.1:${port}/api/debug/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/v1/chat/completions', body: { messages: [{ role: 'user', content: 'Estimate my cost please.' }] } }),
    });
    const dj = await dr.json();
    assert.equal(dj.ok, true);
    assert.equal(dj.costPreview.estimated, true);
    assert.equal(dj.costPreview.cacheAwareHint, true);
    assert.ok(dj.costPreview.maxCostUsd >= dj.costPreview.minCostUsd);

    const hr = await fetch(`http://127.0.0.1:${port}/api/health`);
    const hj = await hr.json();
    assert.deepEqual(hj.admissionStats.inFlight, { global: 0, stream: 0, nonStream: 0 });
  } finally {
    server.close();
  }
});
