import { randomUUID } from 'node:crypto';

export class ProjectError extends Error {
  constructor(code, statusCode = 400) { super(code); this.code = code; this.statusCode = statusCode; }
}

export const SOURCE_TYPES = ['feedback', 'github', 'gitlab', 'aone', 'manual'];
export const ROLE_NAMES = ['diagnosis', 'bugfix', 'cr', 'collector', 'verifier', 'notification'];
export const validId = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const id = () => randomUUID().replaceAll('-', '');
export function requiredText(value, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008]/.test(value)) throw new ProjectError('INVALID_TEXT');
  return value.trim();
}
export function safeUrl(value, { local = false } = {}) {
  const url = new URL(requiredText(value, 2000));
  if (url.username || url.password || url.search || url.hash
    || !(url.protocol === 'https:' || (local && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new ProjectError('INVALID_URL');
  }
  return url.toString();
}
function branch(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(value)
    || value.includes('..') || value.includes('//') || value.endsWith('/') || value.endsWith('.lock')) throw new ProjectError('INVALID_BASE_BRANCH');
  return value;
}
export function normalizeProject(input) {
  const name = requiredText(input.name, 200);
  const source = input.source ?? {};
  if (typeof source.type !== 'string' || !/^[a-z][a-z0-9_-]{0,49}$/.test(source.type)) throw new ProjectError('INVALID_SOURCE');
  const repository = input.repository ?? {};
  const paths = repository.allowedPaths ?? [];
  if (!Array.isArray(paths) || paths.length > 50 || paths.some((p) => typeof p !== 'string'
    || !p || p.length > 500 || p.startsWith('/') || p.includes('\\') || p.split('/').includes('..'))) throw new ProjectError('INVALID_ALLOWED_PATHS');
  const roles = {};
  for (const role of ROLE_NAMES) {
    const value = input.roles?.[role] ?? null;
    if (value !== null && (typeof value !== 'string' || !/^[a-f0-9]{12}$/.test(value))) throw new ProjectError('INVALID_WAKER');
    roles[role] = value;
  }
  const notifications = input.notifications ?? {};
  const recipients = notifications.recipients ?? [];
  if (!Array.isArray(recipients) || recipients.length > 20 || recipients.some((v) => typeof v !== 'string' || !/^\d{1,20}$/.test(v))) throw new ProjectError('INVALID_RECIPIENTS');
  const tests = repository.tests ?? [];
  if (!Array.isArray(tests) || tests.length > 20 || tests.some((t) => !t || !['local', 'macos', 'windows'].includes(t.environment)
    || typeof t.command !== 'string' || !t.command.trim() || t.command.length > 1000)) throw new ProjectError('INVALID_TESTS');
  return {
    name,
    source: { type: source.type, instance: requiredText(source.instance, 200), scope: requiredText(source.scope, 500),
      features: { aiAnalysis: source.type === 'feedback' && source.features?.aiAnalysis === true,
        customerReply: source.type === 'feedback' && source.features?.customerReply === true } },
    repository: { url: repository.url ? safeUrl(repository.url) : null, projectRef: repository.projectRef ? requiredText(repository.projectRef, 500) : null,
      baseBranch: branch(repository.baseBranch ?? 'main'), allowedPaths: paths, tests: tests.map(({ environment, command }) => ({ environment, command })) },
    roles,
    notifications: { enabled: notifications.enabled === true, recipients: [...new Set(recipients)] },
  };
}
export function capabilitiesFor(project) {
  const feedback = project.source.type === 'feedback';
  return { diagnosis: true, bugfix: true, cr: true, acceptTask: true,
    feedback, aiAnalysis: feedback && project.source.features.aiAnalysis,
    customerReply: feedback && project.source.features.customerReply,
    userIdentity: false, similarIssues: false, externalClose: false };
}

export function taskValue(project, input, prior = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProjectError('INVALID_TASK');
  const title = requiredText(input.title, 1000);
  const createdAt = input.createdAt ?? prior?.createdAt ?? new Date().toISOString();
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) throw new ProjectError('INVALID_CREATED_AT');
  let review = null;
  if (input.review != null) {
    if (typeof input.review.headSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.review.headSha)) throw new ProjectError('INVALID_REVIEW_SHA');
    review = { id: requiredText(input.review.id, 300), url: safeUrl(input.review.url), headSha: input.review.headSha };
  }
  return { title, description: requiredText(input.description ?? title, 20_000), status: requiredText(input.status, 100),
    originalUrl: input.originalUrl ? safeUrl(input.originalUrl) : null,
    assignee: input.assignee ? requiredText(input.assignee, 200) : null, createdAt,
    analysis: project.source.type === 'feedback' && typeof input.analysis === 'string' ? input.analysis.slice(0, 20_000) : null,
    ...(review ? { review } : {}) };
}

