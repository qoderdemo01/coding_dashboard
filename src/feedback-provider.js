import { DatabaseSync } from 'node:sqlite';
import { demoIssues } from './demo-data.js';
import { similarIssues } from './similarity.js';

function withSimilarities(current, issues, identityFor) {
  const resolveIdentity = (issue) => {
    const identity = identityFor?.(issue.requestId);
    if (!identity?.userId) return issue;
    return { ...issue, ...identity, userKey: identity.userId, userVerified: true };
  };
  const resolvedCurrent = resolveIdentity(current);
  const resolvedIssues = issues.map(resolveIdentity);
  return {
    ...resolvedCurrent,
    similarCurrentUser: similarIssues(resolvedCurrent, resolvedIssues, { sameUser: true }),
    similarOtherUsers: similarIssues(resolvedCurrent, resolvedIssues, { sameUser: false }),
    similarUnknownIdentity: similarIssues(resolvedCurrent, resolvedIssues, { sameUser: false, unknownIdentity: true }),
  };
}

export class DemoFeedbackProvider {
  constructor() {
    this.issues = demoIssues();
    this.mode = 'demo';
  }

  async listIssues() {
    return this.issues.map(({ requestId, userKey, userVerified, userName, isContentUser, product, version, description, createdAt, diagnosis }) => ({
      requestId, userKey, userVerified, userName, isContentUser, product, version, description, createdAt,
      diagnosisStatus: diagnosis?.status ?? 'not_diagnosed',
    }));
  }

  async getIssue(requestId, { identityFor } = {}) {
    const current = this.issues.find((item) => item.requestId === requestId);
    if (!current) return null;
    return withSimilarities(current, this.issues, identityFor);
  }

  async getSnapshotStatus() {
    return {
      observedAt: this.issues.map((item) => item.createdAt).sort().at(-1) ?? null,
      visibleIssues: this.issues.length,
    };
  }

  async close() {}
}

function parseDiagnosis(row) {
  if (!row) return null;
  let summary = null;
  try { summary = row.summary ? JSON.parse(row.summary) : null; } catch { summary = null; }
  return {
    status: row.status,
    rootCause: summary?.rootCause ?? summary?.root_cause ?? (row.status === 'completed' ? '已完成结构化诊断，结论待独立核验' : row.status),
    confidence: summary?.confidence ?? '待核验',
    category: summary?.category ?? null,
    evidence: Array.isArray(summary?.evidence) ? summary.evidence : [],
    missingMaterials: Array.isArray(summary?.missingMaterials) ? summary.missingMaterials : [],
    sessionId: row.thread_id ?? null,
    diagnosedAt: row.finished_at ?? row.created_at,
  };
}

export class SqliteFeedbackProvider {
  constructor(path) {
    this.mode = 'sqlite';
    this.db = new DatabaseSync(path, { readOnly: true });
  }

  mapIssue(row) {
    return {
      requestId: row.request_id,
      userKey: row.user_key,
      userVerified: Boolean(row.user_verified),
      product: row.product,
      version: row.version,
      description: row.description,
      createdAt: row.created_at,
      symptomKey: row.symptom_key,
      diagnosisGroup: '',
      diagnosis: parseDiagnosis(this.db.prepare(
        'SELECT status, thread_id, summary, created_at, finished_at FROM jobs WHERE case_key = ? ORDER BY job_id DESC LIMIT 1',
      ).get(row.request_id)),
    };
  }

  allIssues() {
    return this.db.prepare('SELECT * FROM issues WHERE visible = 1 ORDER BY created_at DESC')
      .all().map((row) => this.mapIssue(row));
  }

  async listIssues() {
    return this.allIssues().map(({ requestId, userKey, userVerified, product, version, description, createdAt, diagnosis }) => ({
      requestId, userKey, userVerified, product, version, description, createdAt,
      diagnosisStatus: diagnosis?.status ?? 'not_diagnosed',
    }));
  }

  async getIssue(requestId, { identityFor } = {}) {
    const issues = this.allIssues();
    const current = issues.find((item) => item.requestId === requestId);
    return current ? withSimilarities(current, issues, identityFor) : null;
  }

  async getSnapshotStatus() {
    return this.db.prepare(
      'SELECT MAX(last_seen) AS observedAt, COUNT(*) AS visibleIssues FROM issues WHERE visible = 1',
    ).get();
  }

  async close() {
    this.db.close();
  }
}

export function createFeedbackProvider({ feedbackDb, demoData }) {
  return demoData || !feedbackDb ? new DemoFeedbackProvider() : new SqliteFeedbackProvider(feedbackDb);
}
