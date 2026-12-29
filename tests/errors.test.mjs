import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyUpstreamError, ERROR_CLASSES, extractErrorCode, extractUpstreamErrorCode, formatErrorDetail } from '../src/errors.mjs';

test('classifies HTTP 429 as RATE_LIMIT with cooldown and failover', () => {
  const res = classifyUpstreamError({ status: 429, bodyText: '{"error":{"message":"Too many requests"}}' });
  assert.equal(res.errorClass, ERROR_CLASSES.RATE_LIMIT);
  assert.equal(res.shouldCooldown, true);
  assert.equal(res.cooldownKind, 'rate_limit');
  assert.equal(res.quotaWindow, 'unknown');
  assert.equal(res.shouldFailover, true);
});

test('classifies per-minute 429 body as RATE_LIMIT with quotaWindow minute', () => {
  const res = classifyUpstreamError({
    status: 429,
    bodyText: '{"error":{"message":"Rate limit reached for requests per minute (RPM): Limit 30"}}',
  });
  assert.equal(res.errorClass, ERROR_CLASSES.RATE_LIMIT);
  assert.equal(res.cooldownKind, 'rate_limit');
  assert.equal(res.quotaWindow, 'minute');
  assert.equal(res.shouldFailover, true);
});

test('classifies daily-quota 429 bodies as QUOTA_EXHAUSTED with quotaWindow daily', () => {
  for (const msg of [
    'Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel',
    'Daily limit reached for free tier (RPD 1000)',
    'Rate limit reached: tokens per day (TPD) exceeded',
  ]) {
    const res = classifyUpstreamError({
      status: 429,
      bodyText: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: msg } }),
    });
    assert.equal(res.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED);
    assert.equal(res.cooldownKind, 'credential');
    assert.equal(res.quotaWindow, 'daily');
    assert.equal(res.shouldCooldown, true);
    assert.equal(res.shouldFailover, true);
  }
});

test('classifies HTTP 402 as QUOTA_EXHAUSTED with credential cooldown', () => {
  const res = classifyUpstreamError({
    status: 402,
    bodyText: '{"error":{"message":"Payment required"}}',
  });
  assert.equal(res.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED);
  assert.equal(res.cooldownKind, 'credential');
  assert.equal(res.reason, '402');
  assert.equal(res.shouldFailover, true);
});

test('classifies quota exhaustion on 403/503 as RATE_LIMIT when not daily/explicit quota', () => {
  for (const status of [403, 503]) {
    const res = classifyUpstreamError({
      status,
      bodyText: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }),
    });
    assert.equal(res.errorClass, ERROR_CLASSES.RATE_LIMIT);
    assert.equal(res.shouldCooldown, true);
    assert.equal(res.shouldFailover, true);
  }
});

test('detects daily quotaWindow from x-ratelimit-reset-requests header', () => {
  const headers = new Headers({ 'x-ratelimit-reset-requests': '14h20m' });
  const res = classifyUpstreamError({
    status: 429,
    headers,
    bodyText: '{"error":{"message":"Too many requests"}}',
  });
  assert.equal(res.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED);
  assert.equal(res.quotaWindow, 'daily');
});

test('classifies 5xx and network/timeout errors as TRANSIENT_UPSTREAM', () => {
  const r502 = classifyUpstreamError({ status: 502, bodyText: 'Bad Gateway' });
  assert.equal(r502.errorClass, ERROR_CLASSES.TRANSIENT_UPSTREAM);
  assert.equal(r502.shouldCooldown, false);
  assert.equal(r502.shouldFailover, true);

  const r503On = classifyUpstreamError({ status: 503, bodyText: 'overloaded', cooldownOn503: true });
  assert.equal(r503On.errorClass, ERROR_CLASSES.TRANSIENT_UPSTREAM);
  assert.equal(r503On.shouldCooldown, true);
  assert.equal(r503On.cooldownKind, 'short');
  assert.equal(r503On.shouldFailover, true);

  const r503Off = classifyUpstreamError({ status: 503, bodyText: 'overloaded', cooldownOn503: false });
  assert.equal(r503Off.shouldCooldown, false);

  const timeoutErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const rTimeout = classifyUpstreamError({ status: 0, error: timeoutErr });
  assert.equal(rTimeout.errorClass, ERROR_CLASSES.TRANSIENT_UPSTREAM);
  assert.equal(rTimeout.shouldFailover, true);
  assert.equal(rTimeout.reason, 'timeout');
});

