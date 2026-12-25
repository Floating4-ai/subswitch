import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSwitchProxy } from '../src/proxy.mjs';

function startMockServer(proxy) {
  return new Promise((resolve) => {
    proxy.server.listen(0, '127.0.0.1', () => {
      const addr = proxy.server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => proxy.server.close(r)),
      });
    });
  });
}

function makeChatResponse(content, { model = 'mock-model', reasoning = '', toolCalls = null, usage = { prompt_tokens: 10, completion_tokens: 5 } } = {}) {
  const msg = { role: 'assistant', content };
  if (reasoning) msg.reasoning_content = reasoning;
  if (toolCalls) msg.tool_calls = toolCalls;
  return new Response(JSON.stringify({
    id: 'chatcmpl-test-1',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: msg, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
    usage,
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeSseResponse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

test('POST /v1/responses translates non-streaming chat response including reasoning and tool calls', async () => {
  let capturedUrl = '';
  let capturedBody = null;
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock-a.invalid/v1', apiKeyEnv: 'GROQ_KEY' },
      ],
      lanes: [
        { id: 'default', label: 'Default', isDefault: true, models: ['groq:llama-3.3'] },
      ],
    },
    initialSecrets: { GROQ_KEY: 'sk-groq-1' },
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init.body);
      return makeChatResponse('Hello from Responses IR', {
        model: 'llama-3.3',
        reasoning: 'Thinking step',
        toolCalls: [{ id: 'call_abc', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Houston"}' } }],
      });
    },
  });
  const srv = await startMockServer(proxy);
  try {
    const res = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      instructions: 'Be concise.',
      input: 'What is the weather?',
      store: false,
    });
    assert.equal(res.status, 200);
    assert.ok(capturedUrl.endsWith('/chat/completions'));
    assert.equal(capturedBody.messages[0].role, 'system');
    assert.equal(capturedBody.messages[0].content, 'Be concise.');
    assert.equal(capturedBody.messages[1].content, 'What is the weather?');
    assert.equal(res.json.object, 'response');
    assert.equal(res.json.status, 'completed');
    assert.equal(res.json.output_text, 'Hello from Responses IR');
    assert.ok(res.json.output.some((item) => item.type === 'reasoning'));
    assert.ok(res.json.output.some((item) => item.type === 'function_call' && item.call_id === 'call_abc' && item.name === 'get_weather'));
    assert.ok(proxy.toolLedger.getByToolCallId('call_abc'));
  } finally {
    await srv.close();
  }
});

test('POST /v1/responses translates streaming SSE events (output_text.delta and response.completed)', async () => {
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock-a.invalid/v1', apiKeyEnv: 'GROQ_KEY' },
      ],
      lanes: [
        { id: 'default', label: 'Default', isDefault: true, models: ['groq:llama-3.3'] },
      ],
    },
    initialSecrets: { GROQ_KEY: 'sk-groq-1' },
    fetchImpl: async () => makeSseResponse([
      'data: {"id":"c1","choices":[{"delta":{"reasoning_content":"plan"}}]}\n\n',
      'data: {"id":"c1","choices":[{"delta":{"content":"Hi "}}]}\n\n',
      'data: {"id":"c1","choices":[{"delta":{"content":"there"}}]}\n\n',
      'data: {"id":"c1","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":4}}\n\n',
      'data: [DONE]\n\n',
    ]),
  });
  const srv = await startMockServer(proxy);
  try {
    const res = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      input: 'Greet me',
      stream: true,
      store: false,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    assert.match(res.text, /event:\s*response\.created/);
    assert.match(res.text, /event:\s*response\.reasoning_summary_text\.delta/);
    assert.match(res.text, /event:\s*response\.output_text\.delta/);
    assert.match(res.text, /event:\s*response\.completed/);
    assert.match(res.text, /"output_text":"Hi there"/);
  } finally {
    await srv.close();
  }
});

