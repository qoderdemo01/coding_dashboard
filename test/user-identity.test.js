import test from 'node:test';
import assert from 'node:assert/strict';
import { DashboardStore } from '../src/store.js';
import { FeedbackUserResolver } from '../src/user-identity.js';
import { isContentUserName } from '../src/feedback-live.js';

test('Feedback user resolver deduplicates lookups and persists ID, name and content-user classification', async () => {
  const store = new DashboardStore();
  const resolver = new FeedbackUserResolver(store);
  const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const identity = {
    userId: 'e69b3035-0177-44a7-9b24-2d9495bb67c1',
    userName: 'AI00002813',
    isContentUser: true,
  };
  let calls = 0;
  resolver.fetchUserIdentity = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return identity;
  };
  try {
    const [first, second] = await Promise.all([resolver.getUserIdentity(issueId), resolver.getUserIdentity(issueId)]);
    assert.deepEqual(first, identity);
    assert.deepEqual(second, identity);
    assert.equal(calls, 1);
    assert.equal(await resolver.getUserId(issueId), identity.userId);
    assert.equal(calls, 1);
    assert.deepEqual(store.cachedUserIdentity(issueId), identity);
    assert.ok(store.db.prepare('PRAGMA table_info(user_identities)').all().some((item) => item.name === 'user_name'));
  } finally {
    store.close();
  }
});

test('Feedback user resolver rejects invalid issues and uses a bounded failure cache', async () => {
  const store = new DashboardStore();
  const resolver = new FeedbackUserResolver(store);
  try {
    await assert.rejects(resolver.getUserId('invalid'), /INVALID_PRIMARY_ISSUE/);
    resolver.fetchUserIdentity = async () => { throw new Error('synthetic failure'); };
    const issueId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    await assert.rejects(resolver.getUserId(issueId), /USER_ID_UNAVAILABLE/);
    assert.ok(resolver.failures.has(issueId));
    await assert.rejects(resolver.getUserId(issueId), /USER_ID_UNAVAILABLE/);
  } finally {
    store.close();
  }
});

test('content-user classification accepts only six digits or AI plus eight digits', () => {
  for (const name of ['247255', '000000', 'AI00002813']) assert.equal(isContentUserName(name), true);
  for (const name of ['73424', '1234567', 'ai00002813', 'AI0000281', 'AI000028139', 'AI00002813x', ' 247255 ', null]) {
    assert.equal(isContentUserName(name), false);
  }
});

test('resolver backfills a user name when an older cache contains only the user ID', async () => {
  const store = new DashboardStore();
  const issueId = 'cccccccccccccccccccccccccccccccc';
  const identity = { userId: 'cached-user', userName: '247255', isContentUser: true };
  store.rememberUserId(issueId, identity.userId);
  const resolver = new FeedbackUserResolver(store);
  let calls = 0;
  resolver.fetchUserIdentity = async () => { calls += 1; return identity; };
  try {
    assert.deepEqual(await resolver.getUserIdentity(issueId), identity);
    assert.equal(calls, 1);
    assert.deepEqual(store.cachedUserIdentity(issueId), identity);
  } finally {
    store.close();
  }
});
