import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { MockFeedbackAiProvider } from '../src/feedback-ai.js';
import { DemoFeedbackProvider } from '../src/feedback-provider.js';
import { DashboardStore } from '../src/store.js';
import { MockWakerAdapter } from '../src/waker-adapter.js';

async function withServer(run, { userResolver, liveIssueProvider, emailRecordProvider } = {}) {
  const provider = new DemoFeedbackProvider();
  const store = new DashboardStore();
  const adapter = new MockWakerAdapter();
  const aiProvider = new MockFeedbackAiProvider();
  const verifiedLive = async (requestId) => ({
    requestId, issueStatus: 'resolved', processState: 1, processResult: null, gmtModified: null,
  });
  const verifiedEmails = async (requestId) => [{
    id: 'mock-email-record', requestId, status: 1, successfullySent: true,
    subject: '进展', triggerSceneCode: 'issue_manual_reply', emailDate: '2026-11-09T12:00:00+08:00',
  }];
  const server = createApp({
    provider, store, adapter, aiProvider, userResolver,
    liveIssueProvider: liveIssueProvider ?? verifiedLive,
    emailRecordProvider: emailRecordProvider ?? verifiedEmails,
    consoleOrigin: 'http://console.test',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try { await run(`http://127.0.0.1:${port}`, adapter, store); }
  finally { await new Promise((resolve) => server.close(resolve)); store.close(); }
}

const reply = {
  type: 'reply_email',
  primaryIssueId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  targetIds: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
  payload: { category: 'CODE_DEFECT', emailSubject: '进展', emailBody: '正在排查' },
};

test('HTTP API serves health, list, detail and Feedback styled application', async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/api/health`).then((res) => res.json());
    assert.equal(health.wakerMode, 'mock');
    assert.equal(health.snapshot.visibleIssues, 4);
    assert.ok(health.snapshot.observedAt);
    const list = await fetch(`${base}/api/issues`).then((res) => res.json());
    assert.equal(list.items.length, 4);
    const detail = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`).then((res) => res.json());
    assert.equal(detail.similarCurrentUser.length, 1);
    assert.ok(Array.isArray(detail.similarUnknownIdentity));
    const ai = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/ai-analysis`).then((res) => res.json());
    assert.equal(ai.status, 'available');
    assert.match(ai.content, /Mock Feedback AI/);
    const missingAi = await fetch(`${base}/api/issues/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/ai-analysis`).then((res) => res.json());
    assert.equal(missingAi.status, 'not_found');
    const html = await fetch(base).then((res) => res.text());
    assert.match(html, /问题诊断工作台/);
    assert.match(html, /id="confirm-dialog"/);
  });
});

test('preview, confirmation and asynchronous status are available over HTTP', async () => {
  await withServer(async (base, adapter) => {
    const preview = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reply),
    }).then((res) => res.json());
    assert.equal(preview.status, 'previewed');
    assert.equal(adapter.created.length, 0);
    const confirmed = await fetch(`${base}/api/actions/${preview.id}/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmedByUser: true }),
    }).then((res) => res.json());
    assert.equal(confirmed.status, 'executing');
    await new Promise((resolve) => setTimeout(resolve, 35));
    const completed = await fetch(`${base}/api/actions/${preview.id}`).then((res) => res.json());
    assert.equal(completed.status, 'completed');
    assert.equal(completed.businessResult.email.recordId, 'mock-email-record');
    assert.equal(completed.businessResult.completion.status, 'resolved');
  });
});

