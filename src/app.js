import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActionError, ActionService } from './actions.js';
import { CATEGORIES } from './catalog.js';
import { derivePipeline } from './pipeline.js';
import { EmailDraftService } from './email-drafts.js';
import { bridgeRoute } from './bridge-http.js';

const legacyCapabilities = { feedback: true, customerReply: true, aiAnalysis: true, userIdentity: true, similarIssues: true, acceptTask: false };

function settingsInput(input) {
  const fields = {};
  if (input.bugfixBaseBranch !== undefined) {
    if (typeof input.bugfixBaseBranch !== 'string' || !/^[A-Za-z0-9._/-]{1,200}$/.test(input.bugfixBaseBranch)) {
      throw new ActionError('INVALID_BASE_BRANCH');
    }
    fields.bugfixBaseBranch = input.bugfixBaseBranch;
  }
  if (input.crWakerId !== undefined) {
    if (input.crWakerId !== null && (typeof input.crWakerId !== 'string' || !/^[a-f0-9]{12}$/.test(input.crWakerId))) {
      throw new ActionError('INVALID_CR_WAKER');
    }
    fields.crWakerId = input.crWakerId;
  }
  if (input.notifyWorkNo !== undefined) {
    if (typeof input.notifyWorkNo !== 'string' || !/^\d{1,20}$/.test(input.notifyWorkNo)) {
      throw new ActionError('INVALID_NOTIFY_WORK_NO');
    }
    fields.notifyWorkNo = input.notifyWorkNo;
  }
  if (input.autoDispatchBugfix === true) throw new ActionError('AUTO_DISPATCH_NOT_READY', 409);
  return fields;
}

const publicDir = fileURLToPath(new URL('../public', import.meta.url));
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function openConsoleSession(res, { adapter, consoleOrigin, sessionId, expectedWakerId }) {
  let session;
  try {
    session = await adapter.getSession(sessionId);
  } catch {
    return json(res, 409, { error: 'CONSOLE_SESSION_UNAVAILABLE' });
  }
  const agentId = session.raw?.agentId;
  if (!expectedWakerId || agentId !== expectedWakerId) return json(res, 403, { error: 'WAKER_SESSION_OWNER_MISMATCH' });
  const remoteSessionId = session.raw?.remoteSessionId;
  if (typeof remoteSessionId !== 'string' || !/^qs_[a-z0-9_]+$/.test(remoteSessionId)) {
    return json(res, 409, { error: 'CONSOLE_SESSION_UNAVAILABLE' });
  }
  const target = new URL(`/conversations/${encodeURIComponent(remoteSessionId)}`, consoleOrigin);
  target.searchParams.set('waker', agentId);
  target.searchParams.set('sid', sessionId);
  target.searchParams.set('sidePanel', 'history');
  target.searchParams.set('historyTab', 'task');
  res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
  return res.end();
}

async function body(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 1_000_000) throw new ActionError('PAYLOAD_TOO_LARGE', 413);
  }
  try { return data ? JSON.parse(data) : {}; } catch { throw new ActionError('INVALID_JSON'); }
}

