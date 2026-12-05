import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { DashboardStore } from '../src/store.js';
import { ProjectTasks } from '../src/project-tasks.js';
import { BridgeAuth } from '../src/bridge-auth.js';
import { BridgeExecution } from '../src/bridge-execution.js';
import { createApp } from '../src/app.js';
import { derivePipeline } from '../src/pipeline.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';

const tokens = { control: 'c'.repeat(40), diagnosis: 'd'.repeat(40), bugfix: 'b'.repeat(40), cr: 'r'.repeat(40), verifier: 'v'.repeat(40), collector: 'l'.repeat(40) };
const wakers = { diagnosis: '111111111111', bugfix: '222222222222', cr: '333333333333', verifier: '444444444444', collector: '555555555555' };
function setup(type = 'github', features = {}, db, authOptions = {}) {
  const store = new DashboardStore(db); const tasks = new ProjectTasks(store);
  const project = tasks.saveProject({ name: 'Test', source: { type, instance: 'instance', scope: 'scope', features },
    repository: { url: 'https://example.com/repo', projectRef: 'public/project', allowedPaths: ['src/'] }, roles: wakers });
  const task = tasks.importTask(project.id, { externalId: '42', revision: 'v1', title: 'Test bug', status: 'open', createdAt: '2026-12-04T00:00:00Z' });
  const auth = new BridgeAuth({ ...authOptions, controlToken: tokens.control, agents: Object.keys(wakers).map((role) => ({ token: tokens[role], wakerId: wakers[role], projectIds: [project.id], roles: [role], consoleOrigin: 'http://127.0.0.1:19820' })) });
  const execution = new BridgeExecution(store, tasks, auth);
  const principal = (role) => auth.authenticate({ headers: { authorization: `Bearer ${tokens[role]}` } }, true);
  return { store, tasks, project, task, auth, execution, principal };
}
async function queued(s, type) {
  const a = await s.execution.previewWithRecovery({ type, primaryIssueId: s.task.taskId, targetIds: [s.task.taskId], payload: { category: 'INFRA', emailSubject: 'Subject', emailBody: 'Body' } });
  return s.execution.confirm(a.id, { confirmedByUser: true });
}
function complete(s, action, role, result) {
  const claimId = randomUUID(); const sessionId = randomUUID();
  const claim = s.execution.claim(s.principal(role), action.id, { claimId, sessionId, remoteSessionId: 'qs_test' });
  const event = { claimId, sessionId, nonce: claim.nonce, eventId: randomUUID(), sequence: 1, status: 'completed', result };
  return { receipt: s.execution.report(s.principal(role), action.id, event), event, claim };
}
const diagnosis = { status: 'confirmed', rootCause: 'Example cause', fixStatus: 'not_fixed', evidence: ['Code inspected'], missingMaterials: [] };
const commit = 'a'.repeat(40);
const fix = { outcome: 'fix_ready', branch: 'fix/example', commits: [commit], mrUrl: 'https://example.com/repo/pull/1', testSummary: 'tests passed', gateEvidence: ['local tests'] };

