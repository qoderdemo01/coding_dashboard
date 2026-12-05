import test from 'node:test';
import assert from 'node:assert/strict';
import { DashboardStore } from '../src/store.js';
import { derivePipeline, fixStatusOf } from '../src/pipeline.js';

const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function seed(store, type, fields = {}, extra = {}) {
  const action = store.createPreview({
    actionKey: `${type}:${Math.random()}`,
    type,
    primaryIssueId: issueId,
    targetIds: [issueId],
    payload: {},
    ...extra,
  });
  return store.update(action.id, fields);
}

test('fix status parses the agreed root cause prefixes only', () => {
  assert.equal(fixStatusOf({ rootCause: '【修复：已修复】【复现：未进行】根因' }), 'fixed');
  assert.equal(fixStatusOf({ rootCause: '【修复：未修复】【复现：已复现】根因' }), 'not_fixed');
  assert.equal(fixStatusOf({ rootCause: '【修复：修复待核验】【复现：未进行】根因' }), 'pending_verification');
  assert.equal(fixStatusOf({ rootCause: '没有前缀' }), 'unknown');
  assert.equal(fixStatusOf(null), 'unknown');
});

test('empty pipeline starts at intake with every stage not started', () => {
  const store = new DashboardStore();
  try {
    const pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.activeStage, 'intake');
    assert.equal(pipeline.stages.diagnosis.status, 'not_started');
    assert.equal(pipeline.stages.bugfix.status, 'not_started');
    assert.equal(pipeline.stages.cr.status, 'not_started');
    assert.equal(pipeline.stages.done.status, 'not_started');
    assert.deepEqual(pipeline.crHistory, []);
  } finally {
    store.close();
  }
});

test('diagnosis, bugfix and CR stages derive from the latest round and link sessions', () => {
  const store = new DashboardStore();
  try {
    const diagnosis = seed(store, 'diagnose_issue', {
      status: 'completed',
      wakerSessionId: 'diag-session',
      diagnosisResult: {
        status: 'confirmed', rootCause: '【修复：未修复】【复现：已复现】根因',
        confidence: 'high', category: 'CODE_DEFECT', evidence: [], missingMaterials: [],
      },
    });
    let pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.activeStage, 'diagnosis');
    assert.equal(pipeline.stages.diagnosis.status, 'confirmed');
    assert.equal(pipeline.stages.diagnosis.fixStatus, 'not_fixed');
    assert.equal(pipeline.stages.diagnosis.action.sessionId, 'diag-session');
    const bugfix = seed(store, 'dispatch_bugfix', {
      status: 'completed',
      wakerSessionId: 'bugfix-session',
      businessResult: {
        outcome: 'fix_ready', branch: 'fix/x', commits: ['abc123'], mrUrl: 'https://mr/1',
        mrId: '1', testSummary: '通过', gateEvidence: ['ci'], blockedReason: null,
      },
    }, { parentActionId: diagnosis.id, roundNo: 1 });
    pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.activeStage, 'bugfix');
    assert.equal(pipeline.stages.bugfix.status, 'fix_ready');
    seed(store, 'dispatch_cr', {
      status: 'completed',
      wakerSessionId: 'cr-session',
      businessResult: { verdict: 'non_blocking', findings: [], reviewedSha: 'abc123', summary: '未阻塞' },
    }, { parentActionId: bugfix.id, roundNo: 1, payload: { mrUrl: 'https://mr/1', branch: 'fix/x' } });
    pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.activeStage, 'cr');
    assert.equal(pipeline.stages.cr.status, 'non_blocking');
    assert.equal(pipeline.stages.cr.stale, false);
    assert.equal(pipeline.crHistory.length, 1);
    assert.equal(pipeline.crHistory[0].verdict, 'non_blocking');
    assert.equal(pipeline.crHistory[0].sessionId, 'cr-session');
    assert.equal(pipeline.crHistory[0].mrUrl, 'https://mr/1');
    assert.equal(pipeline.crHistory[0].branch, 'fix/x');
  } finally {
    store.close();
  }
});

