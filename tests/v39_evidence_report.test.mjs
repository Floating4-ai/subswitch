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
    fs.writeFileSync(badPath, '\r\n{not valid json\r\n', 'utf8');
    const resBad = spawnSync(
      process.execPath,
      [serverPath, '--replay', badPath, '--report'],
      { env, encoding: 'utf8' }
    );
    assert.equal(resBad.status, 2, 'Expected exit 2 on malformed JSONL');
    assert.match(resBad.stderr, /Malformed JSONL at line 2\b/);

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

test('v3.9.0: evidence report handles empty, single-entry, and sparse JSONL cleanly', () => {
  const cfg = buildDefaultConfig();
  cfg.lanes[0].models = ['groq:llama-3.3-70b'];

  const emptySummary = replayJsonlRecords(cfg, '');
  const emptyReportA = generateEvidenceReport(emptySummary, { jsonlText: '', config: cfg, version: '3.9.0', inputFile: 'empty.jsonl' });
  const emptyReportB = generateEvidenceReport(emptySummary, { jsonlText: '', config: cfg, version: '3.9.0', inputFile: 'empty.jsonl' });
  assert.equal(emptyReportA, emptyReportB);
  assert.doesNotMatch(emptyReportA, /\bundefined\b|\bNaN\b/);

  const singleLine = `${JSON.stringify({ id: 'req-1', status: 'ok', provider: 'groq', model: 'llama-3.3-70b' })}\n`;
  const singleSummary = replayJsonlRecords(cfg, singleLine);
  const singleReportA = generateEvidenceReport(singleSummary, { jsonlText: singleLine, config: cfg, version: '3.9.0', inputFile: 'single.jsonl' });
  const singleReportB = generateEvidenceReport(singleSummary, { jsonlText: singleLine, config: cfg, version: '3.9.0', inputFile: 'single.jsonl' });
  assert.equal(singleReportA, singleReportB);
  assert.doesNotMatch(singleReportA, /\bundefined\b|\bNaN\b/);

  const sparseLine = `${JSON.stringify({ id: 'req-sparse' })}\n`;
  const sparseSummary = replayJsonlRecords(cfg, sparseLine);
  const sparseReport = generateEvidenceReport(sparseSummary, { jsonlText: sparseLine, config: cfg, version: '3.9.0', inputFile: 'sparse.jsonl' });
  assert.doesNotMatch(sparseReport, /\bundefined\b|\bNaN\b/);
});

test('v3.9.0: CLI evidence report is byte-identical across LF, CRLF, and trailing blank lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-v39-'));
  try {
    const { cfg, cfgPath } = makeTempConfig(dir);
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    const env = { ...process.env, CONFIG_FILE_PATH: cfgPath, ENV_FILE_PATH: path.join(dir, '.env') };
    const lines = fs.readFileSync(sampleFixturePath, 'utf8').trimEnd().split(/\r?\n/);
    const lf = lines.join('\n') + '\n';
    const crlf = lines.join('\r\n') + '\r\n';
    const variants = [lf, crlf, lf + '\n \t\n', crlf + '\r\n \t\r\n'];
    const expectedSummary = replayJsonlRecords(cfg, lf);
    let expectedReport;

    for (const jsonlText of variants) {
      fs.writeFileSync(ledgerPath, jsonlText, 'utf8');
      const result = spawnSync(process.execPath, [serverPath, '--replay', ledgerPath, '--report'], { env });

      assert.equal(result.status, 0, result.stderr.toString('utf8'));
      assert.equal(result.stderr.length, 0);
      assert.match(result.stdout.toString('utf8'), /Valid \/ Invalid Records \| 4 \/ 0/);
      expectedReport ??= result.stdout;
      assert.deepEqual(result.stdout, expectedReport);
      assert.deepEqual(replayJsonlRecords(cfg, jsonlText), expectedSummary);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v3.9.0: CLI reports the physical line of malformed JSONL and replays surrounding records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-v39-'));
  try {
    const { cfg, cfgPath } = makeTempConfig(dir);
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    const env = { ...process.env, CONFIG_FILE_PATH: cfgPath, ENV_FILE_PATH: path.join(dir, '.env') };
    const [first, second] = fs.readFileSync(sampleFixturePath, 'utf8').split(/\r?\n/);
    const jsonlText = [first, ' ', '{invalid json', second, ''].join('\r\n');

    fs.writeFileSync(ledgerPath, jsonlText, 'utf8');
    const result = spawnSync(
      process.execPath,
      [serverPath, '--replay', ledgerPath, '--report'],
      { env, encoding: 'utf8' }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Valid \/ Invalid Records \| 2 \/ 1/);
    assert.match(result.stderr, /Malformed JSONL at line 3\b/i);
    assert.doesNotMatch(result.stderr, /invalid json/);

    const summary = replayJsonlRecords(cfg, jsonlText);
    assert.equal(summary.skippedInvalid, 1);
    assert.deepEqual(summary.results.map(({ line }) => line), [1, 4]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
