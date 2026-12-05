import { ProjectError } from './project-tasks.js';

export async function bridgeRoute({ req, res, url, principal, auth, execution, tasks, body, json }) {
  if (url.pathname === '/api/projects' && req.method === 'GET') {
    auth.control(principal); return json(res, 200, { items: tasks.projects() });
  }
  if (url.pathname === '/api/projects' && req.method === 'POST') {
    auth.control(principal); return json(res, 201, tasks.saveProject(await body(req)));
  }
  const project = url.pathname.match(/^\/api\/projects\/([a-f0-9]{32})$/);
  if (project && req.method === 'POST') {
    auth.control(principal); const input = await body(req);
    return json(res, 200, tasks.saveProject(input, project[1], input.expectedRevision));
  }
  if (!url.pathname.startsWith('/api/bridge/')) return false;
  if (principal.kind !== 'agent') throw new ProjectError('AGENT_ACCESS_REQUIRED', 403);
  if (url.pathname === '/api/bridge/projects' && req.method === 'GET') {
    return json(res, 200, { items: tasks.projects().filter((p) => principal.projectIds.includes(p.id)) });
  }
  if (url.pathname === '/api/bridge/tasks' && req.method === 'POST') {
    const input = await body(req); auth.scoped(principal, input.projectId, 'collector');
    if (tasks.project(input.projectId)?.roles.collector !== principal.wakerId) throw new ProjectError('COLLECTOR_MISMATCH', 403);
    return json(res, 200, tasks.importTask(input.projectId, input.task));
  }
  if (url.pathname === '/api/bridge/source-events' && req.method === 'POST') {
    const input = await body(req);
    return json(res, 200, execution.taskEvents.ingest(principal, input.projectId, input.event));
  }
  if (url.pathname === '/api/bridge/source-events' && req.method === 'GET') {
    return json(res, 200, execution.taskEvents.receipt(principal, url.searchParams.get('projectId'), url.searchParams.get('eventId')));
  }
  if (url.pathname === '/api/bridge/pending' && req.method === 'GET') {
    return json(res, 200, { items: execution.pending(principal, url.searchParams.get('projectId')) });
  }
  const action = url.pathname.match(/^\/api\/bridge\/actions\/([a-f0-9-]{36})(?:\/(claim|report|verify))?$/);
  if (action) {
    if (req.method === 'GET' && !action[2]) {
      const candidate = execution.run(action[1]);
      if (candidate?.snapshot.project.roles.verifier === principal.wakerId && principal.roles.includes('verifier') && candidate.waker_id !== principal.wakerId) {
        auth.scoped(principal, candidate.project_id, 'verifier');
        const item = execution.store.get(action[1]);
        return json(res, 200, { actionId: item.id, taskId: item.primaryIssueId, externalId: candidate.snapshot.task.externalId,
          originalUrl: candidate.snapshot.task.originalUrl, source: candidate.snapshot.task.source,
          recordId: item.businessResult?.email?.recordId ?? null, subject: item.payload.emailSubject, body: item.payload.emailBody });
      }
      const run = execution.scopedRun(principal, action[1]);
      return json(res, 200, { action: execution.store.get(action[1]), snapshot: run.snapshot, claimId: run.claim_id, nonce: run.nonce, lastSequence: run.last_sequence });
    }
    if (req.method === 'POST' && action[2]) {
      const input = await body(req);
      if (action[2] === 'claim') return json(res, 200, execution.claim(principal, action[1], input));
      if (action[2] === 'report') return json(res, 200, execution.report(principal, action[1], input));
      return json(res, 200, execution.verifyEmail(principal, action[1], input));
    }
  }
  const event = url.pathname.match(/^\/api\/bridge\/actions\/([a-f0-9-]{36})\/events\/([a-f0-9-]{36})$/);
  if (event && req.method === 'GET') {
    execution.scopedRun(principal, event[1]);
    const row = execution.db.prepare('SELECT receipt FROM bridge_events WHERE action_id = ? AND event_id = ?').get(event[1], event[2]);
    return json(res, row ? 200 : 404, row ? JSON.parse(row.receipt) : { error: 'EVENT_NOT_CONFIRMED' });
  }
  if (url.pathname === '/api/bridge/notifications' && req.method === 'GET') {
    const projectId = url.searchParams.get('projectId'); auth.scoped(principal, projectId, 'notification');
    const items = execution.db.prepare('SELECT * FROM bridge_notifications WHERE project_id = ? AND waker_id = ? ORDER BY action_id')
      .all(projectId, principal.wakerId).map((row) => ({ actionId: row.action_id, status: row.status,
        recipients: JSON.parse(row.recipients), receipt: row.receipt, action: execution.store.get(row.action_id) }));
    return json(res, 200, { items });
  }
  const notification = url.pathname.match(/^\/api\/bridge\/notifications\/([a-f0-9-]{36})$/);
  if (notification && req.method === 'POST') {
    const row = execution.db.prepare('SELECT * FROM bridge_notifications WHERE action_id = ?').get(notification[1]);
    if (!row) throw new ProjectError('NOTIFICATION_NOT_FOUND', 404);
    auth.scoped(principal, row.project_id, 'notification');
    if (row.waker_id !== principal.wakerId) throw new ProjectError('WAKER_MISMATCH', 403);
    const input = await body(req);
    if (!['reserved', 'sent', 'unknown'].includes(input.status)) throw new ProjectError('INVALID_NOTIFICATION_STATUS');
    if (input.status === 'sent' && (typeof input.receipt !== 'string' || !input.receipt.trim())) throw new ProjectError('NOTIFICATION_READBACK_REQUIRED');
    const predecessor = input.status === 'reserved' ? 'pending' : 'reserved';
    const changed = execution.db.prepare('UPDATE bridge_notifications SET status = ?, receipt = ? WHERE action_id = ? AND status = ?')
      .run(input.status, input.receipt ?? null, notification[1], predecessor);
    if (changed.changes !== 1) throw new ProjectError('NOTIFICATION_RECONCILE_REQUIRED', 409);
    return json(res, 200, { actionId: notification[1], status: input.status });
  }
  throw new ProjectError('BRIDGE_ROUTE_NOT_FOUND', 404);
}