test('preserve returns 409 on cross-credential OpenAI failover (same provider, different key)', async () => {
  let callCount = 0;
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        {
          id: 'openai',
          label: 'OpenAI',
          type: 'openai',
          baseUrl: 'https://mock-openai.invalid/v1',
          apiKeys: [
            { id: 'key-1', key: 'sk-one' },
            { id: 'key-2', key: 'sk-two' },
          ],
        },
      ],
      lanes: [
        { id: 'default', label: 'Default', isDefault: true, continuityPolicy: 'preserve', models: ['openai:gpt-5'] },
      ],
    },
    fetchImpl: async (url, init) => {
      callCount += 1;
      const auth = init.headers.Authorization || init.headers.authorization || '';
      if (callCount === 1) {
        assert.equal(auth, 'Bearer sk-one');
        return new Response(JSON.stringify({
          id: 'resp_origin_1',
          object: 'response',
          status: 'completed',
          model: 'gpt-5',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'First turn' }] }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Second request: key-1 returns 429, key-2 must NOT be used under preserve
      assert.equal(auth, 'Bearer sk-one');
      return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
      });
    },
  });
  const srv = await startMockServer(proxy);
  try {
    const r1 = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      input: 'Start chain',
      store: true,
    }, { 'x-switch-session-id': 'sess-cross-cred' });
    assert.equal(r1.status, 200);
    const firstReqId = r1.headers.get('x-switch-request-id');
    const respId = firstReqId.replace(/^req_/, 'resp_');

    const r2 = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      previous_response_id: respId,
      input: 'Follow up',
      store: true,
    }, { 'x-switch-session-id': 'sess-cross-cred', 'x-switch-continuity-policy': 'preserve' });
    assert.equal(r2.status, 409);
    assert.equal(r2.json.error.type, 'continuity_unportable');
    assert.equal(callCount, 2);
  } finally {
    await srv.close();
  }
});

test('best-effort strips previous_response_id when input is present and serves degraded', async () => {
  let seenBody = null;
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock-a.invalid/v1', apiKeyEnv: 'GROQ_KEY' },
      ],
      lanes: [
        { id: 'default', label: 'Default', isDefault: true, continuityPolicy: 'best-effort', models: ['groq:llama-3.3'] },
      ],
    },
    initialSecrets: { GROQ_KEY: 'sk-groq-1' },
    fetchImpl: async (url, init) => {
      seenBody = JSON.parse(init.body);
      return makeChatResponse('Served degraded');
    },
  });
  const srv = await startMockServer(proxy);
  try {
    const res = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      previous_response_id: 'resp_missing_123',
      input: 'Continue anyway',
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-switch-continuity'), 'degraded');
    assert.equal(res.headers.get('x-switch-degraded-reason'), 'response_not_stored');
    assert.equal(seenBody.previous_response_id, undefined);
    assert.equal(res.json.output_text, 'Served degraded');
  } finally {
    await srv.close();
  }
});

test('best-effort returns 409 (previous_response_id_unresolvable) for previous_response_id with no input', async () => {
  let upstreamCalled = false;
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock-a.invalid/v1', apiKeyEnv: 'GROQ_KEY' },
      ],
      lanes: [
        { id: 'default', label: 'Default', isDefault: true, continuityPolicy: 'best-effort', models: ['groq:llama-3.3'] },
      ],
    },
    initialSecrets: { GROQ_KEY: 'sk-groq-1' },
    fetchImpl: async () => {
      upstreamCalled = true;
      return makeChatResponse('Should not run');
    },
  });
  const srv = await startMockServer(proxy);
  try {
    const res = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      previous_response_id: 'resp_missing_123',
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.type, 'previous_response_id_unresolvable');
    assert.equal(upstreamCalled, false);
  } finally {
    await srv.close();
  }
});

test('store: undefined on /v1/responses triggers stateful detection; store: false does not', async () => {
  let callNum = 0;
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'openai', label: 'OpenAI', type: 'openai', baseUrl: 'https://mock-a.invalid/v1', apiKeyEnv: 'OAI_KEY' },
        { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock-b.invalid/v1', apiKeyEnv: 'GROQ_KEY' },
      ],
      lanes: [
        {
          id: 'default',
          label: 'Default',
          isDefault: true,
          continuityPolicy: 'preserve',
          models: ['openai:gpt-5', 'groq:llama-3.3'],
        },
      ],
    },
    initialSecrets: { OAI_KEY: 'sk-oai', GROQ_KEY: 'sk-groq' },
    fetchImpl: async (url) => {
      callNum += 1;
      if (url.includes('mock-a.invalid')) {
        return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      return makeChatResponse('Fallback ok');
    },
  });
  const srv = await startMockServer(proxy);
  try {
    // store omitted -> stateful -> preserve blocks cross-provider failover with 409
    const rStateful = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      input: 'Hi',
    });
    assert.equal(rStateful.status, 409);
    assert.equal(rStateful.json.error.type, 'continuity_unportable');

    // store: false -> stateless -> cross-provider failover succeeds
    const rStateless = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      input: 'Hi',
      store: false,
    });
    assert.equal(rStateless.status, 200);
    assert.equal(rStateless.json.output_text, 'Fallback ok');
    assert.ok(callNum >= 2);
  } finally {
    await srv.close();
  }
});

