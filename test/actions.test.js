import test from 'node:test';
import assert from 'node:assert/strict';
import { DashboardStore } from '../src/store.js';
import { DemoFeedbackProvider } from '../src/feedback-provider.js';
import { businessFromEvents, diagnosisFromEvents, bugfixFromEvents, crFromEvents, MockWakerAdapter } from '../src/waker-adapter.js';
import { ActionService } from '../src/actions.js';

const primaryIssueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const duplicateId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function input(type = 'reply_email') {
  return {
    type,
    primaryIssueId,
    targetIds: type === 'close_duplicates' ? [primaryIssueId, duplicateId] : [primaryIssueId],
    payload: {
      category: 'CODE_DEFECT',
      emailSubject: '问题处理进展',
      emailBody: '已收到反馈，正在排查。',
      diagnosisSummary: '根因、证据、复现条件和回归要求',
      relationConfirmed: true,
      dwsConfirmed: true,
    },
  };
}

function duplicateInput() {
  const value = input('close_as_duplicate');
  value.payload.duplicateOfIssueId = duplicateId;
  value.payload.emailSubject = '';
  value.payload.emailBody = '';
  return value;
}

function service({ issueStatus = 'resolved', emailSubject = '问题处理进展', emailRecordId = 'mock-email-record', unavailableTargetId = null } = {}) {
  const store = new DashboardStore();
  const adapter = new MockWakerAdapter();
  const provider = new DemoFeedbackProvider();
  const liveIssueProvider = async (requestId) => {
    if (requestId === unavailableTargetId) throw new Error('NOT_FOUND');
    return {
      requestId, issueStatus: typeof issueStatus === 'function' ? issueStatus() : issueStatus,
      processState: 1, processResult: null, gmtModified: null,
    };
  };
  const emailRecordProvider = async (requestId) => [{
    id: emailRecordId, requestId, status: 1, successfullySent: true,
    subject: emailSubject, triggerSceneCode: 'issue_manual_reply', emailDate: '2026-11-09T12:00:00+08:00',
  }];
  const actions = new ActionService(store, adapter, provider, { liveIssueProvider, emailRecordProvider });
  return { store, adapter, provider, actions };
}

test('preview is idempotent and does not call Waker', () => {
  const { actions, adapter } = service();
  const first = actions.preview(input());
  const second = actions.preview(input());
  assert.equal(first.id, second.id);
  assert.equal(first.status, 'previewed');
  assert.equal(adapter.created.length, 0);
});

test('diagnosis preview retries after WAKER_START_UNKNOWN without a session', () => {
  const { actions, store } = service();
  const seed = store.createPreview({ actionKey: 'seed-start', type: 'diagnose_issue', primaryIssueId, targetIds: [primaryIssueId], payload: {} });
  store.update(seed.id, { status: 'unknown', errorCode: 'WAKER_START_UNKNOWN', wakerSessionId: null });
  const retry = actions.preview(input('diagnose_issue'));
  assert.notEqual(retry.id, seed.id);
  assert.equal(retry.status, 'previewed');
});

test('diagnosis preview does not duplicate a WAKER_RUN_UNKNOWN session', () => {
  const { actions, store } = service();
  const seed = store.createPreview({ actionKey: 'seed-run', type: 'diagnose_issue', primaryIssueId, targetIds: [primaryIssueId], payload: {} });
  store.update(seed.id, { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN', wakerSessionId: 'session-xyz' });
  const again = actions.preview(input('diagnose_issue'));
  assert.equal(again.id, seed.id);
});

test('confirm creates only diagnosis Waker session and completes asynchronously', async () => {
  const { actions, adapter } = service();
  const preview = actions.preview(input());
  const confirmed = await actions.confirm(preview.id, { confirmedByUser: true });
  assert.equal(confirmed.status, 'executing');
  assert.equal(adapter.created[0].target, 'diagnosis');
  assert.match(adapter.created[0].message, /feedback-email-reply/);
  assert.match(adapter.created[0].message, /同时完结/);
  assert.equal((await actions.confirm(preview.id, { confirmedByUser: true })).wakerSessionId, confirmed.wakerSessionId);
  assert.equal(adapter.created.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 35));
  const completed = await actions.refresh(preview.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.businessResult.email.recordId, 'mock-email-record');
  assert.equal(completed.businessResult.completion.status, 'resolved');
  assert.equal(completed.businessResult.targets[0].issueStatus, 'resolved');
});

test('concurrent confirms are claimed atomically and create only one Waker session', async () => {
  const { actions, adapter, store } = service();
  const preview = actions.preview(input());
  const [first, second] = await Promise.all([
    actions.confirm(preview.id, { confirmedByUser: true }),
    actions.confirm(preview.id, { confirmedByUser: true }),
  ]);
  assert.equal(adapter.created.length, 1);
  assert.equal(first.status, 'executing');
  assert.equal(second.status, 'executing');
  assert.ok(first.wakerSessionId);
  assert.equal(store.get(preview.id).wakerSessionId, first.wakerSessionId);
});

test('duplicate close requires confirmed relation and final email', () => {
  const { actions } = service();
  const value = input('close_duplicates');
  value.payload.relationConfirmed = false;
  assert.throws(() => actions.preview(value), /DUPLICATE_RELATION_NOT_CONFIRMED/);
});

test('close as duplicate validates one current Issue and a different confirmed target', async () => {
  const { actions, provider } = service({ unavailableTargetId: duplicateId });
  const value = duplicateInput();
  value.payload.relationConfirmed = false;
  assert.throws(() => actions.preview(value), /DUPLICATE_RELATION_NOT_CONFIRMED/);
  value.payload.relationConfirmed = true;
  value.payload.duplicateOfIssueId = primaryIssueId;
  assert.throws(() => actions.preview(value), /INVALID_DUPLICATE_TARGET/);
  value.payload.duplicateOfIssueId = duplicateId;
  value.targetIds = [primaryIssueId, duplicateId];
  assert.throws(() => actions.preview(value), /DUPLICATE_CLOSE_SCOPE_INVALID/);
  value.targetIds = [primaryIssueId];
  provider.issues = provider.issues.filter((item) => item.requestId !== duplicateId);
  await assert.rejects(actions.previewDuplicate(value), /DUPLICATE_TARGET_NOT_FOUND/);
});

test('close as duplicate only closes current Issue without email or target mutation and recovers by verification', async () => {
  let issueStatus = 'processing';
  const { adapter, actions } = service({ issueStatus: () => issueStatus });
  const preview = await actions.previewDuplicate(duplicateInput());
  assert.equal(preview.duplicateTarget.requestId, duplicateId);
  assert.equal(preview.duplicateTarget.issueStatus, 'processing');
  assert.equal(preview.targetIds.length, 1);
  await actions.confirm(preview.id, { confirmedByUser: true });
  const message = adapter.created[0].message;
  assert.match(message, /与 Feedback bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 重复/);
  assert.match(message, /不得向当前或目标 Issue 发送邮件/);
  assert.match(message, /不得修改、转派或完结目标 Issue/);
  assert.doesNotMatch(message, /feedback-email-reply/);
  await new Promise((resolve) => setTimeout(resolve, 35));
  const pending = await actions.refresh(preview.id);
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.errorCode, 'ISSUE_COMPLETION_NOT_CONFIRMED');
  issueStatus = 'resolved';
  const completed = await actions.refresh(preview.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.businessResult.completion.requestId, primaryIssueId);
  assert.equal(completed.businessResult.completion.duplicateOfIssueId, duplicateId);
  assert.equal(completed.businessResult.email, undefined);
  assert.equal(adapter.created.length, 1);
  assert.equal(adapter.resumed.length, 0);
});

