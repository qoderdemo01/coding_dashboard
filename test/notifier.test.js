import test from 'node:test';
import assert from 'node:assert/strict';
import { DashboardStore } from '../src/store.js';
import { DwsNotifier } from '../src/notifier.js';
import { ActionService } from '../src/actions.js';
import { DemoFeedbackProvider } from '../src/feedback-provider.js';
import { MockWakerAdapter } from '../src/waker-adapter.js';

const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const actionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function mockSender({ match = true, failSend = false } = {}) {
  return {
    sent: [],
    resolved: [],
    async resolveUserId(workNo) {
      this.resolved.push(workNo);
      return `user-${workNo}`;
    },
    async sendDirectMessage(message) {
      if (failSend) throw new Error('timeout');
      this.sent.push(message);
      return { messageId: 'msg-1' };
    },
    async listDirectMessages() {
      return match ? [{ content: this.sent.map((item) => item.content).join('\n') }] : [];
    },
  };
}

function diagnosisAction(overrides = {}) {
  return {
    id: actionId,
    type: 'diagnose_issue',
    primaryIssueId: issueId,
    status: 'completed',
    diagnosisResult: {
      status: 'unlocated',
      rootCause: '【修复：修复待核验】【复现：未进行】未定位',
      confidence: 'low',
      category: 'OTHER',
      evidence: [],
      missingMaterials: ['【材料】日志｜【操作】补充｜【用途】定位'],
    },
    ...overrides,
  };
}