test('cooling originating credential honors preserve (409) vs best-effort rules', async () => {
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'openai', label: 'OpenAI', type: 'openai', baseUrl: 'https://mock-oai.invalid/v1', apiKeyEnv: 'OAI_KEY' },
        { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://mock-groq.invalid/v1', apiKeyEnv: 'GROQ_KEY' },
      ],
      lanes: [
        { id: 'default', label: 'Default', isDefault: true, models: ['openai:gpt-5', 'groq:llama-3.3'] },
      ],
    },
    initialSecrets: { OAI_KEY: 'sk-oai-1', GROQ_KEY: 'sk-groq-1' },
    fetchImpl: async (url) => {
      if (url.includes('mock-groq.invalid')) {
        return makeChatResponse('Fallback ok', { model: 'llama-3.3' });
      }
      return new Response(JSON.stringify({
        id: 'resp_cool_1',
        object: 'response',
        status: 'completed',
        model: 'gpt-5',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Origin ok' }] }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  const srv = await startMockServer(proxy);
  try {
    const r1 = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      input: 'Seed session',
      store: true,
    }, { 'x-switch-session-id': 'sess-cool' });
    assert.equal(r1.status, 200);

    // Manually cool down the originating credential
    const keys = [...proxy.cooldownUntil.keys()];
    assert.equal(keys.length, 0);
    const credKey = 'https://mock-oai.invalid/v1|openai:gpt-5|' + (await (async () => {
      const crypto = await import('node:crypto');
      return `k_${crypto.createHash('sha256').update('sk-oai-1').digest('hex').slice(0, 8)}`;
    })());
    proxy.cooldownUntil.set(credKey, Date.now() + 60_000);

    // preserve -> 409
    const rPreserve = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      input: 'Next turn',
      store: true,
    }, { 'x-switch-session-id': 'sess-cool', 'x-switch-continuity-policy': 'preserve' });
    assert.equal(rPreserve.status, 409);
    assert.equal(rPreserve.headers.get('x-switch-degraded-reason'), 'origin_credential_cooling');

    // best-effort without input -> 409 previous_response_id_unresolvable
    const rBestNoInput = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      store: true,
    }, { 'x-switch-session-id': 'sess-cool', 'x-switch-continuity-policy': 'best-effort' });
    assert.equal(rBestNoInput.status, 409);
    assert.equal(rBestNoInput.json.error.type, 'previous_response_id_unresolvable');

    // best-effort with input -> degraded serve
    const rBestWithInput = await postJson(`${srv.baseUrl}/v1/responses`, {
      model: 'default',
      input: 'Fallback turn',
      store: true,
    }, { 'x-switch-session-id': 'sess-cool', 'x-switch-continuity-policy': 'best-effort' });
    assert.equal(rBestWithInput.status, 200);
    assert.equal(rBestWithInput.headers.get('x-switch-continuity'), 'degraded');
    assert.equal(rBestWithInput.headers.get('x-switch-degraded-reason'), 'response_not_stored');
  } finally {
    await srv.close();
  }
});

