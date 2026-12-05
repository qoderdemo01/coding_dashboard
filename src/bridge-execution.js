import { randomUUID, createHash } from 'node:crypto';
import { ProjectError, requiredText, validId } from './project-tasks.js';
import { TaskEvents } from './task-events.js';

export const actionRoles = { diagnose_issue: 'diagnosis', dispatch_bugfix: 'bugfix', dispatch_cr: 'cr', generate_email: 'diagnosis', reply_email: 'diagnosis' };
const active = ['previewed', 'queued', 'executing', 'waiting_input', 'unknown', 'submitted_unverified', 'partial_email_sent'];
const uuid = (s) => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(s);
const sha = (s) => typeof s === 'string' && /^[a-f0-9]{40,64}$/.test(s);
const stringArray = (a) => Array.isArray(a) && a.length <= 100 && a.every((s) => typeof s === 'string' && s.length <= 20_000);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (condition, code) => { if (!condition) throw new ProjectError(code, 409); };
function resultFor(type, value, snapshot) {
  check(value && typeof value === 'object', 'RESULT_INVALID');
  if (type === 'diagnose_issue') {
    check(['confirmed', 'unlocated', 'insufficient'].includes(value.status) && typeof value.rootCause === 'string' && value.rootCause.trim()
      && stringArray(value.evidence) && stringArray(value.missingMaterials), 'DIAGNOSIS_RESULT_INVALID');
    check(['fixed', 'not_fixed', 'unknown', 'pending_verification'].includes(value.fixStatus), 'FIX_STATUS_REQUIRED');
    return { status: value.status, rootCause: value.rootCause, fixStatus: value.fixStatus,
      reproductionStatus: value.reproductionStatus ?? 'not_performed', confidence: value.confidence ?? '待核验',
      category: value.category ?? 'OTHER', evidence: value.evidence, missingMaterials: value.missingMaterials };
  }
  if (type === 'dispatch_bugfix') {
    check(['blocked', 'fix_ready'].includes(value.outcome), 'BUGFIX_RESULT_INVALID');
    if (value.outcome === 'blocked') return { outcome: 'blocked', blockedReason: requiredText(value.blockedReason, 5000) };
    check(typeof value.branch === 'string' && value.branch !== snapshot.project.repository.baseBranch
      && !['main', 'master'].includes(value.branch) && !value.branch.startsWith('release/'), 'PROTECTED_BRANCH');
    check(Array.isArray(value.commits) && value.commits.length > 0 && value.commits.every(sha), 'COMMIT_SHA_REQUIRED');
    const url = new URL(requiredText(value.mrUrl, 2000));
    check(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      && url.origin === new URL(snapshot.project.repository.url).origin, 'MR_URL_INVALID');
    check(typeof value.testSummary === 'string' && value.testSummary.trim() && stringArray(value.gateEvidence) && value.gateEvidence.length > 0, 'TEST_EVIDENCE_REQUIRED');
    return { outcome: value.outcome, branch: value.branch, commits: value.commits, mrUrl: url.toString(), mrId: value.mrId ?? null,
      testSummary: value.testSummary, gateEvidence: value.gateEvidence, blockedReason: null };
  }
  if (type === 'dispatch_cr') {
    check(['blocking', 'non_blocking'].includes(value.verdict) && stringArray(value.findings) && sha(value.reviewedSha), 'CR_RESULT_INVALID');
    check(value.reviewedSha === snapshot.upstream?.businessResult?.commits?.at(-1), 'REVIEWED_SHA_MISMATCH');
    return { verdict: value.verdict, findings: value.findings, reviewedSha: value.reviewedSha, summary: requiredText(value.summary, 10_000) };
  }
  if (type === 'generate_email') {
    return { subject: requiredText(value.subject, 500), body: requiredText(value.body, 20_000), category: snapshot.payload.category, source: 'bridge' };
  }
  check(type === 'reply_email' && typeof value.email?.recordId === 'string' && value.email.recordId.trim(), 'EMAIL_RECORD_REQUIRED');
  return { email: { recordId: value.email.recordId, status: 'reported_sent' }, completion: { status: 'unconfirmed', receipt: 'partial_email_sent' } };
}