export class ProjectTasks {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, config TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, external_id TEXT NOT NULL,
        source_key TEXT NOT NULL UNIQUE, revision TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_event_heads (task_id TEXT PRIMARY KEY, clock TEXT NOT NULL, position TEXT NOT NULL,
        material_hash TEXT NOT NULL, task_revision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_source_events (project_id TEXT NOT NULL, event_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(project_id, event_id));
    `);
  }
  project(projectId) {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
    return row ? { ...JSON.parse(row.config), id: row.id, revision: row.revision, updatedAt: row.updated_at } : null;
  }
  projects() { return this.db.prepare('SELECT id FROM projects ORDER BY updated_at, id').all().map((row) => this.project(row.id)); }
  saveProject(input, projectId = null, expectedRevision = null) {
    const config = normalizeProject(input);
    const now = new Date().toISOString();
    if (projectId !== null) {
      const current = this.project(projectId);
      if (!current) throw new ProjectError('PROJECT_NOT_FOUND', 404);
      if (current.source.type !== config.source.type || current.source.instance !== config.source.instance || current.source.scope !== config.source.scope) {
        throw new ProjectError('SOURCE_IDENTITY_IMMUTABLE', 409);
      }
      const result = this.db.prepare('UPDATE projects SET revision = revision + 1, config = ?, updated_at = ? WHERE id = ? AND revision = ?')
        .run(JSON.stringify(config), now, projectId, expectedRevision);
      if (result.changes !== 1) throw new ProjectError('PROJECT_REVISION_CONFLICT', 409);
    } else {
      projectId = id();
      this.db.prepare('INSERT INTO projects VALUES (?, 1, ?, ?)').run(projectId, JSON.stringify(config), now);
    }
    return this.project(projectId);
  }
  importTask(projectId, input, { eventWrite = false } = {}) {
    const project = this.project(projectId);
    if (!project) throw new ProjectError('PROJECT_NOT_FOUND', 404);
    const externalId = requiredText(input.externalId, 300);
    const revision = requiredText(input.revision, 200);
    const sourceKey = JSON.stringify([projectId, project.source.type, project.source.instance, project.source.scope, externalId]);
    const row = this.db.prepare('SELECT * FROM tasks WHERE source_key = ?').get(sourceKey);
    const value = taskValue(project, input, row ? JSON.parse(row.body) : null);
    if (row && row.revision === revision) {
      if (JSON.stringify(JSON.parse(row.body)) !== JSON.stringify(value)) throw new ProjectError('TASK_REVISION_CONFLICT', 409);
      return this.task(row.id);
    }
    if (row && !eventWrite && this.db.prepare('SELECT 1 FROM task_event_heads WHERE task_id = ?').get(row.id)) throw new ProjectError('EVENT_INGESTION_REQUIRED', 409);
    if (row && input.expectedRevision !== row.revision) throw new ProjectError('TASK_REVISION_CONFLICT', 409);
    const taskId = row?.id ?? id();
    const now = new Date().toISOString();
    if (row) {
      const updated = this.db.prepare(`UPDATE tasks SET revision = ?, body = ?, updated_at = ? WHERE id = ? AND revision = ?
        AND (? = 1 OR NOT EXISTS (SELECT 1 FROM task_event_heads WHERE task_id = tasks.id))`)
        .run(revision, JSON.stringify(value), now, taskId, row.revision, eventWrite ? 1 : 0);
      if (updated.changes !== 1) {
        if (!eventWrite && this.db.prepare('SELECT 1 FROM task_event_heads WHERE task_id = ?').get(taskId)) throw new ProjectError('EVENT_INGESTION_REQUIRED', 409);
        throw new ProjectError('TASK_REVISION_CONFLICT', 409);
      }
    } else {
      this.db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)').run(taskId, projectId, externalId, sourceKey, revision, JSON.stringify(value), now);
    }
    return this.task(taskId);
  }
  task(taskId) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) return null;
    const project = this.project(row.project_id);
    const value = JSON.parse(row.body);
    return { ...value, taskId: row.id, requestId: row.id, projectId: row.project_id, externalId: row.external_id,
      revision: row.revision, source: project.source.type, projectName: project.name, capabilities: capabilitiesFor(project),
      product: project.name, version: project.repository.baseBranch, userName: value.assignee ?? '未分配', userIdUnavailable: true,
      liveIssue: { requestId: row.id, issueStatus: value.status, syncedAt: row.updated_at },
      similarCurrentUser: [], similarOtherUsers: [], similarUnknownIdentity: [], updatedAt: row.updated_at };
  }
  tasks(projectId = null) {
    const rows = projectId ? this.db.prepare('SELECT id FROM tasks WHERE project_id = ? ORDER BY updated_at DESC').all(projectId)
      : this.db.prepare('SELECT id FROM tasks ORDER BY updated_at DESC').all();
    return rows.map((row) => this.task(row.id));
  }
  provider() {
    return { mode: 'bridge', listIssues: async () => this.tasks(), getIssue: async (taskId) => this.task(taskId),
      getSnapshotStatus: async () => ({ observedAt: this.db.prepare('SELECT MAX(updated_at) AS time FROM tasks').get().time,
        visibleIssues: this.tasks().length }) };
  }
}
