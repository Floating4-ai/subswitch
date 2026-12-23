import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createToolCallAccumulator } from '../src/tool_calls.mjs';
import { createSwitchProxy } from '../src/proxy.mjs';

function makeSseStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const ch of chunks) controller.enqueue(encoder.encode(ch));
      controller.close();
    },
  });
}

function postSse(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('PR3: canonical accumulator resolves parallel index:0 collisions and interleaved split JSON', () => {
  const acc = createToolCallAccumulator();
  // First call at index 0
  const r1 = acc.pushDelta(0, { index: 0, id: 'call_a', function: { name: 'weather', arguments: '{"city":' } });
  assert.equal(r1.ok, true);
  assert.equal(r1.canonicalIndex, 0);
  assert.equal(r1.rewritten, false);

  // Second distinct call ALSO reports index 0 (collision!)
  const r2 = acc.pushDelta(0, { index: 0, id: 'call_b', function: { name: 'time', arguments: '{"tz":' } });
  assert.equal(r2.ok, true);
  assert.equal(r2.canonicalIndex, 1);
  assert.equal(r2.rewritten, true);
  assert.equal(r2.conformance, 'index_collision');

  // Interleaved continuation chunks
  acc.pushDelta(0, { index: 0, id: 'call_a', function: { arguments: '"Porto"}' } });
  acc.pushDelta(0, { index: 0, id: 'call_b', function: { arguments: '"UTC"}' } });

  const fin = acc.finalize();
  assert.equal(fin.ok, true);
  assert.equal(fin.conformance, 'index_collision');
  assert.equal(fin.calls.length, 2);
  assert.deepEqual(JSON.parse(fin.calls[0].arguments), { city: 'Porto' });
  assert.deepEqual(JSON.parse(fin.calls[1].arguments), { tz: 'UTC' });
});

test('PR3: canonical accumulator handles missing index and split_without_id', () => {
  const acc = createToolCallAccumulator();
  const r1 = acc.pushDelta(0, { id: 'call_x', function: { name: 'ping', arguments: '{"a":' } });
  assert.equal(r1.ok, true);
  assert.equal(r1.canonicalIndex, 0);
  assert.equal(r1.conformance, 'missing_index');

  const r2 = acc.pushDelta(0, { function: { arguments: '1}' } });
  assert.equal(r2.ok, true);
  assert.equal(r2.canonicalIndex, 0);

  const fin = acc.finalize();
  assert.equal(fin.ok, true);
  assert.equal(fin.calls.length, 1);
  assert.deepEqual(JSON.parse(fin.calls[0].arguments), { a: 1 });
});

test('PR3: bounded window rejects out-of-bounds index and oversized arguments', () => {
  const acc1 = createToolCallAccumulator({ maxToolCallIndex: 8 });
  const bad = acc1.pushDelta(0, { index: 99, id: 'call_oob', function: { name: 'x', arguments: '{}' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'tool_call_window_exceeded');
  assert.equal(bad.conformance, 'index_out_of_bounds');

  const acc2 = createToolCallAccumulator({ maxArgsBytesPerCall: 16 });
  assert.equal(acc2.pushDelta(0, { index: 0, id: 'call_big', function: { name: 'x', arguments: '{"a":"123456"}' } }).ok, true);
  const overflow = acc2.pushDelta(0, { index: 0, id: 'call_big', function: { arguments: '789012345"}' } });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.error, 'tool_call_window_exceeded');
});

test('PR3: proxy rewrites colliding index:0 SSE tool calls and aborts without [DONE] on window breach', async () => {
  let mode = 'collision';
  const fetchImpl = async () => {
    if (mode === 'collision') {
      const sse = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'f1', arguments: '{}' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'f2', arguments: '{}' } }] } }] })}\n\n`,
        'data: [DONE]\n\n',
      ];
      return new Response(makeSseStream(sse), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    const sse = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 999, id: 'cbad', function: { name: 'bad', arguments: '{}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    return new Response(makeSseStream(sse), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const { server, otlpExporter } = createSwitchProxy({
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
    const res1 = await postSse(`http://127.0.0.1:${port}/v1/chat/completions`, {
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res1.status, 200);
    assert.match(res1.text, /"id":"c2"/);
    assert.match(res1.text, /"index":1/);

    mode = 'oob';
    const res2 = await postSse(`http://127.0.0.1:${port}/v1/chat/completions`, {
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.match(res2.text, /event: error/);
    assert.match(res2.text, /tool_call_window_exceeded/);
    assert.doesNotMatch(res2.text, /data: \[DONE\]/);
  } finally {
    otlpExporter?.close?.();
    await new Promise((r) => server.close(r));
  }
});
