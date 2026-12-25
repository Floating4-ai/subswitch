import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  deriveCredentialId,
  safeCredentialId,
  sanitizeAffinityKey,
} from '../src/config.mjs';
import {
  createSwitchProxy,
  credentialCooldownKey,
  redactSecrets,
} from '../src/proxy.mjs';

const RAW_KEY_SAMPLES = [
  'sk-proj-abc1234567890def',
  'sk-ant-api03-xyz987654321',
  'AIzaSyDummyKeyValue12345',
  'gsk_live_sampletoken9876',
  'cf-secret-token-value',
];

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('PR1: deriveCredentialId hashes unsafe explicit ids and rejects known key prefixes (case-insensitive)', () => {
  for (const raw of RAW_KEY_SAMPLES) {
    const out = deriveCredentialId('', raw);
    assert.match(out, /^k_[0-9a-f]{8}$/, `expected hashed id for ${raw}, got ${out}`);
    assert.ok(!out.includes('sk-') && !out.toLowerCase().includes('aiza') && !out.includes('gsk_'));
    const lowerOut = deriveCredentialId('', raw.toLowerCase());
    assert.match(lowerOut, /^k_[0-9a-f]{8}$/, `expected hashed id for lowercased ${raw}`);
    assert.equal(deriveCredentialId('', raw), out);
  }

  assert.equal(deriveCredentialId('', 'prod-key-1'), 'prod-key-1');
  assert.equal(deriveCredentialId('', 'gemini-primary'), 'gemini-primary');
  assert.equal(deriveCredentialId('', 'openai.team-a'), 'openai.team-a');
});

test('PR1: credentialCooldownKey(target, credId) never embeds raw key material in trailing cid segment', () => {
  const target = { baseUrl: 'https://mock-oai.invalid/v1', model: 'gpt-4o-mini' };
  for (const raw of RAW_KEY_SAMPLES) {
    const key = credentialCooldownKey(target, raw);
    const cid = key.split('|').pop();
    assert.match(cid, /^k_[0-9a-f]{8}$/);
    assert.ok(!key.includes(raw));
  }
});

test('PR1: decision.selected.credentialId is hashed end-to-end when an unsafe explicit id is configured', async () => {
  const unsafeId = 'sk-proj-unsafe-explicit-999';
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        {
          id: 'groq',
          label: 'Groq',
          type: 'openai',
          baseUrl: 'https://mock-groq.invalid/v1',
          apiKeys: [{ id: unsafeId, key: 'gsk_real_secret_token' }],
        },
      ],
      lanes: [
        { id: 'default', label: 'Default', isDefault: true, models: ['groq:llama-3.3'] },
      ],
    },
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'chatcmpl_1',
      object: 'chat.completion',
      model: 'llama-3.3',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });

  const base = await listen(proxy.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-switch-session-id': `sess/bad$chars ${'x'.repeat(80)}`,
      },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const health = proxy.buildHealthPayload();
    const ev = health.recentEvents.find((e) => e.decision);
    assert.ok(ev, 'expected event with decision map');
    assert.match(ev.decision.selected.credentialId, /^k_[0-9a-f]{8}$/);
    assert.ok(!JSON.stringify(ev.decision).includes(unsafeId));
    assert.ok(ev.decision.inputs.affinity.key.length <= 64);
    assert.match(ev.decision.inputs.affinity.key, /^[a-zA-Z0-9._ -]*$/);
  } finally {
    proxy.server.close();
  }
});

