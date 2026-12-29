import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDocsIndex } from '../scripts/build-docs-index.mjs';
import { searchDocs } from '../src/docs_search.mjs';
import { shapeAskResponse, applyScopedConfigPatch } from '../src/assistant.mjs';
import { buildDefaultConfig } from '../src/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const EVAL_QUESTIONS = [
  { query: 'What is the default value of maxEvents and its bounds?', expectedPaths: ['docs/config-reference.md'], answerable: true },
  { query: 'How does alignDailyQuotaToUtcReset behave at 00:00:01 UTC?', expectedPaths: ['docs/config-reference.md'], answerable: true },
  { query: 'What are the five steps of lane routing precedence?', expectedPaths: ['docs/routing-guide.md'], answerable: true },
  { query: 'When should I use fastest_healthy vs cheapest_healthy strategy?', expectedPaths: ['docs/routing-guide.md'], answerable: true },
  { query: 'How do I route simple requests to a cheap model with Anthropic fallback?', expectedPaths: ['docs/routing-guide.md'], answerable: true },
  { query: 'What does QUOTA_EXHAUSTED mean and how do I fix it?', expectedPaths: ['docs/troubleshooting.md'], answerable: true },
  { query: 'What causes ledger_persist_failed in x-switch-degraded-reason?', expectedPaths: ['docs/troubleshooting.md'], answerable: true },
  { query: 'What are the eight predicates in evaluatePolicy?', expectedPaths: ['docs/policy-dsl.md'], answerable: true },
  { query: 'What headers are emitted for policy warn and enforce modes?', expectedPaths: ['docs/policy-dsl.md'], answerable: true },
  { query: 'What is the difference between a lane, channel, and bus?', expectedPaths: ['docs/glossary.md'], answerable: true },
  { query: 'How does structural CPR work and what does it miss?', expectedPaths: ['docs/continuity-heuristic.md'], answerable: true },
  { query: 'Where is Math.random allowed in SUB/SWITCH?', expectedPaths: ['docs/determinism.md'], answerable: true },
  { query: 'What does matchField system do in taskRules?', expectedPaths: ['docs/config-reference.md', 'docs/routing-guide.md', 'docs/troubleshooting.md'], answerable: true },
  { query: 'How do I generate a deterministic offline evidence report?', expectedPaths: ['docs/evidence-report.md', 'docs/comparison.md'], answerable: true },
  { query: 'What is the cooldown503Ms default and max value?', expectedPaths: ['docs/config-reference.md'], answerable: true },
  { query: 'What happens on HTTP 401 or 404 AUTH_CONFIG errors?', expectedPaths: ['docs/troubleshooting.md'], answerable: true },
  { query: 'Does policy enforce mode block cascade escalation targets pre-flight?', expectedPaths: ['docs/policy-dsl.md', 'docs/routing-guide.md', 'docs/v381-regression-audit.md'], answerable: true },
  { query: 'What is the difference between warn and enforce policy modes?', expectedPaths: ['docs/policy-dsl.md'], answerable: true },
  { query: 'What is a durability latch in the glossary?', expectedPaths: ['docs/glossary.md'], answerable: true },
  { query: 'How does SUB/SWITCH compare to LiteLLM and Portkey?', expectedPaths: ['docs/comparison.md'], answerable: true },
  { query: 'What is the Kubernetes Helm chart value for Redis replicas?', expectedPaths: [], answerable: false },
  { query: 'How do I configure OpenTelemetry Collector in Datadog?', expectedPaths: [], answerable: false },
];