test('Issue update API exposes terminal unread results and acknowledges only displayed events', async () => {
  await withServer(async (base, adapter, store) => {
    const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const first = store.createPreview({
      actionKey: 'api-update-diagnosis', type: 'diagnose_issue', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    store.update(first.id, { status: 'executing' });
    let list = await fetch(`${base}/api/issues`).then((res) => res.json());
    assert.equal(list.items.find((item) => item.requestId === issueId).hasUpdate, false);
    store.update(first.id, { status: 'completed', diagnosisResult: { status: 'confirmed' } });
    list = await fetch(`${base}/api/issues`).then((res) => res.json());
    assert.equal(list.items.find((item) => item.requestId === issueId).hasUpdate, true);
    const detail = await fetch(`${base}/api/issues/${issueId}`).then((res) => res.json());
    assert.deepEqual(detail.updateEventKeys, [`${first.id}:completed`]);
    const second = store.createPreview({
      actionKey: 'api-update-bugfix', type: 'dispatch_bugfix', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    store.update(second.id, { status: 'failed' });
    const acknowledged = await fetch(`${base}/api/issues/${issueId}/updates/read`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventKeys: detail.updateEventKeys }),
    }).then((res) => res.json());
    assert.equal(acknowledged.hasUpdate, true);
    assert.deepEqual(acknowledged.updateEventKeys, [`${second.id}:failed`]);
    const updates = await fetch(`${base}/api/issue-updates`).then((res) => res.json());
    assert.equal(updates.updates[issueId].latestUpdateStage, 'bugfix');
    const invalid = await fetch(`${base}/api/issues/${issueId}/updates/read`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventKeys: ['bad'] }),
    });
    assert.equal(invalid.status, 400);
    const remaining = await fetch(`${base}/api/issues/${issueId}/updates/read`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventKeys: acknowledged.updateEventKeys }),
    }).then((res) => res.json());
    assert.equal(remaining.hasUpdate, false);
    assert.equal(remaining.updateCount, 0);
  });
});

test('HTTP email draft API reuses diagnosis Sessions and supports the Feedback AI fallback', async () => {
  await withServer(async (base, adapter) => {
    const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const started = await fetch(`${base}/api/issues/${issueId}/email-draft`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: 'CODE_DEFECT' }),
    }).then((res) => res.json());
    assert.equal(started.status, 'executing');
    assert.equal(started.type, 'generate_email');
    assert.equal(adapter.created.length, 0);
    assert.equal(adapter.resumed.length, 1);
    const fallback = await fetch(`${base}/api/issues/dddddddddddddddddddddddddddddddd/email-draft`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: 'CODE_DEFECT' }),
    }).then((res) => res.json());
    assert.equal(fallback.status, 'completed');
    assert.equal(fallback.businessResult.source, 'feedback_ai');
    assert.equal(adapter.created.length, 0);
    assert.equal(adapter.resumed.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 35));
    const completed = await fetch(`${base}/api/email-drafts/${started.id}`).then((res) => res.json());
    assert.equal(completed.status, 'completed');
    assert.equal(completed.businessResult.source, 'diagnosis_session');
    assert.equal(completed.businessResult.sessionId, started.wakerSessionId);
    const missing = await fetch(`${base}/api/issues/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/email-draft`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: 'CODE_DEFECT' }),
    });
    assert.equal(missing.status, 409);
    assert.deepEqual(await missing.json(), { error: 'AI_REPORT_NOT_FOUND' });
    const invalid = await fetch(`${base}/api/issues/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/email-draft`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: 'NOT_A_CATEGORY' }),
    });
    assert.equal(invalid.status, 400);
  });
});

