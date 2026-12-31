import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the Assistant finds its documentation with only the files that the Dockerfile copies', async () => {
  const image = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-image-'));
  try {
    for (const [, from] of fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').matchAll(/^COPY (\S+) \S+$/gm)) {
      fs.cpSync(path.join(root, from), path.join(image, from), { recursive: true });
    }
    const { createSwitchProxy } = await import(pathToFileURL(path.join(image, 'src', 'proxy.mjs')).href);
    const s = createSwitchProxy({
      initialConfig: { lanes: [{ id: 'main', isDefault: true, models: ['gemini:m1'] }, { id: 'assistant', models: ['gemini:m1'] }] },
      initialSecrets: {},
      fetchImpl: async () => { throw new Error('no network'); },
    });
    await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${s.server.address().port}`;
      const ask = await fetch(`${base}/api/assistant/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'What is a lane?' }) });
      const body = await ask.text();
      assert.equal(ask.status, 200, body);
      assert.match(body, /docs\/faq\.md/);
      for (const doc of ['README.md', 'docs/faq.md', 'docs/recipes/n8n.md']) {
        const res = await fetch(`${base}/api/assistant/doc?path=${encodeURIComponent(doc)}`);
        await res.text();
        assert.equal(res.status, 200, doc);
      }
    } finally { s.server.close(); }
    assert.deepEqual(fs.readdirSync(path.join(image, 'examples')), fs.readdirSync(path.join(root, 'examples')));
  } finally { fs.rmSync(image, { recursive: true, force: true }); }
});
