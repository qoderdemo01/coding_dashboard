import test from 'node:test';
import assert from 'node:assert/strict';
import { DashboardStore } from '../src/store.js';
import { ProjectTasks, capabilitiesFor } from '../src/project-tasks.js';

export function config(type = 'github') {
  return { name: 'Project', source: { type, instance: 'instance', scope: 'repo', features: { customerReply: true, aiAnalysis: true } },
    repository: { baseBranch: 'main', allowedPaths: ['src/'] }, roles: { diagnosis: '111111111111', bugfix: '222222222222', cr: '333333333333' },
    notifications: { enabled: true, recipients: ['400394'] } };
}
const input = { externalId: '123', revision: 'v1', title: 'Issue', status: 'open', createdAt: '2026-12-04T00:00:00Z' };

test('source instances/projects isolate colliding external IDs', () => {
  const store = new DashboardStore(); const tasks = new ProjectTasks(store);
  const a = tasks.saveProject(config()); const b = tasks.saveProject(config('gitlab'));
  const one = tasks.importTask(a.id, input); const two = tasks.importTask(b.id, input);
  assert.notEqual(one.taskId, two.taskId); assert.match(one.taskId, /^[a-f0-9]{32}$/);
  assert.equal(tasks.importTask(a.id, input).taskId, one.taskId);
  assert.equal(one.capabilities.customerReply, false); assert.equal(one.capabilities.aiAnalysis, false);
  store.close();
});

test('Feedback extensions are selected by both source and explicit flags', () => {
  const store = new DashboardStore(); const tasks = new ProjectTasks(store);
  const c = config('feedback'); c.source.features.customerReply = false;
  const p = tasks.saveProject(c); assert.equal(capabilitiesFor(p).customerReply, false);
  c.source.features.customerReply = true;
  const updated = tasks.saveProject(c, p.id, p.revision); assert.equal(capabilitiesFor(updated).customerReply, true);
  assert.throws(() => tasks.saveProject(c, p.id, p.revision), /PROJECT_REVISION_CONFLICT/);
  c.source.scope = 'other'; assert.throws(() => tasks.saveProject(c, p.id, updated.revision), /SOURCE_IDENTITY_IMMUTABLE/);
  store.close();
});

test('task updates require same-revision contents or explicit predecessor', () => {
  const store = new DashboardStore(); const tasks = new ProjectTasks(store); const p = tasks.saveProject(config());
  const t = tasks.importTask(p.id, input);
  assert.throws(() => tasks.importTask(p.id, { ...input, title: 'Different' }), /TASK_REVISION_CONFLICT/);
  assert.throws(() => tasks.importTask(p.id, { ...input, revision: 'v2' }), /TASK_REVISION_CONFLICT/);
  assert.equal(tasks.importTask(p.id, { ...input, revision: 'v2', expectedRevision: 'v1' }).taskId, t.taskId);
  store.close();
});

test('configuration rejects credential URLs, path escapes and invalid targets', () => {
  const store = new DashboardStore(); const tasks = new ProjectTasks(store);
  for (const url of ['https://user:secret@example.com/repo', 'https://example.com/repo?token=x', 'javascript:alert(1)']) {
    assert.throws(() => tasks.saveProject({ ...config(), repository: { url } }));
  }
  assert.throws(() => tasks.saveProject({ ...config(), repository: { allowedPaths: ['../secret'] } }), /INVALID_ALLOWED_PATHS/);
  assert.throws(() => tasks.saveProject({ ...config(), roles: { bugfix: 'unknown' } }), /INVALID_WAKER/);
  assert.throws(() => tasks.saveProject({ ...config(), notifications: { recipients: ['someone'] } }), /INVALID_RECIPIENTS/);
  store.close();
});

test('new model leaves existing action records and pipeline settings intact', () => {
  const store = new DashboardStore();
  const action = store.createPreview({ actionKey: 'old', type: 'diagnose_issue', primaryIssueId: 'a'.repeat(32), targetIds: [], payload: {} });
  const settings = store.getSettings(); new ProjectTasks(store);
  assert.deepEqual(store.get(action.id), action); assert.deepEqual(store.getSettings(), settings);
  store.close();
});
