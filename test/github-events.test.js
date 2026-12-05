import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DashboardStore } from '../src/store.js';
import { ProjectTasks } from '../src/project-tasks.js';
import { BridgeAuth } from '../src/bridge-auth.js';
import { BridgeExecution } from '../src/bridge-execution.js';
import { createApp } from '../src/app.js';
import { githubEventTarget, normalizeGitHubEvent, prepareGithubDelivery } from '../src/github-events.js';
import { readGitHubSnapshot } from '../tools/collect-github-event.mjs';
import { DashboardBridgeClient } from '../../skill/dashboard-bridge/scripts/client.mjs';

const collector = '111111111111'; const token = 'l'.repeat(40);
const project = { id: 'a'.repeat(32), source: { type: 'github', instance: 'github.com', scope: 'fixture/repo' } };
const notification = { deliveryId: 'delivery-1', event: 'issues', payload: { action: 'opened', repository: { full_name: 'fixture/repo' }, issue: { id: 500, number: 42, updated_at: '2026-12-04T00:01:00Z' } } };
const snapshot = { id: 500, number: 42, title: 'Fixture issue', body: 'Fixture body', state: 'open', html_url: 'https://github.com/fixture/repo/issues/42', created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:01:00Z' };
function prEvent() {
  return { ...notification, event: 'pull_request', payload: { action: 'opened', repository: notification.payload.repository, number: 42, pull_request: notification.payload.issue } };
}

test('GitHub opened/edited become generic task events from source readback, not webhook text', () => {
  const e = normalizeGitHubEvent(project, notification, snapshot);
  assert.equal(e.type, 'task.created'); assert.equal(e.task.externalId, 'issue:42'); assert.equal(e.task.description, 'Fixture body');
  assert.equal(e.sourceVersion.position, String(Date.parse(snapshot.updated_at)));
  const edited = normalizeGitHubEvent(project, { ...notification, payload: { ...notification.payload, action: 'edited' } }, snapshot);
  assert.equal(edited.type, 'task.updated'); assert.equal(e.task.assignee, null);
});

test('adapter rejects unsupported actions and foreign repository before source lookup', () => {
  for (const action of ['labeled', 'synchronize', 'closed']) {
    assert.throws(() => githubEventTarget(project, { ...notification, payload: { ...notification.payload, action } }), /GITHUB_EVENT_UNSUPPORTED/);
  }
  assert.throws(() => githubEventTarget(project, { ...notification, event: 'issue_comment' }), /GITHUB_EVENT_UNSUPPORTED/);
  assert.throws(() => githubEventTarget(project, { ...notification, payload: { ...notification.payload, repository: { full_name: 'other/repo' } } }), /GITHUB_REPOSITORY_MISMATCH/);
  assert.throws(() => githubEventTarget({ ...project, source: { ...project.source, type: 'gitlab' } }, notification), /GITHUB_PROJECT_REQUIRED/);
});

test('source readback rejects wrong object, foreign URLs, insecure URLs and older snapshots', () => {
  for (const patch of [{ id: 501 }, { number: 43 }, { html_url: 'https://github.com/other/repo/issues/42' }, { html_url: 'https://github.com/fixture/repo/pull/42' },
    { html_url: 'https://user:secret@github.com/fixture/repo/issues/42' }, { html_url: 'http://github.com/fixture/repo/issues/42' },
    { html_url: 'https://github.com/fixture/repo/issues/42?token=test' }, { updated_at: '2026-12-04T00:00:30Z' }]) {
    assert.throws(() => normalizeGitHubEvent(project, notification, { ...snapshot, ...patch }));
  }
});

test('timestamps, scope, body and numbers fail closed instead of guessing', () => {
  assert.throws(() => normalizeGitHubEvent(project, notification, { ...snapshot, updated_at: '2026-12-04 00:01:00' }), /GITHUB_TIMESTAMP_REQUIRED/);
  assert.throws(() => normalizeGitHubEvent(project, notification, { ...snapshot, updated_at: '2026-02-30T00:00:00Z' }), /GITHUB_TIMESTAMP_REQUIRED/);
  assert.throws(() => normalizeGitHubEvent(project, notification, { ...snapshot, pull_request: {} }), /GITHUB_OBJECT_KIND_MISMATCH/);
  assert.throws(() => normalizeGitHubEvent(project, notification, { ...snapshot, body: 42 }), /GITHUB_BODY_INVALID/);
  assert.throws(() => normalizeGitHubEvent(project, notification, { ...snapshot, body: 'x'.repeat(20_001) }), /INVALID_TEXT/);
  assert.throws(() => githubEventTarget(project, { ...notification, payload: { ...notification.payload, issue: { ...notification.payload.issue, number: '--help' } } }), /GITHUB_NUMBER_REQUIRED/);
  assert.throws(() => githubEventTarget({ ...project, source: { ...project.source, scope: '../repo' } }, notification), /GITHUB_REPOSITORY_REQUIRED/);
  assert.throws(() => githubEventTarget({ ...project, source: { ...project.source, instance: 'github.com/other' } }, notification), /GITHUB_HOST_REQUIRED/);
});

test('PR and Issue numbers are namespaced and review material carries complete head SHA', () => {
  const issue = normalizeGitHubEvent(project, notification, snapshot);
  const review = normalizeGitHubEvent(project, prEvent(), { ...snapshot, html_url: 'https://github.com/fixture/repo/pull/42', head: { sha: 'a'.repeat(40) } });
  assert.notEqual(issue.task.externalId, review.task.externalId); assert.equal(review.type, 'review.updated');
  assert.equal(review.task.review.headSha, 'a'.repeat(40));
  assert.throws(() => normalizeGitHubEvent(project, prEvent(), { ...snapshot, html_url: 'https://github.com/fixture/repo/pull/42', head: { sha: 'short' } }), /INVALID_REVIEW_SHA/);
});

test('gh readback is a bounded GET argv call; credentials and raw stderr are never surfaced', async () => {
  let invoked;
  const target = githubEventTarget(project, notification);
  const result = await readGitHubSnapshot(target, async (...args) => { invoked = args; return { stdout: JSON.stringify(snapshot) }; });
  assert.deepEqual(result, snapshot); assert.equal(invoked[0], 'gh');
  assert.deepEqual(invoked[1], ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/fixture/repo/issues/42']);
  assert.equal(invoked[2].timeout, 30_000);
  await assert.rejects(readGitHubSnapshot(target, async () => { throw Error('secret raw stderr'); }), /^Error: GITHUB_READBACK_UNAVAILABLE$/);
});

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'github-event-test-'));
  const store = new DashboardStore(join(root, 'test.sqlite')); const tasks = new ProjectTasks(store);
  const p = tasks.saveProject({ name: 'Fixture', source: project.source, roles: { collector, diagnosis: collector } });
  const auth = new BridgeAuth({ controlToken: 'c'.repeat(40), agents: [{ token, wakerId: collector, projectIds: [p.id], roles: ['collector', 'diagnosis'] }] });
  const execution = new BridgeExecution(store, tasks, auth); const server = createApp({ store, provider: tasks.provider(), adapter: execution.sessionAdapter(), bridge: execution, auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const options = { origin: `http://127.0.0.1:${server.address().port}`, token, wakerId: collector, sessionId: randomUUID(), stateDir: join(root, 'state') };
  return { root, store, tasks, project: p, execution, options, client: new DashboardBridgeClient(options) };
}

test('collector stages a frozen event, recovers the same delivery without rereading changed source', async (t) => {
  const s = await fixture(t); let reads = 0;
  const first = await prepareGithubDelivery({ client: s.client, project: s.project, notification, readSnapshot: async () => { reads++; return snapshot; } });
  assert.equal(first.sent, false); assert.equal(s.tasks.tasks().length, 0);
  const second = await prepareGithubDelivery({ client: s.client, project: s.project, notification, readSnapshot: async () => { reads++; return { ...snapshot, body: 'Later contents' }; } });
  assert.equal(second.file, first.file); assert.equal(second.recovered, true); assert.equal(reads, 1);
  const receipt = await s.client.sendSourceEvent(first.file); assert.equal(receipt.outcome, 'created');
  assert.deepEqual(await s.client.sendSourceEvent(second.file), receipt); assert.equal(s.tasks.tasks().length, 1);
  assert.equal(s.store.actionsForIssue(receipt.taskId).length, 0);
  assert.equal(s.client.load(first.file).data.event.task.description, snapshot.body);
});

test('lost HTTP acknowledgement reconciles only GET with original event across collector Sessions', async (t) => {
  const s = await fixture(t); let posts = 0;
  const client = new DashboardBridgeClient({ ...s.options, fetchImpl: async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith('/source-events') && options.method === 'POST') { posts++; throw Error('synthetic response lost after commit'); }
    return response;
  } });
  const prepared = client.prepareSourceEvent(s.project.id, normalizeGitHubEvent(s.project, notification, snapshot));
  await assert.rejects(client.sendSourceEvent(prepared.file), /BRIDGE_WRITE_UNKNOWN_RECONCILE/);
  const resumed = new DashboardBridgeClient({ ...s.options, sessionId: randomUUID() });
  const receipt = await resumed.reconcileSourceEvent(prepared.file); assert.equal(receipt.outcome, 'created');
  await resumed.sendSourceEvent(prepared.file); assert.equal(posts, 1); assert.equal(s.tasks.tasks().length, 1);
});