test('executing diagnosis is exposed as an active task without creating a duplicate', async () => {
  await withServer(async (base, adapter) => {
    const input = {
      type: 'diagnose_issue',
      primaryIssueId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      targetIds: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
      payload: {},
    };
    const preview = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }).then((res) => res.json());
    const confirmed = await fetch(`${base}/api/actions/${preview.id}/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmedByUser: true }),
    }).then((res) => res.json());
    adapter.sessions.get(confirmed.wakerSessionId).createdAt = Date.now() + 10_000;
    const detail = await fetch(`${base}/api/issues/${input.primaryIssueId}`).then((res) => res.json());
    assert.equal(detail.activeAction.id, confirmed.id);
    assert.equal(detail.activeAction.status, 'executing');
    assert.equal(detail.activeAction.wakerSessionId, confirmed.wakerSessionId);
    const list = await fetch(`${base}/api/issues`).then((res) => res.json());
    assert.equal(list.items.find((item) => item.requestId === input.primaryIssueId).diagnosisStatus, 'active');
    const repeated = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }).then((res) => res.json());
    assert.equal(repeated.id, confirmed.id);
    assert.equal(adapter.created.length, 1);
  });
});

test('diagnosis preview automatically recovers a completed original Session after a temporary read failure', async () => {
  await withServer(async (base, adapter) => {
    const input = {
      type: 'diagnose_issue',
      primaryIssueId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      targetIds: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
      payload: {},
    };
    const postPreview = () => fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }).then((res) => res.json());
    const preview = await postPreview();
    const confirmed = await fetch(`${base}/api/actions/${preview.id}/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmedByUser: true }),
    }).then((res) => res.json());
    adapter.getSession = async () => { throw new Error('temporary session read failure'); };
    let unknown;
    for (const expectedStatus of ['executing', 'executing', 'unknown']) {
      unknown = await fetch(`${base}/api/actions/${preview.id}`).then((res) => res.json());
      assert.equal(unknown.status, expectedStatus);
    }
    assert.equal(unknown.errorCode, 'WAKER_RUN_UNKNOWN');
    adapter.getSession = async () => ({ status: 'completed', raw: { agentId: adapter.diagnosisWakerId } });
    const recovered = await postPreview();
    assert.equal(recovered.id, preview.id);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.wakerSessionId, confirmed.wakerSessionId);
    assert.equal(recovered.diagnosisResult.rootCause, 'Mock Waker 已完成结构化诊断，真实根因需在 Real Waker 模式核验。');
    assert.equal(adapter.created.length, 1);
    assert.equal(adapter.resumed.length, 0);
  });
});