test('cheapest_healthy sorts ascending by modelPricing and excludes targets over maxFallbackCostMultiple', async () => {
  const calledModels = [];
  const proxy = createSwitchProxy({
    initialConfig: {
      providers: [
        { id: 'prov', label: 'Prov', type: 'openai', baseUrl: 'https://mock-p.invalid/v1', apiKeyEnv: 'P_KEY' },
      ],
      lanes: [
        {
          id: 'default',
          label: 'Default',
          isDefault: true,
          strategy: 'cheapest_healthy',
          maxFallbackCostMultiple: 3,
          modelPricing: {
            'prov:mid': { inputPer1M: 0.5, outputPer1M: 1.0 },
            'prov:cheap': { inputPer1M: 0.2, outputPer1M: 0.4 },
            'prov:expensive': { inputPer1M: 10.0, outputPer1M: 20.0 },
          },
          models: ['prov:mid', 'prov:cheap', 'prov:expensive'],
        },
      ],
    },
    initialSecrets: { P_KEY: 'sk-p' },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calledModels.push(body.model);
      if (body.model === 'cheap') {
        return new Response(JSON.stringify({ error: { message: 'fail cheap' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      if (body.model === 'mid') {
        return new Response(JSON.stringify({ error: { message: 'fail mid' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      return makeChatResponse('Expensive should be excluded', { model: body.model });
    },
  });
  const srv = await startMockServer(proxy);
  try {
    const res = await postJson(`${srv.baseUrl}/v1/chat/completions`, {
      model: 'default',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.equal(res.status, 500);
    assert.deepEqual(calledModels, ['cheap', 'mid']);
  } finally {
    await srv.close();
  }
});

test('fastest_healthy enforces N=10 cold-start floor and ranks by weighted p50 once warm', async () => {
  let clock = 1_000_000;
  const called = [];
  const proxy = createSwitchProxy({
    now: () => clock,
    initialConfig: {
      providers: [
        { id: 'prov', label: 'Prov', type: 'openai', baseUrl: 'https://mock-f.invalid/v1', apiKeyEnv: 'F_KEY' },
      ],
      lanes: [
        {
          id: 'default',
          label: 'Default',
          isDefault: true,
          strategy: 'fastest_healthy',
          models: ['prov:slow-first', 'prov:fast-second'],
        },
      ],
    },
    initialSecrets: { F_KEY: 'sk-f' },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      called.push(body.model);
      // Simulate latency via virtual clock
      if (body.model === 'slow-first') clock += 250;
      else clock += 20;
      return makeChatResponse(`from ${body.model}`, { model: body.model });
    },
  });
  const srv = await startMockServer(proxy);
  try {
    // Initially coldStart: true, 0/10 samples
    const h0 = proxy.buildHealthPayload().lanes[0];
    assert.equal(h0.strategy, 'fastest_healthy');
    assert.equal(h0.coldStart, true);
    assert.equal(h0.samples['prov:slow-first'], '0/10');
    assert.equal(h0.samples['prov:fast-second'], '0/10');
    assert.equal(h0.effectiveStrategy, 'priority'); // falls back to auto (priority when healthy)

    // Warm up slow-first with 10 direct requests via model override
    for (let i = 0; i < 10; i += 1) {
      const r = await postJson(`${srv.baseUrl}/v1/chat/completions`, {
        model: 'default',
        messages: [{ role: 'user', content: `slow ${i}` }],
      });
      assert.equal(r.status, 200);
    }
    const hMid = proxy.buildHealthPayload().lanes[0];
    assert.equal(hMid.coldStart, true); // fast-second still 0/10
    assert.equal(hMid.samples['prov:slow-first'], '10/10');
    assert.equal(hMid.samples['prov:fast-second'], '0/10');

    // Warm up fast-second using bypass on slow-first, then un-bypass
    await fetch(`${srv.baseUrl}/api/toggle-bypass`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'prov:slow-first' }),
    });
    for (let i = 0; i < 10; i += 1) {
      const r = await postJson(`${srv.baseUrl}/v1/chat/completions`, {
        model: 'default',
        messages: [{ role: 'user', content: `fast ${i}` }],
      });
      assert.equal(r.status, 200);
    }
    await fetch(`${srv.baseUrl}/api/toggle-bypass`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'prov:slow-first' }),
    });

    const hWarm = proxy.buildHealthPayload().lanes[0];
    assert.equal(hWarm.coldStart, false);
    assert.equal(hWarm.effectiveStrategy, 'fastest_healthy');
    assert.equal(hWarm.samples['prov:slow-first'], '10/10');
    assert.equal(hWarm.samples['prov:fast-second'], '10/10');

    // Next request must pick fast-second first
    called.length = 0;
    const rFinal = await postJson(`${srv.baseUrl}/v1/chat/completions`, {
      model: 'default',
      messages: [{ role: 'user', content: 'pick fastest' }],
    });
    assert.equal(rFinal.status, 200);
    assert.equal(called[0], 'fast-second');
  } finally {
    await srv.close();
  }
});
