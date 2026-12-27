import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { replayJsonlRecords, generateEvidenceReport } from '../src/replay.mjs';
import { buildDefaultConfig, safeCredentialId } from '../src/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const serverPath = path.join(repoRoot, 'src', 'server.mjs');
const sampleFixturePath = path.join(repoRoot, 'tests', 'fixtures', 'evidence_report_sample.jsonl');

function makeTempConfig(dir) {
  const cfgPath = path.join(dir, 'config.json');
  const cfg = buildDefaultConfig();
  cfg.lanes = [
    {
      ...cfg.lanes[0],
      id: 'default',
      isDefault: true,
      models: ['groq:llama-3.3-70b', 'gemini:gemini-2.5-flash', 'openrouter:mistral-large'],
    },
  ];
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return { cfg, cfgPath };
}

test('v3.9.0: generateEvidenceReport is deterministic, covers all 5 sections, and scrubs raw keys', () => {
  const jsonlText = fs.readFileSync(sampleFixturePath, 'utf8');
  const cfg = buildDefaultConfig();
  cfg.lanes[0].models = ['groq:llama-3.3-70b', 'gemini:gemini-2.5-flash', 'openrouter:mistral-large'];
  const summary = replayJsonlRecords(cfg, jsonlText);

  const reportA = generateEvidenceReport(summary, {
    jsonlText,
    config: cfg,
    version: '3.9.0',
    inputFile: 'tests/fixtures/evidence_report_sample.jsonl',
  });
  const reportB = generateEvidenceReport(summary, {
    jsonlText,
    config: cfg,
    version: '3.9.0',
    inputFile: 'tests/fixtures/evidence_report_sample.jsonl',
  });

  assert.equal(reportA, reportB, 'Evidence report must be byte-for-byte deterministic');
  assert.match(reportA, /## 1\. Run Metadata/);
  assert.match(reportA, /## 2\. Determinism & Replay Gate/);
  assert.match(reportA, /## 3\. Cost Evidence/);
  assert.match(reportA, /## 4\. Outcome Evidence/);
  assert.match(reportA, /## 5\. Integrity & Capacity/);
  assert.match(reportA, /## How to Reproduce/);
  assert.match(reportA, /## Scope & Non-Claims/);

  assert.match(reportA, /50\.0% \(1 preserved, 1 degraded, 2 evaluated\)/);
  assert.match(reportA, /340 ms \/ 920 ms/);
  assert.match(reportA, /1 total, 1 escalated, 1 accepted, 0 rejected/);
  assert.match(reportA, /2 total, 1 primary wins, 1 hedge wins, 0 both-fail, 1 policy-blocked/);
  assert.match(reportA, /Diversity Warnings Observed \| 1 \(min score: 1\)/);
  assert.match(reportA, /Durability Latch Trips \| 1/);
  assert.match(reportA, /\$0\.004020/);

  assert.ok(!reportA.includes('sk-proj-secret1234567890'), 'Raw API key must never appear in report');
  assert.ok(reportA.includes(safeCredentialId('sk-proj-secret1234567890')), 'Scrubbed credential ID must appear');
});

test('v3.9.0: CLI --replay --report supports --out, --json, and exit codes 0 / 1 / 2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-v39-'));
  try {
    const { cfgPath } = makeTempConfig(dir);
    const outMd = path.join(dir, 'nested', 'evidence-report.md');
    const env = { ...process.env, CONFIG_FILE_PATH: cfgPath, ENV_FILE_PATH: path.join(dir, '.env') };

    // Exit 0 + --out markdown
    const resOk = spawnSync(
      process.execPath,
      [serverPath, '--replay', sampleFixturePath, '--report', '--out', outMd],
      { env, encoding: 'utf8' }
    );
    assert.equal(resOk.status, 0, resOk.stderr || resOk.stdout);
    assert.ok(fs.existsSync(outMd), '--out must create the Markdown file');
    const md = fs.readFileSync(outMd, 'utf8');
    assert.match(md, /Gate Verdict \| \*\*PASS\*\*/);
    assert.ok(!md.includes('sk-proj-secret1234567890'));

    // Exit 0 + --json
    const resJson = spawnSync(
      process.execPath,
      [serverPath, '--replay', sampleFixturePath, '--report', '--json'],
      { env, encoding: 'utf8' }
    );
    assert.equal(resJson.status, 0, resJson.stderr || resJson.stdout);
    const parsed = JSON.parse(resJson.stdout);
    assert.equal(parsed.gate, 'PASS');
    assert.equal(parsed.total, 4);
    assert.equal(parsed.evidence.outcome.cpr.rate, 0.5);
    assert.equal(parsed.evidence.outcome.clo.medianMs, 340);
    assert.equal(parsed.evidence.outcome.clo.p95Ms, 920);
    assert.ok(!parsed.evidence.credentials.includes('sk-proj-secret1234567890'));

    // Exit 1 on enforce policy violation
    const policyPath = path.join(dir, 'policy.json');
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        version: '1',
        mode: 'enforce',
        rules: { deniedProviders: ['openrouter'] },
      }),
      'utf8'
    );
    const resFail = spawnSync(
      process.execPath,
      [serverPath, '--replay', sampleFixturePath, '--report', '--policy', policyPath],
      { env, encoding: 'utf8' }
    );
    assert.equal(resFail.status, 1, 'Expected exit 1 on enforce policy violation');
    assert.match(resFail.stdout, /Gate Verdict \| \*\*FAIL\*\*/);
    assert.match(resFail.stdout, /deniedProviders/);

    // Exit 2 on malformed JSONL
    const badPath = path.join(dir, 'bad.jsonl');
    fs.writeFileSync(badPath, '{not valid json\n', 'utf8');
    const resBad = spawnSync(
      process.execPath,
      [serverPath, '--replay', badPath, '--report'],
      { env, encoding: 'utf8' }
    );
    assert.equal(resBad.status, 2, 'Expected exit 2 on malformed JSONL');
    assert.match(resBad.stderr, /Malformed JSONL/);

    // Exit 2 on invalid policy
    const badPolicyPath = path.join(dir, 'bad-policy.json');
    fs.writeFileSync(badPolicyPath, '{bad json', 'utf8');
    const resBadPolicy = spawnSync(
      process.execPath,
      [serverPath, '--replay', sampleFixturePath, '--report', '--policy', badPolicyPath],
      { env, encoding: 'utf8' }
    );
    assert.equal(resBadPolicy.status, 2, 'Expected exit 2 on invalid policy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v3.9.0: evidence report handles empty and minimal ledgers without undefined or NaN', () => {
  const cfg = buildDefaultConfig();
  const cases = [
    { name: 'empty ledger', jsonlText: '', total: 0, validInvalid: '0 / 0' },
    { name: 'blank lines only', jsonlText: '\n\n', total: 0, validInvalid: '0 / 0' },
    { name: 'single entry with no fields', jsonlText: '{}\n', total: 1, validInvalid: '1 / 0' },
    {
      name: 'single entry missing optional fields',
      jsonlText: `${JSON.stringify({ model: 'groq:llama-3.3-70b' })}\n`,
      total: 1,
      validInvalid: '1 / 0',
    },
  ];

  for (const { name, jsonlText, total, validInvalid } of cases) {
    const summary = replayJsonlRecords(cfg, jsonlText);
    assert.equal(summary.total, total, `${name}: stable total`);

    const options = { jsonlText, config: cfg, version: '3.9.0', inputFile: 'edge.jsonl' };
    const report = generateEvidenceReport(summary, options);
    assert.equal(report, generateEvidenceReport(summary, options), `${name}: deterministic`);
    assert.match(report, new RegExp(`Valid / Invalid Records \\| ${validInvalid}`), name);
    assert.match(report, /Gate Verdict \| \*\*PASS\*\*/, name);
    assert.match(report, /Chain Total Cost \| \$0\.000000/, name);
    assert.ok(!/\bundefined\b/.test(report), `${name}: no undefined in report`);
    assert.ok(!/\bNaN\b/.test(report), `${name}: no NaN in report`);
    assert.ok(!/\bInfinity\b/.test(report), `${name}: no Infinity in report`);
  }
});

test('v3.9.0: CLI --replay --report on an empty ledger exits 0 with a valid report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-v39-empty-'));
  try {
    const { cfgPath } = makeTempConfig(dir);
    const emptyPath = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(emptyPath, '', 'utf8');
    const env = { ...process.env, CONFIG_FILE_PATH: cfgPath, ENV_FILE_PATH: path.join(dir, '.env') };

    const res = spawnSync(
      process.execPath,
      [serverPath, '--replay', emptyPath, '--report'],
      { env, encoding: 'utf8' }
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Valid \/ Invalid Records \| 0 \/ 0/);
    assert.match(res.stdout, /Gate Verdict \| \*\*PASS\*\*/);
    assert.ok(!/\bundefined\b|\bNaN\b/.test(res.stdout), 'no undefined or NaN on stdout');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