test('diagnosis result is returned through issue detail and list APIs', async () => {
  await withServer(async (base) => {
    const input = {
      type: 'diagnose_issue',
      primaryIssueId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      targetIds: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
      payload: {},
    };
    const preview = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }).then((res) => res.json());
    await fetch(`${base}/api/actions/${preview.id}/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmedByUser: true }),
    }).then((res) => res.json());
    await new Promise((resolve) => setTimeout(resolve, 35));
    const action = await fetch(`${base}/api/actions/${preview.id}`).then((res) => res.json());
    assert.equal(action.status, 'completed');
    assert.equal(action.diagnosisResult.status, 'confirmed');
    assert.equal(action.diagnosisResult.category, 'CODE_DEFECT');
    const detail = await fetch(`${base}/api/issues/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`).then((res) => res.json());
    assert.equal(detail.diagnosis.sessionId, action.wakerSessionId);
    assert.equal(detail.diagnosis.category, 'CODE_DEFECT');
    assert.equal(detail.diagnosis.diagnosedAt, action.diagnosedAt);
    const list = await fetch(`${base}/api/issues`).then((res) => res.json());
    assert.equal(list.items.find((item) => item.requestId === input.primaryIssueId).diagnosisStatus, 'confirmed');
  });
});

test('Console Session claim is idempotent, rejects conflicts and writes structured diagnosis results', async () => {
  await withServer(async (base, adapter) => {
    const issueId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const sessionId = randomUUID();
    adapter.sessions.set(sessionId, { createdAt: Date.now() + 10_000, status: 'running', request: {} });
    const post = (path, payload) => fetch(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const claimResponse = await post('/api/diagnosis-sessions/claim', { issueId, sessionId });
    assert.equal(claimResponse.status, 200);
    const claimed = await claimResponse.json();
    assert.equal(claimed.status, 'executing');
    assert.equal(claimed.wakerSessionId, sessionId);
    const repeated = await post('/api/diagnosis-sessions/claim', { issueId, sessionId }).then((res) => res.json());
    assert.equal(repeated.id, claimed.id);
    const active = await fetch(`${base}/api/issues/${issueId}`).then((res) => res.json());
    assert.equal(active.activeAction.id, claimed.id);
    const otherSessionId = randomUUID();
    adapter.sessions.set(otherSessionId, { createdAt: Date.now() + 10_000, status: 'running', request: {} });
    const conflict = await post('/api/diagnosis-sessions/claim', { issueId, sessionId: otherSessionId });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, 'DIAGNOSIS_SESSION_CONFLICT');
    const result = {
      status: 'confirmed', rootCause: 'Console Session 已定位根因', confidence: '高', category: 'CODE_DEFECT',
      evidence: ['结构化证据'], missingMaterials: [],
    };
    const unclaimed = await post('/api/diagnosis-sessions/complete', { issueId, sessionId: otherSessionId, result });
    assert.equal(unclaimed.status, 404);
    assert.equal((await unclaimed.json()).error, 'DIAGNOSIS_SESSION_NOT_CLAIMED');
    const completed = await post('/api/diagnosis-sessions/complete', { issueId, sessionId, result }).then((res) => res.json());
    assert.equal(completed.status, 'completed');
    assert.equal(completed.diagnosisResult.sessionId, sessionId);
    const completedAgain = await post('/api/diagnosis-sessions/complete', { issueId, sessionId, result }).then((res) => res.json());
    assert.equal(completedAgain.id, claimed.id);
    const detail = await fetch(`${base}/api/issues/${issueId}`).then((res) => res.json());
    assert.equal(detail.diagnosis.rootCause, result.rootCause);
    assert.equal(detail.activeAction, undefined);
    const foreignSessionId = randomUUID();
    adapter.sessions.set(foreignSessionId, { createdAt: Date.now() + 10_000, status: 'running', request: { agentId: 'other-waker' } });
    const foreign = await post('/api/diagnosis-sessions/claim', { issueId, sessionId: foreignSessionId });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json()).error, 'WAKER_SESSION_OWNER_MISMATCH');
  });
});

test('diagnosis Session link redirects to the verified Console conversation without running Waker', async () => {
  await withServer(async (base, adapter) => {
    const response = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/diagnosis-session/open`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const target = new URL(response.headers.get('location'));
    assert.equal(target.origin, 'http://console.test');
    assert.equal(target.pathname, '/conversations/qs_demo_diagnosis_session_a');
    assert.equal(target.searchParams.get('waker'), adapter.diagnosisWakerId);
    assert.equal(target.searchParams.get('sid'), 'demo-diagnosis-session-a');
    assert.equal(target.searchParams.get('sidePanel'), 'history');
    assert.equal(target.searchParams.get('historyTab'), 'task');
    assert.equal(adapter.created.length, 0);
    assert.equal(adapter.resumed.length, 0);
    const missing = await fetch(`${base}/api/issues/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/diagnosis-session/open`, { redirect: 'manual' });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'DIAGNOSIS_SESSION_NOT_FOUND');
  });
});

test('Console Session redirect rejects foreign or incomplete Session coordinates', async () => {
  await withServer(async (base, adapter) => {
    adapter.getSession = async () => ({ status: 'completed', raw: { agentId: 'other-waker', remoteSessionId: 'qs_other' } });
    const foreign = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/diagnosis-session/open`, { redirect: 'manual' });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json()).error, 'WAKER_SESSION_OWNER_MISMATCH');
    adapter.getSession = async () => ({ status: 'completed', raw: { agentId: adapter.diagnosisWakerId } });
    const incomplete = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/diagnosis-session/open`, { redirect: 'manual' });
    assert.equal(incomplete.status, 409);
    assert.equal((await incomplete.json()).error, 'CONSOLE_SESSION_UNAVAILABLE');
    assert.equal(adapter.created.length, 0);
    assert.equal(adapter.resumed.length, 0);
  });
});

