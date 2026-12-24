import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createSwitchProxy } from '../src/proxy.mjs';
import { formatPrometheusMetrics, escapePromLabel, PROMETHEUS_CONTENT_TYPE } from '../src/metrics.mjs';
import { normalizeConfig, MAX_QUOTA_COOLDOWN_TTL_MS } from '../src/config.mjs';
import { classifyUpstreamError, ERROR_CLASSES } from '../src/errors.mjs';
import { createOtlpExporter, GENAI_ATTRS } from '../src/otlp.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function makeTempDir(prefix = 'subswitch-pr2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('PR2: formatPrometheusMetrics emits all 8 families, escapes labels, and drops forbidden high-cardinality labels', () => {
  assert.equal(escapePromLabel('a\\b"c\nd'), 'a\\\\b\\"c\\nd');
  const text = formatPrometheusMetrics({
    requests: [{
      route: 'default',
      provider: 'open"ai\\1\nx',
      model: 'gpt-4o-mini',
      status: 200,
      errorClass: 'none',
      count: 3,
      request_id: 'must-never-appear',
      trace_id: 'must-never-appear',
      lineage: 'must-never-appear',
    }],
    ttftSeconds: [0.12, 0.45],
    tpotSeconds: [0.02, 0.04],
    failovers: [{ from: 'p1/m1', to: 'p2/m2', count: 1 }],
    cooldowns: [{ target: 'p1|m1', active: true }],
    shedTotal: 2,
    ledgerOrphans: 1,
    estimatedCosts: [{ route: 'default', provider: 'openai', usd: 0.012345 }],
  });

  const requiredFamilies = [
    'subswitch_requests_total',
    'subswitch_ttft_seconds',
    'subswitch_tpot_seconds',
    'subswitch_failover_total',
    'subswitch_cooldown_active',
    'subswitch_shed_total',
    'subswitch_ledger_orphans',
    'subswitch_estimated_cost_usd_total',
  ];
  for (const fam of requiredFamilies) {
    assert.ok(text.includes(`# TYPE ${fam} `), `missing metric family ${fam}`);
  }
  assert.ok(text.includes('provider="open\\"ai\\\\1\\nx"'));
  assert.ok(!text.includes('request_id='));
  assert.ok(!text.includes('trace_id='));
  assert.ok(!text.includes('lineage='));
  assert.ok(text.includes('bounded ring buffer'));
});

test('PR2: GET /metrics respects admin auth, returns Prometheus content type, and records live requests/failovers', async () => {
  let callCount = 0;
  const fetchImpl = async (url) => {
    callCount += 1;
    if (String(url).includes('primary')) {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      id: 'chatcmpl-pr2',
      object: 'chat.completion',
      model: 'backup-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['primary:primary-model', 'backup:backup-model'] }],
      providers: [
        { id: 'primary', baseUrl: 'https://primary.invalid/v1', apiKeyEnv: 'P_KEY', models: ['primary-model'] },
        { id: 'backup', baseUrl: 'https://backup.invalid/v1', apiKeyEnv: 'B_KEY', models: ['backup-model'] },
      ],
    },
    initialSecrets: { P_KEY: 'k1', B_KEY: 'k2' },
    adminPassword: 'adm',
    fetchImpl,
  });
  const base = await listen(server);
  try {
    const unauth = await fetch(`${base}/metrics`);
    assert.equal(unauth.status, 401);

    const chatRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(chatRes.status, 200);
    assert.ok(callCount >= 2);

    const metRes = await fetch(`${base}/metrics`, {
      headers: { Authorization: 'Bearer adm' },
    });
    assert.equal(metRes.status, 200);
    assert.equal(metRes.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);
    const body = await metRes.text();
    assert.ok(body.includes('subswitch_requests_total{route="default",provider="backup",model="backup:backup-model",status="200",error_class="none"} 1'));
    assert.ok(body.includes('subswitch_failover_total{from="primary/primary:primary-model",to="backup/backup:backup-model"} 1'));
    assert.ok(body.includes('subswitch_cooldown_active{'));
    assert.ok(body.includes('subswitch_shed_total 0'));
    assert.ok(body.includes('subswitch_ledger_orphans 0'));
  } finally {
    server.close();
  }
});

test('PR2: malformed 400 body containing "per day" does NOT trigger daily quota cooldown', () => {
  const res = classifyUpstreamError({
    status: 400,
    bodyText: JSON.stringify({ error: { message: 'Invalid field: expected requests per day integer' } }),
  });
  assert.notEqual(res.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED);
  assert.notEqual(res.reason, 'daily_quota_exhausted');

  // 429 with "per day" MUST still trigger daily quota exhaustion
  const res429 = classifyUpstreamError({
    status: 429,
    bodyText: JSON.stringify({ error: { message: 'Quota exceeded: 1000 requests per day' } }),
  });
  assert.equal(res429.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED);
  assert.equal(res429.quotaWindow, 'daily');
});

test('PR2: maxQuotaCooldownMs above 24h ceiling is capped in normalizeConfig', () => {
  const cfg = normalizeConfig({
    maxQuotaCooldownMs: MAX_QUOTA_COOLDOWN_TTL_MS * 10,
    lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['m1'] }],
    providers: [{ id: 'p', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'K' }],
  });
  assert.equal(cfg.maxQuotaCooldownMs, MAX_QUOTA_COOLDOWN_TTL_MS);
});

test('PR2: OTel root span attaches clamped gen_ai.agent.name from clientName', async () => {
  let captured = null;
  const exporter = createOtlpExporter({
    endpoint: 'https://otel.invalid',
    flushIntervalMs: 0,
    fetchImpl: async (_url, init) => {
      captured = JSON.parse(init.body);
      return new Response('', { status: 200 });
    },
  });
  const dirty = 'MyAgent<script>!@# ' + 'x'.repeat(100);
  exporter.recordRequestTrace({
    requestId: 'req-1',
    channel: 'default',
    clientName: dirty,
    status: 200,
  });
  await exporter.flush();
  exporter.close();

  const attrs = captured.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  const agentAttr = attrs.find((a) => a.key === GENAI_ATTRS.AGENT_NAME);
  assert.ok(agentAttr, 'expected gen_ai.agent.name attribute on root span');
  assert.equal(GENAI_ATTRS.AGENT_NAME, 'gen_ai.agent.name');
  assert.ok(agentAttr.value.stringValue.length <= 64);
  assert.ok(/^[A-Za-z0-9._:/ -]+$/.test(agentAttr.value.stringValue));
  assert.ok(!agentAttr.value.stringValue.includes('<'));
});

test('PR2 P1-2: --init with invalid preset exits 1, prints error, and leaves config.json untouched', () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'config.json');
  const sentinel = JSON.stringify({ sentinel: true });
  fs.writeFileSync(cfgPath, sentinel, 'utf8');
  const env = { ...process.env, CONFIG_FILE_PATH: cfgPath, ENV_FILE_PATH: path.join(dir, '.env') };

  try {
    let failed = false;
    let stderr = '';
    try {
      execFileSync(process.execPath, ['src/server.mjs', '--init', 'nonexistent-preset-xyz'], { env, encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      failed = err.status === 1;
      stderr = String(err.stderr || '') + String(err.stdout || '');
    }
    assert.equal(failed, true);
    assert.ok(stderr.length > 0);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), sentinel);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