test('PR1: redactSecrets hashes legacy unsafe credentialId values in memory before logging', () => {
  const legacyEvent = {
    event: 'request',
    credentialId: 'sk-proj-legacy-raw-key-999',
    attempts: [
      { provider: 'openai', model: 'gpt-4o', credentialId: 'AIzaSyLegacyRawKey123' },
      { provider: 'groq', model: 'llama-3.3-70b', credentialId: 'prod-key-1' },
    ],
    decision: {
      selected: {
        provider: 'openai',
        model: 'gpt-4o',
        credentialId: 'sk-ant-legacy-leak-000',
      },
      inputs: {
        cooldowns: [
          { key: 'https://mock-oai.invalid/v1|gpt-4o|sk-proj-legacy-raw-key-999', remainingSeconds: 42 },
        ],
      },
    },
  };

  const scrubbed = redactSecrets(legacyEvent);
  const serialized = JSON.stringify(scrubbed);

  assert.ok(!serialized.includes('sk-proj-legacy-raw-key-999'));
  assert.ok(!serialized.includes('AIzaSyLegacyRawKey123'));
  assert.ok(!serialized.includes('sk-ant-legacy-leak-000'));
  assert.match(scrubbed.credentialId, /^k_[0-9a-f]{8}$/);
  assert.match(scrubbed.attempts[0].credentialId, /^k_[0-9a-f]{8}$/);
  assert.equal(scrubbed.attempts[1].credentialId, 'prod-key-1');
  assert.match(scrubbed.decision.selected.credentialId, /^k_[0-9a-f]{8}$/);
  assert.match(scrubbed.decision.inputs.cooldowns[0].key.split('|').pop(), /^k_[0-9a-f]{8}$/);
});

test('PR1: decision.inputs.affinity.key clamps to 64 chars and strips disallowed characters', () => {
  const noisy = `sess/id:with$bad*chars! ${'a'.repeat(100)}`;
  const cleaned = sanitizeAffinityKey(noisy);
  assert.ok(cleaned.length <= 64, `expected length <= 64, got ${cleaned.length}`);
  assert.match(cleaned, /^[a-zA-Z0-9._ -]*$/);
});

test('PR1: node src/server.mjs --replay --json recognizes /v1/responses and exits 1 when tampered', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-replay-'));
  const fixturePath = path.join(tmpDir, 'events.jsonl');
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['openai:gpt-4o-mini'] }],
    providers: [{ id: 'openai', type: 'openai', baseUrl: 'https://mock-oai.invalid/v1', apiKeyEnv: 'OPENAI_API_KEY' }],
  }), 'utf8');
  const replayEnv = { ...process.env, CONFIG_FILE_PATH: cfgPath };

  const validRecord = {
    path: '/v1/responses',
    lane: 'default',
    decision: {
      selected: { provider: 'openai', model: 'gpt-4o-mini', credentialId: safeCredentialId('prod-key-1') },
      strategy: 'priority',
      inputs: {
        router: { matchedBy: 'default', matchedRule: null, taskHint: null },
        candidates: [{ provider: 'openai', model: 'gpt-4o-mini', status: 'eligible', skipReason: null }],
        capability: { policy: 'default', reasonsPerTarget: {} },
        contextFloor: { floor: 0, requestEstimate: 120, skippedTargets: [] },
        affinity: { state: 'none', key: '' },
        cooldowns: [],
        strategy: { name: 'priority', coldStart: false, effectiveStrategy: 'priority', samples: [] },
      },
    },
  };

  try {
    fs.writeFileSync(fixturePath, `${JSON.stringify(validRecord)}\n`, 'utf8');
    const okOut = execFileSync(process.execPath, ['src/server.mjs', '--replay', fixturePath, '--json'], {
      encoding: 'utf8',
      env: replayEnv,
    });
    const okLine = JSON.parse(okOut.trim().split('\n')[0]);
    assert.equal(okLine.decisionMatch, true);

    const tampered = structuredClone(validRecord);
    tampered.decision.selected.model = 'tampered-model-name';
    fs.writeFileSync(fixturePath, `${JSON.stringify(tampered)}\n`, 'utf8');

    let exitCode = 0;
    try {
      execFileSync(process.execPath, ['src/server.mjs', '--replay', fixturePath, '--json'], {
        encoding: 'utf8',
        stdio: 'pipe',
        env: replayEnv,
      });
    } catch (err) {
      exitCode = err.status;
    }
    assert.equal(exitCode, 1, 'expected --replay --json to exit 1 on tampered selected.model');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