test('local control is opt-in and cannot grant bridge or non-loopback access', () => {
  const s = setup('github', {}, undefined, { localControl: true });
  try {
    const req = { headers: { host: '127.0.0.1:4180' }, socket: { remoteAddress: '127.0.0.1' } };
    assert.deepEqual(s.auth.authenticate(req), { kind: 'control' });
    assert.throws(() => new BridgeAuth({ controlToken: tokens.control }).authenticate(req), /AUTH_REQUIRED/);
    assert.throws(() => new BridgeAuth({ controlToken: tokens.control, localControl: '1' }), /INVALID_LOCAL_CONTROL/);
    assert.throws(() => s.auth.authenticate(req, true), /AUTH_REQUIRED/);
    for (const address of ['::1', '::ffff:127.0.0.1']) {
      assert.equal(s.auth.authenticate({ ...req, socket: { remoteAddress: address } }).kind, 'control');
    }
    for (const address of [undefined, '192.0.2.1', '127.0.0.2']) {
      assert.throws(() => s.auth.authenticate({ ...req, socket: { remoteAddress: address } }), /LOCAL_CONTROL_LOOPBACK_REQUIRED/);
    }
    for (const host of [undefined, 'attacker.example', '127.0.0.1.attacker.example:4180', 'localhost:99999', 'user@localhost:4180', '127.0.0.1:4180/']) {
      assert.throws(() => s.auth.authenticate({ ...req, headers: { host } }), /LOCAL_CONTROL_HOST_DENIED/);
    }
    for (const host of ['localhost:4180', '[::1]:4180']) {
      assert.equal(s.auth.authenticate({ ...req, headers: { host } }).kind, 'control');
    }
    assert.throws(() => s.auth.authenticate({ ...req, headers: { ...req.headers, origin: 'https://attacker.example' } }), /ORIGIN_DENIED/);
    assert.throws(() => s.auth.authenticate({ ...req, headers: { ...req.headers, 'sec-fetch-site': 'cross-site' } }), /ORIGIN_DENIED/);
    assert.throws(() => s.auth.authenticate({ ...req, headers: { ...req.headers, authorization: 'Bearer invalid' } }), /AUTH_REQUIRED/);
    const agent = s.auth.authenticate({ ...req, headers: { ...req.headers, authorization: `Bearer ${tokens.collector}` } });
    assert.equal(agent.kind, 'agent');
    assert.throws(() => s.auth.control(agent), /CONTROL_ACCESS_REQUIRED/);
    assert.equal(s.principal('collector').kind, 'agent');
  } finally { s.store.close(); }
});