test('unlocated diagnosis notifies once with session link and verifies receipt', async () => {
  const store = new DashboardStore();
  const sender = mockSender();
  const notifier = new DwsNotifier(store, sender);
  try {
    const first = await notifier.onActionCompleted(diagnosisAction());
    assert.equal(first.status, 'sent');
    assert.equal(first.kind, 'diagnosis_unlocated');
    assert.equal(sender.sent.length, 1);
    assert.match(sender.sent[0].content, /诊断未定位根因/);
    assert.match(sender.sent[0].content, /diagnosis-session\/open/);
    assert.match(sender.sent[0].content, /\[#aaaaaaaa\]/);
    assert.deepEqual(sender.resolved, ['400394']);
    const again = await notifier.onActionCompleted(diagnosisAction());
    assert.equal(again.status, 'sent');
    assert.equal(sender.sent.length, 1);
  } finally {
    store.close();
  }
});

test('fixed diagnosis asks for dashboard email confirmation instead of auto sending', async () => {
  const store = new DashboardStore();
  const sender = mockSender();
  const notifier = new DwsNotifier(store, sender);
  try {
    const result = await notifier.onActionCompleted(diagnosisAction({
      diagnosisResult: {
        status: 'confirmed', rootCause: '【修复：已修复】【复现：未进行】已有修复',
        confidence: 'high', category: 'CODE_DEFECT', evidence: [], missingMaterials: [],
      },
    }));
    assert.equal(result.kind, 'diagnosis_fixed_email');
    assert.match(sender.sent[0].content, /确认后再发送（不会自动发送）/);
  } finally {
    store.close();
  }
});

test('unverified receipt becomes unknown and is never resent automatically', async () => {
  const store = new DashboardStore();
  const sender = mockSender({ match: false });
  const notifier = new DwsNotifier(store, sender);
  try {
    const first = await notifier.onActionCompleted(diagnosisAction());
    assert.equal(first.status, 'unknown');
    assert.equal(first.errorCode, 'DWS_RECEIPT_UNKNOWN');
    const again = await notifier.onActionCompleted(diagnosisAction());
    assert.equal(again.status, 'unknown');
    assert.equal(sender.sent.length, 1);
  } finally {
    store.close();
  }
});

test('send failure stays unknown and disabled notifier skips delivery', async () => {
  const store = new DashboardStore();
  const sender = mockSender({ failSend: true });
  const notifier = new DwsNotifier(store, sender);
  try {
    const result = await notifier.onActionCompleted(diagnosisAction());
    assert.equal(result.status, 'unknown');
    assert.equal(result.errorCode, 'DWS_SEND_UNKNOWN');
    const disabled = new DwsNotifier(store, sender, { enabled: false });
    assert.equal(await disabled.onActionCompleted(diagnosisAction()), null);
  } finally {
    store.close();
  }
});

test('bugfix blocked and CR non_blocking notifications carry reason and reviewer', async () => {
  const store = new DashboardStore();
  const sender = mockSender();
  const notifier = new DwsNotifier(store, sender);
  try {
    const blocked = await notifier.onActionCompleted({
      id: actionId, type: 'dispatch_bugfix', primaryIssueId: issueId, status: 'completed',
      businessResult: { outcome: 'blocked', blockedReason: '2 个测试未过' },
    });
    assert.equal(blocked.kind, 'bugfix_blocked');
    assert.match(sender.sent[0].content, /2 个测试未过/);
    const cr = await notifier.onActionCompleted({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', type: 'dispatch_cr', primaryIssueId: issueId,
      status: 'completed', payload: { reviewerWorkNo: '500000' },
      businessResult: { verdict: 'non_blocking', findings: [], reviewedSha: 'abc', summary: '' },
    });
    assert.equal(cr.kind, 'cr_non_blocking');
    assert.equal(cr.recipientWorkNo, '500000');
    assert.deepEqual(sender.resolved, ['400394', '500000']);
    assert.match(sender.sent[1].content, /第二次人工 CR/);
  } finally {
    store.close();
  }
});

test('action service triggers notifier after a structured bugfix completion', async () => {
  const store = new DashboardStore();
  const adapter = new MockWakerAdapter();
  const provider = new DemoFeedbackProvider();
  const sender = mockSender();
  const notifier = new DwsNotifier(store, sender);
  const actions = new ActionService(store, adapter, provider, { notifier });
  try {
    const preview = actions.preview({
      type: 'dispatch_bugfix', primaryIssueId: issueId, targetIds: [issueId],
      payload: { diagnosisSummary: '根因与证据' },
    });
    await actions.confirm(preview.id, { confirmedByUser: true });
    await new Promise((resolve) => setTimeout(resolve, 35));
    const completed = await actions.refresh(preview.id);
    assert.equal(completed.status, 'completed');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const saved = store.notificationByKey(`dispatch_bugfix:${preview.id}:completed`);
    assert.equal(saved.status, 'sent');
    assert.equal(saved.kind, 'bugfix_fix_ready');
    assert.equal(sender.sent.length, 1);
    assert.match(sender.sent[0].content, /https:\/\/mock.mr\/1/);
  } finally {
    store.close();
  }
});

test('CR notification downgrades stale or SHA-mismatched verdicts to attention', async () => {
  const store = new DashboardStore();
  const sender = mockSender();
  const notifier = new DwsNotifier(store, sender);
  try {
    const bugfix = store.createPreview({
      actionKey: 'notify-fix', type: 'dispatch_bugfix', primaryIssueId: issueId,
      targetIds: [issueId], payload: { diagnosisSummary: '根因' },
    });
    store.update(bugfix.id, {
      status: 'completed', wakerSessionId: 'fix-session',
      businessResult: { outcome: 'fix_ready', branch: 'fix/x', commits: ['aaa111'], mrUrl: 'https://mr/1' },
    });
    const result = await notifier.onActionCompleted({
      id: actionId, type: 'dispatch_cr', primaryIssueId: issueId, status: 'completed',
      parentActionId: bugfix.id, payload: {},
      businessResult: { verdict: 'non_blocking', findings: [], reviewedSha: 'bbb222', summary: '' },
    });
    assert.equal(result.kind, 'cr_attention');
    assert.match(sender.sent[0].content, /不采用其 non_blocking 结论/);
    assert.match(sender.sent[0].content, /SHA_MISMATCH/);
  } finally {
    store.close();
  }
});

test('recover reconciles reserved records and backfills missing notifications once', async () => {
  const store = new DashboardStore();
  const sender = mockSender();
  const notifier = new DwsNotifier(store, sender);
  try {
    const action = diagnosisAction();
    const { notification } = store.reserveNotification({
      dedupeKey: `diagnose_issue:${action.id}:completed`,
      issueId, stage: 'diagnosis', kind: 'diagnosis_unlocated',
      payload: { title: 't', text: '历史内容 [#aaaaaaaa]' }, recipientWorkNo: '400394',
    });
    assert.equal(notification.status, 'reserved');
    sender.listDirectMessages = async () => [{ content: '历史内容 [#aaaaaaaa]' }];
    const recovered = await notifier.recover();
    assert.equal(store.notificationByKey(notification.dedupeKey).status, 'sent');
    assert.equal(sender.sent.length, 0);
    assert.ok(recovered.rechecked >= 1);
    await notifier.recover();
    assert.equal(sender.sent.length, 0);
  } finally {
    store.close();
  }
});

test('recover backfills a completed action that has no reserved notification', async () => {
  const store = new DashboardStore();
  const sender = mockSender();
  const notifier = new DwsNotifier(store, sender);
  try {
    const action = store.createPreview({
      actionKey: 'recover-diagnosis', type: 'diagnose_issue', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    store.update(action.id, {
      status: 'completed',
      diagnosisResult: {
        status: 'unlocated', rootCause: '【修复：修复待核验】【复现：未进行】未定位',
        confidence: 'low', category: 'OTHER', evidence: [], missingMaterials: [],
      },
    });
    await notifier.recover();
    assert.equal(sender.sent.length, 1);
    const saved = store.notificationByKey(`diagnose_issue:${action.id}:completed`);
    assert.equal(saved.status, 'sent');
    await notifier.recover();
    assert.equal(sender.sent.length, 1);
  } finally {
    store.close();
  }
});
