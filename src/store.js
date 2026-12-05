import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isContentUserName } from './feedback-live.js';

export class DashboardStore {
  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    const updateReadsTableExists = Boolean(this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'issue_update_reads'",
    ).get());
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS actions (
        id TEXT PRIMARY KEY,
        action_key TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        primary_issue_id TEXT NOT NULL,
        target_ids TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        waker_session_id TEXT,
        waker_id TEXT,
        error_code TEXT,
        diagnosis_result TEXT,
        business_result TEXT,
        diagnosed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_identities (
        request_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        user_name TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS live_issue_states (
        request_id TEXT PRIMARY KEY,
        issue_status TEXT NOT NULL,
        process_state TEXT,
        process_result TEXT,
        gmt_modified TEXT,
        assigned_to_work_no TEXT,
        assigned_to_name TEXT,
        synced_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pipeline_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        bugfix_base_branch TEXT NOT NULL DEFAULT 'main',
        cr_waker_id TEXT,
        notify_work_no TEXT NOT NULL DEFAULT '400394',
        auto_dispatch_bugfix INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO pipeline_settings (id, cr_waker_id, updated_at)
        VALUES (1, 'a0dfb461ea0e', datetime('now'));
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        issue_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        recipient_work_no TEXT NOT NULL,
        status TEXT NOT NULL,
        dws_msg_id TEXT,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS issue_update_reads (
        event_key TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL,
        read_at TEXT NOT NULL
      );
    `);
    if (!updateReadsTableExists) {
      this.db.exec(`INSERT OR IGNORE INTO issue_update_reads (event_key, issue_id, read_at)
        SELECT id || ':' || status, primary_issue_id, datetime('now') FROM actions
        WHERE status IN ('completed', 'failed', 'unknown', 'partial_email_sent')`);
    }
    const actionColumns = this.db.prepare('PRAGMA table_info(actions)').all().map((item) => item.name);
    if (!actionColumns.includes('round_no')) this.db.exec('ALTER TABLE actions ADD COLUMN round_no INTEGER NOT NULL DEFAULT 1');
    if (!actionColumns.includes('parent_action_id')) this.db.exec('ALTER TABLE actions ADD COLUMN parent_action_id TEXT');
    if (!actionColumns.includes('start_cursor')) this.db.exec('ALTER TABLE actions ADD COLUMN start_cursor INTEGER');
    const columns = this.db.prepare('PRAGMA table_info(actions)').all().map((item) => item.name);
    if (!columns.includes('diagnosis_result')) this.db.exec('ALTER TABLE actions ADD COLUMN diagnosis_result TEXT');
    if (!columns.includes('business_result')) this.db.exec('ALTER TABLE actions ADD COLUMN business_result TEXT');
    if (!columns.includes('diagnosed_at')) this.db.exec('ALTER TABLE actions ADD COLUMN diagnosed_at TEXT');
    if (!columns.includes('waker_id')) this.db.exec('ALTER TABLE actions ADD COLUMN waker_id TEXT');
    const userColumns = this.db.prepare('PRAGMA table_info(user_identities)').all().map((item) => item.name);
    if (!userColumns.includes('user_name')) this.db.exec('ALTER TABLE user_identities ADD COLUMN user_name TEXT');
    const liveColumns = this.db.prepare('PRAGMA table_info(live_issue_states)').all().map((item) => item.name);
    if (!liveColumns.includes('assigned_to_work_no')) this.db.exec('ALTER TABLE live_issue_states ADD COLUMN assigned_to_work_no TEXT');
    if (!liveColumns.includes('assigned_to_name')) this.db.exec('ALTER TABLE live_issue_states ADD COLUMN assigned_to_name TEXT');
  }

  row(row) {
    if (!row) return null;
    return {
      id: row.id,
      actionKey: row.action_key,
      type: row.type,
      primaryIssueId: row.primary_issue_id,
      targetIds: JSON.parse(row.target_ids),
      payload: JSON.parse(row.payload),
      status: row.status,
      wakerSessionId: row.waker_session_id,
      wakerId: row.waker_id,
      roundNo: row.round_no ?? 1,
      parentActionId: row.parent_action_id ?? null,
      startCursor: row.start_cursor ?? null,
      errorCode: row.error_code,
      diagnosisResult: row.diagnosis_result ? JSON.parse(row.diagnosis_result) : null,
      businessResult: row.business_result ? JSON.parse(row.business_result) : null,
      diagnosedAt: row.diagnosed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createPreview({ actionKey, type, primaryIssueId, targetIds, payload, roundNo = 1, parentActionId = null }) {
    const existing = this.db.prepare('SELECT * FROM actions WHERE action_key = ?').get(actionKey);
    if (existing) return this.row(existing);
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO actions
      (id, action_key, type, primary_issue_id, target_ids, payload, status, round_no, parent_action_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'previewed', ?, ?, ?, ?)`)
      .run(id, actionKey, type, primaryIssueId, JSON.stringify(targetIds), JSON.stringify(payload),
        roundNo, parentActionId, now, now);
    return this.get(id);
  }

  claimStart(id) {
    const now = new Date().toISOString();
    const result = this.db.prepare(
      "UPDATE actions SET status = 'executing', error_code = NULL, updated_at = ? WHERE id = ? AND status = 'previewed'",
    ).run(now, id);
    return result.changes === 1;
  }

  actionsForIssue(issueId, type) {
    const rows = type
      ? this.db.prepare('SELECT * FROM actions WHERE primary_issue_id = ? AND type = ? ORDER BY created_at DESC, rowid DESC').all(issueId, type)
      : this.db.prepare('SELECT * FROM actions WHERE primary_issue_id = ? ORDER BY created_at DESC, rowid DESC').all(issueId);
    return rows.map((row) => this.row(row));
  }

  unreadUpdateEvents(issueId = null) {
    const rows = this.db.prepare(`SELECT a.id AS action_id, a.primary_issue_id, a.type, a.status,
      a.round_no, a.updated_at FROM actions a
      LEFT JOIN issue_update_reads r ON r.event_key = a.id || ':' || a.status
      WHERE a.status IN ('completed', 'failed', 'unknown', 'partial_email_sent')
      AND r.event_key IS NULL ORDER BY a.updated_at DESC, a.rowid DESC`).all();
    const stages = {
      diagnose_issue: 'diagnosis', dispatch_bugfix: 'bugfix', dispatch_cr: 'cr',
      reply_email: 'done', close_duplicates: 'done', close_as_duplicate: 'done', close_dws: 'done', accept_task: 'done',
    };
    return rows.filter((row) => stages[row.type] && (!issueId || row.primary_issue_id === issueId)).map((row) => ({
      eventKey: `${row.action_id}:${row.status}`,
      actionId: row.action_id,
      issueId: row.primary_issue_id,
      stage: stages[row.type],
      status: row.status,
      roundNo: row.round_no ?? 1,
      updatedAt: row.updated_at,
    }));
  }

  unreadUpdateSummary(issueId) {
    const events = this.unreadUpdateEvents(issueId);
    return {
      hasUpdate: events.length > 0,
      updateCount: events.length,
      latestUpdateStage: events[0]?.stage ?? null,
      updateEventKeys: events.map((event) => event.eventKey),
    };
  }

  unreadUpdatesByIssue() {
    const grouped = {};
    for (const event of this.unreadUpdateEvents()) {
      const summary = grouped[event.issueId] ?? {
        hasUpdate: true, updateCount: 0, latestUpdateStage: event.stage, updateEventKeys: [],
      };
      summary.updateCount += 1;
      summary.updateEventKeys.push(event.eventKey);
      grouped[event.issueId] = summary;
    }
    return grouped;
  }

  markUpdatesRead(issueId, eventKeys) {
    if (!Array.isArray(eventKeys) || eventKeys.length > 200
      || eventKeys.some((key) => typeof key !== 'string' || !/^[a-f0-9-]{36}:[a-z_]+$/.test(key))) {
      throw new Error('INVALID_UPDATE_EVENTS');
    }
    const keys = [...new Set(eventKeys)];
    const exists = this.db.prepare("SELECT 1 FROM actions WHERE primary_issue_id = ? AND id || ':' || status = ?");
    const insert = this.db.prepare('INSERT OR IGNORE INTO issue_update_reads (event_key, issue_id, read_at) VALUES (?, ?, ?)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const key of keys) {
        if (exists.get(issueId, key)) insert.run(key, issueId, new Date().toISOString());
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.unreadUpdateSummary(issueId);
  }

  nextRound(issueId, type) {
    const row = this.db.prepare(
      'SELECT COALESCE(MAX(round_no), 0) AS max_round FROM actions WHERE primary_issue_id = ? AND type = ?',
    ).get(issueId, type);
    return (row?.max_round ?? 0) + 1;
  }

  get(id) {
    return this.row(this.db.prepare('SELECT * FROM actions WHERE id = ?').get(id));
  }

  latestDiagnosisAction(issueId) {
    return this.row(this.db.prepare(
      "SELECT * FROM actions WHERE type = 'diagnose_issue' AND primary_issue_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(issueId));
  }

  diagnosisBySession(issueId, sessionId) {
    return this.row(this.db.prepare(
      "SELECT * FROM actions WHERE type = 'diagnose_issue' AND primary_issue_id = ? AND waker_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(issueId, sessionId));
  }

  bugfixBySession(sessionId) {
    return this.row(this.db.prepare(
      "SELECT * FROM actions WHERE type = 'dispatch_bugfix' AND waker_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(sessionId));
  }

  latestActiveAction(issueId) {
    return this.row(this.db.prepare(
      "SELECT * FROM actions WHERE primary_issue_id = ? AND status IN ('queued', 'executing', 'waiting_input', 'unknown') AND type != 'generate_email' ORDER BY updated_at DESC, rowid DESC LIMIT 1",
    ).get(issueId));
  }

  latestBugfixAction(issueId) {
    return this.row(this.db.prepare(
      "SELECT * FROM actions WHERE type = 'dispatch_bugfix' AND primary_issue_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(issueId));
  }

  latestCrAction(issueId) {
    return this.row(this.db.prepare(
      "SELECT * FROM actions WHERE type = 'dispatch_cr' AND primary_issue_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(issueId));
  }

  crBySession(sessionId) {
    return this.row(this.db.prepare(
      "SELECT * FROM actions WHERE type = 'dispatch_cr' AND waker_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(sessionId));
  }

  getSettings() {
    const row = this.db.prepare('SELECT * FROM pipeline_settings WHERE id = 1').get();
    return {
      bugfixBaseBranch: row.bugfix_base_branch,
      crWakerId: row.cr_waker_id,
      notifyWorkNo: row.notify_work_no,
      autoDispatchBugfix: row.auto_dispatch_bugfix === 1,
      updatedAt: row.updated_at,
    };
  }

  updateSettings(fields) {
    const current = this.getSettings();
    const next = { ...current, ...fields, updatedAt: new Date().toISOString() };
    this.db.prepare(`UPDATE pipeline_settings SET bugfix_base_branch = ?, cr_waker_id = ?,
      notify_work_no = ?, auto_dispatch_bugfix = ?, updated_at = ? WHERE id = 1`)
      .run(next.bugfixBaseBranch, next.crWakerId, next.notifyWorkNo, next.autoDispatchBugfix ? 1 : 0, next.updatedAt);
    return this.getSettings();
  }

  notificationRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      dedupeKey: row.dedupe_key,
      issueId: row.issue_id,
      stage: row.stage,
      kind: row.kind,
      payload: JSON.parse(row.payload),
      recipientWorkNo: row.recipient_work_no,
      status: row.status,
      dwsMsgId: row.dws_msg_id,
      errorCode: row.error_code,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  reserveNotification({ dedupeKey, issueId, stage, kind, payload, recipientWorkNo }) {
    const existing = this.db.prepare('SELECT * FROM notifications WHERE dedupe_key = ?').get(dedupeKey);
    if (existing) return { notification: this.notificationRow(existing), created: false };
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO notifications
      (id, dedupe_key, issue_id, stage, kind, payload, recipient_work_no, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`)
      .run(id, dedupeKey, issueId, stage, kind, JSON.stringify(payload), recipientWorkNo, now, now);
    return { notification: this.notificationRow(this.db.prepare('SELECT * FROM notifications WHERE id = ?').get(id)), created: true };
  }

  notificationByKey(dedupeKey) {
    return this.notificationRow(this.db.prepare('SELECT * FROM notifications WHERE dedupe_key = ?').get(dedupeKey));
  }

  updateNotification(id, fields) {
    const current = this.notificationRow(this.db.prepare('SELECT * FROM notifications WHERE id = ?').get(id));
    if (!current) return null;
    const next = { ...current, ...fields, updatedAt: new Date().toISOString() };
    this.db.prepare('UPDATE notifications SET status = ?, dws_msg_id = ?, error_code = ?, updated_at = ? WHERE id = ?')
      .run(next.status, next.dwsMsgId, next.errorCode, next.updatedAt, id);
    return this.notificationRow(this.db.prepare('SELECT * FROM notifications WHERE id = ?').get(id));
  }

  latestDiagnosis(issueId) {
    const row = this.db.prepare(
      "SELECT id, diagnosis_result, diagnosed_at FROM actions WHERE type = 'diagnose_issue' AND primary_issue_id = ? AND status = 'completed' AND diagnosis_result IS NOT NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1",
    ).get(issueId);
    return row ? { ...JSON.parse(row.diagnosis_result), actionId: row.id, diagnosedAt: row.diagnosed_at } : null;
  }

  completeWithStatus(id, statuses, fields) {
    const action = this.get(id);
    if (!action) return { action: null, updated: false };
    const next = { ...action, ...fields, updatedAt: new Date().toISOString() };
    const placeholders = statuses.map(() => '?').join(', ');
    const result = this.db.prepare(`UPDATE actions SET status = ?, waker_session_id = ?, waker_id = ?, error_code = ?,
      diagnosis_result = ?, business_result = ?, diagnosed_at = ?, start_cursor = ?, updated_at = ? WHERE id = ? AND status IN (${placeholders})`)
      .run(next.status, next.wakerSessionId, next.wakerId, next.errorCode,
        next.diagnosisResult ? JSON.stringify(next.diagnosisResult) : null,
        next.businessResult ? JSON.stringify(next.businessResult) : null, next.diagnosedAt, next.startCursor ?? null,
        next.updatedAt, id, ...statuses);
    return { action: this.get(id), updated: result.changes === 1 };
  }

  notificationsByStatus(status) {
    return this.db.prepare('SELECT * FROM notifications WHERE status = ? ORDER BY created_at ASC').all(status)
      .map((row) => this.notificationRow(row));
  }

  completedNotifyActions() {
    return this.db.prepare(
      "SELECT * FROM actions WHERE status = 'completed' AND type IN ('diagnose_issue', 'dispatch_bugfix', 'dispatch_cr') ORDER BY created_at ASC",
    ).all().map((row) => this.row(row));
  }

  update(id, fields) {
    const action = this.get(id);
    if (!action) return null;
    const next = { ...action, ...fields, updatedAt: new Date().toISOString() };
    this.db.prepare(`UPDATE actions SET status = ?, waker_session_id = ?, waker_id = ?, error_code = ?, diagnosis_result = ?, business_result = ?, diagnosed_at = ?, start_cursor = ?, updated_at = ? WHERE id = ?`)
      .run(next.status, next.wakerSessionId, next.wakerId, next.errorCode, next.diagnosisResult ? JSON.stringify(next.diagnosisResult) : null,
        next.businessResult ? JSON.stringify(next.businessResult) : null, next.diagnosedAt, next.startCursor ?? null, next.updatedAt, id);
    return this.get(id);
  }

  liveIssue(issueId) {
    const row = this.db.prepare('SELECT * FROM live_issue_states WHERE request_id = ?').get(issueId);
    if (!row) return null;
    return {
      requestId: row.request_id,
      issueStatus: row.issue_status,
      processState: row.process_state === null ? null : JSON.parse(row.process_state),
      processResult: row.process_result,
      gmtModified: row.gmt_modified,
      assignedToWorkNo: row.assigned_to_work_no,
      assignedToName: row.assigned_to_name,
      syncedAt: row.synced_at,
    };
  }

  saveLiveIssue(live) {
    const syncedAt = new Date().toISOString();
    this.db.prepare(`INSERT OR REPLACE INTO live_issue_states
      (request_id, issue_status, process_state, process_result, gmt_modified, assigned_to_work_no, assigned_to_name, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(live.requestId, live.issueStatus, live.processState === null ? null : JSON.stringify(live.processState),
        live.processResult, live.gmtModified, live.assignedToWorkNo ?? null, live.assignedToName ?? null, syncedAt);
    return this.liveIssue(live.requestId);
  }

  cachedUserIdentity(issueId) {
    const row = this.db.prepare('SELECT user_id, user_name FROM user_identities WHERE request_id = ?').get(issueId);
    if (!row) return null;
    return {
      userId: row.user_id,
      userName: row.user_name,
      isContentUser: isContentUserName(row.user_name),
    };
  }

  cachedUserId(issueId) {
    return this.cachedUserIdentity(issueId)?.userId ?? null;
  }

  rememberUserIdentity(issueId, { userId, userName = null }) {
    this.db.prepare(`INSERT INTO user_identities (request_id, user_id, user_name, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET user_id = excluded.user_id,
        user_name = COALESCE(excluded.user_name, user_identities.user_name), updated_at = excluded.updated_at`)
      .run(issueId, userId, userName, new Date().toISOString());
    return this.cachedUserIdentity(issueId);
  }

  rememberUserId(issueId, userId) {
    return this.rememberUserIdentity(issueId, { userId }).userId;
  }

  close() {
    this.db.close();
  }
}
