import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { renderMarkdown } from '../public/markdown.js';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const projectId = '1'.repeat(32);
const issueId = '2'.repeat(32);
const actionId = '11111111-2222-4333-8444-555555555555';
const categories = [{ value: 'CODE_DEFECT', label: '代码缺陷' }];
const project = {
  id: projectId, revision: 3, name: '示例项目', updatedAt: '2026-11-25T00:00:00Z',
  source: { type: 'manual', instance: 'local', scope: 'demo', features: { customerReply: false, aiAnalysis: false } },
  repository: { url: null, projectRef: null, baseBranch: 'main', allowedPaths: [], tests: [] },
  roles: { diagnosis: null, bugfix: null, cr: null, collector: null, verifier: null, notification: null },
  notifications: { enabled: false, recipients: [] },
};
const generic = {
  requestId: issueId, projectId, projectName: project.name, source: 'manual', externalId: 'TASK-42',
  title: '通用任务', description: '任务详情', product: project.name, version: 'main', revision: 'r1',
  capabilities: { feedback: false, customerReply: false, aiAnalysis: false, userIdentity: false, similarIssues: false, acceptTask: true },
  liveIssue: { requestId: issueId, issueStatus: 'processing' },
};
const pipeline = () => ({ activeStage: 'intake', stages: Object.fromEntries(['intake', 'diagnosis', 'bugfix', 'cr', 'done'].map((stage) => [stage, { status: stage === 'intake' ? 'ready' : 'not_started' }])), crHistory: [] });
const clone = (value) => JSON.parse(JSON.stringify(value));
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// Minimal DOM + mocked HTTP only: never starts a server, Waker, or real business operation.
class Element {
  constructor() {
    this.value = ''; this.textContent = ''; this.hidden = false; this.disabled = false;
    this.open = false; this.checked = false; this.dataset = {}; this.style = {}; this.options = [];
    this.events = new Map(); this.attributes = new Map(); this.classList = { toggle() {} };
  }
  set textContent(value) { this.text = value; this.markup = ''; }
  get textContent() { return this.text ?? ''; }
  set innerHTML(value) {
    this.markup = value;
    this.options = [...value.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((match) => ({ value: match[1], textContent: match[2] }));
    if (this.options.length && !this.options.some((option) => option.value === this.value)) this.value = this.options[0].value;
  }
  get innerHTML() { return this.markup ?? ''; }
  get selectedOptions() { return this.options.filter((option) => option.value === this.value); }
  addEventListener(type, callback) { this.events.set(type, callback); }
  async emit(type, event = {}) { return this.events.get(type)?.({ preventDefault() {}, ...event }); }
  showModal() { this.open = true; }
  close() { this.open = false; this.events.get('close')?.(); }
  focus() {}
  remove() { this.removed = true; }
  removeAttribute(name) { this.attributes.delete(name); }
  getAttribute(name) { return this.attributes.get(name); }
  setAttribute(name, value) { this.attributes.set(name, value); }
}

async function frontend({ bridge = true, items = [generic], route = () => undefined, initial = '' } = {}) {
  const elements = new Map([...html.matchAll(/id="([a-z0-9-]+)"/g)].map((match) => [`#${match[1]}`, new Element()]));
  const get = (selector) => { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); };
  const nodes = ['intake', 'diagnosis', 'bugfix', 'cr', 'done'].map((stage) => Object.assign(new Element(), { dataset: { stage } }));
  const buttons = ['diagnose_issue', 'dispatch_bugfix', 'dispatch_cr', 'dispatch_cr', 'accept_task'].map((action) => Object.assign(new Element(), { dataset: { action } }));
  elements.set('#bugfix-primary-action', buttons[1]); elements.set('#accept-task', buttons[4]);
  elements.set('[data-action="diagnose_issue"]', buttons[0]);
  get('#action-select').innerHTML = '<option value="reply_email">回复并完结</option><option value="close_as_duplicate">标记为重复并关闭</option><option value="close_dws">钉钉沟通后关闭</option>';
  get('#toggle-ai-analysis').setAttribute('aria-expanded', 'true');
  const calls = []; const timers = new Map(); let timerId = 0;
  const context = {
    URL, URLSearchParams, renderMarkdown, location: { search: initial }, window: { innerWidth: 1280, innerHeight: 800 },
    document: { querySelector: get, querySelectorAll: (selector) => selector === '.pipeline-node' ? nodes : selector === '[data-action]' ? buttons : [], addEventListener() {} },
    setTimeout: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id), setInterval() {},
    fetch: async (path, options = {}) => {
      // No token captured in request history, even in the test harness.
      calls.push({ path, ...options, body: path === '/api/login' ? undefined : options.body });
      let value = await route(path, options);
      if (value === undefined) {
        if (path === '/api/health') value = { bridgeEnabled: bridge, feedbackMode: bridge ? 'bridge' : 'demo', categories, snapshot: { observedAt: project.updatedAt, visibleIssues: items.length } };
        else if (path === '/api/issues') value = { items: clone(items) };
        else if (path === '/api/projects') value = { items: [clone(project)] };
        else if (path === '/api/issue-updates') value = { updates: {} };
        else if (path.endsWith('/pipeline')) value = pipeline();
        else if (path.endsWith('/updates/read')) value = { hasUpdate: false, updateEventKeys: [] };
        else if (path.startsWith('/api/issues/')) value = clone(items.find((item) => path === `/api/issues/${item.requestId}`) ?? generic);
        else throw new Error(`Unexpected mock request: ${path}`);
      }
      const status = value.__status ?? 200;
      return { ok: status < 400, status, json: async () => value };
    },
  };
  const exports = 'state, api, capabilitiesFor, safeLink, originalLink, actionAllowed, selectIssue, generateEmail, loadAiAnalysisInline, toggleAiAnalysis, openAiAnalysis, loadUserIdentities, renderActiveTask, renderPipeline, renderActionResult, diagnosisPresentation, openAction, confirmAction, pollAction, syncCurrentIssue, openSettings, saveSettings, editProject, projectConfigInput, switchProject, loginDashboard, initializeDashboard';
  await new Script(`(async () => { ${js.replace(/^import[^\n]+\n/, '')}\n globalThis.dashboard = { ${exports} }; })()`, { filename: 'app.js' }).runInNewContext(context);
  return { ...context.dashboard, get, calls, timers, buttons, elements };
}

