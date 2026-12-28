import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRoute, inspectRequestCapabilities, MATCHED_BY } from '../src/router.mjs';

const sampleConfig = {
  lanes: [
    { id: 'default-chat', label: 'Default Chat', isDefault: true, aliases: ['chat'], models: ['m1', 'm2'] },
    { id: 'fast', label: 'Fast', isDefault: false, aliases: ['quick'], models: ['f1'] },
    { id: 'batch', label: 'Batch', isDefault: false, aliases: ['worker'], models: ['b1'] },
  ],
  taskRules: [
    { id: 'r-tag', pattern: 'classify mood', matchField: 'messages', lane: 'batch', label: 'tagging', enabled: true },
    { id: 'r-regex', pattern: '^ticket-\\d+', matchField: 'messages', lane: 'fast', label: 'ticket', regex: true, enabled: true },
    { id: 'r-bad-regex', pattern: '[unclosed', matchField: 'messages', lane: 'batch', label: 'bad', regex: true, enabled: true },
  ],
};

test('precedence: URL path overrides header, body model, and task rules', () => {
  const result = resolveRoute(sampleConfig, {
    pathLaneId: 'fast',
    headers: { 'x-switch-lane': 'batch' },
    body: { model: 'chat', messages: [{ role: 'user', content: 'classify mood please' }] },
  });
  assert.equal(result.selectedChannel.id, 'fast');
  assert.equal(result.matchedBy, MATCHED_BY.PATH);
  assert.equal(result.ignoredSignals.length, 3);
  assert.deepEqual(
    result.ignoredSignals.map((s) => s.source),
    [MATCHED_BY.HEADER, MATCHED_BY.BODY_MODEL, MATCHED_BY.TASK_RULE]
  );
});

test('precedence: header overrides body model alias and task rules', () => {
  const result = resolveRoute(sampleConfig, {
    headers: { 'X-Switch-Lane': 'worker' },
    body: { model: 'quick', messages: [{ role: 'user', content: 'hello' }] },
  });
  assert.equal(result.selectedChannel.id, 'batch');
  assert.equal(result.matchedBy, MATCHED_BY.HEADER);
  assert.equal(result.taskHint, 'worker');
  assert.equal(result.ignoredSignals[0].source, MATCHED_BY.BODY_MODEL);
});

test('precedence: body model alias matches when no path or header is set', () => {
  const result = resolveRoute(sampleConfig, {
    body: { model: 'quick', messages: [{ role: 'user', content: 'hello' }] },
  });
  assert.equal(result.selectedChannel.id, 'fast');
  assert.equal(result.matchedBy, MATCHED_BY.BODY_MODEL);
  assert.equal(result.taskHint, 'quick');
});

test('unmatched body model falls through to taskRules and then default', () => {
  const ruleHit = resolveRoute(sampleConfig, {
    body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Please classify mood now' }] },
  });
  assert.equal(ruleHit.selectedChannel.id, 'batch');
  assert.equal(ruleHit.matchedBy, MATCHED_BY.TASK_RULE);
  assert.equal(ruleHit.matchedRule.id, 'r-tag');
  assert.equal(ruleHit.ignoredSignals[0].reason, 'no_matching_channel_or_alias');

  const regexHit = resolveRoute(sampleConfig, {
    body: { model: 'auto', messages: [{ role: 'user', content: 'TICKET-42 needs review' }] },
  });
  assert.equal(regexHit.selectedChannel.id, 'fast');
  assert.equal(regexHit.matchedBy, MATCHED_BY.TASK_RULE);
  assert.equal(regexHit.matchedRule.id, 'r-regex');

  const defHit = resolveRoute(sampleConfig, {
    body: { model: 'unknown-model', messages: [{ role: 'user', content: 'hi there' }] },
  });
  assert.equal(defHit.selectedChannel.id, 'default-chat');
  assert.equal(defHit.matchedBy, MATCHED_BY.DEFAULT);
});