export function createApp({ provider, store, adapter, aiProvider, userResolver, liveIssueProvider, emailRecordProvider, currentHandlerWorkNo = '400394', consoleOrigin = 'http://127.0.0.1:19820', notifier = null, bridge = null, auth = null }) {
  const actions = bridge ?? new ActionService(store, adapter, provider, { liveIssueProvider, emailRecordProvider, currentHandlerWorkNo, notifier });
  const emailDrafts = bridge ? null : new EmailDraftService(store, adapter, provider, aiProvider);
  const capability = async (id, name) => {
    const task = await provider.getIssue(id);
    if (!task) throw new ActionError('ISSUE_NOT_FOUND', 404);
    if (!(task.capabilities ?? legacyCapabilities)[name]) throw new ActionError('CAPABILITY_DISABLED', 409);
    return task;
  };
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (auth && url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') {
          if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) throw new ActionError('ORIGIN_DENIED', 403);
          if (!req.headers['content-type']?.startsWith('application/json')) throw new ActionError('JSON_REQUIRED', 415);
        }
        if (url.pathname === '/api/login' && req.method === 'POST') {
          const session = auth.login((await body(req)).token);
          res.setHeader('Set-Cookie', `dashboard_session=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${req.socket.encrypted ? '; Secure' : ''}`);
          return json(res, 200, { ok: true });
        }
        const principal = auth.authenticate(req, url.pathname.startsWith('/api/bridge/'));
        if (bridge && await bridgeRoute({ req, res, url, principal, auth, execution: bridge, tasks: bridge.tasks, body, json }) !== false) return;
        auth.control(principal);
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return json(res, 200, {
          ok: true,
          feedbackMode: provider.mode,
          wakerMode: adapter.mode,
          notificationsEnabled: Boolean(notifier?.enabled),
          categories: CATEGORIES,
          bridgeEnabled: Boolean(bridge),
          capabilities: bridge ? null : legacyCapabilities,
          snapshot: await provider.getSnapshotStatus(),
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/issues') {
        const items = await provider.listIssues();
        const updates = store.unreadUpdatesByIssue();
        return json(res, 200, {
          items: items.map((item) => {
            const identity = store.cachedUserIdentity(item.requestId);
            const update = updates[item.requestId] ?? {
              hasUpdate: false, updateCount: 0, latestUpdateStage: null, updateEventKeys: [],
            };
            const base = { ...item, capabilities: item.capabilities ?? legacyCapabilities, ...(identity ?? {}), liveIssue: store.liveIssue(item.requestId) ?? item.liveIssue, ...update };
            const activeAction = store.latestActiveAction(item.requestId);
            if (activeAction?.type === 'diagnose_issue') return { ...base, diagnosisStatus: 'active' };
            const diagnosis = store.latestDiagnosis(item.requestId);
            return diagnosis ? { ...base, diagnosisStatus: diagnosis.status } : base;
          }),
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/issue-updates') {
        return json(res, 200, { updates: store.unreadUpdatesByIssue() });
      }
      if (req.method === 'GET' && url.pathname === '/api/settings') {
        return json(res, 200, store.getSettings());
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const settings = store.updateSettings(settingsInput(await body(req)));
        adapter.crWakerId = settings.crWakerId;
        return json(res, 200, settings);
      }
      const updateReadMatch = url.pathname.match(/^\/api\/issues\/([a-f0-9]{32})\/updates\/read$/);
      if (req.method === 'POST' && updateReadMatch) {
        const issue = await provider.getIssue(updateReadMatch[1]);
        if (!issue) return json(res, 404, { error: 'ISSUE_NOT_FOUND' });
        const input = await body(req);
        try {
          return json(res, 200, store.markUpdatesRead(updateReadMatch[1], input.eventKeys));
        } catch (error) {
          if (error.message === 'INVALID_UPDATE_EVENTS') throw new ActionError('INVALID_UPDATE_EVENTS', 400);
          throw error;
        }
      }
      const pipelineMatch = url.pathname.match(/^\/api\/issues\/([a-f0-9]{32})\/pipeline$/);
      if (req.method === 'GET' && pipelineMatch) {
        const issue = await provider.getIssue(pipelineMatch[1]);
        if (!issue) return json(res, 404, { error: 'ISSUE_NOT_FOUND' });
        return json(res, 200, derivePipeline(store, pipelineMatch[1], { internalCompletion: Boolean(bridge),
          taskRevision: issue.revision, repository: bridge?.tasks.project(issue.projectId)?.repository,
          snapshotFor: bridge ? (action) => bridge.run(action.id)?.snapshot : null }));
      }
      const syncMatch = url.pathname.match(/^\/api\/issues\/([a-f0-9]{32})\/sync$/);
      if (req.method === 'POST' && syncMatch) {
        const issue = await provider.getIssue(syncMatch[1]);
        if (!issue) return json(res, 404, { error: 'ISSUE_NOT_FOUND' });
        if (bridge) return json(res, 200, { liveIssue: issue.liveIssue, syncedBy: 'worker', sourceRevision: issue.revision });
        if (!liveIssueProvider) return json(res, 503, { error: 'LIVE_ISSUE_UNAVAILABLE' });
        try {
          const live = await liveIssueProvider(syncMatch[1]);
          if (live.userId) store.rememberUserIdentity(syncMatch[1], live);
          return json(res, 200, {
            liveIssue: store.saveLiveIssue(live),
            ...(store.cachedUserIdentity(syncMatch[1]) ?? {}),
          });
        } catch {
          return json(res, 503, { error: 'LIVE_ISSUE_UNAVAILABLE' });
        }
      }
      const userIdMatch = url.pathname.match(/^\/api\/issues\/([a-f0-9]{32})\/user-id$/);
      if (req.method === 'GET' && userIdMatch) {
        await capability(userIdMatch[1], 'userIdentity');
        const issue = await provider.getIssue(userIdMatch[1]);
        if (!issue) return json(res, 404, { error: 'ISSUE_NOT_FOUND' });
        if (!userResolver) return json(res, 503, { error: 'USER_ID_UNAVAILABLE' });
        try {
          const identity = await userResolver.getUserIdentity(userIdMatch[1]);
          return json(res, 200, { requestId: userIdMatch[1], ...identity });
        } catch {
          return json(res, 503, { error: 'USER_ID_UNAVAILABLE' });
        }
      }
      const aiMatch = url.pathname.match(/^\/api\/issues\/([a-f0-9]{32})\/ai-analysis$/);
      if (req.method === 'GET' && aiMatch) {
        const issue = await capability(aiMatch[1], 'aiAnalysis');
        if (bridge) return json(res, 200, { available: Boolean(issue.analysis), reports: issue.analysis ? [{ content: issue.analysis }] : [] });
        if (!issue) return json(res, 404, { error: 'ISSUE_NOT_FOUND' });
        return json(res, 200, await aiProvider.getAnalysis(aiMatch[1]));
      }
      const diagnosisSessionMatch = url.pathname.match(/^\/api\/issues\/([a-f0-9]{32})\/diagnosis-session\/open$/);
      if (req.method === 'GET' && diagnosisSessionMatch) {
        const issueId = diagnosisSessionMatch[1];
        const issue = await provider.getIssue(issueId);
        if (!issue) return json(res, 404, { error: 'ISSUE_NOT_FOUND' });
        const diagnosis = store.latestDiagnosis(issueId) ?? issue.diagnosis;
        const sessionId = diagnosis?.sessionId ?? store.latestDiagnosisAction(issueId)?.wakerSessionId;
        if (!sessionId) return json(res, 404, { error: 'DIAGNOSIS_SESSION_NOT_FOUND' });
        const action = store.latestDiagnosisAction(issueId);
        const run = bridge?.run(action?.id);
        return openConsoleSession(res, {
          adapter, consoleOrigin: run?.console_origin ?? consoleOrigin, sessionId, expectedWakerId: bridge ? action?.wakerId : adapter.diagnosisWakerId,
        });
      }
      const emailDraftMatch = url.pathname.match(/^\/api\/issues\/([a-f0-9]{32})\/email-draft$/);
      if (req.method === 'POST' && emailDraftMatch) {
        await capability(emailDraftMatch[1], 'customerReply');
        const input = await body(req);
        if (!CATEGORIES.some((item) => item.value === input.category)) throw new ActionError('INVALID_CATEGORY');
        if (bridge) {
          const action = await bridge.previewWithRecovery({ type: 'generate_email', primaryIssueId: emailDraftMatch[1], targetIds: [emailDraftMatch[1]], payload: input });
          return json(res, 200, await bridge.confirm(action.id, { confirmedByUser: true }));
        }
        return json(res, 200, await emailDrafts.start(emailDraftMatch[1], input));
      }
      const emailDraftStatusMatch = url.pathname.match(/^\/api\/email-drafts\/([a-f0-9-]{36})$/);
      if (req.method === 'GET' && emailDraftStatusMatch) {
        return json(res, 200, bridge ? await bridge.refresh(emailDraftStatusMatch[1]) : await emailDrafts.refresh(emailDraftStatusMatch[1]));
      }
      const issueMatch = url.pathname.match(/^\/api\/issues\/([a-f0-9]{32})$/);
      if (req.method === 'GET' && issueMatch) {
        const issueId = issueMatch[1];
        let identity = store.cachedUserIdentity(issueId);
        if (userResolver) {
          try { identity = await userResolver.getUserIdentity(issueId); } catch {}
        }
        const issue = await provider.getIssue(issueId, {
          identityFor: (requestId) => requestId === issueId && identity?.userId
            ? identity : store.cachedUserIdentity(requestId),
        });
        if (!issue) return json(res, 404, { error: 'ISSUE_NOT_FOUND' });
        const diagnosis = store.latestDiagnosis(issueMatch[1]);
        if (bridge && diagnosis) {
          const snapshot = bridge.run(diagnosis.actionId)?.snapshot;
          diagnosis.stale = snapshot?.task.revision !== issue.revision
            || JSON.stringify(snapshot?.project.repository) !== JSON.stringify(bridge.tasks.project(issue.projectId)?.repository);
        }
        const candidate = store.latestActiveAction(issueMatch[1]);
        if (bridge && candidate?.status === 'queued') await bridge.refresh(candidate.id);
        const activeAction = store.latestActiveAction(issueMatch[1]);
        const bugfixAction = store.latestBugfixAction(issueMatch[1]);
        return json(res, 200, {
          ...issue,
          capabilities: issue.capabilities ?? legacyCapabilities,
          ...(identity ?? {}),
          liveIssue: store.liveIssue(issueMatch[1]) ?? issue.liveIssue,
          ...(diagnosis ? { diagnosis } : {}),
          ...(activeAction ? { activeAction } : {}),
          ...(bugfixAction ? { bugfixAction } : {}),
          ...store.unreadUpdateSummary(issueId),
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/bugfix-sessions/claim') {
        return json(res, 200, await actions.claimBugfixSession(await body(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/bugfix-sessions/complete') {
        return json(res, 200, await actions.completeBugfixSession(await body(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/cr-sessions/claim') {
        return json(res, 200, await actions.claimCrSession(await body(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/cr-sessions/complete') {
        return json(res, 200, await actions.completeCrSession(await body(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/diagnosis-sessions/claim') {
        return json(res, 200, await actions.claimDiagnosisSession(await body(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/diagnosis-sessions/complete') {
        return json(res, 200, await actions.completeDiagnosisSession(await body(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/actions/preview') {
        const input = await body(req);
        if (['reply_email', 'close_duplicates', 'close_as_duplicate', 'close_dws'].includes(input.type)) await capability(input.primaryIssueId, 'customerReply');
        if (!bridge && input.type === 'close_as_duplicate') return json(res, 200, await actions.previewDuplicate(input));
        return json(res, 200, await actions.previewWithRecovery(input));
      }
      const confirmMatch = url.pathname.match(/^\/api\/actions\/([a-f0-9-]{36})\/confirm$/);
      if (req.method === 'POST' && confirmMatch) {
        return json(res, 200, await actions.confirm(confirmMatch[1], await body(req)));
      }
      const actionSessionMatch = url.pathname.match(/^\/api\/actions\/([a-f0-9-]{36})\/session\/open$/);
      if (req.method === 'GET' && actionSessionMatch) {
        const action = store.get(actionSessionMatch[1]);
        if (!['dispatch_bugfix', 'dispatch_cr'].includes(action?.type) || !action.wakerSessionId) {
          return json(res, 404, { error: 'BUGFIX_SESSION_NOT_FOUND' });
        }
        const expectedWakerId = action.wakerId ?? (action.type === 'dispatch_cr'
          ? await actions.resolveCrWaker() : await actions.resolveBugfixWaker());
        return openConsoleSession(res, {
          adapter, consoleOrigin: bridge?.run(action.id)?.console_origin ?? consoleOrigin, sessionId: action.wakerSessionId, expectedWakerId,
        });
      }
      const actionMatch = url.pathname.match(/^\/api\/actions\/([a-f0-9-]{36})$/);
      if (req.method === 'GET' && actionMatch) {
        return json(res, 200, await actions.refresh(actionMatch[1]));
      }
      if (req.method === 'GET') {
        const relative = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const path = resolve(publicDir, relative);
        if (!path.startsWith(`${publicDir}/`) && path !== join(publicDir, 'index.html')) {
          return json(res, 403, { error: 'INVALID_PATH' });
        }
        try {
          const content = await readFile(path);
          res.writeHead(200, { 'Content-Type': mime[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
          return res.end(content);
        } catch {
          return json(res, 404, { error: 'NOT_FOUND' });
        }
      }
      return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    } catch (error) {
      const status = error.statusCode ?? 500;
      return json(res, status, { error: error.code ?? 'INTERNAL_ERROR' });
    }
  });
}