test('local control HTTP access preserves JSON, cross-site and agent credential boundaries', async (t) => {
  const s = setup('github', {}, undefined, { localControl: true });
  const server = createApp({ store: s.store, provider: s.tasks.provider(), adapter: s.execution.sessionAdapter(), bridge: s.execution, auth: s.auth });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); s.store.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(origin + '/api/health')).status, 200);
  const projects = await fetch(origin + '/api/projects').then((r) => r.json());
  assert.equal(projects.items.length, 1);
  assert.equal((await fetch(origin + '/api/bridge/projects')).status, 401);
  assert.equal((await fetch(origin + '/api/bridge/projects', { headers: { Authorization: `Bearer ${tokens.control}` } })).status, 401);
  const bridgeProjects = await fetch(origin + '/api/bridge/projects', { headers: { Authorization: `Bearer ${tokens.collector}` } });
  assert.equal(bridgeProjects.status, 200);
  assert.equal((await bridgeProjects.json()).items[0].id, s.project.id);
  assert.equal((await fetch(origin + '/api/projects', { headers: { Authorization: `Bearer ${tokens.collector}` } })).status, 403);
  for (const headers of [{ Origin: 'https://attacker.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { Host: 'attacker.example' }]) {
    const status = await new Promise((resolve, reject) => {
      const req = httpRequest(origin + '/api/health', { headers }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(status, 403, JSON.stringify(headers));
  }
  assert.equal((await fetch(origin + '/api/projects', { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await fetch(origin + '/api/projects', { method: 'POST', headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  const project = s.tasks.project(s.project.id);
  const saved = await fetch(origin + '/api/projects', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...project, name: 'Local control test' }) });
  assert.equal(saved.status, 201);
});

test('server refuses local control with non-loopback binding before opening a database', () => {
  for (const host of ['0.0.0.0', '192.0.2.1', 'localhost']) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
      env: { ...process.env, DASHBOARD_MODE: 'bridge', DASHBOARD_LOCAL_CONTROL: '1', HOST: host, DASHBOARD_CONTROL_TOKEN: tokens.control },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /LOCAL_CONTROL_LOOPBACK_REQUIRED/);
  }
});

test('queue, atomic claim, exact event replay and unknown recovery preserve original session', async () => {
  const s = setup(); const a = await queued(s, 'diagnose_issue'); assert.equal(a.status, 'queued');
  const claimId = randomUUID(); const sessionId = randomUUID(); const p = s.principal('diagnosis');
  const c = s.execution.claim(p, a.id, { claimId, sessionId });
  assert.equal(s.execution.claim(p, a.id, { claimId, sessionId }).nonce, c.nonce);
  assert.throws(() => s.execution.claim(p, a.id, { claimId: randomUUID(), sessionId: randomUUID() }), /ALREADY_CLAIMED/);
  assert.throws(() => s.execution.claim(s.principal('bugfix'), a.id, { claimId, sessionId }), /BRIDGE_SCOPE_DENIED/);
  s.execution.db.prepare('UPDATE bridge_runs SET last_seen = ? WHERE action_id = ?').run('2020-01-01T00:00:00Z', a.id);
  assert.equal((await s.execution.refresh(a.id)).status, 'unknown');
  const ev = { claimId, sessionId, nonce: c.nonce, eventId: randomUUID(), sequence: 1, status: 'running' };
  assert.equal(s.execution.report(p, a.id, ev).action.status, 'executing');
  assert.deepEqual(s.execution.report(p, a.id, ev), s.execution.report(p, a.id, ev));
  assert.throws(() => s.execution.report(p, a.id, { ...ev, status: 'failed' }), /EVENT_CONTENT_CONFLICT/);
  assert.throws(() => s.execution.report(p, a.id, { ...ev, eventId: randomUUID() }), /STALE_EVENT/);
  assert.equal(s.store.get(a.id).wakerSessionId, sessionId); s.store.close();
});

test('timeout refresh cannot interleave with a completed report on another database connection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-refresh-race-')); const db = join(root, 'test.sqlite');
  const s = setup('github', {}, db); const otherStore = new DashboardStore(db);
  const other = new BridgeExecution(otherStore, new ProjectTasks(otherStore), s.auth);
  try {
    otherStore.db.exec('PRAGMA busy_timeout = 0'); const action = await queued(s, 'diagnose_issue');
    const claimId = randomUUID(); const sessionId = randomUUID(); const p = s.principal('diagnosis');
    const claim = s.execution.claim(p, action.id, { claimId, sessionId });
    s.store.db.prepare('UPDATE bridge_runs SET last_seen = ? WHERE action_id = ?').run('2020-01-01T00:00:00Z', action.id);
    const event = { claimId, sessionId, nonce: claim.nonce, eventId: randomUUID(), sequence: 1, status: 'completed', result: diagnosis };
    const original = s.execution.run.bind(s.execution); let protectedByLock = false;
    s.execution.run = (id) => {
      const run = original(id);
      try { other.report(p, action.id, event); } catch (error) { protectedByLock = /locked|busy/i.test(error.message); }
      return run;
    };
    assert.equal((await s.execution.refresh(action.id)).status, 'unknown'); assert.equal(protectedByLock, true);
    s.execution.run = original;
    const receipt = other.report(p, action.id, event); assert.equal(receipt.action.status, 'completed');
    assert.equal((await s.execution.refresh(action.id)).status, 'completed');
    assert.deepEqual(other.report(p, action.id, event), receipt);
  } finally { s.store.close(); otherStore.close(); rmSync(root, { recursive: true, force: true }); }
});

test('full diagnosis/bufix/CR pipeline freezes repository and requires matching SHA and human acceptance', async () => {
  const s = setup(); complete(s, await queued(s, 'diagnose_issue'), 'diagnosis', diagnosis);
  const b = await queued(s, 'dispatch_bugfix');
  const p = s.tasks.project(s.project.id); s.tasks.saveProject({ ...p, repository: { ...p.repository, baseBranch: 'next' } }, p.id, p.revision);
  assert.equal(s.execution.run(b.id).snapshot.project.repository.baseBranch, 'main');
  complete(s, b, 'bugfix', fix);
  await assert.rejects(queued(s, 'dispatch_cr'), /UPSTREAM_REPOSITORY_CHANGED/);
  const current = s.tasks.project(p.id); s.tasks.saveProject({ ...current, repository: p.repository }, p.id, current.revision);
  const cr = await queued(s, 'dispatch_cr');
  const claimId = randomUUID(); const sessionId = randomUUID(); const c = s.execution.claim(s.principal('cr'), cr.id, { claimId, sessionId });
  const ev = { claimId, sessionId, nonce: c.nonce, eventId: randomUUID(), sequence: 1, status: 'completed', result: { verdict: 'non_blocking', findings: [], reviewedSha: 'b'.repeat(40), summary: 'Reviewed' } };
  assert.throws(() => s.execution.report(s.principal('cr'), cr.id, ev), /REVIEWED_SHA_MISMATCH/);
  s.execution.report(s.principal('cr'), cr.id, { ...ev, result: { ...ev.result, reviewedSha: commit } });
  assert.equal(derivePipeline(s.store, s.task.taskId, { internalCompletion: true }).stages.done.status, 'not_started');
  await queued(s, 'accept_task');
  assert.equal(derivePipeline(s.store, s.task.taskId, { internalCompletion: true }).stages.done.status, 'done');
  s.store.close();
});

test('stale unclaimed queued actions retire through detail read without replacing running Sessions', async (t) => {
  const s = setup(); const a = await queued(s, 'diagnose_issue');
  s.tasks.importTask(s.project.id, { externalId: '42', revision: 'v2', expectedRevision: 'v1', title: 'New materials', status: 'open' });
  const server = createApp({ store: s.store, provider: s.tasks.provider(), adapter: s.execution.sessionAdapter(), bridge: s.execution, auth: s.auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => { server.close(); s.store.close(); });
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/issues/${s.task.taskId}`, { headers: { Authorization: `Bearer ${tokens.control}` } });
  assert.equal((await r.json()).activeAction, undefined); assert.equal(s.store.get(a.id).status, 'superseded');
  const preview = await s.execution.previewWithRecovery({ type: 'diagnose_issue', primaryIssueId: s.task.taskId, targetIds: [s.task.taskId] });
  assert.equal(preview.status, 'previewed'); assert.notEqual(preview.id, a.id);
  const b = await s.execution.confirm(preview.id, { confirmedByUser: true });
  const sessionId = randomUUID(); const claimId = randomUUID(); s.execution.claim(s.principal('diagnosis'), b.id, { claimId, sessionId });
  s.tasks.importTask(s.project.id, { externalId: '42', revision: 'v3', expectedRevision: 'v2', title: 'More new materials', status: 'open' });
  const running = await s.execution.refresh(b.id); assert.equal(running.status, 'executing'); assert.equal(running.wakerSessionId, sessionId);
});

test('project revision changes invalidate unconfirmed previews', async () => {
  const s = setup(); const a = await s.execution.previewWithRecovery({ type: 'diagnose_issue', primaryIssueId: s.task.taskId, targetIds: [s.task.taskId] });
  const p = s.tasks.project(s.project.id); s.tasks.saveProject({ ...p, name: 'Changed' }, p.id, p.revision);
  await assert.rejects(s.execution.confirm(a.id, { confirmedByUser: true }), /PREVIEW_CONFIG_CHANGED/);
  assert.equal(s.store.get(a.id).status, 'previewed');
  const updated = await s.execution.previewWithRecovery({ type: 'diagnose_issue', primaryIssueId: s.task.taskId, targetIds: [s.task.taskId] });
  assert.notEqual(updated.id, a.id); assert.equal(s.store.get(a.id).status, 'superseded');
  assert.equal((await s.execution.confirm(updated.id, { confirmedByUser: true })).status, 'queued'); s.store.close();
});

test('Feedback reply requires enabled capability and independent verification, never implies source close', async () => {
  const plain = setup(); await assert.rejects(queued(plain, 'reply_email'), /CAPABILITY_DISABLED/); plain.store.close();
  const s = setup('feedback', { customerReply: true });
  const input = { type: 'reply_email', primaryIssueId: s.task.taskId, targetIds: [s.task.taskId], payload: { category: 'INFRA', emailSubject: 'Old', emailBody: 'Old body' } };
  const old = await s.execution.previewWithRecovery(input);
  const next = await s.execution.previewWithRecovery({ ...input, payload: { category: 'INFRA', emailSubject: 'Subject', emailBody: 'Body' } });
  assert.notEqual(old.id, next.id); assert.equal(s.store.get(old.id).status, 'superseded');
  const a = await s.execution.confirm(next.id, { confirmedByUser: true });
  const done = complete(s, a, 'diagnosis', { email: { recordId: '42' } });
  assert.equal(done.receipt.action.status, 'partial_email_sent');
  assert.equal(s.tasks.task(s.task.taskId).status, 'open');
  assert.throws(() => s.execution.verifyEmail(s.principal('diagnosis'), a.id, {}), /BRIDGE_SCOPE_DENIED/);
  assert.throws(() => s.execution.verifyEmail(s.principal('verifier'), a.id, { recordId: '42', sent: true }), /EMAIL_VERIFICATION_INCOMPLETE/);
  const verified = s.execution.verifyEmail(s.principal('verifier'), a.id, { recordId: '42', subject: 'Subject', bodySha256: createHash('sha256').update('Body').digest('hex'), sent: true, completed: true, receipt: 'independent readback' });
  assert.equal(verified.status, 'completed'); s.store.close();
});

test('HTTP control and agent boundaries, CSRF and task source capability enforcement', async (t) => {
  const s = setup(); const server = createApp({ store: s.store, provider: s.tasks.provider(), adapter: s.execution.sessionAdapter(), bridge: s.execution, auth: s.auth });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); s.store.close(); }); const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (path, token, data, headers = {}) => fetch(origin + path, { method: data ? 'POST' : 'GET', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: data ? JSON.stringify(data) : undefined, redirect: 'manual' });
  assert.equal((await request('/api/health')).status, 401);
  assert.equal((await request('/api/issues', tokens.diagnosis)).status, 403);
  assert.equal((await request('/api/projects', tokens.diagnosis, {})).status, 403);
  assert.equal((await request('/api/bridge/projects', tokens.control)).status, 401);
  assert.equal((await request('/api/login', null, { token: tokens.control }, { Origin: 'https://attacker.example' })).status, 403);
  const login = await request('/api/login', null, { token: tokens.control }); assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await request(`/api/issues/${s.task.taskId}/email-draft`, tokens.control, { category: 'INFRA' })).status, 409);
  const r = await request('/api/actions/preview', tokens.control, { type: 'diagnose_issue', primaryIssueId: s.task.taskId, targetIds: [s.task.taskId] });
  const a = await r.json(); assert.equal(r.status, 200);
  assert.equal((await request(`/api/actions/${a.id}/confirm`, tokens.control, { confirmedByUser: true })).status, 200);
  const pending = await request(`/api/bridge/pending?projectId=${s.project.id}`, tokens.diagnosis);
  assert.equal((await pending.json()).items.length, 1);
  assert.equal((await request('/api/bridge/pending?projectId=' + 'f'.repeat(32), tokens.diagnosis)).status, 403);
});

test('updated task evidence cannot use old diagnosis, be claimed stale, or show old acceptance as current', async () => {
  const s = setup(); const a = await queued(s, 'diagnose_issue'); complete(s, a, 'diagnosis', diagnosis);
  const task = s.tasks.task(s.task.taskId);
  s.tasks.importTask(s.project.id, { externalId: task.externalId, revision: 'v2', expectedRevision: 'v1', title: 'Changed bug', status: 'open', createdAt: task.createdAt });
  await assert.rejects(queued(s, 'dispatch_bugfix'), /UPSTREAM_TASK_CHANGED/);
  const pipeline = derivePipeline(s.store, task.taskId, { internalCompletion: true, taskRevision: 'v2', snapshotFor: (action) => s.execution.run(action.id).snapshot });
  assert.equal(pipeline.stages.diagnosis.status, 'stale'); assert.equal(pipeline.stages.done.status, 'not_started');
  const b = await queued(s, 'diagnose_issue');
  s.tasks.importTask(s.project.id, { externalId: task.externalId, revision: 'v3', expectedRevision: 'v2', title: 'Another change', status: 'open', createdAt: task.createdAt });
  assert.throws(() => s.execution.claim(s.principal('diagnosis'), b.id, { claimId: randomUUID(), sessionId: randomUUID() }), /TASK_CHANGED_RECONFIRM_REQUIRED/);
  s.store.close();
});

test('a new unconfirmed preview cannot make an older displayed diagnosis current', async (t) => {
  const s = setup(); const old = await queued(s, 'diagnose_issue'); complete(s, old, 'diagnosis', diagnosis);
  s.tasks.importTask(s.project.id, { externalId: '42', revision: 'v2', expectedRevision: 'v1', title: 'Changed material', status: 'open' });
  await s.execution.previewWithRecovery({ type: 'diagnose_issue', primaryIssueId: s.task.taskId, targetIds: [s.task.taskId] });
  const server = createApp({ store: s.store, provider: s.tasks.provider(), adapter: s.execution.sessionAdapter(), bridge: s.execution, auth: s.auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => { server.close(); s.store.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`; const headers = { Authorization: `Bearer ${tokens.control}` };
  const detail = await fetch(`${origin}/api/issues/${s.task.taskId}`, { headers }).then((r) => r.json());
  const pipeline = await fetch(`${origin}/api/issues/${s.task.taskId}/pipeline`, { headers }).then((r) => r.json());
  assert.equal(pipeline.stages.diagnosis.status, 'not_started'); assert.equal(detail.diagnosis.actionId, old.id); assert.equal(detail.diagnosis.stale, true);
});

test('notification reservation and unknown state cannot be blindly resent', async (t) => {
  const s = setup(); const p = s.tasks.project(s.project.id);
  s.tasks.saveProject({ ...p, notifications: { enabled: true, recipients: ['123456'] }, roles: { ...p.roles, notification: wakers.collector } }, p.id, p.revision);
  const notificationAuth = new BridgeAuth({ controlToken: tokens.control, agents: [{ token: tokens.collector, wakerId: wakers.collector, projectIds: [p.id], roles: ['notification'] }] });
  const a = await queued(s, 'diagnose_issue'); complete(s, a, 'diagnosis', diagnosis);
  const server = createApp({ store: s.store, provider: s.tasks.provider(), adapter: s.execution.sessionAdapter(), bridge: s.execution, auth: notificationAuth });
  s.execution.auth = notificationAuth;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); t.after(() => { server.close(); s.store.close(); });
  const post = (status, receipt) => fetch(`http://127.0.0.1:${server.address().port}/api/bridge/notifications/${a.id}`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.collector}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ status, receipt }) });
  assert.equal((await post('reserved')).status, 200);
  assert.equal((await post('reserved')).status, 409);
  assert.equal((await post('sent')).status, 400);
  assert.equal((await post('unknown')).status, 200);
  assert.equal((await post('reserved')).status, 409);
});

test('independent verifier can read email-only evidence over HTTP without claim secrets', async (t) => {
  const s = setup('feedback', { customerReply: true }); const a = await queued(s, 'reply_email'); complete(s, a, 'diagnosis', { email: { recordId: '42' } });
  const server = createApp({ store: s.store, provider: s.tasks.provider(), adapter: s.execution.sessionAdapter(), bridge: s.execution, auth: s.auth });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); t.after(() => { server.close(); s.store.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bridge/actions/${a.id}`, { headers: { Authorization: `Bearer ${tokens.verifier}` } });
  assert.equal(response.status, 200); const evidence = await response.json(); assert.equal(evidence.subject, 'Subject');
  assert.equal(evidence.recordId, '42'); assert.equal(evidence.nonce, undefined); assert.equal(evidence.claimId, undefined);
});
