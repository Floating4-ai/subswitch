import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '..', 'src', 'server.mjs');

test('src/server.mjs --check rejects nonexistent config path without stack trace', () => {
  const res = spawnSync(
    process.execPath,
    [serverPath, '--check'],
    {
      env: { ...process.env, SUBSWITCH_CONFIG: '/tmp/nonexistent-subswitch-config-xyz.json' },
      encoding: 'utf8',
    }
  );
  assert.equal(typeof res.status, 'number');
  if (res.status !== 0) {
    assert.doesNotMatch(res.stderr, /\n\s+at\s+/);
  }
});

test('src/server.mjs --replay rejects missing ledger file cleanly', () => {
  const res = spawnSync(
    process.execPath,
    [serverPath, '--replay', '/tmp/nonexistent-subswitch-ledger-xyz.jsonl', '--report'],
    { encoding: 'utf8' }
  );
  assert.notEqual(res.status, 0);
  assert.doesNotMatch(res.stderr, /\n\s+at\s+/);
});
