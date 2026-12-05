import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { DemoFeedbackProvider, SqliteFeedbackProvider } from '../src/feedback-provider.js';

test('demo provider exposes list, diagnosis and both similarity sections', async () => {
  const provider = new DemoFeedbackProvider();
  const list = await provider.listIssues();
  assert.equal(list.length, 4);
  assert.equal(list[0].userKey, 'demo-user-a');
  assert.equal(list[0].userVerified, true);
  const detail = await provider.getIssue('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(detail.diagnosis.status, 'confirmed');
  assert.equal(detail.diagnosis.category, 'CODE_DEFECT');
  assert.equal(detail.similarCurrentUser.length, 1);
  assert.equal(detail.similarOtherUsers.length, 1);
  assert.deepEqual(detail.similarUnknownIdentity, []);
  assert.equal(await provider.getIssue('missing'), null);
});

test('resolved Feedback user IDs restore same-user candidates and Chinese paraphrase matching', async () => {
  const provider = new DemoFeedbackProvider();
  const base = {
    userKey: null, userVerified: false, product: 'QoderWake', version: '1.2.9',
    createdAt: '2026-11-03T03:01:00+08:00', symptomKey: null, diagnosisGroup: '', diagnosis: null,
  };
  provider.issues = [
    { ...base, requestId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', description: '钉钉无法发起会话' },
    { ...base, requestId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', description: '钉钉无法发起会话' },
    { ...base, requestId: 'cccccccccccccccccccccccccccccccc', description: '钉钉对话启动失败' },
  ];
  const identityFor = () => ({ userId: '019fa240-d8d5-7e0d-a9ee-c3ce651e6ffb', userName: '266450' });
  const detail = await provider.getIssue('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { identityFor });
  assert.equal(detail.userVerified, true);
  assert.deepEqual(detail.similarCurrentUser.map((item) => item.requestId).sort(), [
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccccccccccc',
  ]);
  assert.ok(detail.similarCurrentUser.every((item) => item.relation === 'similar_symptom'));
  const unresolved = await provider.getIssue('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.deepEqual(unresolved.similarCurrentUser, []);
});

test('sqlite provider reads visible issues and latest diagnosis without writes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-provider-'));
  const path = join(directory, 'state.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE issues (
      request_id TEXT PRIMARY KEY, user_key TEXT, user_verified INTEGER,
      product TEXT, version TEXT, description TEXT, created_at TEXT,
      symptom_key TEXT, visible INTEGER, last_seen TEXT
    );
    CREATE TABLE jobs (
      job_id INTEGER PRIMARY KEY, case_key TEXT, status TEXT,
      thread_id TEXT, summary TEXT, created_at TEXT, finished_at TEXT
    );
    INSERT INTO issues VALUES (
      'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'u1', 1, 'QoderWake', '1.2.12',
      'synthetic issue', '2026-11-06T00:00:00+08:00', 'synthetic', 1,
      '2026-11-08T00:00:00+00:00'
    );
    INSERT INTO jobs VALUES (
      1, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'completed', 'session-1',
      '{"rootCause":"synthetic root","evidence":["evidence-1"]}',
      '2026-11-06T01:00:00+08:00', '2026-11-06T02:00:00+08:00'
    );
  `);
  db.close();
  const provider = new SqliteFeedbackProvider(path);
  try {
    const list = await provider.listIssues();
    assert.equal(list.length, 1);
    assert.equal(list[0].userKey, 'u1');
    assert.equal(list[0].userVerified, true);
    const detail = await provider.getIssue('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
    assert.equal(detail.diagnosis.rootCause, 'synthetic root');
    assert.equal(detail.diagnosis.sessionId, 'session-1');
    const snapshot = await provider.getSnapshotStatus();
    assert.equal(snapshot.visibleIssues, 1);
    assert.equal(snapshot.observedAt, '2026-11-08T00:00:00+00:00');
  } finally {
    await provider.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
