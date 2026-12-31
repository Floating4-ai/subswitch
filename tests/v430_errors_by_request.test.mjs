import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLiveAnswer, shortReason } from '../src/assistant_live.mjs';
import { classifyOperatorQuery } from '../src/assistant_state.mjs';

// The real case of December 30, 2026, newest first.
const at = (t) => `2026-12-30T${t}.000Z`;
const nowMs = Date.parse(at('04:45:00'));
const E = (t, requestId, type, model, status, message, errorClass) => ({ timestamp: at(t), requestId, type, lane: 'live-dj', model, status, message, errorClass });
const events = [
  E('04:44:50', 'new', 'error', 'gemini-3.5-flash-lite', 503, 'Upstream 503', 'TRANSIENT_UPSTREAM'),
  E('04:40:02', 'baf', 'failover', 'groq:qwen/qwen3.8-27b', undefined, 'failover'),
  E('04:40:01', 'baf', 'error', 'gemini-3.1-flash-lite', 400, 'gemini-3.1-flash-lite missing thought_signature → skipping Gemini targets'),
  E('04:40:00', 'baf', 'rate_limit', 'groq:openai/gpt-oss-120b', 429, 'Quota exhausted (429, daily quota reset)', 'QUOTA_EXHAUSTED'),
  E('03:20:03', '38b', 'error', 'cloudflare:llama', 400, 'INVALID_REQUEST (400) from cloudflare:llama: Bad input', 'INVALID_REQUEST'),
  E('03:20:02', '38b', 'error', 'gemini-3.1-flash-lite', 400, 'gemini-3.1-flash-lite missing thought_signature → skipping Gemini targets'),
  E('03:20:01', '38b', 'rate_limit', 'groq:qwen/qwen3.8-27b', 429, 'Quota exhausted (429, daily quota reset)', 'QUOTA_EXHAUSTED'),
];
const config = { lanes: [{ id: 'live-dj' }, { id: 'assistant' }], providers: [{ id: 'groq' }] };
const ask = (q, extra = {}) => buildLiveAnswer({ plan: classifyOperatorQuery(q, {}, ['live-dj', 'assistant'], ['groq'], { nowMs }), events, config, nowMs, ...extra });

test('the last errors are told per request, the lost one first', () => {
  const out = ask('show the last 10 errors', { timeZone: 'America/Chicago' });
  const lines = out.answer.split('\n');
  assert.match(lines[0], /6 errors, in 3 requests.*1 still got an answer, 1 did not/);
  assert.equal(lines[2], '- 9:20 PM · live-dj: **no answer**. `groq:qwen/qwen3.8-27b` quota used up, then `gemini-3.1-flash-lite` would not continue the work of another model, then `cloudflare:llama` did not accept the request.');
  assert.match(out.answer, /10:44 PM · live-dj: \*\*not finished yet\*\*/);
  assert.match(out.answer, /10:40 PM · live-dj: \*\*answered\*\* by `groq:qwen\/qwen3\.8-27b`/);
  assert.equal(out.rows.length, 6, 'the single rows stay available');
});

test('it can list only the requests without an answer', () => {
  for (const q of ['Which requests got no answer?', 'show requests that failed', 'which requests failed on live-dj']) {
    const out = ask(q);
    assert.match(out.answer, /1 request got no answer/, q);
    assert.match(out.answer, /3:20 AM UTC/, 'without a time zone it says UTC');
    assert.equal(out.rows.length, 3);
  }
  assert.match(ask('which requests failed on assistant').answer, /^No errors found/);
  assert.match(buildLiveAnswer({ plan: { tool: 'get_recent_errors', args: { limit: 50, onlyLost: true } }, events: events.slice(1, 4), config, nowMs }).answer, /Every request got an answer/);
});

test('a wrong time zone does no harm, and questions about how it works stay with the manual', () => {
  assert.match(ask('show the last 10 errors', { timeZone: 'Moon/Base' }).answer, /UTC/);
  for (const q of ['what happens to requests that time out?', 'how does failover work?']) assert.equal(classifyOperatorQuery(q, {}, ['live-dj'], [], { nowMs }), null, q);
  assert.equal(shortReason({ status: 401, message: '' }), 'key or model not accepted');
  assert.equal(shortReason({ message: 'This operation was aborted', errorClass: 'TRANSIENT_UPSTREAM' }), 'too slow');
});