test('v4.0 eval gate: retrieval recall >= 80%, citation validity = 100%, refusal accuracy >= 90%, suggestion validity = 100%', () => {
  const index = buildDocsIndex(repoRoot);
  let retrievalHits = 0;
  let answerableCount = 0;
  let citationsTotal = 0;
  let citationsValid = 0;
  let refusalCorrect = 0;
  let refusalTotal = 0;

  for (const item of EVAL_QUESTIONS) {
    const chunks = searchDocs(index, item.query, { limit: 6 });
    if (item.answerable) {
      answerableCount += 1;
      const hit = chunks.some((c) => item.expectedPaths.includes(c.path));
      if (hit) retrievalHits += 1;

      const top = chunks[0];
      const shaped = shapeAskResponse({
        answerText: `Based on docs [${top.chunkId}].`,
        chunks,
        index,
      });
      citationsTotal += shaped.citations.length;
      citationsValid += shaped.citations.filter((c) => c.valid).length;
    } else {
      refusalTotal += 1;
      const refused = shapeAskResponse({
        answerText: 'INSUFFICIENT_CONTEXT',
        chunks,
        index,
      });
      if (refused.status === 'insufficient_context' && refused.insufficient === true && refused.answer === null) {
        refusalCorrect += 1;
      }
    }
  }

  const baseCfg = buildDefaultConfig();
  // anthropic is not built in, so the lane example needs it as a provider.
  baseCfg.providers.push({ id: 'anthropic', label: 'Anthropic', type: 'openai', baseUrl: 'https://api.anthropic.com/v1', apiKeyEnv: 'ANTHROPIC_API_KEY' });
  const validPatches = [
    { lanes: [{ id: 'cheap-anthropic', label: 'Cheap + Anthropic', models: ['groq:llama-3.3-70b-versatile', 'anthropic:claude-sonnet-4-20250514'], strategy: 'priority', onExhausted: 'return_503' }] },
    { alignDailyQuotaToUtcReset: true, defaultCooldownMs: 60000 },
    { policy: { version: '1', mode: 'enforce', rules: { maxCostPerRequestUsd: 0.05 } } },
  ];
  let validOk = 0;
  for (const p of validPatches) {
    if (applyScopedConfigPatch(baseCfg, p).ok) validOk += 1;
  }

  const invalidRes = applyScopedConfigPatch(baseCfg, { maxEvents: 9999 });
  assert.equal(invalidRes.ok, false, 'Out-of-bounds patch must be rejected');

  const disallowedRes = applyScopedConfigPatch(baseCfg, { secretKey: 'nope' });
  assert.equal(disallowedRes.ok, false, 'Disallowed top-level patch key must be rejected');

  const recall = retrievalHits / answerableCount;
  const citeValidity = citationsTotal > 0 ? citationsValid / citationsTotal : 0;
  const refusalAcc = refusalCorrect / refusalTotal;
  const suggestRate = validOk / validPatches.length;

  console.log(`[v4-eval] retrieval_recall=${(recall * 100).toFixed(1)}% citation_validity=${(citeValidity * 100).toFixed(1)}% refusal_accuracy=${(refusalAcc * 100).toFixed(1)}% suggestion_valid_rate=${(suggestRate * 100).toFixed(1)}%`);

  assert.ok(recall >= 0.8, `Retrieval recall ${recall} < 0.80`);
  assert.equal(citeValidity, 1.0, `Citation validity ${citeValidity} !== 1.0`);
  assert.ok(refusalAcc >= 0.9, `Refusal accuracy ${refusalAcc} < 0.90`);
  assert.equal(suggestRate, 1.0, `Suggestion valid rate ${suggestRate} !== 1.0`);
});

test('v4.1.1: synonym expansion retrieves troubleshooting.md for error meaning queries and canonicalizes citations', () => {
  const index = buildDocsIndex(repoRoot);
  const chunks = searchDocs(index, 'meaning of different errors', { limit: 6 });
  assert.ok(chunks.some((c) => c.path === 'docs/troubleshooting.md'), 'Expected docs/troubleshooting.md in top results');

  const top = chunks[0];
  const baseId = top.chunkId.replace(/#part-\d+$/, '');
  const backtickRes = shapeAskResponse({
    answerText: `See [\`${baseId}\`] for details.`,
    chunks,
    index,
  });
  assert.equal(backtickRes.citationVerified, true);
  assert.equal(backtickRes.unverifiedReason, null);

  const noCiteRes = shapeAskResponse({
    answerText: 'Some ungrounded prose without citations.',
    chunks,
    index,
  });
  assert.equal(noCiteRes.citationVerified, false);
  assert.equal(noCiteRes.unverifiedReason, 'no_citations_present');

  const insufRes = shapeAskResponse({
    answerText: 'INSUFFICIENT_CONTEXT',
    chunks,
    index,
  });
  assert.equal(insufRes.unverifiedReason, 'insufficient_context');
});
