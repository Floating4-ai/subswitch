import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { replayJsonlRecords } from '../src/replay.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function postJson(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('replayJsonlRecords evaluates routing, contextFloor, contextSkipped, and invalid lines', () => {
  const cfg = {
    modelCapabilities: {
      'groq:small': { contextWindow: 100 },
      'groq:large': { contextWindow: 16384 },
    },
    lanes: [
      { id: 'main', label: 'Main', isDefault: true, models: ['groq:small', 'groq:large'] },
      { id: 'coding', label: 'Coding', aliases: ['coder'], models: ['groq:large'] },
    ],
  };
  const jsonl = [
    JSON.stringify({ path: '/v1/lanes/coding/chat/completions', expectedChannel: 'coding', body: { messages: [{ role: 'user', content: 'hi' }] } }),
    JSON.stringify({ expectedChannel: 'main', body: { max_tokens: 200, messages: [{ role: 'user', content: 'long' }] } }),
    'not-valid-json',
    JSON.stringify({ headers: { 'x-switch-lane': 'coder' }, expectedChannel: 'main', body: { messages: [{ role: 'user', content: 'mismatch' }] } }),
  ].join('\n');

  const res = replayJsonlRecords(cfg, jsonl);
  assert.equal(res.total, 3);
  assert.equal(res.matched, 2);
  assert.equal(res.mismatched, 1);
  assert.equal(res.skippedInvalid, 1);

  assert.equal(res.results[0].channel, 'coding');
  assert.equal(res.results[0].contextFloor, 16384);
  assert.equal(res.results[1].contextFloor, 100);
  assert.equal(res.results[1].firstReadyCandidate, 'groq:large');
  assert.equal(res.results[2].channelMatch, false);
});

test('POST /api/debug/route returns contextFloor, totalEstimatedTokens, idempotencyHint, and pool fields', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock.groq/v1', apiKeys: [{ id: 'a', key: 'k1' }, { id: 'b', key: 'k2' }] }],
      modelCapabilities: {
        'groq:small': { contextWindow: 100 },
        'groq:large': { contextWindow: 8192 },
      },
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['groq:small', 'groq:large'] }],
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await postJson(`http://127.0.0.1:${server.address().port}/api/debug/route`, {
      headers: { 'Idempotency-Key': 'test-key' },
      body: { max_tokens: 200, messages: [{ role: 'user', content: 'hello' }] },
    });
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.contextFloor, 100);
    assert.equal(data.idempotencyHint, true);
    assert.ok(data.totalEstimatedTokens >= 200);
    assert.equal(data.candidateChain[0].poolSize, 2);
    assert.equal(data.candidateChain[0].readyCredentials, 2);
    assert.equal(data.candidateChain[0].contextSkipped, true);
    assert.equal(data.candidateChain[1].contextSkipped, false);
  } finally {
    server.close();
  }
});

test('server.mjs --replay CLI exits 0 on match and 1 on mismatch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-replay-'));
  const cfgPath = path.join(dir, 'config.json');
  const okPath = path.join(dir, 'ok.jsonl');
  const badPath = path.join(dir, 'bad.jsonl');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['gemini-2.5-flash'] }],
    }));
    fs.writeFileSync(okPath, `${JSON.stringify({ expectedChannel: 'main', body: { messages: [] } })}\n`);
    fs.writeFileSync(badPath, `${JSON.stringify({ expectedChannel: 'other', body: { messages: [] } })}\n`);

    const env = { ...process.env, CONFIG_FILE_PATH: cfgPath };
    const rOk = spawnSync(process.execPath, ['src/server.mjs', '--replay', okPath], { env, encoding: 'utf8' });
    assert.equal(rOk.status, 0);
    assert.match(rOk.stdout, /1 matched, 0 mismatched/);

    const rBad = spawnSync(process.execPath, ['src/server.mjs', '--replay', badPath], { env, encoding: 'utf8' });
    assert.equal(rBad.status, 1);
    assert.match(rBad.stdout, /0 matched, 1 mismatched/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
