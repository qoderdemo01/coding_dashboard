import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DashboardStore } from '../src/store.js';
import { ProjectTasks } from '../src/project-tasks.js';
import { TaskEvents } from '../src/task-events.js';
import { BridgeAuth } from '../src/bridge-auth.js';
import { BridgeExecution } from '../src/bridge-execution.js';
import { createApp } from '../src/app.js';

const collector = '111111111111'; const token = 'l'.repeat(40); const control = 'c'.repeat(40);
function setup(db) {
  const store = new DashboardStore(db); const tasks = new ProjectTasks(store);
  const project = tasks.projects()[0] ?? tasks.saveProject({ name: 'Generic', source: { type: 'custom_tracker', instance: 'test', scope: 'repo' }, roles: { collector, diagnosis: collector } });
  const auth = new BridgeAuth({ controlToken: control, agents: [{ token, wakerId: collector, projectIds: [project.id], roles: ['collector', 'diagnosis'] }] });
  const principal = auth.authenticate({ headers: { authorization: `Bearer ${token}` } }, true);
  return { store, tasks, project, auth, principal, events: new TaskEvents(tasks, auth) };
}
function event(s, overrides = {}) {
  return { schemaVersion: 1, eventId: 'delivery-1', type: 'task.created', source: { type: s.project.source.type, instance: 'test', scope: 'repo' },
    sourceVersion: { clock: 'source.counter', position: '100' }, task: { externalId: 'issue:42', title: 'Title', description: 'Body', status: 'open', createdAt: '2026-12-04T00:00:00Z' }, ...overrides };
}
const send = (s, e) => s.events.ingest(s.principal, s.project.id, e);

test('generic events create tasks atomically, replay receipts and never create execution actions', () => {
  const s = setup(); const e = event(s); const receipt = send(s, e);
  assert.equal(receipt.outcome, 'created'); assert.equal(receipt.actionCreated, false);
  assert.deepEqual(send(s, e), receipt);
  assert.deepEqual(s.events.receipt(s.principal, s.project.id, e.eventId), receipt);
  assert.equal(s.tasks.tasks().length, 1); assert.equal(s.store.actionsForIssue(receipt.taskId).length, 0);
  assert.equal(s.tasks.task(receipt.taskId).capabilities.feedback, false);
  assert.equal(s.tasks.task(receipt.taskId).capabilities.customerReply, false); s.store.close();
});

test('source scope, role, event shape and created time are validated before writes', () => {
  const s = setup(); const e = event(s);
  assert.throws(() => send(s, { ...e, source: { ...e.source, scope: 'other' } }), /EVENT_SOURCE_MISMATCH/);
  assert.throws(() => s.events.ingest({ ...s.principal, roles: ['diagnosis'] }, s.project.id, e), /BRIDGE_SCOPE_DENIED/);
  assert.throws(() => send(s, { ...e, sourceVersion: { clock: 'source.counter', position: '01' } }), /INVALID_SOURCE_VERSION/);
  assert.throws(() => send(s, { ...e, type: 'run.automatically' }), /INVALID_TASK_EVENT/);
  assert.throws(() => send(s, { ...e, task: { ...e.task, createdAt: undefined } }), /EVENT_CREATED_AT_REQUIRED/);
  assert.throws(() => send(s, { ...e, type: 'review.updated' }), /REVIEW_MATERIAL_REQUIRED/);
  assert.equal(s.tasks.tasks().length, 0); s.store.close();
});

test('same delivery with different material conflicts; no raw event body is stored in receipt ledger', () => {
  const s = setup(); const e = event(s); send(s, e);
  assert.throws(() => send(s, { ...e, task: { ...e.task, title: 'Changed' } }), /SOURCE_EVENT_CONTENT_CONFLICT/);
  const row = s.store.db.prepare('SELECT * FROM task_source_events').get();
  assert.equal(row.receipt.includes('Body'), false); assert.equal(row.payload_hash.length, 64); s.store.close();
});

test('newer identical materials advance watermark without invalidating task revision', () => {
  const s = setup(); const e = event(s); const first = send(s, e);
  const second = send(s, { ...e, eventId: 'delivery-2', sourceVersion: { ...e.sourceVersion, position: '101' } });
  assert.equal(second.outcome, 'unchanged'); assert.equal(second.revision, first.revision);
  assert.equal(s.store.db.prepare('SELECT position FROM task_event_heads').get().position, '101'); s.store.close();
});

test('out-of-order events do not revert material; equal source version conflicts fail closed', () => {
  const s = setup(); const e = event(s); const first = send(s, e);
  const newer = { ...e, eventId: 'delivery-2', type: 'task.updated', task: { ...e.task, description: 'New body' }, sourceVersion: { ...e.sourceVersion, position: '102' } };
  const second = send(s, newer); assert.equal(second.taskId, first.taskId); assert.notEqual(second.revision, first.revision);
  assert.equal(send(s, { ...e, eventId: 'delivery-old', sourceVersion: { ...e.sourceVersion, position: '101' } }).outcome, 'ignored_stale');
  assert.equal(s.tasks.task(first.taskId).description, 'New body');
  assert.throws(() => send(s, { ...e, eventId: 'delivery-conflict', sourceVersion: newer.sourceVersion }), /SOURCE_VERSION_CONFLICT/);
  assert.throws(() => send(s, { ...newer, eventId: 'delivery-clock', sourceVersion: { clock: 'other.clock', position: '103' } }), /SOURCE_CLOCK_CHANGED/); s.store.close();
});

