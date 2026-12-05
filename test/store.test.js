import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { DashboardStore } from '../src/store.js';

test('existing actions table is migrated without deleting action history', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-store-'));
  const path = join(directory, 'dashboard.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE actions (
      id TEXT PRIMARY KEY, action_key TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
      primary_issue_id TEXT NOT NULL, target_ids TEXT NOT NULL, payload TEXT NOT NULL,
      status TEXT NOT NULL, waker_session_id TEXT, error_code TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO actions VALUES (
      'old-action', 'old-key', 'reply_email', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]', '{}', 'completed', NULL, NULL,
      '2026-11-08T00:00:00Z', '2026-11-08T00:00:00Z'
    );
  `);
  db.close();
  const store = new DashboardStore(path);
  try {
    assert.equal(store.get('old-action').status, 'completed');
    assert.equal(store.unreadUpdateSummary('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').hasUpdate, false);
    const columns = store.db.prepare('PRAGMA table_info(actions)').all().map((item) => item.name);
    assert.ok(columns.includes('diagnosis_result'));
    assert.ok(columns.includes('business_result'));
    assert.ok(columns.includes('diagnosed_at'));
    assert.ok(columns.includes('waker_id'));
    assert.equal(store.get('old-action').wakerId, null);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('terminal actions create persistent unread events and exact read receipts preserve concurrent updates', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-store-updates-'));
  const path = join(directory, 'dashboard.sqlite');
  const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  let store = new DashboardStore(path);
  try {
    const first = store.createPreview({
      actionKey: 'update-round-1', type: 'diagnose_issue', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    assert.equal(store.unreadUpdateSummary(issueId).hasUpdate, false);
    store.update(first.id, { status: 'executing' });
    assert.equal(store.unreadUpdateSummary(issueId).hasUpdate, false);
    store.update(first.id, { status: 'completed', diagnosisResult: { status: 'confirmed' } });
    const firstSummary = store.unreadUpdateSummary(issueId);
    assert.equal(firstSummary.hasUpdate, true);
    assert.equal(firstSummary.updateCount, 1);
    assert.equal(firstSummary.latestUpdateStage, 'diagnosis');
    assert.deepEqual(firstSummary.updateEventKeys, [`${first.id}:completed`]);
    const second = store.createPreview({
      actionKey: 'update-round-2', type: 'dispatch_bugfix', primaryIssueId: issueId,
      targetIds: [issueId], payload: {}, roundNo: 2,
    });
    store.update(second.id, { status: 'failed' });
    const remaining = store.markUpdatesRead(issueId, firstSummary.updateEventKeys);
    assert.equal(remaining.updateCount, 1);
    assert.equal(remaining.latestUpdateStage, 'bugfix');
    assert.deepEqual(remaining.updateEventKeys, [`${second.id}:failed`]);
    assert.equal(store.markUpdatesRead('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', remaining.updateEventKeys).hasUpdate, false);
    assert.equal(store.unreadUpdateSummary(issueId).hasUpdate, true);
    store.close();
    store = new DashboardStore(path);
    assert.deepEqual(store.unreadUpdateSummary(issueId).updateEventKeys, [`${second.id}:failed`]);
    store.markUpdatesRead(issueId, remaining.updateEventKeys);
    assert.equal(store.unreadUpdateSummary(issueId).hasUpdate, false);
    store.close();
    store = new DashboardStore(path);
    assert.equal(store.unreadUpdateSummary(issueId).hasUpdate, false);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('bugfix Session association is persisted and unique across issues', () => {
  const store = new DashboardStore();
  try {
    const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const action = store.createPreview({
      actionKey: 'bugfix-association', type: 'dispatch_bugfix', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    store.update(action.id, {
      status: 'executing', wakerSessionId: 'bugfix-session', wakerId: 'bugfix-waker',
    });
    assert.equal(store.bugfixBySession('bugfix-session').id, action.id);
    assert.equal(store.latestBugfixAction(issueId).wakerId, 'bugfix-waker');
    assert.equal(store.bugfixBySession('missing-session'), null);
  } finally {
    store.close();
  }
});

test('round and parent action fields migrate with defaults and nextRound increments per type', () => {
  const store = new DashboardStore();
  try {
    const issueId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const first = store.createPreview({
      actionKey: 'round-1', type: 'dispatch_bugfix', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    assert.equal(first.roundNo, 1);
    assert.equal(first.parentActionId, null);
    const second = store.createPreview({
      actionKey: 'round-2', type: 'dispatch_bugfix', primaryIssueId: issueId,
      targetIds: [issueId], payload: {}, roundNo: store.nextRound(issueId, 'dispatch_bugfix'),
      parentActionId: 'parent-action',
    });
    assert.equal(second.roundNo, 2);
    assert.equal(second.parentActionId, 'parent-action');
    assert.equal(store.nextRound(issueId, 'dispatch_cr'), 1);
    const cr = store.createPreview({
      actionKey: 'cr-1', type: 'dispatch_cr', primaryIssueId: issueId,
      targetIds: [issueId], payload: {}, parentActionId: second.id,
    });
    store.update(cr.id, { wakerSessionId: 'cr-session' });
    assert.equal(store.latestCrAction(issueId).id, cr.id);
    assert.equal(store.crBySession('cr-session').id, cr.id);
    assert.deepEqual(store.actionsForIssue(issueId, 'dispatch_cr').map((item) => item.id), [cr.id]);
    assert.equal(store.actionsForIssue(issueId).length, 3);
  } finally {
    store.close();
  }
});

test('claimStart atomically claims only previewed actions once', () => {
  const store = new DashboardStore();
  try {
    const issueId = 'cccccccccccccccccccccccccccccccc';
    const action = store.createPreview({
      actionKey: 'claim-once', type: 'diagnose_issue', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    assert.equal(store.claimStart(action.id), true);
    assert.equal(store.get(action.id).status, 'executing');
    assert.equal(store.claimStart(action.id), false);
    assert.equal(store.claimStart('missing-action'), false);
  } finally {
    store.close();
  }
});

test('pipeline settings default to main branch and CR waker and persist updates', () => {
  const store = new DashboardStore();
  try {
    const initial = store.getSettings();
    assert.equal(initial.bugfixBaseBranch, 'main');
    assert.equal(initial.crWakerId, 'a0dfb461ea0e');
    assert.equal(initial.notifyWorkNo, '400394');
    assert.equal(initial.autoDispatchBugfix, false);
    const updated = store.updateSettings({ bugfixBaseBranch: 'release/20261110' });
    assert.equal(updated.bugfixBaseBranch, 'release/20261110');
    assert.equal(updated.crWakerId, 'a0dfb461ea0e');
    assert.equal(store.getSettings().bugfixBaseBranch, 'release/20261110');
  } finally {
    store.close();
  }
});

test('notification reservation is deduplicated and status transitions persist', () => {
  const store = new DashboardStore();
  try {
    const issueId = 'dddddddddddddddddddddddddddddddd';
    const input = {
      dedupeKey: 'diagnosis:done:action-1', issueId, stage: 'diagnosis', kind: 'diagnosis_unlocated',
      payload: { text: '未定位' }, recipientWorkNo: '400394',
    };
    const first = store.reserveNotification(input);
    assert.equal(first.created, true);
    assert.equal(first.notification.status, 'reserved');
    const second = store.reserveNotification(input);
    assert.equal(second.created, false);
    assert.equal(second.notification.id, first.notification.id);
    const sent = store.updateNotification(first.notification.id, { status: 'sent', dwsMsgId: 'msg-1' });
    assert.equal(sent.status, 'sent');
    assert.equal(sent.dwsMsgId, 'msg-1');
    assert.equal(store.notificationByKey(input.dedupeKey).status, 'sent');
    const unknown = store.updateNotification(first.notification.id, { status: 'unknown', errorCode: 'DWS_RECEIPT_UNKNOWN' });
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.errorCode, 'DWS_RECEIPT_UNKNOWN');
  } finally {
    store.close();
  }
});

test('live Issue assignee fields migrate without losing state and unknown ownership stays null', () => {

  const directory = mkdtempSync(join(tmpdir(), 'dashboard-store-live-'));
  const path = join(directory, 'dashboard.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE live_issue_states (
      request_id TEXT PRIMARY KEY, issue_status TEXT NOT NULL, process_state TEXT,
      process_result TEXT, gmt_modified TEXT, synced_at TEXT NOT NULL
    );
    INSERT INTO live_issue_states VALUES (
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'pending', NULL, NULL, NULL, '2026-11-10T00:00:00Z'
    );
  `);
  db.close();
  const store = new DashboardStore(path);
  try {
    const columns = store.db.prepare('PRAGMA table_info(live_issue_states)').all().map((item) => item.name);
    assert.ok(columns.includes('assigned_to_work_no'));
    assert.ok(columns.includes('assigned_to_name'));
    const existing = store.liveIssue('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(existing.issueStatus, 'pending');
    assert.equal(existing.assignedToWorkNo, null);
    assert.equal(existing.assignedToName, null);
    const saved = store.saveLiveIssue({
      requestId: existing.requestId, issueStatus: 'processing', processState: null, processResult: null,
      gmtModified: null, assignedToWorkNo: '500000', assignedToName: '新处理人',
    });
    assert.equal(saved.assignedToWorkNo, '500000');
    assert.equal(saved.assignedToName, '新处理人');
    const unknown = store.saveLiveIssue({
      requestId: existing.requestId, issueStatus: 'processing', processState: null, processResult: null, gmtModified: null,
    });
    assert.equal(unknown.assignedToWorkNo, null);
    assert.equal(unknown.assignedToName, null);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