export class BridgeExecution {
  constructor(store, tasks, auth) {
    this.store = store; this.db = store.db; this.tasks = tasks; this.auth = auth;
    this.mode = 'bridge';
    this.taskEvents = new TaskEvents(tasks, auth);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_runs (action_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, waker_id TEXT NOT NULL,
        snapshot TEXT NOT NULL, claim_id TEXT, nonce TEXT, remote_session_id TEXT, console_origin TEXT,
        last_sequence INTEGER NOT NULL DEFAULT 0, last_seen TEXT, progress TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS bridge_claim_unique ON bridge_runs(waker_id, claim_id) WHERE claim_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS bridge_events (action_id TEXT NOT NULL, event_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
        receipt TEXT NOT NULL, PRIMARY KEY(action_id, event_id));
      CREATE TABLE IF NOT EXISTS bridge_notifications (action_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, waker_id TEXT,
        recipients TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', receipt TEXT);
    `);
    if (!this.db.prepare('PRAGMA table_info(bridge_runs)').all().some((column) => column.name === 'progress')) this.db.exec('ALTER TABLE bridge_runs ADD COLUMN progress TEXT');
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  run(actionId) {
    const row = this.db.prepare('SELECT * FROM bridge_runs WHERE action_id = ?').get(actionId);
    return row ? { ...row, snapshot: JSON.parse(row.snapshot) } : null;
  }
  assertCurrentUpstream(action, task, project) {
    const snapshot = this.run(action.id)?.snapshot;
    check(snapshot?.task.revision === task.revision, 'UPSTREAM_TASK_CHANGED');
    check(hash(snapshot.project.repository) === hash(project.repository), 'UPSTREAM_REPOSITORY_CHANGED');
  }
  async previewWithRecovery(input) {
    const type = input.type;
    if (![...Object.keys(actionRoles), 'accept_task'].includes(type)) throw new ProjectError('ACTION_NOT_SUPPORTED');
    const task = this.tasks.task(input.primaryIssueId);
    if (!task) throw new ProjectError('ISSUE_NOT_FOUND', 404);
    check(input.targetIds?.length === 1 && input.targetIds[0] === task.taskId, 'SINGLE_TASK_REQUIRED');
    const project = this.tasks.project(task.projectId);
    if (['reply_email', 'generate_email'].includes(type)) check(task.capabilities.customerReply, 'CAPABILITY_DISABLED');
    const payload = { diagnosisSummary: String(input.payload?.diagnosisSummary ?? '').slice(0, 20_000) };
    if (type === 'reply_email') Object.assign(payload, { category: requiredText(input.payload?.category, 100),
      emailSubject: requiredText(input.payload?.emailSubject, 500), emailBody: requiredText(input.payload?.emailBody, 20_000) });
    if (type === 'generate_email') Object.assign(payload, { category: requiredText(input.payload?.category, 100), coreContent: String(input.payload?.coreContent ?? '').slice(0, 5000) });
    const upstream = type === 'dispatch_cr' ? this.store.latestBugfixAction(task.taskId)
      : type === 'dispatch_bugfix' ? this.store.latestDiagnosisAction(task.taskId) : null;
    if (upstream) this.assertCurrentUpstream(upstream, task, project);
    if (type === 'reply_email') {
      check(project.roles.verifier && project.roles.verifier !== project.roles.diagnosis
        && this.auth.agents.some((a) => a.wakerId === project.roles.verifier && a.roles.includes('verifier') && a.projectIds.includes(project.id)), 'INDEPENDENT_VERIFIER_REQUIRED');
    }
    if (type === 'dispatch_bugfix') check(upstream?.status === 'completed' && upstream.diagnosisResult?.status === 'confirmed'
      && upstream.diagnosisResult.fixStatus === 'not_fixed', 'CONFIRMED_UNFIXED_DIAGNOSIS_REQUIRED');
    if (type === 'dispatch_cr') {
      check(upstream?.status === 'completed' && upstream.businessResult?.outcome === 'fix_ready', 'BUGFIX_FIX_READY_REQUIRED');
      Object.assign(payload, { mrUrl: upstream.businessResult.mrUrl, branch: upstream.businessResult.branch, commits: upstream.businessResult.commits });
    }
    if (type === 'accept_task') {
      const cr = this.store.latestCrAction(task.taskId); const fix = this.store.latestBugfixAction(task.taskId);
      if (cr) this.assertCurrentUpstream(cr, task, project);
      if (fix) this.assertCurrentUpstream(fix, task, project);
      check(cr?.status === 'completed' && cr.businessResult?.verdict === 'non_blocking' && cr.parentActionId === fix?.id
        && cr.businessResult.reviewedSha === fix?.businessResult?.commits?.at(-1), 'CURRENT_CR_REQUIRED');
      payload.reviewActionId = cr.id;
    } else {
      check(project.roles[actionRoles[type]], 'WAKER_NOT_CONFIGURED');
      if (type === 'dispatch_bugfix') check(project.repository.url && project.repository.projectRef && project.repository.allowedPaths.length, 'REPOSITORY_SCOPE_REQUIRED');
    }
    return this.transaction(() => {
      const latest = this.store.actionsForIssue(task.taskId).find((a) => a.type === type && active.includes(a.status));
      if (latest) {
        const previous = this.run(latest.id)?.snapshot;
        const same = previous?.task.revision === task.revision && previous?.project.revision === project.revision
          && hash(previous.payload) === hash(payload) && previous?.upstream?.id === upstream?.id;
        if (same || !['previewed', 'queued'].includes(latest.status)) return latest;
        this.store.update(latest.id, { status: 'superseded', errorCode: 'PREVIEW_REPLACED' });
      }
      const snapshot = { project, task, payload, upstream, role: actionRoles[type] ?? null, verification: 'worker_reported' };
      const action = this.store.createPreview({ actionKey: `bridge:${randomUUID()}`, type, primaryIssueId: task.taskId, targetIds: [task.taskId], payload,
        roundNo: this.store.nextRound(task.taskId, type), parentActionId: upstream?.id ?? null });
      this.db.prepare('INSERT INTO bridge_runs (action_id, project_id, waker_id, snapshot) VALUES (?, ?, ?, ?)')
        .run(action.id, project.id, project.roles[actionRoles[type]] ?? '', JSON.stringify(snapshot));
      return action;
    });
  }
  async confirm(actionId, { confirmedByUser } = {}) {
    check(confirmedByUser === true, 'EXPLICIT_CONFIRMATION_REQUIRED');
    return this.transaction(() => {
      const action = this.store.get(actionId); const run = this.run(actionId);
      check(action && run, 'ACTION_NOT_FOUND');
      if (action.status !== 'previewed') return action;
      const task = this.tasks.task(action.primaryIssueId);
      check(task.revision === run.snapshot.task.revision && this.tasks.project(run.project_id).revision === run.snapshot.project.revision, 'PREVIEW_CONFIG_CHANGED');
      if (run.snapshot.upstream) {
        const latest = action.type === 'dispatch_cr' ? this.store.latestBugfixAction(task.taskId) : this.store.latestDiagnosisAction(task.taskId);
        check(latest?.id === run.snapshot.upstream.id, 'UPSTREAM_ACTION_CHANGED');
        this.assertCurrentUpstream(latest, task, run.snapshot.project);
      }
      if (action.type === 'accept_task') {
        const cr = this.store.latestCrAction(action.primaryIssueId); const fix = this.store.latestBugfixAction(action.primaryIssueId);
        check(cr?.id === action.payload.reviewActionId && cr.parentActionId === fix?.id, 'CURRENT_CR_REQUIRED');
        return this.store.update(actionId, { status: 'completed', businessResult: { acceptance: { status: 'accepted', reviewedActionId: cr.id,
          verification: 'human_acceptance_not_merge_or_release' } } });
      }
      return this.store.update(actionId, { status: 'queued', wakerId: run.waker_id });
    });
  }
  async refresh(actionId) {
    return this.transaction(() => {
      const action = this.store.get(actionId);
      if (!action) throw new ProjectError('ACTION_NOT_FOUND', 404);
      const run = this.run(actionId);
      if (run && action.status === 'queued' && !run.claim_id && !action.wakerSessionId) {
        const task = this.tasks.task(action.primaryIssueId); const project = this.tasks.project(run.project_id);
        const upstream = action.type === 'dispatch_bugfix' ? this.store.latestDiagnosisAction(action.primaryIssueId)
          : action.type === 'dispatch_cr' ? this.store.latestBugfixAction(action.primaryIssueId) : null;
        if (task?.revision !== run.snapshot.task.revision || project?.revision !== run.snapshot.project.revision
          || (run.snapshot.upstream && upstream?.id !== run.snapshot.upstream.id)) {
          return this.store.update(actionId, { status: 'superseded', errorCode: 'STALE_QUEUE_REPREVIEW_REQUIRED' });
        }
      }
      if (run?.last_seen && ['executing', 'waiting_input'].includes(action.status) && Date.now() - Date.parse(run.last_seen) > 5 * 60_000) {
        return this.store.update(actionId, { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN' });
      }
      return { ...action, progress: run?.progress ?? null, verification: run ? 'worker_reported' : null };
    });
  }
  pending(principal, projectId) {
    this.auth.scoped(principal, projectId);
    return this.db.prepare("SELECT a.id FROM actions a JOIN bridge_runs r ON r.action_id = a.id WHERE r.project_id = ? AND r.waker_id = ? AND a.status = 'queued' ORDER BY a.created_at")
      .all(projectId, principal.wakerId).map((row) => ({ action: this.store.get(row.id), role: this.run(row.id).snapshot.role }))
      .filter((item) => principal.roles.includes(item.role));
  }
  scopedRun(principal, actionId, role = null) {
    const run = this.run(actionId);
    if (!run) throw new ProjectError('ACTION_NOT_FOUND', 404);
    this.auth.scoped(principal, run.project_id, role ?? run.snapshot.role);
    if (!role) check(run.waker_id === principal.wakerId, 'WAKER_MISMATCH');
    return run;
  }
  claim(principal, actionId, input) {
    return this.transaction(() => {
      const run = this.scopedRun(principal, actionId); const action = this.store.get(actionId);
      check(uuid(input.claimId) && uuid(input.sessionId), 'CLAIM_IDENTITY_REQUIRED');
      if (run.claim_id) {
        check(run.claim_id === input.claimId && action.wakerSessionId === input.sessionId, 'ALREADY_CLAIMED');
        return { action, nonce: run.nonce, snapshot: run.snapshot, recovered: true };
      }
      check(action.status === 'queued', 'ACTION_NOT_QUEUED');
      check(this.tasks.task(action.primaryIssueId)?.revision === run.snapshot.task.revision, 'TASK_CHANGED_RECONFIRM_REQUIRED');
      if (run.snapshot.upstream) {
        const latest = action.type === 'dispatch_cr' ? this.store.latestBugfixAction(action.primaryIssueId) : this.store.latestDiagnosisAction(action.primaryIssueId);
        check(latest?.id === run.snapshot.upstream.id, 'UPSTREAM_ACTION_CHANGED');
      }
      if (input.remoteSessionId !== undefined) check(/^qs_[a-z0-9_]+$/.test(input.remoteSessionId), 'CONSOLE_SESSION_INVALID');
      const prior = this.db.prepare("SELECT a.id FROM actions a JOIN bridge_runs r ON r.action_id = a.id WHERE a.waker_session_id = ? AND a.status IN ('executing', 'waiting_input', 'unknown')").get(input.sessionId);
      check(!prior, 'SESSION_ALREADY_EXECUTING');
      const nonce = randomUUID(); const now = new Date().toISOString();
      this.db.prepare('UPDATE bridge_runs SET claim_id = ?, nonce = ?, remote_session_id = ?, console_origin = ?, last_seen = ? WHERE action_id = ?')
        .run(input.claimId, nonce, input.remoteSessionId ?? null, principal.consoleOrigin, now, actionId);
      const current = this.store.update(actionId, { status: 'executing', wakerSessionId: input.sessionId, wakerId: principal.wakerId });
      return { action: current, nonce, snapshot: run.snapshot, recovered: false };
    });
  }
  report(principal, actionId, input) {
    return this.transaction(() => {
      const run = this.scopedRun(principal, actionId); const action = this.store.get(actionId);
      check(input.sessionId === action.wakerSessionId && input.claimId === run.claim_id && input.nonce === run.nonce && run.nonce, 'EXECUTION_IDENTITY_MISMATCH');
      check(uuid(input.eventId) && Number.isSafeInteger(input.sequence) && input.sequence > 0, 'EVENT_IDENTITY_REQUIRED');
      const payloadHash = hash(input);
      const prior = this.db.prepare('SELECT * FROM bridge_events WHERE action_id = ? AND event_id = ?').get(actionId, input.eventId);
      if (prior) { check(prior.payload_hash === payloadHash, 'EVENT_CONTENT_CONFLICT'); return JSON.parse(prior.receipt); }
      check(input.sequence > run.last_sequence, 'STALE_EVENT');
      check(['executing', 'waiting_input', 'unknown'].includes(action.status), 'ACTION_ALREADY_FINISHED');
      check(['running', 'waiting_input', 'failed', 'completed'].includes(input.status), 'INVALID_PROGRESS');
      const fields = { status: input.status === 'running' ? 'executing' : input.status,
        errorCode: input.status === 'waiting_input' ? 'NEEDS_INPUT' : input.status === 'failed' ? 'WORKER_FAILED' : null };
      if (input.status === 'completed') {
        const result = resultFor(action.type, input.result, run.snapshot);
        if (action.type === 'diagnose_issue') Object.assign(fields, { diagnosisResult: { ...result, sessionId: action.wakerSessionId }, diagnosedAt: new Date().toISOString() });
        else fields.businessResult = result;
        if (action.type === 'reply_email') fields.status = 'partial_email_sent';
        if (action.type === 'dispatch_cr') check(this.store.latestBugfixAction(action.primaryIssueId)?.id === action.parentActionId, 'STALE_REVIEW_ROUND');
      }
      const current = this.store.update(actionId, fields);
      const progress = input.summary === undefined ? null : requiredText(input.summary, 2000);
      this.db.prepare('UPDATE bridge_runs SET last_sequence = ?, last_seen = ?, progress = ? WHERE action_id = ?').run(input.sequence, new Date().toISOString(), progress, actionId);
      const receipt = { action: current, eventId: input.eventId, verification: 'worker_reported' };
      this.db.prepare('INSERT INTO bridge_events VALUES (?, ?, ?, ?)').run(actionId, input.eventId, payloadHash, JSON.stringify(receipt));
      if (input.status === 'completed' && run.snapshot.project.notifications.enabled && run.snapshot.project.notifications.recipients.length) {
        this.db.prepare('INSERT OR IGNORE INTO bridge_notifications (action_id, project_id, waker_id, recipients) VALUES (?, ?, ?, ?)')
          .run(actionId, run.project_id, run.snapshot.project.roles.notification, JSON.stringify(run.snapshot.project.notifications.recipients));
      }
      return receipt;
    });
  }
  verifyEmail(principal, actionId, input) {
    return this.transaction(() => {
      const run = this.scopedRun(principal, actionId, 'verifier'); const action = this.store.get(actionId);
      check(run.snapshot.project.roles.verifier === principal.wakerId && principal.wakerId !== action.wakerId, 'INDEPENDENT_VERIFIER_REQUIRED');
      check(action.type === 'reply_email' && action.status === 'partial_email_sent', 'EMAIL_NOT_PENDING');
      check(input.recordId === action.businessResult.email.recordId && input.subject === action.payload.emailSubject
        && input.bodySha256 === createHash('sha256').update(action.payload.emailBody).digest('hex')
        && input.sent === true && input.completed === true && typeof input.receipt === 'string' && input.receipt.trim(), 'EMAIL_VERIFICATION_INCOMPLETE');
      return this.store.update(actionId, { status: 'completed', businessResult: { email: { recordId: input.recordId, status: 'sent' },
        completion: { status: 'resolved', receipt: input.receipt }, verification: { wakerId: principal.wakerId, kind: 'independent_worker_readback' } } });
    });
  }
  sessionAdapter() {
    return { mode: 'bridge', getSession: async (sessionId) => {
      const row = this.db.prepare('SELECT a.waker_id, r.remote_session_id FROM actions a JOIN bridge_runs r ON r.action_id = a.id WHERE a.waker_session_id = ? ORDER BY a.created_at DESC LIMIT 1').get(sessionId);
      if (!row) throw new ProjectError('SESSION_NOT_REGISTERED');
      return { raw: { agentId: row.waker_id, remoteSessionId: row.remote_session_id } };
    } };
  }
  resolveBugfixWaker() { throw new ProjectError('USE_SNAPSHOT_WAKER'); }
  resolveCrWaker() { throw new ProjectError('USE_SNAPSHOT_WAKER'); }
  claimDiagnosisSession() { throw new ProjectError('USE_AUTHENTICATED_BRIDGE', 403); }
  claimBugfixSession() { throw new ProjectError('USE_AUTHENTICATED_BRIDGE', 403); }
  claimCrSession() { throw new ProjectError('USE_AUTHENTICATED_BRIDGE', 403); }
  completeDiagnosisSession() { throw new ProjectError('USE_AUTHENTICATED_BRIDGE', 403); }
  completeBugfixSession() { throw new ProjectError('USE_AUTHENTICATED_BRIDGE', 403); }
  completeCrSession() { throw new ProjectError('USE_AUTHENTICATED_BRIDGE', 403); }
}
