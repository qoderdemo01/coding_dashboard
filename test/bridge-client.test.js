import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const { DashboardBridgeClient } = await import(process.env.DASHBOARD_BRIDGE_TEST_MODULE ?? new URL('../../skill/dashboard-bridge/scripts/client.mjs', import.meta.url));
import { DashboardStore } from '../src/store.js';
import { ProjectTasks } from '../src/project-tasks.js';
import { BridgeAuth } from '../src/bridge-auth.js';
import { BridgeExecution } from '../src/bridge-execution.js';
import { createApp } from '../src/app.js';

async function fixture(t) {
  const store = new DashboardStore(); const tasks = new ProjectTasks(store); const token = 't'.repeat(40); const wakerId = '111111111111';
  const project = tasks.saveProject({ name: 'Test', source: { type: 'manual', instance: 'local', scope: 'tests' }, roles: { diagnosis: wakerId } });
  const task = tasks.importTask(project.id, { externalId: '1', revision: '1', title: 'Test', status: 'open' });
  const auth = new BridgeAuth({ controlToken: 'c'.repeat(40), agents: [{ token, wakerId, projectIds: [project.id], roles: ['diagnosis'] }] });
  const bridge = new BridgeExecution(store, tasks, auth);
  const action = await bridge.previewWithRecovery({ type: 'diagnose_issue', primaryIssueId: task.taskId, targetIds: [task.taskId] });
  await bridge.confirm(action.id, { confirmedByUser: true });
  const server = createApp({ store, provider: tasks.provider(), adapter: bridge.sessionAdapter(), bridge, auth });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const stateDir = mkdtempSync(join(tmpdir(), 'dashboard-bridge-test-')); chmodSync(stateDir, 0o700);
  t.after(() => { server.close(); store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const options = { origin: `http://127.0.0.1:${server.address().port}`, token, wakerId, sessionId: randomUUID(), stateDir };
  return { options, action, bridge, store };
}

test('Skill client stages claims before sending and recovers lost claim acknowledgement', async (t) => {
  const s = await fixture(t); let lost = false;
  const client = new DashboardBridgeClient({ ...s.options, fetchImpl: async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith('/claim') && !lost) { lost = true; throw new Error('connection lost after commit'); }
    return response;
  } });
  const prepared = client.prepareClaim(s.action.id);
  assert.equal(prepared.sent, false); assert.equal(s.store.get(s.action.id).status, 'queued');
  await assert.rejects(client.sendClaim(s.action.id), /BRIDGE_WRITE_UNKNOWN_RECONCILE/);
  const recovered = await client.sendClaim(s.action.id); assert.equal(recovered.recovered, true);
  assert.equal(recovered.action.wakerSessionId, s.options.sessionId);
  assert.throws(() => client.prepareClaim(s.action.id), /EEXIST/);
  assert.equal(readFileSync(join(s.options.stateDir, prepared.file), 'utf8').includes(s.options.token), false);
});

test('lost report acknowledgement is reconciled without re-executing work', async (t) => {
  const s = await fixture(t); let posts = 0;
  const client = new DashboardBridgeClient({ ...s.options, fetchImpl: async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith('/report')) { posts++; if (posts === 1) throw new Error('lost acknowledgement'); }
    return response;
  } });
  client.prepareClaim(s.action.id); await client.sendClaim(s.action.id);
  const report = await client.prepareReport(s.action.id, { status: 'completed', result: { status: 'unlocated', rootCause: 'Needs materials', fixStatus: 'unknown', evidence: [], missingMaterials: ['Version'] } });
  await assert.rejects(client.sendEvent(report.file), /BRIDGE_WRITE_UNKNOWN_RECONCILE/);
  await assert.rejects(client.prepareReport(s.action.id, { status: 'running' }), /PENDING_EVENT_RECONCILE_REQUIRED/);
  assert.equal((await client.reconcileEvent(report.file)).action.status, 'completed'); assert.equal(posts, 1);
  const replay = await client.sendEvent(report.file); assert.equal(replay.action.status, 'completed');
  assert.equal(posts, 1); assert.equal(s.bridge.db.prepare('SELECT COUNT(*) AS n FROM bridge_events').get().n, 1);
  await client.sendEvent(report.file); assert.equal(posts, 1);
});

test('client refuses insecure remote transport and state directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-state-test-')); chmodSync(dir, 0o755);
  const base = { origin: 'http://127.0.0.1:1', token: 't'.repeat(40), stateDir: dir, wakerId: '111111111111', sessionId: randomUUID() };
  assert.throws(() => new DashboardBridgeClient({ ...base, origin: 'http://example.com' }), /APPROVED_DASHBOARD_ORIGIN_REQUIRED/);
  assert.throws(() => new DashboardBridgeClient(base), /PRIVATE_STATE_DIRECTORY_REQUIRED/);
  assert.throws(() => new DashboardBridgeClient({ ...base, origin: 'https://user:secret@example.com' }), /APPROVED_DASHBOARD_ORIGIN_REQUIRED/);
  rmSync(dir, { recursive: true, force: true });
});

test('a different Session cannot take over local claim state', async (t) => {
  const s = await fixture(t); const first = new DashboardBridgeClient(s.options); first.prepareClaim(s.action.id);
  const other = new DashboardBridgeClient({ ...s.options, sessionId: randomUUID() });
  await assert.rejects(other.sendClaim(s.action.id), /STATE_RUNTIME_MISMATCH/);
  assert.equal(s.store.get(s.action.id).status, 'queued');
});
