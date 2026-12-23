import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../src/validate.mjs';
import { parseRetryAfterMs, applyCooldownJitter, MAX_COOLDOWN_TTL_MS } from '../src/proxy.mjs';

test('validateConfig detects direct and multi-hop channel routing cycles', () => {
  const directCycle = {
    lanes: [
      { id: 'alpha', models: ['gemini-2.5-flash'], fallbackChannel: 'alpha' },
    ],
  };
  const res1 = validateConfig(directCycle);
  assert.equal(res1.ok, false);
  assert.match(res1.errors.join('\n'), /cycle detected/i);

  const multiHop = {
    lanes: [
      { id: 'a', models: ['gemini-2.5-flash'], fallbackChannel: 'b' },
      { id: 'b', models: ['gemini-2.5-flash'], redirectTo: 'c' },
      { id: 'c', models: ['gemini-2.5-flash'], fallbackChannel: 'a' },
    ],
  };
  const res2 = validateConfig(multiHop);
  assert.equal(res2.ok, false);
  assert.match(res2.errors.join('\n'), /a -> b -> c -> a/);
});

test('validateConfig allows valid non-cyclic fallback chains', () => {
  const cfg = {
    lanes: [
      { id: 'primary', models: ['gemini-2.5-flash', 'groq:llama-3.3-70b'], fallbackChannel: 'backup' },
      { id: 'backup', models: ['gemini-2.5-flash', 'groq:llama-3.3-70b'] },
    ],
  };
  const res = validateConfig(cfg);
  assert.equal(res.ok, true);
  assert.equal(res.errors.length, 0);
});

test('validateConfig validates ingressIdleTimeoutMs and warns when budget exceeds it', () => {
  const invalid = validateConfig({
    ingressIdleTimeoutMs: 500,
    lanes: [{ id: 'a', models: ['m1', 'm2'] }],
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.join('\n'), /ingressIdleTimeoutMs/);

  const warnCfg = validateConfig({
    ingressIdleTimeoutMs: 60_000,
    lanes: [
      { id: 'slow', models: ['m1', 'm2', 'm3'], firstByteTimeoutMs: 25_000, maxAttempts: 3 },
      { id: 'fast', models: ['m1', 'm2'], firstByteTimeoutMs: 10_000, maxAttempts: 2 },
    ],
  });
  assert.equal(warnCfg.ok, true);
  assert.equal(warnCfg.warnings.some((w) => w.includes('slow') && w.includes('ingressIdleTimeoutMs')), true);
  assert.equal(warnCfg.warnings.some((w) => w.includes('fast') && w.includes('ingressIdleTimeoutMs')), false);
});

test('applyCooldownJitter stays within ±25% bounds and clamps to MAX_COOLDOWN_TTL_MS', () => {
  assert.equal(applyCooldownJitter(60_000, { rand: () => 0 }), 45_000);
  assert.equal(applyCooldownJitter(60_000, { rand: () => 0.5 }), 60_000);
  assert.equal(applyCooldownJitter(60_000, { rand: () => 1 }), 75_000);
  assert.equal(applyCooldownJitter(MAX_COOLDOWN_TTL_MS, { rand: () => 1 }), MAX_COOLDOWN_TTL_MS);
  assert.equal(applyCooldownJitter(500, { rand: () => 0 }), 1000);
});

test('parseRetryAfterMs treats Retry-After delta-seconds and HTTP-date as a floor with positive jitter', () => {
  // Delta-seconds with rand=0 => exact floor
  assert.equal(parseRetryAfterMs('30', 60_000, '', { rand: () => 0 }), 30_000);
  // Delta-seconds with rand=1 => +15% positive jitter (never earlier than 30s)
  assert.equal(parseRetryAfterMs('30', 60_000, '', { rand: () => 1 }), 34_500);

  // HTTP-date in future
  const nowMs = Date.parse('2026-12-23T12:00:00.000Z');
  const futureDate = 'Wed, 23 Dec 2026 12:00:45 GMT';
  assert.equal(parseRetryAfterMs(futureDate, 60_000, '', { nowMs, rand: () => 0 }), 45_000);
  assert.equal(parseRetryAfterMs(futureDate, 60_000, '', { nowMs, rand: () => 1 }), 51_750);

  // Clamp to MAX_COOLDOWN_TTL_MS
  assert.equal(parseRetryAfterMs('99999', 60_000, '', { rand: () => 1 }), MAX_COOLDOWN_TTL_MS);

  // Fallback uses symmetric ±25% jitter
  assert.equal(parseRetryAfterMs(null, 60_000, '', { rand: () => 0 }), 45_000);
  assert.equal(parseRetryAfterMs(null, 60_000, '', { rand: () => 1 }), 75_000);
});

test('parseRetryAfterMs extracts JSON retryDelay with positive jitter floor', () => {
  const body = JSON.stringify({
    error: { details: [{ retryDelay: '12.5s' }] },
  });
  assert.equal(parseRetryAfterMs(null, 60_000, body, { rand: () => 0 }), 12_500);
  assert.equal(parseRetryAfterMs(null, 60_000, body, { rand: () => 1 }), 14_375);
});