test('a newer bugfix round stales the previous CR and SHA mismatch needs attention', () => {
  const store = new DashboardStore();
  try {
    const firstFix = seed(store, 'dispatch_bugfix', {
      status: 'completed', wakerSessionId: 'fix-1',
      businessResult: { outcome: 'fix_ready', branch: 'fix/1', commits: ['aaa111'], mrUrl: 'https://mr/1' },
    });
    seed(store, 'dispatch_cr', {
      status: 'completed', wakerSessionId: 'cr-1',
      businessResult: { verdict: 'non_blocking', findings: [], reviewedSha: 'bbb222', summary: '误配提交' },
    }, { parentActionId: firstFix.id });
    let pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.cr.status, 'attention');
    assert.equal(pipeline.stages.cr.shaMismatch, true);
    const secondFix = seed(store, 'dispatch_bugfix', {
      status: 'executing', wakerSessionId: 'fix-2',
    }, { roundNo: 2 });
    pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.cr.status, 'stale');
    assert.equal(pipeline.stages.cr.stale, true);
    assert.equal(pipeline.crHistory[0].stale, true);
    assert.equal(pipeline.stages.bugfix.status, 'running');
    assert.ok(secondFix.id);
  } finally {
    store.close();
  }
});

test('blocked bugfix, running actions and unknown actions map to their stage states', () => {
  const store = new DashboardStore();
  try {
    seed(store, 'diagnose_issue', { status: 'executing', wakerSessionId: 'diag-running' });
    let pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.diagnosis.status, 'running');
    seed(store, 'diagnose_issue', { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN', wakerSessionId: 'diag-unknown' });
    pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.diagnosis.status, 'attention');
    seed(store, 'dispatch_bugfix', {
      status: 'completed',
      businessResult: { outcome: 'blocked', blockedReason: '测试未过' },
    });
    pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.bugfix.status, 'blocked');
    seed(store, 'diagnose_issue', {
      status: 'completed',
      diagnosisResult: {
        status: 'unlocated', rootCause: '【修复：修复待核验】【复现：未进行】未定位',
        confidence: 'low', category: 'OTHER', evidence: [], missingMaterials: [],
      },
    });
    pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.diagnosis.status, 'unresolved');
    assert.equal(pipeline.stages.diagnosis.fixStatus, 'pending_verification');
  } finally {
    store.close();
  }
});

test('done requires verified business completion and partial email stays attention', () => {
  const store = new DashboardStore();
  try {
    seed(store, 'reply_email', {
      status: 'partial_email_sent',
      businessResult: { email: { status: 'sent' }, completion: { status: 'unconfirmed' } },
    });
    let pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.done.status, 'attention');
    assert.equal(pipeline.activeStage, 'intake');
    seed(store, 'reply_email', {
      status: 'completed',
      businessResult: { email: { status: 'sent' }, completion: { status: 'resolved' } },
    });
    pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.done.status, 'done');
    assert.equal(pipeline.activeStage, 'done');
  } finally {
    store.close();
  }
});

test('DWS close only completes the done stage after live issue resolution', () => {
  const store = new DashboardStore();
  try {
    seed(store, 'close_dws', { status: 'completed' });
    let pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.done.status, 'attention');
    store.saveLiveIssue({
      requestId: issueId, issueStatus: 'resolved', processState: null,
      processResult: null, gmtModified: null,
    });
    pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.done.status, 'done');
  } finally {
    store.close();
  }
});

test('a newer verified close action is not shadowed by an older partial email', () => {
  const store = new DashboardStore();
  try {
    seed(store, 'reply_email', {
      status: 'partial_email_sent',
      businessResult: { email: { status: 'sent' }, completion: { status: 'unconfirmed' } },
    });
    seed(store, 'close_as_duplicate', {
      status: 'completed',
      businessResult: { completion: { status: 'resolved' } },
    });
    store.saveLiveIssue({
      requestId: issueId, issueStatus: 'resolved', processState: null,
      processResult: null, gmtModified: null,
    });
    const pipeline = derivePipeline(store, issueId);
    assert.equal(pipeline.stages.done.status, 'done');
    assert.equal(pipeline.stages.done.action.type, 'close_as_duplicate');
    assert.equal(pipeline.activeStage, 'done');
  } finally {
    store.close();
  }
});
