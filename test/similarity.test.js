import test from 'node:test';
import assert from 'node:assert/strict';
import { demoIssues } from '../src/demo-data.js';
import { similarIssues, similarity } from '../src/similarity.js';

test('Chinese failure paraphrases retain meaningful text similarity', () => {
  const left = { description: '钉钉无法发起会话', product: 'QoderWake' };
  const right = { description: '钉钉对话启动失败', product: 'QoderWake' };
  const result = similarity(left, right, { textOnly: true });
  assert.ok(result.textScore >= 0.12);
  assert.ok(result.score >= 0.35);
  assert.equal(result.relation, 'similar_symptom');
});

test('same verified user returns confirmed duplicate only with shared diagnosis group', () => {
  const [current] = demoIssues();
  const matches = similarIssues(current, demoIssues(), { sameUser: true });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].requestId, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  assert.equal(matches[0].relation, 'confirmed_same_cause');
});

test('other users are similarity candidates without becoming confirmed duplicates', () => {
  const [current] = demoIssues();
  const matches = similarIssues(current, demoIssues(), { sameUser: false });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].requestId, 'dddddddddddddddddddddddddddddddd');
  assert.equal(matches[0].relation, 'same_failure_stage');
});

test('unverified user identity never drives same-user grouping', () => {
  const [current, related] = demoIssues();
  const matches = similarIssues({ ...current, userVerified: false }, [{ ...related }], { sameUser: true });
  assert.deepEqual(matches, []);
});

test('unknown identities use text-only candidates without duplicate-close relations', () => {
  const [current, related] = demoIssues();
  const left = { ...current, userVerified: false, userKey: null };
  const right = { ...related, userVerified: false, userKey: null };
  const matches = similarIssues(left, [right], { sameUser: false, unknownIdentity: true });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].relation, 'similar_symptom');
  assert.ok(matches[0].textScore > 0);
  assert.deepEqual(similarIssues(left, [right], { sameUser: false }), []);
});

test('verified identity pairs are not duplicated in the unknown group', () => {
  const [current] = demoIssues();
  const matches = similarIssues(current, demoIssues(), { sameUser: false, unknownIdentity: true });
  assert.deepEqual(matches, []);
});