test('existing Bugfix Session can be claimed without redispatch and rejects wrong owners or conflicts', async () => {
  await withServer(async (base, adapter) => {
    const issueId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const otherIssueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const sessionId = randomUUID();
    adapter.sessions.set(sessionId, {
      createdAt: Date.now() + 10_000, status: 'running', request: { target: 'bugfix' },
    });
    const post = (path, payload) => fetch(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const claimedResponse = await post('/api/bugfix-sessions/claim', { issueId, sessionId });
    assert.equal(claimedResponse.status, 200);
    const claimed = await claimedResponse.json();
    assert.equal(claimed.type, 'dispatch_bugfix');
    assert.equal(claimed.status, 'executing');
    assert.equal(claimed.wakerSessionId, sessionId);
    assert.equal(claimed.wakerId, adapter.bugfixWakerId);
    const repeated = await post('/api/bugfix-sessions/claim', { issueId, sessionId }).then((res) => res.json());
    assert.equal(repeated.id, claimed.id);
    const detail = await fetch(`${base}/api/issues/${issueId}`).then((res) => res.json());
    assert.equal(detail.bugfixAction.id, claimed.id);
    assert.equal(detail.bugfixAction.wakerId, adapter.bugfixWakerId);
    const otherIssue = await post('/api/bugfix-sessions/claim', { issueId: otherIssueId, sessionId });
    assert.equal(otherIssue.status, 409);
    assert.equal((await otherIssue.json()).error, 'BUGFIX_SESSION_CONFLICT');
    const otherSessionId = randomUUID();
    adapter.sessions.set(otherSessionId, {
      createdAt: Date.now() + 10_000, status: 'running', request: { target: 'bugfix' },
    });
    const conflict = await post('/api/bugfix-sessions/claim', { issueId, sessionId: otherSessionId });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, 'BUGFIX_SESSION_CONFLICT');
    const foreignSessionId = randomUUID();
    adapter.sessions.set(foreignSessionId, {
      createdAt: Date.now() + 10_000, status: 'running', request: { target: 'diagnosis' },
    });
    const foreign = await post('/api/bugfix-sessions/claim', { issueId: otherIssueId, sessionId: foreignSessionId });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json()).error, 'WAKER_SESSION_OWNER_MISMATCH');
    assert.equal(adapter.created.length, 0);
  });
});