test('returning to earlier content creates a new generation and cannot revive historical acceptance', () => {
  const s = setup(); const e = event(s); const first = send(s, e);
  const changed = send(s, { ...e, eventId: 'changed', sourceVersion: { ...e.sourceVersion, position: '101' }, task: { ...e.task, title: 'Changed' } });
  const reverted = send(s, { ...e, eventId: 'reverted', sourceVersion: { ...e.sourceVersion, position: '102' } });
  assert.notEqual(reverted.revision, first.revision); assert.notEqual(reverted.revision, changed.revision);
  assert.equal(reverted.taskId, first.taskId); s.store.close();
});

test('monotonic positions are compared without numeric precision loss', () => {
  const s = setup(); const e = event(s, { sourceVersion: { clock: 'counter', position: '9007199254740992' } }); send(s, e);
  const updated = send(s, { ...e, eventId: 'next', sourceVersion: { clock: 'counter', position: '9007199254740993' }, task: { ...e.task, title: 'Next' } });
  assert.equal(updated.outcome, 'updated'); s.store.close();
});

test('legacy tasks require matching baseline and event-managed tasks reject unsequenced imports', () => {
  const s = setup(); const e = event(s);
  const old = s.tasks.importTask(s.project.id, { ...e.task, revision: 'legacy' });
  assert.throws(() => send(s, { ...e, task: { ...e.task, title: 'Different' } }), /EVENT_BASELINE_REQUIRED/);
  assert.equal(send(s, e).revision, old.revision);
  assert.throws(() => s.tasks.importTask(s.project.id, { ...e.task, revision: 'v2', expectedRevision: 'legacy', title: 'Different' }), /EVENT_INGESTION_REQUIRED/);
  assert.equal(s.tasks.task(old.taskId).revision, 'legacy'); s.store.close();
});

test('event enrollment between direct-import check and UPDATE cannot bypass the atomic predicate', () => {
  const root = mkdtempSync(join(tmpdir(), 'event-enrollment-race-')); const db = join(root, 'test.sqlite');
  const one = setup(db); const two = setup(db);
  try {
    const e = event(one); const old = one.tasks.importTask(one.project.id, { ...e.task, revision: 'legacy' });
    const prepare = one.store.db.prepare.bind(one.store.db); let enrolled = false;
    one.store.db.prepare = (sql) => {
      if (sql.startsWith('UPDATE tasks SET') && !enrolled) { enrolled = true; send(two, e); }
      return prepare(sql);
    };
    assert.throws(() => one.tasks.importTask(one.project.id, { ...e.task, revision: 'next', expectedRevision: 'legacy', title: 'Unsafe overwrite' }), /EVENT_INGESTION_REQUIRED/);
    assert.equal(enrolled, true); assert.equal(one.tasks.task(old.taskId).title, e.task.title);
    assert.equal(send(two, { ...e, eventId: 'next-event', sourceVersion: { ...e.sourceVersion, position: '101' }, task: { ...e.task, title: 'Sequenced update' } }).outcome, 'updated');
  } finally { one.store.close(); two.store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('review snapshots are provider neutral, namespace isolated and SHA changes invalidate revision', () => {
  const s = setup(); const e = event(s); const issue = send(s, e);
  const review = { ...e, eventId: 'review-1', type: 'review.updated', task: { ...e.task, externalId: 'review:42', review: { id: '42', url: 'https://example.com/review/42', headSha: 'a'.repeat(40) } } };
  const one = send(s, review); assert.notEqual(one.taskId, issue.taskId);
  const two = send(s, { ...review, eventId: 'review-2', sourceVersion: { ...e.sourceVersion, position: '101' }, task: { ...review.task, review: { ...review.task.review, headSha: 'b'.repeat(40) } } });
  assert.notEqual(one.revision, two.revision); assert.equal(s.tasks.task(two.taskId).review.headSha, 'b'.repeat(40)); s.store.close();
});

test('rollback leaves no partial task or receipt when import fails', () => {
  const s = setup(); const original = s.tasks.importTask;
  s.tasks.importTask = (...args) => { original.call(s.tasks, ...args); throw Error('synthetic failure'); };
  assert.throws(() => send(s, event(s)), /synthetic failure/);
  for (const table of ['tasks', 'task_event_heads', 'task_source_events']) assert.equal(s.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  s.store.close();
});

test('event receipts and watermarks survive close/reopen and two database handles', () => {
  const root = mkdtempSync(join(tmpdir(), 'task-events-')); const db = join(root, 'events.sqlite');
  try {
    const one = setup(db); const e = event(one); const receipt = send(one, e); one.store.close();
    const two = setup(db); const three = setup(db); assert.deepEqual(send(two, e), receipt); assert.deepEqual(send(three, e), receipt);
    assert.equal(two.tasks.tasks().length, 1); two.store.close(); three.store.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('authenticated HTTP ingestion enforces collector scope and GET reconciliation without control access', async (t) => {
  const s = setup(); const execution = new BridgeExecution(s.store, s.tasks, s.auth);
  const server = createApp({ store: s.store, provider: s.tasks.provider(), adapter: execution.sessionAdapter(), bridge: execution, auth: s.auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => { server.close(); s.store.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (bearer, body) => fetch(origin + '/api/bridge/source-events', { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post(control, { projectId: s.project.id, event: event(s) })).status, 401);
  assert.equal((await post(token, { projectId: 'f'.repeat(32), event: event(s) })).status, 403);
  const r = await post(token, { projectId: s.project.id, event: event(s) }); assert.equal(r.status, 200); const receipt = await r.json();
  const get = await fetch(origin + `/api/bridge/source-events?projectId=${s.project.id}&eventId=delivery-1`, { headers: { Authorization: `Bearer ${token}` } });
  assert.deepEqual(await get.json(), receipt); assert.equal(s.store.actionsForIssue(receipt.taskId).length, 0);
});
