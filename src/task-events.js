import { createHash } from 'node:crypto';
import { ProjectError, requiredText, taskValue } from './project-tasks.js';

export const TASK_EVENT_TYPES = ['task.created', 'task.updated', 'review.updated'];
const check = (condition, code) => { if (!condition) throw new ProjectError(code, 409); };
export const materialHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function eventHash(value) {
  const sorted = (item) => item && typeof item === 'object' ? Array.isArray(item) ? item.map(sorted)
    : Object.fromEntries(Object.keys(item).sort().map((key) => [key, sorted(item[key])])) : item;
  return materialHash(sorted(value));
}
function normalized(project, input) {
  check(input?.schemaVersion === 1 && TASK_EVENT_TYPES.includes(input.type), 'INVALID_TASK_EVENT');
  const eventId = requiredText(input.eventId, 200);
  check(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(eventId), 'INVALID_SOURCE_EVENT_ID');
  const source = { type: input.source?.type, instance: input.source?.instance, scope: input.source?.scope };
  check(['type', 'instance', 'scope'].every((field) => source[field] === project.source[field]), 'EVENT_SOURCE_MISMATCH');
  const clock = requiredText(input.sourceVersion?.clock, 100); const position = input.sourceVersion?.position;
  check(/^[a-z][a-z0-9_.-]*$/.test(clock) && typeof position === 'string' && /^(0|[1-9][0-9]{0,29})$/.test(position), 'INVALID_SOURCE_VERSION');
  const externalId = requiredText(input.task?.externalId, 300);
  check(typeof input.task.createdAt === 'string', 'EVENT_CREATED_AT_REQUIRED');
  const value = taskValue(project, input.task);
  check(input.type !== 'review.updated' || value.review, 'REVIEW_MATERIAL_REQUIRED');
  return { schemaVersion: 1, eventId, type: input.type, source, sourceVersion: { clock, position }, task: { externalId, ...value } };
}

export class TaskEvents {
  constructor(tasks, auth) { this.tasks = tasks; this.db = tasks.db; this.auth = auth; }
  authorize(principal, projectId) {
    this.auth.scoped(principal, projectId, 'collector');
    const project = this.tasks.project(projectId);
    if (!project) throw new ProjectError('PROJECT_NOT_FOUND', 404);
    if (project.roles.collector !== principal.wakerId) throw new ProjectError('COLLECTOR_MISMATCH', 403);
    return project;
  }
  receipt(principal, projectId, eventId) {
    this.authorize(principal, projectId);
    const row = this.db.prepare('SELECT receipt FROM task_source_events WHERE project_id = ? AND event_id = ?').get(projectId, requiredText(eventId, 200));
    if (!row) throw new ProjectError('SOURCE_EVENT_NOT_CONFIRMED', 404);
    return JSON.parse(row.receipt);
  }
  ingest(principal, projectId, input) {
    this.authorize(principal, projectId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const project = this.authorize(principal, projectId); const event = normalized(project, input);
      const fingerprint = eventHash(input);
      const previous = this.db.prepare('SELECT * FROM task_source_events WHERE project_id = ? AND event_id = ?').get(projectId, event.eventId);
      if (previous) {
        check(previous.payload_hash === fingerprint, 'SOURCE_EVENT_CONTENT_CONFLICT');
        this.db.exec('COMMIT'); return JSON.parse(previous.receipt);
      }
      const { externalId, ...value } = event.task;
      const sourceKey = JSON.stringify([projectId, event.source.type, event.source.instance, event.source.scope, externalId]);
      const row = this.db.prepare('SELECT * FROM tasks WHERE source_key = ?').get(sourceKey);
      const head = row ? this.db.prepare('SELECT * FROM task_event_heads WHERE task_id = ?').get(row.id) : null;
      const hash = materialHash(value); let outcome; let task;
      if (head) {
        check(head.clock === event.sourceVersion.clock, 'SOURCE_CLOCK_CHANGED');
        check(row.revision === head.task_revision && materialHash(JSON.parse(row.body)) === head.material_hash, 'EVENT_HEAD_DRIFT');
        const order = BigInt(event.sourceVersion.position) - BigInt(head.position);
        if (order < 0n) outcome = 'ignored_stale';
        else if (order === 0n) {
          check(hash === head.material_hash, 'SOURCE_VERSION_CONFLICT'); outcome = 'unchanged';
        } else outcome = hash === head.material_hash ? 'unchanged' : 'updated';
      } else if (row) {
        check(materialHash(JSON.parse(row.body)) === hash, 'EVENT_BASELINE_REQUIRED'); outcome = 'unchanged';
      } else outcome = 'created';
      if (['created', 'updated'].includes(outcome)) {
        task = this.tasks.importTask(projectId, { externalId, ...value, revision: `event-${event.sourceVersion.position}-${hash}`, expectedRevision: row?.revision }, { eventWrite: true });
      } else task = this.tasks.task(row.id);
      if (outcome !== 'ignored_stale') {
        this.db.prepare(`INSERT INTO task_event_heads (task_id, clock, position, material_hash, task_revision) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET clock = excluded.clock, position = excluded.position, material_hash = excluded.material_hash, task_revision = excluded.task_revision`)
          .run(task.taskId, event.sourceVersion.clock, event.sourceVersion.position, hash, task.revision);
      }
      const receipt = { eventId: event.eventId, projectId, taskId: task.taskId, revision: task.revision, outcome,
        actionCreated: false, payloadHash: fingerprint, verification: 'authenticated_collector_report', sourceVersion: event.sourceVersion };
      this.db.prepare('INSERT INTO task_source_events VALUES (?, ?, ?, ?)').run(projectId, event.eventId, fingerprint, JSON.stringify(receipt));
      this.db.exec('COMMIT'); return receipt;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