test('classifies CONTEXT_LENGTH with conditional failover based on nextMaxContextWindow', () => {
  const noLarger = classifyUpstreamError({
    status: 400,
    bodyText: '{"error":{"code":"context_length_exceeded","message":"Maximum context length exceeded"}}',
    candidateContextWindow: 128000,
    nextMaxContextWindow: 32000,
  });
  assert.equal(noLarger.errorClass, ERROR_CLASSES.CONTEXT_LENGTH);
  assert.equal(noLarger.shouldCooldown, false);
  assert.equal(noLarger.shouldFailover, false);

  const hasLarger = classifyUpstreamError({
    status: 400,
    bodyText: '{"error":{"code":"context_length_exceeded","message":"Maximum context length exceeded"}}',
    candidateContextWindow: 32000,
    nextMaxContextWindow: 128000,
  });
  assert.equal(hasLarger.errorClass, ERROR_CLASSES.CONTEXT_LENGTH);
  assert.equal(hasLarger.shouldCooldown, false);
  assert.equal(hasLarger.shouldFailover, true);
});

test('classifies CONTENT_FILTER without cooldown or failover', () => {
  const byBody = classifyUpstreamError({
    status: 400,
    bodyText: '{"error":{"code":"content_filter","message":"Output blocked by safety policy"}}',
  });
  assert.equal(byBody.errorClass, ERROR_CLASSES.CONTENT_FILTER);
  assert.equal(byBody.shouldCooldown, false);
  assert.equal(byBody.shouldFailover, false);

  const byFinish = classifyUpstreamError({
    status: 200,
    bodyText: JSON.stringify({ choices: [{ finish_reason: 'content_filter' }] }),
  });
  assert.equal(byFinish.errorClass, ERROR_CLASSES.CONTENT_FILTER);
  assert.equal(byFinish.shouldFailover, false);
});

test('classifies generic 400/422 as INVALID_REQUEST fail-fast', () => {
  const res = classifyUpstreamError({ status: 400, bodyText: '{"error":{"message":"Invalid JSON schema"}}' });
  assert.equal(res.errorClass, ERROR_CLASSES.INVALID_REQUEST);
  assert.equal(res.shouldCooldown, false);
  assert.equal(res.shouldFailover, false);
});

test('classifies 401/403/404 as AUTH_CONFIG with long cooldown, alert, and failover', () => {
  for (const status of [401, 403, 404]) {
    const res = classifyUpstreamError({ status, bodyText: '{"error":{"message":"Unauthorized"}}' });
    assert.equal(res.errorClass, ERROR_CLASSES.AUTH_CONFIG);
    assert.equal(res.shouldCooldown, true);
    assert.equal(res.cooldownKind, 'long');
    assert.equal(res.shouldFailover, true);
    assert.equal(res.triggerAlert, true);
  }
});

test('distinguishes per-minute limits from daily reset headers on a provider 429', () => {
  const bodyText = JSON.stringify([{ error: { status: 'RESOURCE_EXHAUSTED', message: 'Requests per minute' } }]);
  const minute = classifyUpstreamError({ status: 429, bodyText });
  assert.equal(minute.errorClass, ERROR_CLASSES.RATE_LIMIT);
  assert.equal(minute.quotaWindow, 'minute');
  assert.equal(minute.cooldownKind, 'rate_limit');

  const headers = new Headers({ 'X-RateLimit-Reset-Tokens': '1D' });
  const daily = classifyUpstreamError({ status: 429, bodyText, headers });
  assert.equal(daily.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED);
  assert.equal(daily.quotaWindow, 'daily');
  assert.equal(daily.cooldownKind, 'credential');
});

test('truncated JSON preserves status fallbacks and explicit refusal signals', () => {
  for (const [status, message, expected, failover] of [
    [503, 'Unavailable', ERROR_CLASSES.TRANSIENT_UPSTREAM, true],
    [401, 'Unauthorized', ERROR_CLASSES.AUTH_CONFIG, true],
    [422, 'Invalid input', ERROR_CLASSES.INVALID_REQUEST, false],
    [400, 'Prompt is too long', ERROR_CLASSES.CONTEXT_LENGTH, false],
    [422, 'Blocked by moderation', ERROR_CLASSES.CONTENT_FILTER, false],
  ]) {
    const result = classifyUpstreamError({ status, bodyText: `{"error":{"message":"${message}` });
    assert.equal(result.errorClass, expected, message);
    assert.equal(result.shouldFailover, failover, message);
  }
});