test('bugfix action exposes its verified Console Session without dispatching another task', async () => {
  await withServer(async (base, adapter) => {
    const input = {
      type: 'dispatch_bugfix', primaryIssueId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      targetIds: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'], payload: { diagnosisSummary: '根因与修复依据' },
    };
    const preview = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }).then((res) => res.json());
    const confirmed = await fetch(`${base}/api/actions/${preview.id}/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmedByUser: true }),
    }).then((res) => res.json());
    assert.equal(confirmed.type, 'dispatch_bugfix');
    assert.ok(confirmed.wakerSessionId);
    const detail = await fetch(`${base}/api/issues/${input.primaryIssueId}`).then((res) => res.json());
    assert.equal(detail.bugfixAction.id, confirmed.id);
    assert.equal(detail.bugfixAction.wakerSessionId, confirmed.wakerSessionId);
    assert.equal(detail.bugfixAction.wakerId, adapter.bugfixWakerId);
    const originalBugfixWakerId = adapter.bugfixWakerId;
    adapter.bugfixWakerId = 'changed-bugfix-waker';
    const response = await fetch(`${base}/api/actions/${confirmed.id}/session/open`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const target = new URL(response.headers.get('location'));
    assert.equal(target.origin, 'http://console.test');
    assert.equal(target.pathname, '/conversations/qs_mock_session');
    assert.equal(target.searchParams.get('waker'), originalBugfixWakerId);
    assert.equal(target.searchParams.get('sid'), confirmed.wakerSessionId);
    assert.equal(adapter.created.length, 1);
    adapter.getSession = async () => ({ status: 'completed', raw: { agentId: adapter.diagnosisWakerId, remoteSessionId: 'qs_wrong' } });
    const foreign = await fetch(`${base}/api/actions/${confirmed.id}/session/open`, { redirect: 'manual' });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json()).error, 'WAKER_SESSION_OWNER_MISMATCH');
    assert.equal(adapter.created.length, 1);
  });
});

test('close as duplicate preview verifies its target without starting Waker or requiring email', async () => {
  await withServer(async (base, adapter) => {
    const input = {
      type: 'close_as_duplicate', primaryIssueId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      targetIds: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
      payload: { relationConfirmed: true, duplicateOfIssueId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    };
    const response = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.equal(response.status, 200);
    const preview = await response.json();
    assert.equal(preview.status, 'previewed');
    assert.equal(preview.duplicateTarget.requestId, input.payload.duplicateOfIssueId);
    assert.equal(preview.duplicateTarget.issueStatus, 'resolved');
    assert.equal(adapter.created.length, 0);
    input.payload.duplicateOfIssueId = input.primaryIssueId;
    const invalid = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error, 'INVALID_DUPLICATE_TARGET');
    assert.equal(adapter.created.length, 0);
  });
});

test('user identity API resolves the Feedback name and content-user tag without exposing contact fields', async () => {
  const identity = {
    userId: 'e69b3035-0177-44a7-9b24-2d9495bb67c1',
    userName: 'AI00002813',
    isContentUser: true,
  };
  await withServer(async (base) => {
    const resolved = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/user-id`);
    assert.equal(resolved.status, 200);
    assert.deepEqual(await resolved.json(), { requestId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ...identity });
    const detail = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`).then((res) => res.json());
    assert.equal(detail.userId, identity.userId);
    assert.equal(detail.userName, identity.userName);
    assert.equal(detail.isContentUser, true);
    assert.equal(detail.userEmail, undefined);
  }, { userResolver: { getUserIdentity: async () => identity } });
});

test('manual sync refreshes and persists the live Feedback state without changing the snapshot', async () => {
  const userId = 'e69b3035-0177-44a7-9b24-2d9495bb67c1';
  let calls = 0;
  const liveIssueProvider = async (issueId) => {
    calls += 1;
    return {
      requestId: issueId, issueStatus: 'completed', processState: 2, processResult: 'replied',
      gmtModified: '2026-11-09T12:00:00+08:00', userId, userName: '247255', isContentUser: true,
    };
  };
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/sync`, { method: 'POST' });
    assert.equal(response.status, 200);
    const synced = await response.json();
    assert.equal(synced.liveIssue.issueStatus, 'completed');
    assert.equal(synced.liveIssue.processResult, 'replied');
    assert.equal(synced.userId, userId);
    assert.equal(synced.userName, '247255');
    assert.equal(synced.isContentUser, true);
    assert.ok(synced.liveIssue.syncedAt);
    const detail = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`).then((res) => res.json());
    assert.equal(detail.liveIssue.issueStatus, 'completed');
    assert.equal(detail.userId, userId);
    assert.equal(detail.userName, '247255');
    assert.equal(detail.isContentUser, true);
    assert.equal(detail.userEmail, undefined);
    const list = await fetch(`${base}/api/issues`).then((res) => res.json());
    assert.equal(list.items.find((item) => item.requestId === detail.requestId).liveIssue.issueStatus, 'completed');
    await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/sync`, { method: 'POST' });
    assert.equal(calls, 2);
  }, { liveIssueProvider });
});

