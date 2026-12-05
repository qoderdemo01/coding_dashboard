import { ProjectError, requiredText, taskValue } from './project-tasks.js';

const check = (condition, code) => { if (!condition) throw new ProjectError(code, 409); };
function timestamp(value) {
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value)), 'GITHUB_TIMESTAMP_REQUIRED');
  const time = Date.parse(value);
  check(new Date(time).toISOString().slice(0, 19) === value.slice(0, 19), 'GITHUB_TIMESTAMP_REQUIRED');
  return time;
}
export function githubEventTarget(project, notification) {
  check(project?.source.type === 'github', 'GITHUB_PROJECT_REQUIRED');
  const host = project.source.instance;
  check(typeof host === 'string' && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) && !host.includes('..'), 'GITHUB_HOST_REQUIRED');
  const repo = project.source.scope;
  check(typeof repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && repo.split('/').every((part) => !['.', '..'].includes(part)), 'GITHUB_REPOSITORY_REQUIRED');
  check(['issues', 'pull_request'].includes(notification?.event) && ['opened', 'edited'].includes(notification?.payload?.action), 'GITHUB_EVENT_UNSUPPORTED');
  check(notification.payload.repository?.full_name === repo, 'GITHUB_REPOSITORY_MISMATCH');
  const deliveryId = requiredText(notification.deliveryId, 200);
  check(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(deliveryId), 'INVALID_SOURCE_EVENT_ID');
  const review = notification.event === 'pull_request';
  const object = review ? notification.payload.pull_request : notification.payload.issue;
  const number = object?.number;
  check(Number.isSafeInteger(number) && number > 0 && (!review || notification.payload.number === number), 'GITHUB_NUMBER_REQUIRED');
  check(review || !object.pull_request, 'GITHUB_OBJECT_KIND_MISMATCH');
  return { host, repo, number, review, eventId: deliveryId, objectId: object.id,
    hintUpdatedAt: timestamp(object.updated_at), externalId: `${review ? 'pull_request' : 'issue'}:${number}`,
    endpoint: `repos/${repo}/${review ? 'pulls' : 'issues'}/${number}` };
}

export function normalizeGitHubEvent(project, notification, snapshot) {
  const target = githubEventTarget(project, notification);
  check(snapshot && snapshot.number === target.number && Number.isSafeInteger(snapshot.id) && snapshot.id > 0
    && snapshot.id === target.objectId, 'GITHUB_READBACK_IDENTITY_MISMATCH');
  check(target.review || !snapshot.pull_request, 'GITHUB_OBJECT_KIND_MISMATCH');
  check(['open', 'closed'].includes(snapshot.state), 'GITHUB_STATE_REQUIRED');
  const url = new URL(snapshot.html_url);
  check(url.protocol === 'https:' && url.hostname === target.host && !url.port && !url.username && !url.password && !url.search && !url.hash
    && url.pathname === `/${target.repo}/${target.review ? 'pull' : 'issues'}/${target.number}`, 'GITHUB_READBACK_URL_MISMATCH');
  const updated = timestamp(snapshot.updated_at); const created = timestamp(snapshot.created_at);
  check(updated >= created && updated >= target.hintUpdatedAt, 'GITHUB_READBACK_STALE');
  check(snapshot.body == null || typeof snapshot.body === 'string', 'GITHUB_BODY_INVALID');
  const task = { externalId: target.externalId, title: snapshot.title, description: snapshot.body?.trim() ? snapshot.body : snapshot.title,
    status: snapshot.state, originalUrl: url.toString(), createdAt: snapshot.created_at,
    ...(target.review ? { review: { id: String(target.number), url: url.toString(), headSha: snapshot.head?.sha } } : {}) };
  const value = taskValue(project, task);
  return { schemaVersion: 1, eventId: target.eventId, type: target.review ? 'review.updated' : notification.payload.action === 'opened' ? 'task.created' : 'task.updated',
    source: { type: project.source.type, instance: target.host, scope: target.repo },
    sourceVersion: { clock: 'github.updated_at_ms', position: String(updated) }, task: { externalId: target.externalId, ...value } };
}

export async function prepareGithubDelivery({ client, project, notification, readSnapshot }) {
  const target = githubEventTarget(project, notification);
  const name = client.sourceName(project.id, target.eventId);
  try {
    const local = client.sourceRecord(name);
    const type = target.review ? 'review.updated' : notification.payload.action === 'opened' ? 'task.created' : 'task.updated';
    check(local.data.event.task.externalId === target.externalId && local.data.event.type === type
      && ['type', 'instance', 'scope'].every((key) => local.data.event.source[key] === project.source[key]), 'SOURCE_EVENT_CONTENT_CONFLICT');
    return { file: name, prepared: true, recovered: true, sent: false };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const snapshot = await readSnapshot(target);
  return client.prepareSourceEvent(project.id, normalizeGitHubEvent(project, notification, snapshot));
}