function action(status, type = 'dispatch_bugfix') { return { id: actionId, primaryIssueId: issueId, type, status, targetIds: [issueId] }; }

test('reported email is not presented as independently verified', async () => {
  const app = await frontend(); await app.selectIssue(issueId);
  app.renderActionResult({ ...action('partial_email_sent', 'reply_email'), businessResult: { email: { recordId: '42', status: 'reported_sent' }, completion: { status: 'unconfirmed' } } });
  assert.match(app.get('#action-result').innerHTML, /Waker 上报已发送，待独立核验/);
  assert.doesNotMatch(app.get('#action-result').innerHTML, /邮件：已发送并核验/);
});

test('structured repair and reproduction fields override presentation prefixes', async () => {
  const app = await frontend();
  const result = app.diagnosisPresentation({ status: 'confirmed', rootCause: 'Cause', fixStatus: 'not_fixed', reproductionStatus: 'not_performed' });
  assert.equal(result.fix, '未修复'); assert.equal(result.reproduction, '未进行');
});

test('bridge extension retains five nodes, hidden Feedback DOM and existing scroll containers', () => {
  assert.equal((html.match(/class="pipeline-node-index"/g) ?? []).length, 5);
  const ids = [...html.matchAll(/id="([a-z0-9-]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ['email-subject', 'email-body', 'similar-current', 'ai-analysis-panel', 'login-dialog', 'project-filter', 'project-settings', 'legacy-settings']) assert.ok(ids.includes(id));
  assert.match(html, /data-action="accept_task" hidden/);
  assert.match(html, /class="issue-list"/);
  assert.match(html, /class="detail-scroll"/);
});

test('generic tasks load without Feedback AI, identity, similarity, or generated mail', async () => {
  const app = await frontend();
  await app.selectIssue(issueId);
  await app.loadUserIdentities(); await app.loadAiAnalysisInline(); await app.openAiAnalysis(); app.toggleAiAnalysis(); app.generateEmail();
  assert.equal(app.get('.email-card').hidden, true);
  assert.equal(app.get('#ai-analysis-panel').hidden, true);
  assert.equal(app.get('#toggle-ai-analysis').hidden, true);
  assert.equal(app.get('#similar-section').hidden, true);
  assert.equal(app.get('#email-body').value, '');
  assert.equal(app.get('#email-subject').value, '');
  assert.doesNotMatch(app.calls.map((call) => call.path).join('\n'), /ai-analysis|user-id|email-draft|similar/);
  assert.doesNotMatch(app.get('#detail-meta').innerHTML, /feedback\.qoder|href=/);
  for (const value of [project.name, 'manual', 'TASK-42']) assert.ok(app.get('#detail-meta').innerHTML.includes(value));
});

test('generic diagnosis material hints do not depend on Feedback or global state', async () => {
  const task = { ...generic, diagnosis: { status: 'insufficient', rootCause: 'Needs context', evidence: [], missingMaterials: ['Version'] } };
  const app = await frontend({ items: [task] }); await app.selectIssue(issueId);
  assert.match(app.get('#diagnosis-content').innerHTML, /请在原任务或已有 Session 补充这项材料/);
  assert.doesNotMatch(app.get('#diagnosis-content').innerHTML, /请通过原 Feedback/);
});

test('safe links reject executable, relative, insecure and credential-bearing URLs', async () => {
  const app = await frontend();
  for (const url of ['javascript:alert(1)', 'data:text/html,<script>', '/guess', 'http://example.com', 'https://user:secret@example.com']) assert.equal(app.safeLink(url), null);
  assert.equal(app.safeLink('https://example.com/tasks/42'), 'https://example.com/tasks/42');
  assert.equal(app.originalLink(generic), null);
  assert.equal(app.originalLink({ ...generic, originalUrl: 'javascript:alert(1)' }), null);
  app.state.current = { ...generic, originalUrl: 'https://example.com/tasks/42' };
  assert.equal(app.originalLink(app.state.current), 'https://example.com/tasks/42');
});

test('generic task original links use only explicit safe source URLs', async () => {
  const task = { ...generic, originalUrl: 'https://example.com/tasks/42', title: '<img src=x>' };
  const app = await frontend({ items: [task] });
  await app.selectIssue(issueId);
  assert.match(app.get('#detail-meta').innerHTML, /href="https:\/\/example.com\/tasks\/42"/);
  assert.match(app.get('#detail-meta').innerHTML, /rel="noopener noreferrer"/);
  assert.doesNotMatch(app.get('#issue-list').innerHTML, /<img/);
});

test('legacy mode keeps full Feedback defaults, original Session routing and three-field settings', async () => {
  const task = { requestId: issueId, description: '旧反馈', product: 'Qoder', version: '1', userName: '测试用户', diagnosis: { status: 'confirmed', rootCause: '原因', sessionId: actionId } };
  let saved;
  const app = await frontend({ bridge: false, items: [task], route: (path, options) => {
    if (path.endsWith('/ai-analysis')) return { status: 'available', content: '**旧报告**' };
    if (path === '/api/settings') {
      if (options.method === 'POST') saved = JSON.parse(options.body);
      return { bugfixBaseBranch: 'main', crWakerId: 'abcdef123456', notifyWorkNo: '400394' };
    }
  } });
  await app.selectIssue(issueId); await tick();
  assert.equal(app.get('#login-dialog').open, false);
  assert.equal(app.get('.email-card').hidden, false);
  assert.ok(app.get('#email-body').value);
  assert.equal(app.get('#open-diagnosis-session').href, `/api/issues/${issueId}/diagnosis-session/open`);
  assert.match(app.get('#detail-meta').innerHTML, /feedback\.qoder\.alibaba-inc\.com\/issue\//);
  await app.openSettings(); await app.saveSettings();
  assert.deepEqual(saved, { bugfixBaseBranch: 'main', crWakerId: 'abcdef123456', notifyWorkNo: '400394' });
  assert.equal(app.get('#project-settings').hidden, true);
  assert.ok(!app.calls.some((call) => call.path === '/api/projects'));
});

test('Feedback bridge enables only selected capabilities and accepts bridge AI report shape', async () => {
  const task = { ...generic, source: 'feedback', capabilities: { ...generic.capabilities, feedback: true, aiAnalysis: true } };
  const app = await frontend({ items: [task], route: (path) => path.endsWith('/ai-analysis') ? { available: true, reports: [{ content: '**Waker 预分析**' }] } : undefined });
  await app.selectIssue(issueId); await tick();
  assert.equal(app.get('.email-card').hidden, true);
  assert.equal(app.get('#ai-analysis-panel').hidden, false);
  assert.match(app.get('#ai-report-inline').innerHTML, /<strong>Waker 预分析<\/strong>/);
  assert.ok(!app.calls.some((call) => call.path.endsWith('/user-id')));
  assert.equal(app.actionAllowed('close_dws'), false);
  assert.equal(app.actionAllowed('accept_task'), true);
});

test('optional customer reply does not enable Feedback AI or replace bridge internal acceptance', async () => {
  const task = { ...generic, source: 'feedback', capabilities: { ...generic.capabilities, feedback: true, customerReply: true } };
  const app = await frontend({ items: [task] });
  await app.selectIssue(issueId);
  assert.equal(app.get('.email-card').hidden, false);
  assert.ok(app.get('#email-body').value);
  assert.equal(app.get('#accept-task').hidden, false);
  assert.equal(app.get('#action-select').options.find((option) => option.value === 'close_as_duplicate').disabled, true);
  assert.ok(!app.calls.some((call) => call.path.endsWith('/ai-analysis')));
});

test('Feedback email confirmation retains independent email and source completion verification', async () => {
  const task = { ...generic, source: 'feedback', capabilities: { ...generic.capabilities, feedback: true, customerReply: true } };
  const app = await frontend({ items: [task], route: (path) => path === '/api/actions/preview' ? action('previewed', 'reply_email') : undefined });
  await app.selectIssue(issueId); await app.openAction('reply_email');
  const content = app.get('#confirm-content').textContent;
  assert.match(content, /邮件发送成功并独立核验，且主 Issue 已完结并回查/);
  assert.match(content, /不等同于内部人工验收/);
  assert.doesNotMatch(content, /不会自动关闭源任务/);
  assert.equal(app.get('#confirm-dialog').open, true);
  assert.equal(app.calls.some((call) => call.path.endsWith('/confirm')), false);
});

test('AUTH_REQUIRED startup opens login instead of rejecting module initialization', async () => {
  const app = await frontend({ route: (path) => path === '/api/health' ? { __status: 401, error: 'AUTH_REQUIRED' } : undefined });
  assert.equal(app.get('#login-dialog').open, true);
  assert.equal(app.state.authRequired, true);
  assert.ok(!app.calls.some((call) => call.path === '/api/issues'));
});

test('control login clears token and continues health/list using same-origin JSON requests', async () => {
  let loggedIn = false; let verifiedLogin = false;
  const app = await frontend({ route: (path, options) => {
    if (path === '/api/login') {
      verifiedLogin = JSON.parse(options.body).token === 'mock-control-token';
      loggedIn = true; return { ok: true };
    }
    if (!loggedIn) return { __status: 401, error: 'AUTH_REQUIRED' };
  } });
  app.get('#dashboard-token').value = 'mock-control-token';
  await app.loginDashboard({ preventDefault() {} });
  assert.equal(verifiedLogin, true);
  assert.equal(app.get('#dashboard-token').value, '');
  assert.equal(app.get('#login-dialog').open, false);
  assert.equal(app.state.authRequired, false);
  assert.ok(app.calls.some((call) => call.path === '/api/issues'));
  for (const call of app.calls) {
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.credentials, 'same-origin');
  }
  assert.doesNotMatch(js, /localStorage|sessionStorage|console\.|document\.cookie/);
});

test('failed login clears input and keeps authentication modal open', async () => {
  const app = await frontend({ route: () => ({ __status: 401, error: 'AUTH_REQUIRED' }) });
  app.get('#dashboard-token').value = 'mock-invalid-token';
  await app.loginDashboard({ preventDefault() {} });
  assert.equal(app.get('#dashboard-token').value, '');
  assert.equal(app.get('#login-dialog').open, true);
  assert.equal(app.get('#login-error').hidden, false);
  assert.equal(app.get('#login-submit').disabled, false);
});

for (const status of ['queued', 'waiting_input', 'unknown']) {
  test(`${status} without Session stays visible and never previews or confirms again`, async () => {
    const existing = action(status, 'diagnose_issue');
    const app = await frontend({ route: (path) => path === `/api/actions/${actionId}` ? existing : undefined });
    await app.selectIssue(issueId);
    app.state.current.activeAction = existing;
    app.renderActiveTask(existing);
    assert.equal(app.get('#active-task-indicator').hidden, false);
    assert.match(app.get('#active-task-session').textContent, /尚无 Session/);
    assert.equal(app.buttons[0].disabled, true);
    await app.openAction('diagnose_issue'); await tick();
    assert.equal(app.get('#confirm-dialog').open, false);
    assert.ok(!app.calls.some((call) => /preview|confirm/.test(call.path)));
    assert.ok([...app.timers.values()].some((timer) => timer.delay === 5000));
  });
}

test('completed action polling refreshes exactly once for the same terminal receipt', async () => {
  const completed = action('completed');
  const app = await frontend({ route: (path) => path === `/api/actions/${actionId}` ? completed : undefined });
  await app.selectIssue(issueId);
  const before = app.calls.filter((call) => call.path === '/api/issues').length;
  await app.pollAction(actionId); await app.pollAction(actionId); await app.pollAction(actionId);
  assert.equal(app.calls.filter((call) => call.path === '/api/issues').length, before + 1);
  assert.equal(app.state.pollTimers.size, 0);
});

test('waiting_input uses 5s polling and the pipeline displays input wait rather than completed', async () => {
  const waiting = action('waiting_input');
  const stages = pipeline(); stages.stages.bugfix = { status: 'blocked', action: waiting };
  const app = await frontend({ route: (path) => path === `/api/actions/${actionId}` ? waiting : path.endsWith('/pipeline') ? stages : undefined });
  await app.selectIssue(issueId); await app.pollAction(actionId);
  assert.equal(app.get('#stage-bugfix-status').textContent, '等待输入');
  assert.equal(app.get('#bugfix-stage-status').textContent, '等待输入');
  assert.equal([...app.timers.values()].filter((timer) => timer.delay === 5000).length, 1);
});

test('bridge sync explicitly describes re-reading worker snapshot, not querying latest source', async () => {
  const app = await frontend({ route: (path) => path.endsWith('/sync') ? { liveIssue: generic.liveIssue, syncedBy: 'worker' } : undefined });
  await app.selectIssue(issueId); await app.syncCurrentIssue();
  assert.match(app.get('#toast').textContent, /未重新查询来源，不代表最新状态/);
  assert.match(app.get('#snapshot-banner').textContent, /刷新仅重读快照/);
  assert.equal(app.get('#sync-issue').textContent, '↻ 重读快照');
});

test('accept_task uses unchanged preview/confirm API and is explicitly human internal acceptance', async () => {
  const stages = pipeline(); stages.stages.cr.status = 'non_blocking';
  let previewBody; let confirmBody;
  const app = await frontend({ route: (path, options) => {
    if (path.endsWith('/pipeline')) return stages;
    if (path === '/api/actions/preview') { previewBody = JSON.parse(options.body); return action('previewed', 'accept_task'); }
    if (path.endsWith('/confirm')) { confirmBody = JSON.parse(options.body); return { ...action('completed', 'accept_task'), businessResult: { acceptance: { status: 'accepted' } } }; }
    if (path === `/api/actions/${actionId}`) return { ...action('completed', 'accept_task'), businessResult: { acceptance: { status: 'accepted' } } };
  } });
  await app.selectIssue(issueId);
  assert.equal(app.get('#accept-task').disabled, false);
  await app.openAction('accept_task');
  assert.equal(app.get('#confirm-dialog').open, true);
  assert.match(app.get('#confirm-content').textContent, /不表示源任务已关闭/);
  assert.match(app.get('#confirm-content').textContent, /non_blocking/);
  assert.equal(previewBody.type, 'accept_task');
  assert.deepEqual(previewBody.targetIds, [issueId]);
  assert.equal(previewBody.payload.emailBody, undefined);
  await app.confirmAction(); await tick();
  assert.deepEqual(confirmBody, { confirmedByUser: true });
  assert.match(app.get('#action-result').innerHTML, /不关闭源任务/);
  assert.match(app.get('#bridge-verification-hint').textContent || html, /仅由 Waker 上报/);
});

test('acceptance remains unavailable for stale or blocking CR and after current round acceptance', async () => {
  const app = await frontend(); await app.selectIssue(issueId);
  for (const status of ['not_started', 'stale', 'blocking', 'attention']) {
    app.state.pipeline.stages.cr.status = status; app.renderPipeline();
    assert.equal(app.get('#accept-task').disabled, true);
  }
  app.state.pipeline.stages.cr.status = 'non_blocking'; app.state.pipeline.stages.done.status = 'done';
  app.renderPipeline(); app.renderActiveTask(null);
  assert.equal(app.get('#accept-task').disabled, true);
});

test('project editor disables immutable source identity and posts complete config with expectedRevision', async () => {
  let saved;
  const app = await frontend({ route: (path, options) => {
    if (path === `/api/projects/${projectId}` && options.method === 'POST') {
      saved = JSON.parse(options.body); return { ...clone(project), ...saved, id: projectId, revision: 4 };
    }
  } });
  await app.openSettings();
  for (const selector of ['#project-source-type', '#project-source-instance', '#project-source-scope']) assert.equal(app.get(selector).disabled, true);
  app.get('#project-repo-url').value = 'https://example.com/repo'; app.get('#project-ref').value = 'team/repo';
  app.get('#project-allowed-paths').value = '["src/", "test/"]';
  app.get('#project-tests').value = '[{"environment":"windows","command":"npm test"}]';
  app.get('#project-role-bugfix').value = 'abcdef123456';
  await app.saveSettings();
  assert.equal(saved.expectedRevision, 3);
  assert.deepEqual(saved.source, project.source);
  assert.deepEqual(saved.repository.allowedPaths, ['src/', 'test/']);
  assert.equal(saved.repository.tests[0].environment, 'windows');
  assert.equal(saved.roles.bugfix, 'abcdef123456');
  assert.deepEqual(saved.notifications, { enabled: false, recipients: [] });
  assert.ok(!app.calls.some((call) => call.path === '/api/settings' || /actions|bridge\/tasks/.test(call.path)));
});

test('new projects default to disabled Feedback/mail/notification features and can switch sidebar scope', async () => {
  let saved;
  const app = await frontend({ route: (path, options) => {
    if (path === '/api/projects' && options.method === 'POST') { saved = JSON.parse(options.body); return { ...clone(project), ...saved, id: projectId, revision: 1 }; }
  } });
  await app.openSettings(); app.editProject(null);
  assert.equal(app.get('#project-source-type').disabled, false);
  assert.equal(app.get('#project-customer-reply').checked, false);
  assert.equal(app.get('#project-ai-analysis').checked, false);
  assert.equal(app.get('#project-notifications-enabled').checked, false);
  app.get('#project-name').value = '新项目'; app.get('#project-source-instance').value = 'local'; app.get('#project-source-scope').value = 'new';
  await app.saveSettings();
  assert.equal(saved.expectedRevision, undefined);
  assert.equal(saved.source.type, 'manual');
  assert.equal(app.state.projectFilter, projectId);
  await app.selectIssue(issueId); app.switchProject('3'.repeat(32));
  assert.equal(app.state.current, null);
  assert.equal(app.get('#issue-detail').hidden, true);
  assert.match(app.get('#issue-list').innerHTML, /没有匹配/);
});

test('project JSON validation and revision conflicts do not silently overwrite config', async () => {
  const app = await frontend({ route: (path) => path === `/api/projects/${projectId}` ? { __status: 409, error: 'PROJECT_REVISION_CONFLICT' } : undefined });
  await app.openSettings(); app.get('#project-tests').value = '{broken';
  assert.throws(() => app.projectConfigInput(), /有效 JSON 数组/);
  app.get('#project-tests').value = '[]'; await app.saveSettings();
  assert.equal(app.get('#settings-dialog').open, true);
  assert.match(app.get('#project-settings-error').textContent, /未覆盖其他人的配置/);
  assert.equal(app.state.editingProject.revision, 3);
});

test('stale AI results cannot populate a subsequently selected generic task', async () => {
  const feedbackId = '4'.repeat(32);
  const feedback = { ...generic, requestId: feedbackId, source: 'feedback', capabilities: { ...generic.capabilities, feedback: true, aiAnalysis: true } };
  let resolveReport;
  const report = new Promise((resolve) => { resolveReport = resolve; });
  const app = await frontend({ items: [feedback, generic], route: (path) => path.endsWith('/ai-analysis') ? report : undefined });
  await app.selectIssue(feedbackId); await app.selectIssue(issueId);
  resolveReport({ available: true, reports: [{ content: '旧任务报告' }] }); await tick();
  assert.equal(app.get('#ai-report-inline').innerHTML, '');
  assert.equal(app.get('#ai-analysis-panel').hidden, true);
});

test('concurrent preview clicks produce only one preview and canceled previews can be reopened', async () => {
  let resolvePreview;
  const pending = new Promise((resolve) => { resolvePreview = resolve; });
  const app = await frontend({ route: (path) => path === '/api/actions/preview' ? pending : undefined });
  await app.selectIssue(issueId);
  const first = app.openAction('diagnose_issue');
  await app.openAction('diagnose_issue');
  assert.equal(app.calls.filter((call) => call.path === '/api/actions/preview').length, 1);
  resolvePreview(action('previewed', 'diagnose_issue')); await first;
  assert.equal(app.get('#confirm-dialog').open, true);
  app.get('#confirm-dialog').close();
  assert.equal(app.state.pendingAction, null);
  await app.openAction('diagnose_issue');
  assert.equal(app.calls.filter((call) => call.path === '/api/actions/preview').length, 2);
});

test('changing task while preview is pending never opens a stale confirmation', async () => {
  let resolvePreview;
  const pending = new Promise((resolve) => { resolvePreview = resolve; });
  const otherId = '5'.repeat(32);
  const app = await frontend({ items: [generic, { ...generic, requestId: otherId }], route: (path) => path === '/api/actions/preview' ? pending : undefined });
  await app.selectIssue(issueId);
  const first = app.openAction('diagnose_issue');
  await app.selectIssue(otherId);
  resolvePreview(action('previewed', 'diagnose_issue')); await first;
  assert.equal(app.get('#confirm-dialog').open, false);
  assert.equal(app.state.pendingAction, null);
});

test('worker-provided MR links cannot introduce executable URLs', async () => {
  const stages = pipeline();
  stages.crHistory = [{ id: actionId, status: 'completed', verdict: 'non_blocking', mrUrl: 'javascript:alert(1)' }];
  const task = { ...generic, bugfixAction: { ...action('completed'), businessResult: { outcome: 'fix_ready', mrUrl: 'javascript:alert(1)', branch: 'fix/demo', commits: ['abc'] } } };
  const app = await frontend({ items: [task], route: (path) => path.endsWith('/pipeline') ? stages : undefined });
  await app.selectIssue(issueId);
  assert.doesNotMatch(app.get('#bugfix-content').innerHTML, /href="javascript:/);
  assert.doesNotMatch(app.get('#cr-content').innerHTML, /href="javascript:/);
});

test('material changes label diagnosis as historical and disable stale repair entry', async () => {
  const task = { ...generic, diagnosis: { status: 'confirmed', category: 'CODE_DEFECT', rootCause: 'Original cause', fixStatus: 'not_fixed', evidence: [], missingMaterials: [] } };
  const stages = pipeline(); stages.stages.diagnosis.status = 'stale';
  const app = await frontend({ items: [task], route: (path) => path.endsWith('/pipeline') ? stages : undefined });
  await app.selectIssue(issueId);
  assert.equal(app.get('#diagnosis-status').textContent, '历史诊断已失效');
  assert.match(app.get('#diagnosis-content').innerHTML, /以下为历史诊断，不能作为当前修复或验收依据/);
  assert.doesNotMatch(app.get('#diagnosis-content').innerHTML, /根因已定位/);
  assert.equal(app.get('#goto-bugfix').disabled, true);
  assert.equal(app.get('#bugfix-primary-action').disabled, true);
  app.state.pipeline.stages.diagnosis.status = 'confirmed'; app.renderPipeline();
  assert.equal(app.get('#diagnosis-status').textContent, '已确认');
  assert.match(app.get('#diagnosis-content').innerHTML, /根因已定位/);
  assert.doesNotMatch(app.get('#diagnosis-content').innerHTML, /以下为历史诊断/);
  assert.equal(app.get('#goto-bugfix').disabled, false);
});

test('unconfirmed preview cannot clear the stale flag of the diagnosis actually displayed', async () => {
  const task = { ...generic, diagnosis: { status: 'confirmed', stale: true, rootCause: 'Old result', fixStatus: 'not_fixed', evidence: [], missingMaterials: [] } };
  const app = await frontend({ items: [task] }); await app.selectIssue(issueId);
  assert.equal(app.state.pipeline.stages.diagnosis.status, 'not_started');
  assert.equal(app.get('#diagnosis-status').textContent, '历史诊断已失效');
  assert.match(app.get('#diagnosis-content').innerHTML, /以下为历史诊断/);
  assert.doesNotMatch(app.get('#diagnosis-content').innerHTML, /根因已定位/);
  assert.equal(app.get('#goto-bugfix').disabled, true); assert.equal(app.get('#bugfix-primary-action').disabled, true);
});

test('confirmation text never unconditionally grants push permission', () => {
  assert.match(js, /是否允许自动 push/);
  assert.match(js, /项目配置不是自动授权/);
  assert.doesNotMatch(html, /仅允许 push 新修复分支/);
  assert.doesNotMatch(js, /执行方式：[^'\n]*，允许自动 push/);
});