test('extractErrorCode and formatErrorDetail handle direct, nested, AggregateError, circular, and plain errors', () => {
  const direct = Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
  assert.equal(extractErrorCode(direct), 'ECONNREFUSED');
  assert.equal(formatErrorDetail(direct), 'connect failed [ECONNREFUSED]');

  const oneHop = new Error('fetch failed', { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) });
  assert.equal(extractErrorCode(oneHop), 'ENOTFOUND');
  assert.equal(formatErrorDetail(oneHop), 'fetch failed [ENOTFOUND]');

  const twoHop = new Error('fetch failed', {
    cause: new Error('socket', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }),
  });
  assert.equal(extractErrorCode(twoHop), 'ECONNRESET');
  assert.equal(formatErrorDetail(twoHop), 'fetch failed [ECONNRESET]');

  const agg = new AggregateError([
    Object.assign(new Error('v4'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('v6'), { code: 'ENETUNREACH' }),
  ], 'multiple errors');
  assert.equal(extractErrorCode(new Error('fetch failed', { cause: agg })), 'ECONNREFUSED');
  assert.equal(formatErrorDetail(new Error('fetch failed', { cause: agg })), 'fetch failed [ECONNREFUSED]');

  const circ = new Error('loop');
  circ.cause = circ;
  assert.equal(extractErrorCode(circ), null);
  assert.equal(formatErrorDetail(circ), 'loop');

  const plain = new Error('fetch failed');
  assert.equal(extractErrorCode(plain), null);
  assert.equal(formatErrorDetail(plain), 'fetch failed');

  const alreadyIncluded = Object.assign(new Error('getaddrinfo ENOTFOUND host.local'), { code: 'ENOTFOUND' });
  assert.equal(formatErrorDetail(alreadyIncluded), 'getaddrinfo ENOTFOUND host.local');
});

test('classifyUpstreamError labels nested timeout cause codes as timeout', () => {
  const connectTimeout = new Error('fetch failed', {
    cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
  });
  const res = classifyUpstreamError({ status: 0, error: connectTimeout });
  assert.equal(res.errorClass, ERROR_CLASSES.TRANSIENT_UPSTREAM);
  assert.equal(res.reason, 'timeout');
  assert.equal(res.shouldFailover, true);

  const plainNetErr = new Error('fetch failed', {
    cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
  });
  assert.equal(classifyUpstreamError({ status: 0, error: plainNetErr }).reason, 'network_error');
});

test('Cloudflare daily free allocation is a daily quota; out of capacity stays a rate limit', () => {
  const body = (code, message) => JSON.stringify({ errors: [{ code, message }], success: false });
  const daily = classifyUpstreamError({ status: 429, bodyText: body(3036, 'You have used up your daily free allocation of 10,000 neurons.') });
  assert.equal(daily.errorClass, ERROR_CLASSES.QUOTA_EXHAUSTED);
  assert.equal(daily.quotaWindow, 'daily');
  assert.equal(daily.reason, 'daily_quota_exhausted');
  const busy = classifyUpstreamError({ status: 429, bodyText: body(3040, 'Capacity temporarily exceeded, please try again.') });
  assert.equal(busy.errorClass, ERROR_CLASSES.RATE_LIMIT);
});

test('extractUpstreamErrorCode extracts safe provider codes without leaking messages', () => {
  assert.equal(extractUpstreamErrorCode(JSON.stringify({ errors: [{ code: 3036, message: 'Account 123456 used up daily free allocation' }], success: false })), '3036');
  assert.equal(extractUpstreamErrorCode(JSON.stringify({ errors: [{ code: 3040, message: 'Capacity exceeded' }], success: false })), '3040');
  assert.equal(extractUpstreamErrorCode(JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'tokens', message: 'secret detail' } })), 'rate_limit_exceeded');
  assert.equal(extractUpstreamErrorCode(JSON.stringify([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }])), 'RESOURCE_EXHAUSTED');
  assert.equal(extractUpstreamErrorCode(JSON.stringify({ error: { code: 'bad code with spaces / account 999' } })), null);
  assert.equal(extractUpstreamErrorCode('not json'), null);
  assert.equal(extractUpstreamErrorCode(''), null);
});
