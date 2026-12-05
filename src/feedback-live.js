import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const issueIdPattern = /^[a-f0-9]{32}$/;
const userIdPattern = /^[A-Za-z0-9_.:-]{1,200}$/;

export function isContentUserName(value) {
  return typeof value === 'string' && /^(?:\d{6}|AI\d{8})$/.test(value);
}

function userName(value) {
  if (typeof value !== 'string') return null;
  const result = value.trim();
  return result && result.length <= 200 ? result : null;
}

function processResult(value) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.slice(0, 500);
}

function workNo(value) {
  if (typeof value !== 'string') return null;
  const result = value.trim();
  return result && result.length <= 64 ? result : null;
}

export async function describeFeedbackIssue(issueId, { cliPath = 'qoder-log' } = {}) {
  if (!issueIdPattern.test(issueId)) throw new Error('INVALID_PRIMARY_ISSUE');
  const { stdout } = await execFileAsync(cliPath, ['describe', issueId], {
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
    env: process.env,
  });
  const result = JSON.parse(stdout);
  const data = result.data;
  if (result.success !== true || data?.requestId !== issueId || typeof data.issueStatus !== 'string') {
    throw new Error('LIVE_ISSUE_UNAVAILABLE');
  }
  return {
    requestId: issueId,
    issueStatus: data.issueStatus,
    processState: data.processState ?? null,
    processResult: processResult(data.processResult),
    gmtModified: data.gmtModified ?? null,
    assignedToWorkNo: workNo(data.assignedToWorkNo),
    assignedToName: userName(data.assignedToName),
    userId: typeof data.userId === 'string' && userIdPattern.test(data.userId) ? data.userId : null,
    userName: userName(data.userName),
    isContentUser: isContentUserName(userName(data.userName)),
  };
}

export async function sentFeedbackEmails(issueId, { cliPath = 'qoder-log' } = {}) {
  if (!issueIdPattern.test(issueId)) throw new Error('INVALID_PRIMARY_ISSUE');
  const { stdout } = await execFileAsync(cliPath, ['emails', issueId, '--type', 'sent'], {
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    env: process.env,
  });
  const result = JSON.parse(stdout);
  const data = result.data;
  if (result.success !== true || data?.requestId !== issueId || !Array.isArray(data.emails)) {
    throw new Error('EMAIL_RECORDS_UNAVAILABLE');
  }
  return data.emails.map((item) => ({
    id: String(item.id ?? ''),
    requestId: item.requestId,
    status: item.status,
    successfullySent: item.successfullySent === true,
    subject: typeof item.subject === 'string' ? item.subject : null,
    emailDate: item.emailDate ?? null,
    triggerSceneCode: item.triggerSceneCode ?? null,
  }));
}
