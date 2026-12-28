import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDocsIndex, serializeDocsIndex, scanForSecrets } from '../scripts/build-docs-index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const indexPath = path.join(repoRoot, 'docs', 'index.json');

test('v4.0: docs/index.json is byte-identical to a fresh rebuild and omits builtAt', () => {
  assert.ok(fs.existsSync(indexPath), 'docs/index.json must exist and be committed');
  const committed = fs.readFileSync(indexPath, 'utf8');
  const rebuiltObj = buildDocsIndex(repoRoot);
  const rebuilt = serializeDocsIndex(rebuiltObj);
  assert.equal(committed, rebuilt, 'docs/index.json is stale — rerun node scripts/build-docs-index.mjs');
  assert.equal(Object.hasOwn(rebuiltObj, 'builtAt'), false, 'docs/index.json must omit builtAt');
  assert.ok(rebuiltObj.chunks.length > 0, 'index must contain chunks');
});

test('v4.0: docs/index.json excludes data/, .env, and .git/ and contains no real secrets', () => {
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  for (const s of index.sources) {
    assert.ok(!s.path.startsWith('data/'), `data/ leaked into index: ${s.path}`);
    assert.ok(!s.path.includes('.env'), `.env leaked into index: ${s.path}`);
    assert.ok(!s.path.startsWith('.git/'), `.git/ leaked into index: ${s.path}`);
  }
  for (const c of index.chunks) {
    assert.deepEqual(scanForSecrets(c.text, c.path), []);
  }
});