test('receipt payload identity conflicts are rejected instead of silently adopting another event', async (t) => {
  const s = await fixture(t); const e = normalizeGitHubEvent(s.project, notification, snapshot);
  const original = s.client.prepareSourceEvent(s.project.id, e); await s.client.sendSourceEvent(original.file);
  const other = new DashboardBridgeClient({ ...s.options, stateDir: join(s.root, 'other-state') });
  const conflict = other.prepareSourceEvent(s.project.id, { ...e, task: { ...e.task, title: 'Different' } });
  await assert.rejects(other.sendSourceEvent(conflict.file), /SOURCE_EVENT_CONTENT_CONFLICT/);
  assert.equal(s.tasks.tasks()[0].title, snapshot.title);
});

test('older delivery cannot roll back current GitHub snapshot; identical source time conflicts need requery', async (t) => {
  const s = await fixture(t);
  const send = async (n, value) => {
    const e = normalizeGitHubEvent(s.project, n, value); const prepared = s.client.prepareSourceEvent(s.project.id, e); return s.client.sendSourceEvent(prepared.file);
  };
  const one = await send(notification, snapshot);
  const two = await send({ ...notification, deliveryId: 'delivery-2' }, { ...snapshot, body: 'Latest', updated_at: '2026-12-04T00:02:00Z' });
  assert.notEqual(one.revision, two.revision);
  assert.equal((await send({ ...notification, deliveryId: 'delivery-old' }, snapshot)).outcome, 'ignored_stale');
  await assert.rejects(send({ ...notification, deliveryId: 'delivery-equal' }, { ...snapshot, body: 'Conflict', updated_at: '2026-12-04T00:02:00Z' }), /SOURCE_VERSION_CONFLICT/);
  assert.equal(s.tasks.task(one.taskId).description, 'Latest');
});

test('receipt hash is stable across JSON object key order', async (t) => {
  const s = await fixture(t); const e = normalizeGitHubEvent(s.project, notification, snapshot);
  const first = s.client.prepareSourceEvent(s.project.id, e); const receipt = await s.client.sendSourceEvent(first.file);
  const reversed = Object.fromEntries(Object.entries(e).reverse());
  const other = new DashboardBridgeClient({ ...s.options, stateDir: join(s.root, 'reverse-state') });
  const prepared = other.prepareSourceEvent(s.project.id, reversed);
  assert.deepEqual(await other.sendSourceEvent(prepared.file), receipt);
});