test('manual sync persists the current assignee and blocks new or confirmed actions after transfer', async () => {
  const liveIssueProvider = async (requestId) => ({
    requestId, issueStatus: 'processing', processState: null, processResult: null, gmtModified: null,
    assignedToWorkNo: '500000', assignedToName: '新处理人',
  });
  await withServer(async (base, adapter) => {
    const preview = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reply),
    }).then((res) => res.json());
    assert.equal(preview.status, 'previewed');
    const response = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/sync`, { method: 'POST' });
    assert.equal(response.status, 200);
    const synced = await response.json();
    assert.equal(synced.liveIssue.assignedToWorkNo, '500000');
    assert.equal(synced.liveIssue.assignedToName, '新处理人');
    const repeated = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reply),
    });
    assert.equal(repeated.status, 409);
    assert.deepEqual(await repeated.json(), { error: 'ISSUE_ASSIGNED_TO_OTHER' });
    const confirmed = await fetch(`${base}/api/actions/${preview.id}/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmedByUser: true }),
    });
    assert.equal(confirmed.status, 409);
    assert.deepEqual(await confirmed.json(), { error: 'ISSUE_ASSIGNED_TO_OTHER' });
    assert.equal(adapter.created.length, 0);
    const detail = await fetch(`${base}/api/issues/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`).then((res) => res.json());
    assert.equal(detail.liveIssue.assignedToWorkNo, '500000');
    assert.equal(detail.liveIssue.assignedToName, '新处理人');
  }, { liveIssueProvider });
});

test('unknown Issue and malformed action return safe errors', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/api/issues/${'f'.repeat(32)}`)).status, 404);
    const response = await fetch(`${base}/api/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'invalid' }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'INVALID_ACTION_TYPE' });
  });
});

test('settings API exposes defaults, validates input and updates the base branch', async () => {
  await withServer(async (base, adapter, store) => {
    const initial = await fetch(`${base}/api/settings`).then((res) => res.json());
    assert.equal(initial.bugfixBaseBranch, 'main');
    assert.equal(initial.crWakerId, 'a0dfb461ea0e');
    assert.equal(initial.notifyWorkNo, '400394');
    const updated = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bugfixBaseBranch: 'release/20261110', crWakerId: 'a0dfb461ea0e' }),
    }).then((res) => res.json());
    assert.equal(updated.bugfixBaseBranch, 'release/20261110');
    assert.equal(store.getSettings().bugfixBaseBranch, 'release/20261110');
    assert.equal(adapter.crWakerId, 'a0dfb461ea0e');
    const invalid = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bugfixBaseBranch: 'bad branch; rm' }),
    });
    assert.equal(invalid.status, 400);
    const auto = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoDispatchBugfix: true }),
    });
    assert.equal(auto.status, 409);
  });
});

test('pipeline API derives stage states and CR history for the issue', async () => {
  await withServer(async (base, adapter, store) => {
    const missing = await fetch(`${base}/api/issues/${'f'.repeat(32)}/pipeline`);
    assert.equal(missing.status, 404);
    const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const initial = await fetch(`${base}/api/issues/${issueId}/pipeline`).then((res) => res.json());
    assert.equal(initial.activeStage, 'intake');
    assert.equal(initial.stages.diagnosis.status, 'not_started');
    const bugfix = store.createPreview({
      actionKey: 'pipeline-bugfix', type: 'dispatch_bugfix', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    store.update(bugfix.id, {
      status: 'completed', wakerSessionId: 'fix-session',
      businessResult: { outcome: 'fix_ready', branch: 'fix/x', commits: ['abc'], mrUrl: 'https://mr/1' },
    });
    const cr = store.createPreview({
      actionKey: 'pipeline-cr', type: 'dispatch_cr', primaryIssueId: issueId,
      targetIds: [issueId], payload: {}, parentActionId: bugfix.id,
    });
    store.update(cr.id, {
      status: 'completed', wakerSessionId: 'cr-session',
      businessResult: { verdict: 'blocking', findings: ['P1 阻塞'], reviewedSha: 'abc', summary: '阻塞' },
    });
    const pipeline = await fetch(`${base}/api/issues/${issueId}/pipeline`).then((res) => res.json());
    assert.equal(pipeline.activeStage, 'cr');
    assert.equal(pipeline.stages.bugfix.status, 'fix_ready');
    assert.equal(pipeline.stages.cr.status, 'blocking');
    assert.equal(pipeline.crHistory.length, 1);
    assert.equal(pipeline.crHistory[0].verdict, 'blocking');
    assert.deepEqual(pipeline.crHistory[0].findings, ['P1 阻塞']);
  });
});