test('an unknown path falls through to a header alias ahead of a matching model and rule', () => {
  const result = resolveRoute(sampleConfig, {
    pathLaneId: 'retired',
    headers: { 'X-Switch-Lane': ' QUICK ' },
    body: { model: 'chat', messages: [{ role: 'user', content: 'Classify Mood' }] },
  });
  assert.equal(result.selectedChannel.id, 'fast');
  assert.equal(result.matchedBy, MATCHED_BY.HEADER);
  assert.deepEqual(result.ignoredSignals.map(({ source, reason }) => [source, reason]), [
    [MATCHED_BY.PATH, 'no_matching_channel_or_alias'],
    [MATCHED_BY.BODY_MODEL, 'overridden_by_header'],
    [MATCHED_BY.TASK_RULE, 'overridden_by_header'],
  ]);
});

test('unknown path and header still allow a model alias, then a task rule, then the default', () => {
  const signals = { pathLaneId: 'retired', headers: { 'x-switch-lane': 'unknown' } };
  const messages = [{ role: 'user', content: 'Please CLASSIFY MOOD' }];
  const model = resolveRoute(sampleConfig, { ...signals, body: { model: 'Quick', messages } });
  assert.equal(model.selectedChannel.id, 'fast');
  assert.equal(model.matchedBy, MATCHED_BY.BODY_MODEL);

  const rule = resolveRoute(sampleConfig, { ...signals, body: { messages } });
  assert.equal(rule.selectedChannel.id, 'batch');
  assert.equal(rule.matchedRule.id, 'r-tag');

  const fallback = resolveRoute(sampleConfig, signals);
  assert.equal(fallback.selectedChannel.id, 'default-chat');
  assert.equal(fallback.matchedBy, MATCHED_BY.DEFAULT);
});

test('inspectRequestCapabilities detects tools, json, and rough token estimate', () => {
  const caps = inspectRequestCapabilities({
    messages: [{ role: 'user', content: 'a'.repeat(400) }],
    response_format: { type: 'json_object' },
    tools: [{ type: 'function', function: { name: 'getStatus' } }],
  });
  assert.equal(caps.requiresTools, true);
  assert.equal(caps.requiresJson, true);
  assert.ok(caps.estimatedTokens >= 100);

  const plain = inspectRequestCapabilities({
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.equal(plain.requiresTools, false);
  assert.equal(plain.requiresJson, false);
  assert.equal(plain.estimatedTokens, 2);
});

test('taskRules with matchField: system ignore history in user/assistant/tool messages', () => {
  const cfg = {
    lanes: sampleConfig.lanes,
    taskRules: [
      { id: 'r-hourly', pattern: 'top-of-the-hour time check', matchField: 'system', lane: 'fast', label: 'generateHourlyTime', enabled: true },
    ],
  };

  const historyLeak = resolveRoute(cfg, {
    body: {
      model: 'gemini-3.1-flash-lite',
      messages: [
        { role: 'system', content: 'Perform one private music-editor review.' },
        { role: 'user', content: '(the top-of-the-hour time check aired here; its words are withheld)' },
        { role: 'assistant', content: 'top-of-the-hour time check already done' },
        { role: 'tool', content: 'top-of-the-hour time check' },
      ],
    },
  });
  assert.equal(historyLeak.matchedBy, MATCHED_BY.DEFAULT);
  assert.equal(historyLeak.selectedChannel.id, 'default-chat');
  assert.equal(historyLeak.taskHint, '');

  const sysHit = resolveRoute(cfg, {
    body: {
      model: 'gemini-3.1-flash-lite',
      messages: [
        { role: 'system', content: 'Deliver a brief top-of-the-hour time check.' },
        { role: 'user', content: 'It is 08:00.' },
      ],
    },
  });
  assert.equal(sysHit.matchedBy, MATCHED_BY.TASK_RULE);
  assert.equal(sysHit.selectedChannel.id, 'fast');
  assert.equal(sysHit.taskHint, 'generateHourlyTime');

  const devHit = resolveRoute(cfg, {
    body: {
      model: 'gemini-3.1-flash-lite',
      messages: [
        { role: 'developer', content: [{ type: 'text', text: 'Deliver a top-of-the-hour time check.' }] },
        { role: 'user', content: 'It is 09:00.' },
      ],
    },
  });
  assert.equal(devHit.matchedBy, MATCHED_BY.TASK_RULE);
  assert.equal(devHit.selectedChannel.id, 'fast');
});
