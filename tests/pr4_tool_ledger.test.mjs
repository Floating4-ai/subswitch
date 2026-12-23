import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { deriveLineage, dedupeToolResults, createToolLedger } from '../src/tool_ledger.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function httpRequest(url, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method,
        headers: {
          ...(data !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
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
    if (data !== null) req.write(data);
    req.end();
  });
}

test('PR4: deriveLineage honors precedence order', () => {
  const fromConv = deriveLineage({
    headers: { 'x-switch-conversation-id': 'conv-123' },
    body: { prompt_cache_key: 'pk-1', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.match(fromConv, /^conv_/);

  const fromCache = deriveLineage({
    headers: {},
    body: { prompt_cache_key: 'pk-1', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.match(fromCache, /^cache_/);

  const fromHist = deriveLineage({
    headers: {},
    body: { messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.match(fromHist, /^hist_/);
});

test('PR4: dedupeToolResults removes identical duplicates and flags conflicts', () => {
  const ok = dedupeToolResults([
    { role: 'user', content: 'go' },
    { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
    { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.dedupedCount, 1);
  assert.equal(ok.messages.length, 2);

  const conflict = dedupeToolResults([
    { role: 'tool', tool_call_id: 'call_2', content: '{"v":1}' },
    { role: 'tool', tool_call_id: 'call_2', content: '{"v":2}' },
  ]);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflicts.length, 1);
  assert.equal(conflict.conflicts[0].tool_call_id, 'call_2');
});

test('PR4: proxy tracks EMITTED -> RESULT_OBSERVED, dedupes duplicates, blocks conflicts, and resolves via API', async () => {
  let lastForwardedMessages = null;
  let callNum = 0;
  const fetchImpl = async (_url, init) => {
    callNum += 1;
    const body = JSON.parse(init.body || '{}');
    lastForwardedMessages = body.messages;
    if (callNum === 1) {
      return new Response(
        JSON.stringify({
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc_alpha', type: 'function', function: { name: 'lookup', arguments: '{"q":"porto"}' } }],
            },
            finish_reason: 'tool_calls',
          }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const { server, otlpExporter, auditLog } = createSwitchProxy({
    initialConfig: {
      providers: [{ id: 'p1', label: 'P1', type: 'openai', baseUrl: 'https://p1.example/v1', apiKeys: [{ id: 'k1', key: 's1' }] }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
    },
    initialSecrets: {},
    fetchImpl,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    // 1. Model emits tc_alpha
    const r1 = await httpRequest(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'x-switch-conversation-id': 'sess-1' },
      body: { messages: [{ role: 'user', content: 'lookup porto' }] },
    });
    assert.equal(r1.status, 200);

    const get1 = await httpRequest(`http://127.0.0.1:${port}/api/tool-calls/tc_alpha`);
    assert.equal(get1.status, 200);
    assert.equal(get1.json.state, 'EMITTED');
    assert.equal(get1.json.name, 'lookup');

    // 2. Client sends duplicate identical role:"tool" results
    const r2 = await httpRequest(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'x-switch-conversation-id': 'sess-1' },
      body: {
        messages: [
          { role: 'user', content: 'lookup porto' },
          { role: 'tool', tool_call_id: 'tc_alpha', content: '{"temp":20}' },
          { role: 'tool', tool_call_id: 'tc_alpha', content: '{"temp":20}' },
        ],
      },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers['x-switch-deduped-tool-results'], '1');
    assert.equal(lastForwardedMessages.filter((m) => m.role === 'tool').length, 1);

    const get2 = await httpRequest(`http://127.0.0.1:${port}/api/tool-calls/tc_alpha`);
    assert.equal(get2.json.state, 'RESULT_OBSERVED');

    // 3. Conflicting duplicate role:"tool" results fail closed (409) and mark AMBIGUOUS
    const r3 = await httpRequest(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'x-switch-conversation-id': 'sess-1' },
      body: {
        messages: [
          { role: 'tool', tool_call_id: 'tc_conflict', content: '{"x":1}' },
          { role: 'tool', tool_call_id: 'tc_conflict', content: '{"x":2}' },
        ],
      },
    });
    assert.equal(r3.status, 409);
    assert.equal(r3.json.error.type, 'ambiguous_tool_result');

    const get3 = await httpRequest(`http://127.0.0.1:${port}/api/tool-calls/tc_conflict`);
    assert.equal(get3.json.state, 'AMBIGUOUS');

    // 4. Operator manually resolves AMBIGUOUS entry with evidence note
    const resHook = await httpRequest(`http://127.0.0.1:${port}/api/ledger/resolve`, {
      method: 'POST',
      body: { tool_call_id: 'tc_conflict', resolution: 'accepted_first', note: 'Verified downstream' },
    });
    assert.equal(resHook.status, 200);
    assert.equal(resHook.json.entry.state, 'RESOLVED');
    assert.equal(auditLog.getEntries().some((e) => e.action === 'ledger_resolve'), true);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});
