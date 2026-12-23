import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  scanCallerRequest,
  stripForbiddenCallerKeys,
  isUrlValuedModel,
  isPrivateOrSpecialIp,
  createPinnedAgent,
  createAuditLog,
  buildTrustBoundaryReport,
} from '../src/security.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function postJson(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(text) });
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('PR1: scanCallerRequest detects forbidden keys across body, bracket keys, query, path, headers, and URL model', () => {
  assert.equal(isUrlValuedModel('http://evil.example/v1'), true);
  assert.equal(isUrlValuedModel('https://evil.example/v1'), true);
  assert.equal(isUrlValuedModel('//evil.example/v1'), true);
  assert.equal(isUrlValuedModel('gemini-2.5-flash'), false);

  const scan = scanCallerRequest({
    body: {
      model: 'http://attacker.tld/v1',
      metadata: { 'nested[api_base]': 'http://169.254.169.254' },
      messages: [{ role: 'user', content: 'hi', api_key: 'override' }],
    },
    query: new URLSearchParams('base_url=http://evil'),
    pathSegments: ['v1', 'chat', 'completions'],
    headers: { 'x-api-base': 'http://evil', authorization: 'Bearer ok' },
  });
  assert.equal(scan.ok, false);
  const surfaces = new Set(scan.violations.map((v) => v.surface));
  assert.equal(surfaces.has('body'), true);
  assert.equal(surfaces.has('query'), true);
  assert.equal(surfaces.has('header'), true);

  const stripped = stripForbiddenCallerKeys({ ok: 1, metadata: { 'a[api_base]': 'x', keep: 'yes' } });
  assert.deepEqual(stripped, { ok: 1, metadata: { keep: 'yes' } });
});

test('PR1: isPrivateOrSpecialIp classifies IPv4 and IPv6 special ranges accurately', () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.10', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateOrSpecialIp(ip), true, `Expected ${ip} to be private/special`);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateOrSpecialIp(ip), false, `Expected ${ip} to be public`);
  }
});

test('PR1: createPinnedAgent blocks private IP when allowPrivate=false and allows when allowPrivate=true', async () => {
  let lookups = 0;
  const fakeLookup = (_host, _opts, cb) => {
    lookups += 1;
    cb(null, '127.0.0.1', 4);
  };

  const strictAgent = createPinnedAgent({ protocol: 'http:', allowPrivate: false, lookupImpl: fakeLookup });
  await new Promise((resolve) => {
    strictAgent.options.lookup('rebind.example', {}, (err) => {
      assert.ok(err);
      assert.equal(err.code, 'SSRF_BLOCKED_PRIVATE_IP');
      resolve();
    });
  });

  const homelabAgent = createPinnedAgent({ protocol: 'http:', allowPrivate: true, lookupImpl: fakeLookup });
  await new Promise((resolve) => {
    homelabAgent.options.lookup('ollama.local', {}, (err, addr, fam) => {
      assert.equal(err, null);
      assert.equal(addr, '127.0.0.1');
      assert.equal(fam, 4);
      resolve();
    });
  });
  assert.equal(lookups, 2);
});

test('PR1: createAuditLog builds tamper-evident hash chain and persists across reloads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-audit-'));
  const filePath = path.join(dir, 'audit.jsonl');
  try {
    const log1 = createAuditLog({ filePath, now: () => 1700000000000 });
    log1.record({ actor: 'admin', action: 'config_reload', target: 'config.json' });
    log1.record({ actor: 'admin', action: 'cooldown_clear', target: 'all' });
    assert.equal(log1.verifyChain().ok, true);

    // Reload from disk and append another entry
    const log2 = createAuditLog({ filePath, now: () => 1700000001000 });
    log2.record({ actor: 'admin', action: 'secrets_update', target: '.env' });
    const entries = log2.getEntries();
    assert.equal(entries.length, 3);
    assert.equal(log2.verifyChain().ok, true);

    // Tamper check
    const tampered = entries.map((e, i) => (i === 1 ? { ...e, target: 'tampered' } : e));
    const check = log2.verifyChain(tampered);
    assert.equal(check.ok, false);
    assert.equal(check.brokenAt, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR1: proxy rejects URL-valued model and forbidden caller params, and audits cooldown clear', async () => {
  let upstreamCalls = 0;
  const { server, otlpExporter, auditLog } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
    },
    initialSecrets: {},
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const urlRes = await postJson(`http://127.0.0.1:${port}/v1/chat/completions`, {
      model: 'http://169.254.169.254/latest/meta-data',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(urlRes.status, 400);
    assert.equal(urlRes.json.error.type, 'invalid_request_error');

    const badParamRes = await postJson(`http://127.0.0.1:${port}/v1/chat/completions`, {
      messages: [{ role: 'user', content: 'hi' }],
      metadata: { 'x[api_base]': 'http://evil.example' },
    });
    assert.equal(badParamRes.status, 400);
    assert.equal(badParamRes.json.error.type, 'forbidden_parameter');
    assert.equal(upstreamCalls, 0);

    const cdRes = await postJson(`http://127.0.0.1:${port}/api/reset-cooldowns`, {});
    assert.equal(cdRes.status, 200);
    const entries = auditLog.getEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].action, 'cooldown_clear');
    assert.equal(auditLog.verifyChain().ok, true);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});

test('PR1: --check outputs trust-boundary report including private homelab targets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-check-'));
  const cfgPath = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        providers: [
          { id: 'ollama', label: 'Ollama', type: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyEnv: 'OLLAMA_KEY' },
          { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://api.groq.com/openai/v1', apiKeyEnv: 'GROQ_KEY' },
        ],
        lanes: [{ id: 'main', label: 'Main', isDefault: true, aliases: ['chat'], models: ['ollama:qwen', 'groq:llama'] }],
      })
    );
    const out = execFileSync(process.execPath, ['src/server.mjs', '--check'], {
      cwd: path.resolve('.'),
      env: { ...process.env, CONFIG_FILE_PATH: cfgPath, GROQ_KEY: 'present' },
      encoding: 'utf8',
    });
    assert.match(out, /Trust boundary:/);
    assert.match(out, /cred-target: groq/);
    assert.match(out, /private-target: ollama/);
    assert.match(out, /route: main aliases=\[chat\]/);

    const report = buildTrustBoundaryReport(JSON.parse(fs.readFileSync(cfgPath, 'utf8')), { env: { GROQ_KEY: 'present' } });
    assert.equal(report.privateNetworkTargets.length, 1);
    assert.equal(report.credentialBearingTargets.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