test('DWS close requires communication confirmation and never asks for email', async () => {
  const { actions, adapter } = service();
  const value = input('close_dws');
  value.payload.dwsConfirmed = false;
  assert.throws(() => actions.preview(value), /DWS_COMPLETION_NOT_CONFIRMED/);
  value.payload.dwsConfirmed = true;
  value.payload.emailBody = '';
  const preview = actions.preview(value);
  await actions.confirm(preview.id, { confirmedByUser: true });
  assert.match(adapter.created[0].message, /已通过钉钉完成沟通/);
  assert.match(adapter.created[0].message, /不发送邮件/);
  assert.doesNotMatch(adapter.created[0].message, /feedback-email-reply/);
});

test('DWS close verifies live completion instead of trusting session completion alone', async () => {
  let issueStatus = 'pending';
  const { actions } = service({ issueStatus: () => issueStatus });
  const preview = actions.preview(input('close_dws'));
  await actions.confirm(preview.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  const unresolved = await actions.refresh(preview.id);
  assert.equal(unresolved.status, 'unknown');
  assert.equal(unresolved.errorCode, 'ISSUE_COMPLETION_NOT_CONFIRMED');
  assert.equal(unresolved.businessResult.completion.status, 'pending');
  issueStatus = 'resolved';
  const completed = await actions.refresh(preview.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.businessResult.completion.status, 'resolved');
});

test('DWS close recovers an unknown run by rechecking the original session', async () => {
  const { actions, store } = service({ issueStatus: 'resolved' });
  const seed = store.createPreview({
    actionKey: 'seed-dws', type: 'close_dws', primaryIssueId, targetIds: [primaryIssueId],
    payload: { category: 'CODE_DEFECT', dwsConfirmed: true },
  });
  store.update(seed.id, { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN', wakerSessionId: 'demo-close-session' });
  const recovered = await actions.refresh(seed.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.businessResult.completion.status, 'resolved');
});

test('DWS close unknown run returns to executing while the session is still running', async () => {
  const { actions, store, adapter } = service();
  const seed = store.createPreview({
    actionKey: 'seed-dws-run', type: 'close_dws', primaryIssueId, targetIds: [primaryIssueId],
    payload: { category: 'CODE_DEFECT', dwsConfirmed: true },
  });
  store.update(seed.id, { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN', wakerSessionId: 'dws-running' });
  adapter.sessions.set('dws-running', { createdAt: Date.now(), status: 'running', request: { target: 'diagnosis' } });
  const back = await actions.refresh(seed.id);
  assert.equal(back.status, 'executing');
  assert.equal(back.errorCode, null);
});

test('Bugfix uses separate target and requires diagnosis summary', async () => {
  const { actions, adapter } = service();
  const preview = actions.preview(input('dispatch_bugfix'));
  const confirmed = await actions.confirm(preview.id, { confirmedByUser: true });
  assert.equal(confirmed.wakerId, adapter.bugfixWakerId);
  assert.equal(adapter.created[0].target, 'bugfix');
  assert.match(adapter.created[0].message, /自动 push 该新修复分支并创建 MR/);
  assert.match(adapter.created[0].message, /禁止合入 MR/);
  assert.match(adapter.created[0].message, /目标基础分支：main/);
  assert.match(adapter.created[0].message, /outcome、branch、commits、mrUrl、mrId、testSummary、gateEvidence、blockedReason/);
});

test('bugfix message uses the configured base branch from settings', async () => {
  const { actions, store, adapter } = service();
  store.updateSettings({ bugfixBaseBranch: 'release/20261110' });
  const preview = actions.preview(input('dispatch_bugfix'));
  await actions.confirm(preview.id, { confirmedByUser: true });
  assert.match(adapter.created[0].message, /目标基础分支：release\/20261110/);
});

test('CR preview requires a completed fix_ready bugfix and injects MR context', async () => {
  const { actions, store, adapter } = service();
  assert.throws(() => actions.preview(input('dispatch_cr')), /BUGFIX_FIX_READY_REQUIRED/);
  const bugfix = store.createPreview({
    actionKey: 'bugfix-fix', type: 'dispatch_bugfix', primaryIssueId,
    targetIds: [primaryIssueId], payload: { diagnosisSummary: '根因' },
  });
  store.update(bugfix.id, {
    status: 'completed',
    wakerSessionId: 'bugfix-session-1',
    businessResult: {
      outcome: 'fix_ready', branch: 'fix/x', commits: ['abc123'], mrUrl: 'https://mr/1',
      mrId: '1', testSummary: '全部通过', gateEvidence: ['ci'],
    },
  });
  const preview = actions.preview(input('dispatch_cr'));
  assert.equal(preview.status, 'previewed');
  assert.equal(preview.parentActionId, bugfix.id);
  assert.equal(preview.roundNo, 1);
  assert.equal(preview.payload.mrUrl, 'https://mr/1');
  assert.deepEqual(preview.payload.commits, ['abc123']);
  assert.equal(actions.preview(input('dispatch_cr')).id, preview.id);
  const confirmed = await actions.confirm(preview.id, { confirmedByUser: true });
  assert.equal(adapter.created[0].target, 'cr');
  assert.equal(confirmed.wakerId, adapter.crWakerId);
  assert.match(adapter.created[0].message, /https:\/\/mr\/1/);
  assert.match(adapter.created[0].message, /评审保持只读/);
  assert.match(adapter.created[0].message, /verdict、findings、reviewedSha、summary/);
  assert.match(adapter.created[0].message, /目标基础分支：main/);
});

test('diagnosis confirmation creates one session and returns a structured result', async () => {
  const { store, adapter, actions } = service();
  const value = input('diagnose_issue');
  value.primaryIssueId = duplicateId;
  value.targetIds = [duplicateId];
  const preview = actions.preview(value);
  const confirmed = await actions.confirm(preview.id, { confirmedByUser: true });
  assert.equal(confirmed.status, 'executing');
  assert.equal(adapter.created.length, 1);
  assert.equal(adapter.created[0].actionType, 'diagnose_issue');
  assert.match(adapter.created[0].message, /diagnose-qoder-issue/);
  assert.match(adapter.created[0].message, /main 分支和近期提交\/修复分支是否已覆盖当前问题/);
  assert.match(adapter.created[0].message, /分支、提交和发布证据/);
  assert.match(adapter.created[0].message, /不得重复修复/);
  assert.match(adapter.created[0].message, /【修复：未修复】/);
  assert.match(adapter.created[0].message, /【复现：未进行】/);
  assert.match(adapter.created[0].message, /日志相符或代码推断不得冒充已复现/);
  assert.match(adapter.created[0].message, /不得为了标签擅自执行本地模拟或修改环境/);
  assert.match(adapter.created[0].message, /【材料】材料名称｜【操作】具体获取或补充步骤｜【用途】用于判断的问题/);
  assert.match(adapter.created[0].message, /字段仅为 status、rootCause、confidence、category、evidence、missingMaterials/);
  assert.doesNotMatch(adapter.created[0].message, /run_codex/);
  assert.equal(actions.preview(value).id, preview.id);
  await new Promise((resolve) => setTimeout(resolve, 35));
  const completed = await actions.refresh(preview.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.diagnosisResult.sessionId, confirmed.wakerSessionId);
  assert.equal(store.latestDiagnosis(duplicateId).status, 'confirmed');
  const next = actions.preview(value);
  assert.notEqual(next.id, preview.id);
  await actions.confirm(next.id, { confirmedByUser: true });
  assert.equal(adapter.created.length, 1);
  assert.equal(adapter.resumed.length, 1);
  assert.equal(adapter.resumed[0].sessionId, confirmed.wakerSessionId);
});

test('existing diagnosis session is resumed instead of recreated', async () => {
  const { adapter, actions } = service();
  const preview = actions.preview(input('diagnose_issue'));
  await actions.confirm(preview.id, { confirmedByUser: true });
  assert.equal(adapter.created.length, 0);
  assert.equal(adapter.resumed.length, 1);
  assert.equal(adapter.resumed[0].sessionId, 'demo-diagnosis-session-a');
});

test('missing structured diagnosis result does not count as business completion', async () => {
  const store = new DashboardStore();
  const provider = new DemoFeedbackProvider();
  const adapter = {
    mode: 'mock',
    createSession: async () => ({ sessionId: 'synthetic-session', status: 'running' }),
    getSession: async () => ({ status: 'completed' }),
    getDiagnosisResult: async () => null,
  };
  const actions = new ActionService(store, adapter, provider);
  const value = input('diagnose_issue');
  value.primaryIssueId = duplicateId;
  value.targetIds = [duplicateId];
  const preview = actions.preview(value);
  await actions.confirm(preview.id, { confirmedByUser: true });
  const result = await actions.refresh(preview.id);
  assert.equal(result.status, 'unknown');
  assert.equal(result.errorCode, 'DIAGNOSIS_RESULT_INVALID');
});

test('email sent without confirmed completion is partial and recovers without a new session or email', async () => {
  let issueStatus = 'processing';
  const { adapter, actions } = service({ issueStatus: () => issueStatus });
  const preview = actions.preview(input());
  await actions.confirm(preview.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  const partial = await actions.refresh(preview.id);
  assert.equal(partial.status, 'partial_email_sent');
  assert.equal(partial.errorCode, 'ISSUE_COMPLETION_NOT_CONFIRMED');
  assert.equal(partial.businessResult.email.status, 'sent');
  assert.equal(partial.businessResult.completion.status, 'unconfirmed');
  issueStatus = 'resolved';
  const recovered = await actions.refresh(preview.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.businessResult.completion.status, 'resolved');
  assert.equal(adapter.created.length, 1);
  assert.equal(adapter.resumed.length, 0);
});

test('mismatched or missing email evidence never counts as reply completion', async () => {
  const { actions } = service({ emailSubject: '其他主题' });
  const preview = actions.preview(input());
  await actions.confirm(preview.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  const result = await actions.refresh(preview.id);
  assert.equal(result.status, 'unknown');
  assert.equal(result.errorCode, 'EMAIL_RESULT_CONFLICT');
});

test('missing email success evidence stays unknown and never checks completion as success', async () => {
  const { actions } = service({ emailRecordId: 'different-record' });
  const preview = actions.preview(input());
  await actions.confirm(preview.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  const result = await actions.refresh(preview.id);
  assert.equal(result.status, 'unknown');
  assert.equal(result.errorCode, 'EMAIL_RESULT_NOT_CONFIRMED');
  assert.equal(result.businessResult, null);
});

test('business parser requires a concrete email record ID', () => {
  const event = (text) => ({ event_type: 'assistant', payload: { message: { content: [{ type: 'text', text }] } } });
  const parsed = businessFromEvents([
    event('处理完成。\n```json\n{"email":{"recordId":"31858"},"completion":{"receipt":"resolved"}}\n```'),
  ]);
  assert.equal(parsed.email.recordId, '31858');
  assert.equal(businessFromEvents([event('```json\n{"email":{"recordId":31858}}\n```')]).email.recordId, '31858');
  assert.equal(businessFromEvents([event('只有自然语言完成说明')]), null);
  assert.equal(businessFromEvents([event('```json\n{"email":{}}\n```')]), null);
});

test('diagnosis parser accepts a structured final response and rejects invalid output', () => {
  const event = (text) => ({ event_type: 'assistant', payload: { message: { content: [{ type: 'text', text }] } } });
  const parsed = diagnosisFromEvents([
    event('分析完成。\n```json\n{"status":"unlocated","rootCause":"尚未定位","confidence":"低","category":"USER_ENVIRONMENT","evidence":["证据"],"missingMaterials":["日志"]}\n```'),
  ]);
  assert.equal(parsed.status, 'unlocated');
  assert.equal(parsed.category, 'USER_ENVIRONMENT');
  assert.deepEqual(parsed.missingMaterials, ['日志']);
  assert.equal(diagnosisFromEvents([event('只有自然语言结论')]), null);
  assert.equal(diagnosisFromEvents([event('```json\n{"status":"confirmed","rootCause":"根因","category":"INVALID_CATEGORY","evidence":[],"missingMaterials":[]}\n```')]), null);
});

function diagnosisRecoveryService() {
  const store = new DashboardStore();
  const provider = new DemoFeedbackProvider();
  const diagnosis = {
    status: 'confirmed', rootCause: '已确认根因', confidence: 'high', category: 'CODE_DEFECT',
    evidence: ['结构化证据'], missingMaterials: [],
  };
  let sessionAvailable = false;
  const adapter = {
    mode: 'mock', diagnosisWakerId: '8eaf0ee9948a', created: [], resumed: [],
    createSession: async (request) => {
      adapter.created.push(request);
      return { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'running' };
    },
    resumeSession: async (request) => { adapter.resumed.push(request); return { sessionId: request.sessionId, status: 'running' }; },
    getSession: async () => {
      if (!sessionAvailable) throw new Error('temporary session read failure');
      return { status: 'completed', raw: { agentId: '8eaf0ee9948a' } };
    },
    getDiagnosisResult: async () => diagnosis,
  };
  const actions = new ActionService(store, adapter, provider, { logger: { error: () => {} } });
  const value = input('diagnose_issue');
  value.primaryIssueId = duplicateId;
  value.targetIds = [duplicateId];
  return { actions, adapter, value, diagnosis, makeAvailable: () => { sessionAvailable = true; } };
}

async function previewUnknownDiagnosis(context) {
  const preview = context.actions.preview(context.value);
  await context.actions.confirm(preview.id, { confirmedByUser: true });
  let unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) unknown = await context.actions.refresh(preview.id);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.errorCode, 'WAKER_RUN_UNKNOWN');
  context.makeAvailable();
  return unknown;
}

test('single transient Session query failure keeps executing and recovers the original Session', async () => {
  const context = diagnosisRecoveryService();
  const preview = context.actions.preview(context.value);
  await context.actions.confirm(preview.id, { confirmedByUser: true });
  const executing = await context.actions.refresh(preview.id);
  assert.equal(executing.status, 'executing');
  assert.equal(executing.errorCode, null);
  context.makeAvailable();
  const recovered = await context.actions.refresh(preview.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.diagnosisResult.rootCause, '已确认根因');
  assert.equal(context.adapter.created.length, 1);
  assert.equal(context.adapter.resumed.length, 0);
});

test('only consecutive Session query failures become unknown and each failure is logged', async () => {
  const { actions, adapter } = service();
  const errors = [];
  actions.logger = { error: (...args) => errors.push(args) };
  adapter.getSession = async () => {
    const error = new Error('temporary query timeout');
    error.code = 'ETIMEDOUT';
    error.signal = 'SIGTERM';
    error.killed = true;
    throw error;
  };
  const value = input('diagnose_issue');
  value.primaryIssueId = duplicateId;
  value.targetIds = [duplicateId];
  const preview = actions.preview(value);
  await actions.confirm(preview.id, { confirmedByUser: true });
  for (const expectedFailures of [1, 2]) {
    const executing = await actions.refresh(preview.id);
    assert.equal(executing.status, 'executing');
    assert.equal(executing.errorCode, null);
    assert.equal(JSON.parse(errors.at(-1)[1]).failureCount, expectedFailures);
  }
  const unknown = await actions.refresh(preview.id);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.errorCode, 'WAKER_RUN_UNKNOWN');
  assert.equal(errors.length, 3);
  assert.deepEqual(JSON.parse(errors[2][1]), {
    actionId: preview.id,
    sessionId: unknown.wakerSessionId,
    failureCount: 3,
    errorName: 'Error',
    errorCode: 'ETIMEDOUT',
    errorSignal: 'SIGTERM',
    errorKilled: true,
    errorMessage: 'temporary query timeout',
  });
});

test('diagnosis refresh recovers a completed original Session without creating another Session', async () => {
  const context = diagnosisRecoveryService();
  const unknown = await previewUnknownDiagnosis(context);
  const recovered = await context.actions.refresh(unknown.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.diagnosisResult.rootCause, '已确认根因');
  assert.equal(recovered.diagnosisResult.sessionId, unknown.wakerSessionId);
  assert.equal(context.adapter.created.length, 1);
  assert.equal(context.adapter.resumed.length, 0);
});

test('diagnosis preview recovers a running original Session and resumes polling without a duplicate', async () => {
  const context = diagnosisRecoveryService();
  const unknown = await previewUnknownDiagnosis(context);
  context.adapter.getSession = async () => ({ status: 'running', raw: { agentId: '8eaf0ee9948a' } });
  const running = await context.actions.previewWithRecovery(context.value);
  assert.equal(running.id, unknown.id);
  assert.equal(running.status, 'executing');
  assert.equal(running.errorCode, null);
  assert.equal(running.wakerSessionId, unknown.wakerSessionId);
  context.adapter.getSession = async () => ({ status: 'completed', raw: { agentId: '8eaf0ee9948a' } });
  const completed = await context.actions.refresh(unknown.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.diagnosisResult.rootCause, '已确认根因');
  assert.equal(context.adapter.created.length, 1);
  assert.equal(context.adapter.resumed.length, 0);
});

test('diagnosis completion writeback recovers WAKER_RUN_UNKNOWN with the original Session', async () => {
  const context = diagnosisRecoveryService();
  const unknown = await previewUnknownDiagnosis(context);
  const recovered = await context.actions.completeDiagnosisSession({
    issueId: unknown.primaryIssueId, sessionId: unknown.wakerSessionId, result: context.diagnosis,
  });
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.errorCode, null);
  assert.equal(recovered.diagnosisResult.sessionId, unknown.wakerSessionId);
  assert.equal(context.adapter.created.length, 1);
  assert.equal(context.adapter.resumed.length, 0);
});

test('diagnosis claim refreshes a recoverable unknown action instead of starting a duplicate', async () => {
  const context = diagnosisRecoveryService();
  const unknown = await previewUnknownDiagnosis(context);
  const claimed = await context.actions.claimDiagnosisSession({
    issueId: unknown.primaryIssueId, sessionId: unknown.wakerSessionId,
  });
  assert.equal(claimed.id, unknown.id);
  assert.equal(claimed.status, 'completed');
  assert.equal(context.adapter.created.length, 1);
  assert.equal(context.adapter.resumed.length, 0);
});

test('unknown Waker start is not retried', async () => {
  const store = new DashboardStore();
  const adapter = { mode: 'mock', createSession: async () => { throw new Error('timeout'); } };
  const actions = new ActionService(store, adapter);
  const preview = actions.preview(input());
  const result = await actions.confirm(preview.id, { confirmedByUser: true });
  assert.equal(result.status, 'unknown');
  assert.equal(result.errorCode, 'WAKER_START_UNKNOWN');
  assert.throws(() => actions.preview({ ...input(), primaryIssueId: 'invalid' }), /INVALID_PRIMARY_ISSUE/);
});

test('bugfix and CR parsers enforce structured contracts', () => {
  const event = (text) => ({ event_type: 'assistant', payload: { message: { content: [{ type: 'text', text }] } } });
  const fix = bugfixFromEvents([
    event('修复完成。\n```json\n{"outcome":"fix_ready","branch":"fix/x","commits":["abc"],"mrUrl":"https://mr/1","mrId":7,"testSummary":"通过","gateEvidence":["ci"]}\n```'),
  ]);
  assert.equal(fix.outcome, 'fix_ready');
  assert.equal(fix.mrId, '7');
  assert.deepEqual(fix.commits, ['abc']);
  assert.equal(bugfixFromEvents([event('```json\n{"outcome":"fix_ready","branch":"fix/x","commits":[],"mrUrl":"https://mr/1"}\n```')]), null);
  assert.equal(bugfixFromEvents([event('```json\n{"outcome":"blocked"}\n```')]), null);
  assert.equal(bugfixFromEvents([event('```json\n{"outcome":"blocked","blockedReason":"测试未过"}\n```')]).blockedReason, '测试未过');
  const cr = crFromEvents([
    event('评审完成。\n```json\n{"verdict":"blocking","findings":["P1 空指针"],"reviewedSha":"abc","summary":"存在阻塞"}\n```'),
  ]);
  assert.equal(cr.verdict, 'blocking');
  assert.deepEqual(cr.findings, ['P1 空指针']);
  assert.equal(crFromEvents([event('```json\n{"verdict":"non_blocking","findings":[]}\n```')]), null);
  assert.equal(crFromEvents([event('只有自然语言评审')]), null);
});

test('bugfix refresh requires a structured result instead of session completion alone', async () => {
  const store = new DashboardStore();
  const provider = new DemoFeedbackProvider();
  const adapter = {
    mode: 'mock',
    createSession: async () => ({ sessionId: 'bugfix-run', status: 'running' }),
    getSession: async () => ({ status: 'completed' }),
    getBugfixResult: async () => null,
  };
  const actions = new ActionService(store, adapter, provider);
  const preview = actions.preview(input('dispatch_bugfix'));
  await actions.confirm(preview.id, { confirmedByUser: true });
  const invalid = await actions.refresh(preview.id);
  assert.equal(invalid.status, 'unknown');
  assert.equal(invalid.errorCode, 'BUGFIX_RESULT_INVALID');
  adapter.getBugfixResult = async () => ({
    outcome: 'blocked', branch: null, commits: [], mrUrl: null, mrId: null,
    testSummary: '2 项失败', gateEvidence: [], blockedReason: '测试未过',
  });
  adapter.getSession = async () => ({ status: 'completed' });
  const recovered = await actions.refresh(preview.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.businessResult.outcome, 'blocked');
  assert.equal(recovered.businessResult.blockedReason, '测试未过');
});

test('bugfix refresh keeps executing while the session waits for input without a result', async () => {
  const store = new DashboardStore();
  const provider = new DemoFeedbackProvider();
  const adapter = {
    mode: 'mock',
    createSession: async () => ({ sessionId: 'bugfix-waiting', status: 'running' }),
    getSession: async () => ({ status: 'completed', raw: { runtimeState: 'waiting_input' } }),
    getBugfixResult: async () => null,
  };
  const actions = new ActionService(store, adapter, provider);
  const preview = actions.preview(input('dispatch_bugfix'));
  await actions.confirm(preview.id, { confirmedByUser: true });
  const refreshed = await actions.refresh(preview.id);
  assert.equal(refreshed.status, 'executing');
  assert.equal(refreshed.errorCode, null);
});

test('cr refresh keeps executing while the session waits for input without a result', async () => {
  const store = new DashboardStore();
  const provider = new DemoFeedbackProvider();
  const bugfix = store.createPreview({
    actionKey: 'cr-wait-bugfix', type: 'dispatch_bugfix', primaryIssueId,
    targetIds: [primaryIssueId], payload: { diagnosisSummary: '交接' },
  });
  store.update(bugfix.id, {
    status: 'completed', wakerSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    businessResult: { outcome: 'fix_ready', branch: 'fix/x', commits: ['abc'], mrUrl: 'https://mr/1' },
  });
  const adapter = {
    mode: 'mock',
    createSession: async () => ({ sessionId: 'cr-waiting', status: 'running' }),
    getSession: async () => ({ status: 'completed', raw: { runtimeState: 'waiting_input' } }),
    getCrResult: async () => null,
  };
  const actions = new ActionService(store, adapter, provider);
  const preview = actions.preview(input('dispatch_cr'));
  await actions.confirm(preview.id, { confirmedByUser: true });
  const refreshed = await actions.refresh(preview.id);
  assert.equal(refreshed.status, 'executing');
  assert.equal(refreshed.errorCode, null);
});

test('bugfix refresh stores fix_ready results and CR refresh stores verdicts', async () => {
  const { actions, store } = service();
  const bugfixPreview = actions.preview(input('dispatch_bugfix'));
  await actions.confirm(bugfixPreview.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  const bugfix = await actions.refresh(bugfixPreview.id);
  assert.equal(bugfix.status, 'completed');
  assert.equal(bugfix.businessResult.outcome, 'fix_ready');
  assert.equal(bugfix.businessResult.mrUrl, 'https://mock.mr/1');
  const crPreview = actions.preview(input('dispatch_cr'));
  await actions.confirm(crPreview.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  const cr = await actions.refresh(crPreview.id);
  assert.equal(cr.status, 'completed');
  assert.equal(cr.businessResult.verdict, 'non_blocking');
  assert.equal(cr.businessResult.reviewedSha, 'mocksha1');
  assert.equal(store.latestCrAction(primaryIssueId).id, crPreview.id);
});

test('bugfix claim allows a new round after the previous round completed', async () => {
  const { actions, store, adapter } = service();
  adapter.getSession = async () => ({ status: 'completed', raw: { agentId: 'mock-bugfix-waker' } });
  const old = store.createPreview({
    actionKey: 'old-bugfix', type: 'dispatch_bugfix', primaryIssueId,
    targetIds: [primaryIssueId], payload: { diagnosisSummary: '旧轮次' },
  });
  store.update(old.id, {
    status: 'completed', wakerSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    businessResult: { outcome: 'blocked', blockedReason: '测试未过' },
  });
  store.db.prepare('UPDATE actions SET waker_id = ? WHERE id = ?').run('mock-bugfix-waker', old.id);
  const claimed = await actions.claimBugfixSession({
    issueId: primaryIssueId, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  });
  assert.notEqual(claimed.id, old.id);
  assert.equal(claimed.roundNo, 2);
  assert.equal(claimed.status, 'completed');
  assert.equal(claimed.businessResult.outcome, 'fix_ready');
});

test('bugfix and CR completion writeback validates results and rejects conflicts', async () => {
  const { actions, store, adapter } = service();
  store.updateSettings({ crWakerId: 'mock-cr-waker' });
  adapter.getSession = async (id) => ({
    status: 'completed',
    raw: { agentId: id.startsWith('aaaa') ? 'mock-bugfix-waker' : 'mock-cr-waker' },
  });
  const bugfix = store.createPreview({
    actionKey: 'wb-bugfix', type: 'dispatch_bugfix', primaryIssueId,
    targetIds: [primaryIssueId], payload: { diagnosisSummary: '根因' },
  });
  store.update(bugfix.id, { status: 'executing', wakerSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', wakerId: 'mock-bugfix-waker' });
  const result = {
    outcome: 'fix_ready', branch: 'fix/x', commits: ['abc'], mrUrl: 'https://mr/1',
    mrId: '1', testSummary: '通过', gateEvidence: ['ci'], blockedReason: null,
  };
  const completed = await actions.completeBugfixSession({
    issueId: primaryIssueId, sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', result,
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.businessResult.mrUrl, 'https://mr/1');
  await assert.rejects(actions.completeBugfixSession({
    issueId: primaryIssueId, sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    result: { ...result, mrUrl: 'https://mr/2' },
  }), /BUGFIX_RESULT_CONFLICT/);
  const cr = store.createPreview({
    actionKey: 'wb-cr', type: 'dispatch_cr', primaryIssueId,
    targetIds: [primaryIssueId], payload: { diagnosisSummary: '根因' },
  });
  store.update(cr.id, { status: 'executing', wakerSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', wakerId: 'mock-cr-waker' });
  const crResult = { verdict: 'non_blocking', findings: [], reviewedSha: 'abc', summary: '未阻塞' };
  const crCompleted = await actions.completeCrSession({
    issueId: primaryIssueId, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', result: crResult,
  });
  assert.equal(crCompleted.status, 'completed');
  assert.equal(crCompleted.businessResult.verdict, 'non_blocking');
  await assert.rejects(actions.completeCrSession({
    issueId: primaryIssueId, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    result: { ...crResult, verdict: 'blocking' },
  }), /CR_RESULT_CONFLICT/);
});

test('bugfix preview reuses only the active round and starts a new round after completion', async () => {
  const { actions, store } = service();
  const first = actions.preview(input('dispatch_bugfix'));
  assert.equal(first.status, 'previewed');
  const changed = input('dispatch_bugfix');
  changed.payload.diagnosisSummary = '另一份诊断摘要，不应产生第二个活动任务';
  const again = actions.preview(changed);
  assert.equal(again.id, first.id);
  await actions.confirm(first.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  const completed = await actions.refresh(first.id);
  assert.equal(completed.status, 'completed');
  const second = actions.preview(input('dispatch_bugfix'));
  assert.notEqual(second.id, first.id);
  assert.equal(second.status, 'previewed');
  assert.equal(second.roundNo, 2);
  assert.equal(store.actionsForIssue(primaryIssueId, 'dispatch_bugfix').length, 2);
});

test('bugfix and CR completion reject a mismatched Issue and recover result-invalid states', async () => {
  const { actions, store, adapter } = service();
  store.updateSettings({ crWakerId: 'mock-cr-waker' });
  adapter.getSession = async () => ({ status: 'completed', raw: { agentId: 'mock-bugfix-waker' } });
  const bugfix = store.createPreview({
    actionKey: 'bind-bugfix', type: 'dispatch_bugfix', primaryIssueId,
    targetIds: [primaryIssueId], payload: { diagnosisSummary: '根因' },
  });
  store.update(bugfix.id, { status: 'unknown', errorCode: 'BUGFIX_RESULT_INVALID', wakerSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', wakerId: 'mock-bugfix-waker' });
  const result = {
    outcome: 'blocked', branch: null, commits: [], mrUrl: null, mrId: null,
    testSummary: '', gateEvidence: [], blockedReason: '测试未过',
  };
  await assert.rejects(actions.completeBugfixSession({
    issueId: duplicateId, sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', result,
  }), /BUGFIX_SESSION_CONFLICT/);
  const recovered = await actions.completeBugfixSession({
    issueId: primaryIssueId, sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', result,
  });
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.businessResult.outcome, 'blocked');
  const cr = store.createPreview({
    actionKey: 'bind-cr', type: 'dispatch_cr', primaryIssueId,
    targetIds: [primaryIssueId], payload: { diagnosisSummary: '根因' },
  });
  store.update(cr.id, { status: 'executing', wakerSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', wakerId: 'mock-cr-waker' });
  await assert.rejects(actions.completeCrSession({
    issueId: duplicateId, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    result: { verdict: 'blocking', findings: [], reviewedSha: 'abc', summary: '' },
  }), /CR_SESSION_CONFLICT/);
});

test('concurrent completion writebacks allow only one terminal result', async () => {
  const { actions, store, adapter } = service();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  adapter.getSession = async () => {
    await gate;
    return { status: 'completed', raw: { agentId: 'mock-bugfix-waker' } };
  };
  const bugfix = store.createPreview({
    actionKey: 'race-bugfix', type: 'dispatch_bugfix', primaryIssueId,
    targetIds: [primaryIssueId], payload: { diagnosisSummary: '根因' },
  });
  store.update(bugfix.id, { status: 'executing', wakerSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', wakerId: 'mock-bugfix-waker' });
  const blocked = {
    outcome: 'blocked', branch: null, commits: [], mrUrl: null, mrId: null,
    testSummary: '', gateEvidence: [], blockedReason: '测试未过',
  };
  const ready = {
    outcome: 'fix_ready', branch: 'fix/x', commits: ['abc'], mrUrl: 'https://mr/1',
    mrId: '1', testSummary: '通过', gateEvidence: [], blockedReason: null,
  };
  const first = actions.completeBugfixSession({
    issueId: primaryIssueId, sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', result: blocked,
  });
  const second = actions.completeBugfixSession({
    issueId: primaryIssueId, sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', result: ready,
  });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await Promise.allSettled([first, second]);
  const fulfilled = results.filter((item) => item.status === 'fulfilled');
  const rejected = results.filter((item) => item.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /BUGFIX_RESULT_CONFLICT/);
  const final = store.get(bugfix.id);
  assert.equal(JSON.stringify(final.businessResult), JSON.stringify(fulfilled[0].value.businessResult));
});

test('executing action without a session is marked start-unknown only after the claim timeout', async () => {
  const { actions, store } = service();
  const preview = actions.preview(input('dispatch_bugfix'));
  store.update(preview.id, { status: 'executing', wakerSessionId: null });
  const fresh = await actions.refresh(preview.id);
  assert.equal(fresh.status, 'executing');
  store.db.prepare("UPDATE actions SET updated_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 120_000).toISOString(), preview.id);
  const stale = await actions.refresh(preview.id);
  assert.equal(stale.status, 'unknown');
  assert.equal(stale.errorCode, 'WAKER_START_UNKNOWN');
  const retry = actions.preview(input('dispatch_bugfix'));
  assert.notEqual(retry.id, preview.id);
  assert.equal(retry.status, 'previewed');
});

test('bugfix start resumes the existing session with the same title instead of duplicating', async () => {
  const { actions, adapter } = service();
  const first = actions.preview(input('dispatch_bugfix'));
  const confirmed = await actions.confirm(first.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  await actions.refresh(first.id);
  const second = actions.preview(input('dispatch_bugfix'));
  await actions.confirm(second.id, { confirmedByUser: true });
  assert.equal(adapter.created.length, 1);
  assert.equal(adapter.resumed.length, 1);
  assert.equal(adapter.resumed[0].sessionId, confirmed.wakerSessionId);
  assert.equal(adapter.resumed[0].actionType, 'dispatch_bugfix');
});

test('refresh never overwrites a terminal result written by completion', async () => {
  const { actions, store, adapter } = service();
  const preview = actions.preview(input('dispatch_bugfix'));
  await actions.confirm(preview.id, { confirmedByUser: true });
  store.update(preview.id, { wakerSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', wakerId: 'mock-bugfix-waker' });
  adapter.getSession = async () => ({ status: 'completed', raw: { agentId: 'mock-bugfix-waker' } });
  const ready = {
    outcome: 'fix_ready', branch: 'fix/x', commits: ['abc'], mrUrl: 'https://mr/1',
    mrId: '1', testSummary: '通过', gateEvidence: [], blockedReason: null,
  };
  const completed = await actions.completeBugfixSession({
    issueId: primaryIssueId, sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', result: ready,
  });
  assert.equal(completed.status, 'completed');
  adapter.getBugfixResult = async () => ({
    outcome: 'blocked', branch: null, commits: [], mrUrl: null, mrId: null,
    testSummary: '', gateEvidence: [], blockedReason: '不应覆盖终态',
  });
  const after = await actions.refresh(preview.id);
  assert.equal(after.status, 'completed');
  assert.equal(after.businessResult.outcome, 'fix_ready');
  assert.equal(after.businessResult.mrUrl, 'https://mr/1');
  adapter.getBugfixResult = async () => null;
  const still = await actions.refresh(preview.id);
  assert.equal(still.status, 'completed');
  assert.equal(still.businessResult.outcome, 'fix_ready');
  assert.ok(store.get(preview.id).businessResult);
});

test('start binds an unregistered session from a lost receipt without resending the task', async () => {
  const { actions, adapter } = service();
  adapter.sessions.set('lost-receipt-session', {
    createdAt: Date.now(), status: 'running',
    request: { title: `bugfix ${primaryIssueId}` },
  });
  const preview = actions.preview(input('dispatch_bugfix'));
  const confirmed = await actions.confirm(preview.id, { confirmedByUser: true });
  assert.equal(confirmed.wakerSessionId, 'lost-receipt-session');
  assert.equal(confirmed.status, 'executing');
  assert.equal(adapter.created.length, 0);
  assert.equal(adapter.resumed.length, 0);
});

test('resume receipt loss records the target session and recovers without resending', async () => {
  const { actions, adapter } = service();
  const first = actions.preview(input('dispatch_bugfix'));
  const confirmed = await actions.confirm(first.id, { confirmedByUser: true });
  await new Promise((resolve) => setTimeout(resolve, 35));
  await actions.refresh(first.id);
  adapter.resumeSession = async () => { throw new Error('receipt lost'); };
  const second = actions.preview(input('dispatch_bugfix'));
  const failed = await actions.confirm(second.id, { confirmedByUser: true });
  assert.equal(failed.status, 'unknown');
  assert.equal(failed.errorCode, 'WAKER_START_UNKNOWN');
  assert.equal(failed.wakerSessionId, confirmed.wakerSessionId);
  const again = actions.preview(input('dispatch_bugfix'));
  assert.equal(again.id, second.id);
  adapter.getSession = async () => ({ status: 'completed', raw: { agentId: 'mock-bugfix-waker' } });
  const pending = await actions.refresh(second.id);
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.errorCode, 'WAKER_RUN_UNKNOWN');
  assert.equal(adapter.resumed.length, 0);
  assert.equal(adapter.created.length, 1);
  adapter.sessions.get(confirmed.wakerSessionId).cursor = 2;
  const recovered = await actions.refresh(second.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.businessResult.outcome, 'fix_ready');
  assert.equal(adapter.resumed.length, 0);
  assert.equal(adapter.created.length, 1);
});
