import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyCitations } from '../src/citation_check.mjs';

const sampleIndex = {
  version: 1,
  chunks: [
    {
      chunkId: 'docs/policy-dsl.md#response-headers-pre-flight-behavior',
      sha256: 'abc123',
      text: 'Sets x-switch-policy-warning in warn mode and returns HTTP 403 in enforce mode.',
    },
    {
      chunkId: 'docs/config-reference.md#maxEvents',
      sha256: 'def456',
      text: 'maxEvents defaults to 80 and must be between 20 and 500.',
    },
  ],
};

test('v4.0: verifyCitations accepts valid in-set citations with matching sha256', () => {
  const retrieved = [sampleIndex.chunks[0]];
  const res = verifyCitations(
    'Warn mode emits x-switch-policy-warning [docs/policy-dsl.md#response-headers-pre-flight-behavior].',
    retrieved,
    sampleIndex
  );
  assert.equal(res.verified, true);
  assert.equal(res.insufficient, false);
  assert.equal(res.citations.length, 1);
  assert.equal(res.citations[0].valid, true);
});

test('v4.0: verifyCitations strips invented and out-of-set citations', () => {
  const retrieved = [sampleIndex.chunks[0]];
  const res = verifyCitations(
    'Use maxEvents [docs/config-reference.md#maxEvents] or [docs/fake.md#nope].',
    retrieved,
    sampleIndex
  );
  assert.equal(res.verified, false);
  assert.equal(res.citations.length, 2);
  assert.equal(res.citations[0].reason, 'not_in_retrieved_set');
  assert.equal(res.citations[1].reason, 'not_in_retrieved_set');
  assert.ok(!res.strippedAnswer.includes('[docs/fake.md#nope]'));
});

test('v4.0: verifyCitations catches sha256 mismatch and handles INSUFFICIENT_CONTEXT', () => {
  const badChunk = { ...sampleIndex.chunks[0], sha256: 'tampered' };
  const res = verifyCitations(
    'Warn mode [docs/policy-dsl.md#response-headers-pre-flight-behavior].',
    [badChunk],
    sampleIndex
  );
  assert.equal(res.verified, false);
  assert.equal(res.citations[0].reason, 'sha256_mismatch');

  const ref = verifyCitations('INSUFFICIENT_CONTEXT', [sampleIndex.chunks[0]], sampleIndex);
  assert.equal(ref.verified, false);
  assert.equal(ref.insufficient, true);
  assert.equal(ref.strippedAnswer, '');
});

test('v4.0: verifyCitations enforces verbatim quote matching after whitespace normalization', () => {
  const retrieved = [sampleIndex.chunks[1]];
  const ok = verifyCitations(
    'The doc states "maxEvents defaults to 80" [docs/config-reference.md#maxEvents].',
    retrieved,
    sampleIndex
  );
  assert.equal(ok.verified, true);

  const bad = verifyCitations(
    'The doc states "maxEvents defaults to 999" [docs/config-reference.md#maxEvents].',
    retrieved,
    sampleIndex
  );
  assert.equal(bad.verified, false);
  assert.equal(bad.citations[0].reason, 'quote_not_found');
});
