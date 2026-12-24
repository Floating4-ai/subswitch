/**
 * Dev-only deterministic fault-injection harness for SUB/SWITCH v3.0.
 * Refuses to activate unless explicitly opted in via --simulate-fault or SUBSWITCH_DEV_FAULTS=1.
 *
 * Supported failure modes (10):
 * 1. pre_chunk_429          - HTTP 429 before first SSE chunk
 * 2. reasoning_disconnect   - Reasoning-only prefix followed by abrupt disconnect
 * 3. zero_content_stream    - SSE stream finishes with zero content/tool tokens
 * 4. missing_tool_index     - SSE tool_calls chunk omitting index field
 * 5. split_json_args        - Interleaved split JSON argument chunks
 * 6. parallel_index_zero    - Two distinct tool calls both claiming index: 0
 * 7. retry_after_variants   - 429 with delta-seconds / HTTP-date / JSON retryDelay
 * 8. dns_failure            - Simulated ENOTFOUND network error
 * 9. tls_failure            - Simulated CERT_HAS_EXPIRED TLS error
 * 10. slow_ttfb             - Delayed headers exceeding TTFB threshold
 */

export const FAULT_MODES = [
  'pre_chunk_429',
  'reasoning_disconnect',
  'zero_content_stream',
  'missing_tool_index',
  'split_json_args',
  'parallel_index_zero',
  'retry_after_variants',
  'dns_failure',
  'tls_failure',
  'slow_ttfb',
];

function sseResponse(chunks, { status = 200, headers = {} } = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const ch of chunks) {
        if (ch instanceof Error) {
          controller.error(ch);
          return;
        }
        controller.enqueue(encoder.encode(ch));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream', ...headers },
  });
}

export function createFaultInjectingFetch(mode, { baseFetch = globalThis.fetch, delayMs = 250, variant = 'delta' } = {}) {
  if (!FAULT_MODES.includes(mode)) {
    throw new Error(`Unknown fault mode "${mode}". Valid modes: ${FAULT_MODES.join(', ')}`);
  }

  return async function faultFetch(url, opts = {}) {
    switch (mode) {
      case 'pre_chunk_429':
        return new Response(JSON.stringify({ error: { message: 'Injected 429 rate limit' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
        });
      case 'reasoning_disconnect':
        return sseResponse([
          'data: {"id":"f1","choices":[{"index":0,"delta":{"reasoning_content":"Thinking..."}}]}\n\n',
          new Error('Injected mid-reasoning disconnect'),
        ]);
      case 'zero_content_stream':
        return sseResponse([
          'data: {"id":"f2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      case 'missing_tool_index':
        return sseResponse([
          'data: {"id":"f3","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_miss","type":"function","function":{"name":"ping","arguments":"{\\"ok\\":true}"}}]}}]}\n\n',
          'data: {"id":"f3","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      case 'split_json_args':
        return sseResponse([
          'data: {"id":"f4","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_s1","type":"function","function":{"name":"echo","arguments":"{\\"a\\":"}}]}}]}\n\n',
          'data: {"id":"f4","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}\n\n',
          'data: {"id":"f4","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      case 'parallel_index_zero':
        return sseResponse([
          'data: {"id":"f5","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_p1","type":"function","function":{"name":"a","arguments":"{}"}}]}}]}\n\n',
          'data: {"id":"f5","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_p2","type":"function","function":{"name":"b","arguments":"{}"}}]}}]}\n\n',
          'data: {"id":"f5","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      case 'retry_after_variants': {
        if (variant === 'http-date') {
          const dt = new Date(Date.now() + 2000).toUTCString();
          return new Response('rate limited', { status: 429, headers: { 'Retry-After': dt } });
        }
        if (variant === 'json') {
          return new Response(JSON.stringify({ error: { details: [{ retryDelay: '3s' }] } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '2' } });
      }
      case 'dns_failure': {
        const err = new Error('getaddrinfo ENOTFOUND injected.invalid');
        err.code = 'ENOTFOUND';
        throw err;
      }
      case 'tls_failure': {
        const err = new Error('certificate has expired');
        err.code = 'CERT_HAS_EXPIRED';
        throw err;
      }
      case 'slow_ttfb':
        await new Promise((r) => setTimeout(r, delayMs));
        return baseFetch(url, opts);
      default:
        return baseFetch(url, opts);
    }
  };
}
