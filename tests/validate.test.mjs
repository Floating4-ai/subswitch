import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../src/validate.mjs';

const baseConfig = () => ({
  schemaVersion: 2,
  defaultCooldownMs: 60_000,
  cooldown503Ms: 30_000,
  maxEvents: 80,
  providers: [
    { id: 'gemini', label: 'Gemini', type: 'gemini', apiKeyEnv: 'GOOGLE_GENERATIVE_AI_API_KEY' },
    { id: 'groq', label: 'Groq', type: 'openai', apiKeyEnv: 'GROQ_API_KEY' },
  ],
  localFallback: { enabled: false, baseUrl: '', model: '' },
  lanes: [
    { id: 'chat', label: 'Chat', isDefault: true, aliases: ['default-chat'], models: ['gemini-3.1-flash-lite', 'groq:llama-3.3-70b'], onExhausted: 'return_503', timeoutMs: 30_000 },
    { id: 'fast', label: 'Fast', isDefault: false, aliases: ['quick'], models: ['groq:llama-3.1-8b'], onExhausted: 'return_503', timeoutMs: 15_000 },
  ],
  taskRules: [
    { id: 'r1', pattern: '^ticket-\\d+', regex: true, lane: 'fast', matchField: 'messages', enabled: true },
  ],
});

test('accepts a valid config and emits soft warning for single-model chain and missing env key', () => {
  const res = validateConfig(baseConfig(), { env: { GOOGLE_GENERATIVE_AI_API_KEY: 'abc' } });
  assert.equal(res.ok, true);
  assert.equal(res.errors.length, 0);
  assert.ok(res.warnings.some((w) => w.includes('GROQ_API_KEY')));
  assert.ok(res.warnings.some((w) => w.includes('only 1 model')));
});

test('rejects duplicate channel ids and colliding aliases', () => {
  const cfg = baseConfig();
  cfg.lanes.push({ id: 'CHAT', label: 'Dup', models: ['gemini-3.1-flash-lite'] });
  const r1 = validateConfig(cfg);
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => e.toLowerCase().includes('duplicate channel id')));

  const cfg2 = baseConfig();
  cfg2.lanes[1].aliases = ['chat'];
  const r2 = validateConfig(cfg2);
  assert.equal(r2.ok, false);
  assert.ok(r2.errors.some((e) => e.toLowerCase().includes('collides')));
});

test('rejects dangling defaultChannel, empty model chain with no fallback, and bad regex', () => {
  const cfg = baseConfig();
  cfg.defaultChannel = 'missing-lane';
  cfg.lanes[1].models = [];
  cfg.taskRules.push({ id: 'bad', pattern: '[unclosed', regex: true, lane: 'ghost' });
  const res = validateConfig(cfg);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('defaultChannel')));
  assert.ok(res.errors.some((e) => e.includes('empty model chain')));
  assert.ok(res.errors.some((e) => e.includes('invalid regex')));
  assert.ok(res.errors.some((e) => e.includes('ghost')));
});

test('rejects multiple isDefault channels and invalid numeric ranges', () => {
  const cfg = baseConfig();
  cfg.lanes[1].isDefault = true;
  cfg.maxEvents = 5;
  cfg.defaultCooldownMs = 100;
  const res = validateConfig(cfg);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('Multiple channels')));
  assert.ok(res.errors.some((e) => e.includes('maxEvents')));
  assert.ok(res.errors.some((e) => e.includes('defaultCooldownMs')));
});
