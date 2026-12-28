import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getRecentErrors,
  getErrorSummary,
  formatCompactErrorRow,
  getCooldowns,
  getConfigSummary,
  getAdmissionStats,
  classifyOperatorQuery,
} from '../src/assistant_state.mjs';

test('v4.1: getRecentErrors enforces 1..50 cap, filters status/lane, and scrubs secrets', () => {
  const events = Array.from({ length: 60 }, (_, i) => ({
    timestamp: '2026-12-28T10:00:00.000Z',
    type: i % 2 === 0 ? 'error' : 'rate_limit',
    status: i % 3 === 0 ? 503 : 429,
    lane: i % 4 === 0 ? 'live-dj' : 'music-watch',
    model: 'groq:openai/gpt-oss-20b',
    message: 'Upstream failed Authorization: Bearer sk-secret1234567890abcdef',
    requestId: `req-${i}`,
  }));

  const capped = getRecentErrors({ events, limit: 999 });
  assert.equal(capped.rows.length, 50);
  assert.equal(capped.receipt.kind, 'live_state');
  assert.equal(capped.receipt.redacted, true);
  assert.ok(!capped.rows[0].message.includes('sk-secret1234567890abcdef'));
  assert.ok(capped.rows[0].message.includes('[REDACTED]'));

  const filtered = getRecentErrors({ events, limit: 10, statusCode: 503, lane: 'live-dj' });
  assert.ok(filtered.rows.length > 0);
  assert.ok(filtered.rows.every((r) => r.status === 503 && r.lane === 'live-dj'));
  assert.equal(filtered.receipt.filter.statusCode, 503);
  assert.equal(filtered.receipt.filter.lane, 'live-dj');
});

test('v4.1: getCooldowns and getConfigSummary return redacted structured live state', () => {
  const lanes = [
    {
      id: 'live-dj',
      label: 'Live DJ',
      bus: 'Sub/Wave',
      models: ['gemini:gemini-3.1-flash-lite'],
      targets: [
        { provider: 'gemini', model: 'gemini:gemini-3.1-flash-lite', status: 'cooldown', cooldownRemainingSeconds: 42, cooldownReason: '429 daily quota' },
        { provider: 'groq', model: 'groq:openai/gpt-oss-20b', status: 'ready' },
      ],
    },
  ];
  const cd = getCooldowns({ lanes, lane: 'live-dj' });
  assert.equal(cd.rows.length, 1);
  assert.equal(cd.rows[0].remainingSeconds, 42);
  assert.equal(cd.receipt.tool, 'get_cooldowns');

  const cfg = getConfigSummary({
    config: {
      lanes,
      providers: [{ id: 'gemini', baseUrl: 'https://example.invalid', apiKey: 'sk-should-not-leak', models: ['gemini-3.1-flash-lite'] }],
      alerts: { smtpPass: 'super-secret' },
    },
  });
  assert.equal(cfg.summary.routeCount, 1);
  assert.equal(cfg.summary.providerCount, 1);
  const serialized = JSON.stringify(cfg);
  assert.ok(!serialized.includes('sk-should-not-leak'));
  assert.ok(!serialized.includes('super-secret'));
});

test('v4.1: classifyOperatorQuery resolves fast-path queries and follow-up entity slots', () => {
  const errPlan = classifyOperatorQuery('last 10 errors', {}, ['live-dj', 'music-watch']);
  assert.equal(errPlan.tool, 'get_recent_errors');
  assert.equal(errPlan.args.limit, 10);

  const lane503 = classifyOperatorQuery('last 503 on live-dj', {}, ['live-dj']);
  assert.equal(lane503.tool, 'get_recent_errors');
  assert.equal(lane503.args.statusCode, 503);
  assert.equal(lane503.args.lane, 'live-dj');

  const followUp = classifyOperatorQuery('and which targets are cooling there?', { lastLane: 'live-dj' }, ['live-dj']);
  assert.equal(followUp.tool, 'get_cooldowns');
  assert.equal(followUp.args.lane, 'live-dj');

  const routesQ = classifyOperatorQuery('how many routes do I have configured?', {}, ['live-dj']);
  assert.equal(routesQ.tool, 'get_config_summary');

  const admQ = classifyOperatorQuery('show admission stats', {}, []);
  assert.equal(admQ.tool, 'get_admission_stats');
  assert.equal(getAdmissionStats({ admissionStats: { inFlight: { global: 2 }, queueDepth: 1, shedCount: 0 } }).stats.inFlightGlobal, 2);
});

test('v4.1.1: getErrorSummary, formatCompactErrorRow, and aggregate query routing', () => {
  const nowMs = Date.parse('2026-12-28T12:00:00.000Z');
  const events = [
    { timestamp: '2026-12-28T11:30:00.000Z', type: 'error', status: 503, lane: 'assistant', provider: 'gemini', model: 'gemini-3.1-flash-lite', cooldownRemainingSeconds: 48 },
    { timestamp: '2026-12-28T10:00:00.000Z', type: 'rate_limit', status: 429, lane: 'live-dj', provider: 'groq', model: 'groq:openai/gpt-oss-20b' },
    { timestamp: '2026-12-25T10:00:00.000Z', type: 'error', status: 500, lane: 'live-dj', provider: 'groq', model: 'groq:openai/gpt-oss-20b' },
  ];

  const sum24 = getErrorSummary({ events, windowHours: 24, nowMs });
  assert.equal(sum24.total, 2);
  assert.equal(sum24.byStatus['503'], 1);
  assert.equal(sum24.byStatus['429'], 1);
  assert.equal(sum24.byLane.assistant, 1);
  assert.equal(sum24.byLane['live-dj'], 1);
  assert.equal(sum24.rows.length, 2);

  const compact = formatCompactErrorRow(events[0]);
  assert.ok(compact.includes('503'));
  assert.ok(compact.includes('assistant'));
  assert.ok(compact.includes('gemini-3.1-flash-lite'));

  const qPlan = classifyOperatorQuery('total number of errors in last 24 hours', {}, ['live-dj', 'assistant']);
  assert.equal(qPlan.tool, 'get_error_summary');
  assert.equal(qPlan.args.windowHours, 24);
});
