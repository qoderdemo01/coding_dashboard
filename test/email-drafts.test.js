import test from 'node:test';
import assert from 'node:assert/strict';
import { DashboardStore } from '../src/store.js';
import { MockWakerAdapter, emailDraftFromEvents } from '../src/waker-adapter.js';
import { DemoFeedbackProvider } from '../src/feedback-provider.js';
import { MockFeedbackAiProvider } from '../src/feedback-ai.js';
import { EmailDraftService } from '../src/email-drafts.js';

const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function setup() {
  const store = new DashboardStore();
  const adapter = new MockWakerAdapter();
  const provider = new DemoFeedbackProvider();
  const aiProvider = new MockFeedbackAiProvider();
  const service = new EmailDraftService(store, adapter, provider, aiProvider);
  return { store, adapter, provider, aiProvider, service };
}

test('email draft generation reuses the completed diagnosis Session without creating another Session', async () => {
  const { store, adapter, service } = setup();
  try {
    const session = await adapter.createSession({ target: 'diagnosis', title: `diagnosis ${issueId}`, message: 'diagnose' });
    adapter.sessions.get(session.sessionId).createdAt = 0;
    const diagnosis = store.createPreview({
      actionKey: 'draft-diagnosis-source', type: 'diagnose_issue', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    store.update(diagnosis.id, {
      status: 'completed', wakerSessionId: session.sessionId,
      diagnosisResult: {
        status: 'confirmed', rootCause: '配置同步失败', confidence: 'high', category: 'CODE_DEFECT',
        evidence: ['已核验'], missingMaterials: [], sessionId: session.sessionId,
      },
    });
    const started = await service.start(issueId, { category: 'CODE_DEFECT' });
    assert.equal(started.status, 'executing');
    assert.equal(started.wakerSessionId, session.sessionId);
    assert.equal(adapter.created.length, 1);
    assert.equal(adapter.resumed.length, 1);
    assert.match(adapter.resumed[0].message, /不发送邮件/);
    assert.match(adapter.resumed[0].message, /category、subject、body/);
    const repeated = await service.start(issueId, { category: 'CODE_DEFECT' });
    assert.equal(repeated.id, started.id);
    assert.equal(adapter.resumed.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const completed = await service.refresh(started.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.businessResult.source, 'diagnosis_session');
    assert.equal(completed.businessResult.sessionId, session.sessionId);
    assert.match(completed.businessResult.body, /QoderWake 产品团队/);
  } finally {
    store.close();
  }
});

test('email draft falls back to the existing Feedback AI report without creating a Session', async () => {
  const { store, adapter, service } = setup();
  try {
    const result = await service.start('dddddddddddddddddddddddddddddddd', { category: 'CODE_DEFECT' });
    assert.equal(result.status, 'completed');
    assert.equal(result.businessResult.source, 'feedback_ai');
    assert.equal(result.businessResult.sessionId, null);
    assert.match(result.businessResult.body, /初步分析/);
    assert.match(result.businessResult.body, /QoderWake 产品团队/);
    assert.equal(adapter.created.length, 0);
    assert.equal(adapter.resumed.length, 0);
  } finally {
    store.close();
  }
});

test('email draft weaves the user core content into the resumed diagnosis Session message', async () => {
  const { store, adapter, service } = setup();
  try {
    const session = await adapter.createSession({ target: 'diagnosis', title: `diagnosis ${issueId}`, message: 'diagnose' });
    adapter.sessions.get(session.sessionId).createdAt = 0;
    const diagnosis = store.createPreview({
      actionKey: 'draft-core-diagnosis-source', type: 'diagnose_issue', primaryIssueId: issueId,
      targetIds: [issueId], payload: {},
    });
    store.update(diagnosis.id, {
      status: 'completed', wakerSessionId: session.sessionId,
      diagnosisResult: {
        status: 'confirmed', rootCause: '配置同步失败', confidence: 'high', category: 'CODE_DEFECT',
        evidence: ['已核验'], missingMaterials: [], sessionId: session.sessionId,
      },
    });
    const started = await service.start(issueId, { category: 'CODE_DEFECT', coreContent: '核心要点：请客户升级到 1.2.24 后复测。' });
    assert.equal(started.status, 'executing');
    assert.equal(adapter.resumed.length, 1);
    assert.match(adapter.resumed[0].message, /核心要点：请客户升级到 1\.2\.24 后复测。/);
    assert.match(adapter.resumed[0].message, /用户提供的核心处理内容/);
  } finally {
    store.close();
  }
});

test('feedback AI fallback assembles the user core content into the standard email structure', async () => {
  const { store, adapter, service } = setup();
  try {
    const result = await service.start('dddddddddddddddddddddddddddddddd', {
      category: 'CODE_DEFECT', coreContent: '  核心处理建议：重启后重试。  ',
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.businessResult.source, 'feedback_ai');
    assert.match(result.businessResult.body, /^您好，/);
    assert.match(result.businessResult.body, /核心处理建议：重启后重试。/);
    assert.match(result.businessResult.body, /QoderWake 产品团队/);
    assert.equal(adapter.created.length, 0);
    assert.equal(adapter.resumed.length, 0);
  } finally {
    store.close();
  }
});

test('email draft rejects malformed or oversized core content', async () => {
  const { store, service } = setup();
  try {
    await assert.rejects(
      service.start('dddddddddddddddddddddddddddddddd', { category: 'CODE_DEFECT', coreContent: 123 }),
      (error) => error.code === 'INVALID_CORE_CONTENT',
    );
    await assert.rejects(
      service.start('dddddddddddddddddddddddddddddddd', { category: 'CODE_DEFECT', coreContent: 'x'.repeat(5001) }),
      (error) => error.code === 'CORE_CONTENT_TOO_LONG',
    );
  } finally {
    store.close();
  }
});

test('email draft does not invent content when neither diagnosis nor AI analysis exists', async () => {
  const { store, service } = setup();
  try {
    await assert.rejects(
      service.start('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', { category: 'CODE_DEFECT' }),
      (error) => error.code === 'AI_REPORT_NOT_FOUND',
    );
  } finally {
    store.close();
  }
});

test('email draft parser accepts only complete structured drafts', () => {
  const events = [{
    event_type: 'assistant', payload: { message: { content: '```json\n{"category":"CODE_DEFECT","subject":"关于问题的处理建议","body":"您好，\\n\\n完整正文"}\n```' } },
  }];
  assert.deepEqual(emailDraftFromEvents(events), {
    category: 'CODE_DEFECT', subject: '关于问题的处理建议', body: '您好，\n\n完整正文',
  });
  assert.equal(emailDraftFromEvents([{ event_type: 'assistant', payload: { message: { content: '{"category":"CODE_DEFECT"}' } } }]), null);
});
