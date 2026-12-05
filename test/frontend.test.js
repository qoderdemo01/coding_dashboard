import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { renderMarkdown } from '../public/markdown.js';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

test('page contains all required diagnosis and action regions', () => {
  for (const id of ['issue-list', 'snapshot-banner', 'action-select', 'diagnosis-content', 'similar-current', 'similar-other', 'category', 'category-source', 'email-subject', 'email-body', 'confirm-dialog', 'toggle-ai-analysis', 'ai-analysis-panel', 'ai-report-inline', 'ai-dialog']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  for (const action of ['diagnose_issue', 'dispatch_bugfix', 'dispatch_cr']) {
    assert.match(html, new RegExp(`data-action="${action}"`));
  }
  for (const action of ['reply_email', 'close_as_duplicate', 'close_dws']) {
    assert.match(html, new RegExp(`<option value="${action}">`));
  }
});

test('static ID selectors used by the frontend all exist in the page', () => {
  const ids = new Set([...js.matchAll(/\$\('#([a-z0-9-]+)'\)/g)].map((match) => match[1]));
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`) || js.includes(`id="${id}"`), `缺少静态或动态页面元素：#${id}`);
  }
});

test('reply and closure actions share the email module toolbar with draft regeneration', () => {
  const toolbar = html.match(/<div class="email-toolbar">[\s\S]*?<\/div>\s*<\/div>/)?.[0] ?? '';
  assert.match(toolbar, /id="generate-email"/);
  assert.match(toolbar, /<select id="action-select" aria-label="选择后续处理动作">\s*<option value="reply_email">回复并完结<\/option>/);
  assert.doesNotMatch(toolbar, /<option value="">请选择处理动作<\/option>/);
  assert.match(js, /\$\('#action-select'\)\.value = 'reply_email'/);
  assert.doesNotMatch(toolbar, /<option value="dispatch_bugfix">/);
  assert.match(css, /\.action-entry select, \.action-entry select option \{[^}]*font-size: 14px;/);
  assert.match(css, /\.action-entry select, \.email-toolbar \.secondary-button \{[^}]*font-weight: 600;/);
  assert.match(toolbar, /<button id="open-selected-action" class="primary-button" disabled>执行<\/button>/);
  assert.doesNotMatch(toolbar, /data-action=/);
  assert.doesNotMatch(html, /id="action-dock"|id="email-processing"/);
  assert.ok(html.indexOf('id="action-select"') < html.indexOf('id="category"'));
  assert.match(css, /\.email-toolbar \{[^}]*justify-content: flex-end;/);
  assert.match(js, /\$\('#open-selected-action'\)\.addEventListener\('click'/);
  assert.match(js, /if \(type\) openAction\(type\)/);
  assert.match(js, /button\.disabled = !state\.current \|\| transferred \|\| !selected \|\| \(active && selected === activeAction\.type\)/);
});

test('frontend uses local assets, one-step confirmation and no arbitrary Waker target', () => {
  assert.doesNotMatch(html, /https?:\/\//);
  assert.match(js, /confirmedByUser: true/);
  assert.doesNotMatch(html, /confirm-checkbox|confirmation-check/);
  assert.doesNotMatch(js, /confirm-checkbox|confirmation-check/);
  assert.doesNotMatch(css, /\.confirmation-check/);
  assert.match(html, /id="confirm-action" type="button" class="primary-button">确认交给 Waker 执行/);
  assert.match(js, /\$\('#confirm-action'\)\.disabled = false;\s*\$\('#confirm-dialog'\)\.showModal\(\)/);
  assert.match(js, /renderSnapshot\(state\.health\.snapshot\)/);
  assert.match(js, /90 \* 60 \* 1000/);
  assert.match(js, /来自 Waker 诊断，可人工修改/);
  assert.match(js, /分类已人工修改，尚未发送/);
  assert.doesNotMatch(js, /wakerId/);
  assert.match(js, /relationConfirmed: true/);
  assert.match(js, /dwsConfirmed: true/);
});

test('similar issues link to dashboard details and the original Feedback safely', () => {
  assert.match(js, /data-similar-id=/);
  assert.match(js, /selectIssue\(button\.dataset\.similarId\)/);
  assert.match(js, /feedback\.qoder\.alibaba-inc\.com\/feedback\/my-work\?issueId=/);
  assert.match(js, /target="_blank" rel="noopener noreferrer"/);
  assert.match(css, /\.similar-link:hover/);
  assert.match(css, /\.similar-item input\[type="checkbox"\] \{ width: auto; flex: 0 0 auto;/);
});

test('Feedback visual language uses restrained colors and consistent controls', () => {
  assert.match(css, /--green: #16a34a/);
  assert.doesNotMatch(html, /id="runtime-badge"|真实 Waker 执行/);
  assert.match(html, /<button id="open-settings" class="icon-button settings-button" title="设置" aria-label="设置">/);
  assert.match(html, /<svg viewBox="0 0 24 24"[^>]*aria-hidden="true">/);
  assert.match(css, /\.settings-button svg \{ width: 18px; height: 18px; \}/);
  assert.match(css, /--muted: #7d868f/);
  assert.match(css, /\.section-hint \{ color: #98a0a8;/);
  assert.match(css, /\.primary-button, \.secondary-button, \.icon-button \{[^}]*min-height: 34px;[^}]*font-size: 12px;/);
  assert.match(css, /input, select \{ min-height: 36px; \}/);
  assert.match(css, /\.pipeline-node\.active \{ border-color: #70b88b; background: #edf7f1;/);
  assert.doesNotMatch(css, /#e9d5ff|#7e22ce|#2f6fed/);
  assert.match(css, /\[hidden\] \{ display: none !important; \}/);
  assert.match(css, /@media \(max-width: 1200px\)/);
});

test('sidebar uses a wider column and a subtle narrow Issue list scrollbar', () => {
  assert.match(css, /\.workspace \{ display: grid; grid-template-columns: 360px minmax\(0, 1fr\);/);
  assert.match(css, /\.workspace \{ grid-template-columns: 300px minmax\(0, 1fr\);/);
  assert.match(css, /\.issue-list \{[^}]*scrollbar-width: thin; scrollbar-color: #11182714 transparent;/);
  assert.match(css, /\.issue-list::-webkit-scrollbar \{ width: 4px;/);
  assert.match(css, /\.issue-list::-webkit-scrollbar-track \{ background: transparent;/);
});

test('sidebar keeps title and search fixed while only the Issue list scrolls', () => {
  assert.match(css, /\.sidebar \{ display: flex; flex-direction: column; min-height: 0;[^}]*overflow: hidden;/);
  assert.match(css, /\.sidebar-heading \{ display: flex; flex: 0 0 auto;/);
  assert.match(css, /\.sidebar \.search \{ flex: 0 0 auto;/);
  assert.match(css, /\.issue-list \{ flex: 1; min-height: 0; overflow-y: auto;/);
});

test('snapshot stays in the topbar and the detail area scrolls without a separate action bar', () => {
  const topbar = html.match(/<header class="topbar">[\s\S]*?<\/header>/)?.[0] ?? '';
  assert.match(topbar, /class="topbar-title"/);
  assert.match(topbar, /id="snapshot-banner"/);
  assert.doesNotMatch(html, /id="action-dock"/);
  assert.ok(html.indexOf('class="detail-scroll"') < html.indexOf('id="issue-detail"'));
  assert.match(css, /\.snapshot-banner \{ flex: 1; min-width: 0;/);
  assert.match(css, /\.snapshot-banner \{[^}]*border: 0; background: transparent;/);
  assert.doesNotMatch(css, /\.snapshot-banner\.fresh \{[^}]*background:/);
  assert.match(css, /white-space: nowrap; overflow: hidden; text-overflow: ellipsis;/);
  assert.match(css, /\.content \{ display: flex; flex-direction: column; min-height: 0; overflow: hidden;/);
  assert.match(css, /\.detail-scroll \{ flex: 1; min-height: 0; overflow-y: auto;/);
  assert.doesNotMatch(css, /padding-top:\s*(144|180)px/);
  assert.match(js, /\$\('\.detail-scroll'\)\.scrollTop = 0/);
  assert.match(js, /banner\.title = message/);
});

test('statuses follow titles, actions stay right and unused similarity guidance is removed', () => {
  const diagnosisTitle = html.indexOf('<h3>最近一次诊断结果</h3>');
  const diagnosisStatus = html.indexOf('id="diagnosis-status"');
  const diagnosisControls = html.indexOf('class="diagnosis-controls"', diagnosisTitle);
  assert.ok(diagnosisTitle >= 0 && diagnosisTitle < diagnosisStatus && diagnosisStatus < diagnosisControls);
  assert.ok(html.indexOf('id="toggle-ai-analysis"') > 0 && html.indexOf('id="toggle-ai-analysis"') < diagnosisTitle);
  assert.match(css, /\.category-label-row \{[^}]*justify-content: flex-start;/);
  assert.doesNotMatch(html, /身份未核实的相似问题|仅可信身份一致时归组|仅展示必要字段，不直接用于批量关闭/);
  assert.doesNotMatch(js, /similar-unknown/);
  assert.match(js, /暂无相似问题/);
  assert.match(html, /<span class="section-index">04<\/span><h3>分类与客户邮件<\/h3>/);
});

test('regenerating an email produces a complete contextual draft and visible unsent feedback', () => {
  const match = js.match(/function generateEmail\([\s\S]*?\n}\n\nfunction applyGeneratedEmailDraft/);
  assert.ok(match);
  const source = match[0].replace(/\n\nfunction applyGeneratedEmailDraft$/, '');
  const elements = Object.fromEntries(['#email-subject', '#email-body', '#editor-state', '#generate-email']
    .map((selector) => [selector, { value: '', textContent: '' }]));
  const notices = [];
  const context = {
    state: { current: { description: '远程访问启动不了', diagnosis: null } },
    $: (selector) => elements[selector],
    toast: (message) => notices.push(message),
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const presentationHelpers = js.slice(js.indexOf('function diagnosisPresentation'), js.indexOf('function diagnosisEvidenceGroups'))
    + js.slice(js.indexOf('function missingMaterialParts'), js.indexOf('function diagnosisMarkup'));
  new Script(`${presentationHelpers}\n${source}\nthis.generateEmail = generateEmail;`).runInNewContext(context);
  context.generateEmail({ announce: true });
  assert.equal(elements['#email-subject'].value, '关于「远程访问启动不了」的处理建议');
  for (const text of ['您好，', '我们深表歉意', '处理建议：', '当前版本', 'QoderWake 产品团队']) {
    assert.ok(elements['#email-body'].value.includes(text), `邮件正文缺少：${text}`);
  }
  assert.equal(elements['#editor-state'].textContent, '草稿已重新生成，可继续编辑；尚未发送。');
  assert.deepEqual(notices, ['草稿已重新生成，可继续编辑；尚未发送。']);
  assert.equal(elements['#generate-email'].textContent, '已重新生成');
  assert.doesNotMatch(source, /api\(|fetch\(/);
  assert.match(js, /\$\('#generate-email'\)\.addEventListener\('click', openDraftInputDialog\)/);
  assert.match(js, /\$\('#confirm-draft-input'\)\.addEventListener\('click', confirmDraftInput\)/);
  context.state.current.diagnosis = { status: 'confirmed', rootCause: '远程服务连接失败', missingMaterials: ['远端设备日志'] };
  context.generateEmail();
  assert.match(elements['#email-body'].value, /远程服务连接失败/);
  assert.match(elements['#email-body'].value, /远端设备日志/);
  context.state.current.diagnosis = {
    status: 'confirmed', rootCause: '【修复：未修复】【复现：未进行】远程服务连接失败',
    missingMaterials: ['【材料】远端设备日志｜【操作】导出异常时段日志｜【用途】核验连接失败原因'],
  };
  context.generateEmail();
  assert.match(elements['#email-body'].value, /我们已完成初步诊断：远程服务连接失败/);
  assert.match(elements['#email-body'].value, /重点补充：远端设备日志/);
  assert.doesNotMatch(elements['#email-body'].value, /【修复：|【复现：|【材料】|【操作】|【用途】/);
});

test('manual regeneration uses the diagnosis Session or AI draft API without auto-generating on selection', () => {
  assert.match(html, /id="draft-input-dialog"/);
  assert.match(html, /id="draft-core-content"/);
  assert.match(js, /function openDraftInputDialog\(\)/);
  assert.match(js, /async function confirmDraftInput\(\)/);
  assert.match(js, /async function regenerateEmailDraft\(\{ coreContent = '' \} = \{\}\)/);
  assert.match(js, /api\(`\/api\/issues\/\$\{state\.current\.requestId\}\/email-draft`/);
  assert.match(js, /coreContent/);
  assert.match(js, /api\(`\/api\/email-drafts\/\$\{id\}`\)/);
  assert.match(js, /draft\.source === 'diagnosis_session'/);
  assert.match(js, /现有内容暂未覆盖/);
  assert.match(js, /applyGeneratedEmailDraft\(action\)/);
  assert.match(js, /CORE_CONTENT_TOO_LONG/);
  const select = js.slice(js.indexOf('async function selectIssue'), js.indexOf('function applyIssueSync'));
  assert.match(select, /generateEmail\(\)/);
  assert.doesNotMatch(select, /regenerateEmailDraft/);
});

test('diagnosis results expose root location, fix and reproduction status with grouped actionable evidence', () => {
  const source = js.slice(js.indexOf('function diagnosisPresentation'), js.indexOf('async function openAiAnalysis'));
  const context = {
    renderMarkdown,
    formatTime: () => '2026-11-13 14:00',
    escapeHtml: (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]),
  };
  new Script(`${source}\nthis.diagnosisMarkup = diagnosisMarkup;`).runInNewContext(context);
  const diagnosis = {
    status: 'confirmed', category: 'CODE_DEFECT', confidence: 'high',
    rootCause: '【修复：未修复】【复现：未进行】超时采集未取消并形成并发读取。',
    evidence: [
      '【直接证据】异常时段出现 **70 次** 刷新。',
      '【代码定位】`withTimeout` 未取消旧任务。',
      '【修复核验】**main 未覆盖**，近期分支无相关修复。',
      '【复现核验】本次未执行本地模拟。',
      '【排除与边界】<img src=x onerror=alert(1)>',
    ],
    missingMaterials: ['【材料】目标 Run 状态｜【操作】导出异常时段的状态响应｜【用途】核验投影状态变化'],
    sessionId: 'diagnosis-session', diagnosedAt: '2026-11-13T06:00:00Z',
  };
  const output = context.diagnosisMarkup(diagnosis);
  for (const text of ['根因已定位', '代码问题', '未修复', '本地复现：未进行', '高置信度', '结论依据', '直接证据', '代码定位', '修复核验', '复现核验', '排除与边界', '待补充信息', '操作', '用途']) {
    assert.ok(output.includes(text), `诊断页面缺少：${text}`);
  }
  assert.match(output, /<strong>70 次<\/strong>/);
  assert.match(output, /<strong>main 未覆盖<\/strong>/);
  assert.match(output, /超时采集未取消并形成并发读取/);
  assert.doesNotMatch(output, /【修复：|【复现：|【材料】|【操作】|【用途】|<img/);
  assert.match(css, /\.diagnosis-summary \{[^}]*border-radius: 12px/);
  assert.match(css, /\.diagnosis-evidence-group \{[^}]*border-left: 3px/);
  assert.match(css, /\.diagnosis-missing-detail \{ display: grid; grid-template-columns: 42px/);
  const fixed = context.diagnosisMarkup({ ...diagnosis, rootCause: '【修复：已修复】【复现：已复现】修复已发布并完成本地验证。', missingMaterials: [] });
  assert.match(fixed, /已修复/);
  assert.match(fixed, /本地复现：已复现/);
  assert.match(fixed, /当前无需补充材料/);
  const legacy = context.diagnosisMarkup({
    status: 'insufficient', category: 'USER_ENVIRONMENT', confidence: '待核验', rootCause: '尚未确认根因',
    evidence: ['普通历史证据'], missingMaterials: ['远端设备日志'],
  });
  assert.match(legacy, /暂未定位，材料不足/);
  assert.match(legacy, />不确定</);
  assert.match(legacy, /本地复现：待核验/);
  assert.match(legacy, /其他证据/);
  assert.match(legacy, /普通历史证据/);
  assert.match(legacy, /请通过原 Feedback 上传或回复这项材料/);
  assert.doesNotMatch(legacy, />用户环境问题</);
});

test('diagnosed issues expose a safe link to their original Console Session', () => {
  assert.match(html, /<a id="open-diagnosis-session"[^>]*target="_blank" rel="noopener noreferrer" hidden>打开诊断会话 ↗<\/a>/);
  assert.match(js, /const diagnosisSessionId = issue\.diagnosis\?\.sessionId/);
  assert.match(js, /issue\.activeAction\?\.type === 'diagnose_issue' \? issue\.activeAction\.wakerSessionId : null/);
  assert.match(js, /sessionLink\.hidden = !diagnosisSessionId/);
  assert.match(js, /sessionLink\.href = diagnosisSessionId \? `\/api\/issues\/\$\{issue\.requestId\}\/diagnosis-session\/open` : '#'/);
  assert.match(css, /\.diagnosis-session-link \{[^}]*text-decoration: none;/);
  assert.doesNotMatch(js, /open-diagnosis-session.*data-action|data-action.*open-diagnosis-session/);
});

test('dispatched bugfix actions expose their persistent Console Session without dispatching again', () => {
  assert.match(html, /<a id="open-bugfix-session"[^>]*target="_blank" rel="noopener noreferrer" hidden>打开修复会话 ↗<\/a>/);
  assert.match(js, /function renderBugfixSessionLink\(action\)/);
  assert.match(js, /present && Boolean\(action\.wakerSessionId\)/);
  assert.match(js, /link\.href = available \? `\/api\/actions\/\$\{action\.id\}\/session\/open` : '#'/);
  assert.match(js, /renderBugfixSessionLink\(issue\.bugfixAction\)/);
  assert.match(js, /state\.current\.bugfixAction = action/);
  assert.doesNotMatch(html, /id="bugfix-session-status"/);
  assert.doesNotMatch(js, /#bugfix-session-status/);
  assert.match(css, /\.status-pill\.active, \.status-pill\.executing/);
  assert.doesNotMatch(js, /open-bugfix-session.*data-action|data-action.*open-bugfix-session/);
});

test('fix_ready Bugfix panel advances to CR instead of dispatching another fix', () => {
  assert.match(html, /id="bugfix-primary-action"[^>]*data-action="dispatch_bugfix"/);
  const source = js.slice(js.indexOf('function stageTone'), js.indexOf('function crVerdictLabel'));
  const elements = {
    '#bugfix-stage-status': {},
    '#bugfix-content': {},
    '#bugfix-primary-action': { dataset: {} },
  };
  const context = {
    state: {
      pipeline: { stages: { bugfix: { status: 'fix_ready' } } },
      current: {
        bugfixAction: {
          status: 'completed', roundNo: 1,
          businessResult: { outcome: 'fix_ready', branch: 'fix/x', commits: ['abc'], mrUrl: 'https://mr/1' },
        },
      },
    },
    stageStatusLabels: { fix_ready: '已就绪', running: '执行中' },
    actionStatusLabels: { completed: '已完成', executing: '执行中' },
    escapeHtml: (value) => String(value ?? ''),
    $: (selector) => elements[selector],
  };
  new Script(`${source}\nthis.renderBugfixPanel = renderBugfixPanel;`).runInNewContext(context);
  context.renderBugfixPanel();
  assert.equal(elements['#bugfix-primary-action'].dataset.action, 'dispatch_cr');
  assert.equal(elements['#bugfix-primary-action'].textContent, '下发 CR 任务');
  assert.equal(elements['#bugfix-primary-action'].title, '基于当前 MR 发起代码评审');
  context.state.pipeline.stages.bugfix.status = 'running';
  context.state.current.bugfixAction = { status: 'executing', businessResult: null };
  context.renderBugfixPanel();
  assert.equal(elements['#bugfix-primary-action'].dataset.action, 'dispatch_bugfix');
  assert.equal(elements['#bugfix-primary-action'].textContent, '下发修复任务');
  assert.match(js, /openAction\(button\.dataset\.action\)/);
});

test('bugfix Session link rendering no longer depends on a removed status element', () => {
  const source = js.slice(js.indexOf('function renderBugfixSessionLink'), js.indexOf('function stageTone'));
  const elements = { '#open-bugfix-session': {} };
  const context = { $: (selector) => elements[selector] ?? null };
  new Script(`${source}\nthis.renderBugfixSessionLink = renderBugfixSessionLink;`).runInNewContext(context);
  context.renderBugfixSessionLink({
    id: 'bugfix-action', type: 'dispatch_bugfix', status: 'executing', wakerSessionId: 'bugfix-session',
  });
  assert.equal(elements['#open-bugfix-session'].hidden, false);
  assert.equal(elements['#open-bugfix-session'].href, '/api/actions/bugfix-action/session/open');
  context.renderBugfixSessionLink(null);
  assert.equal(elements['#open-bugfix-session'].hidden, true);
  assert.equal(elements['#open-bugfix-session'].href, '#');
});

test('AI analysis uses a large reading dialog and rendered Markdown content', () => {
  assert.match(html, /<dialog id="ai-dialog" class="wide-dialog">/);
  assert.match(html, /<article id="ai-report" class="ai-report markdown-body"><\/article>/);
  assert.match(css, /\.wide-dialog \{[^}]*width: min\(1200px, calc\(100vw - 48px\)\)/);
  assert.match(css, /\.wide-dialog \{[^}]*height: min\(860px, calc\(100vh - 48px\)\)/);
  assert.match(css, /\.wide-dialog \.ai-report \{ flex: 1; min-height: 0; max-height: none;/);
  assert.match(js, /import \{ renderMarkdown \} from '\.\/markdown\.js'/);
  assert.match(js, /innerHTML = renderMarkdown\(result\.content\)/);
});

test('Markdown renderer supports report formatting and blocks executable content', () => {
  const rendered = renderMarkdown(`## 核心结论

> **[System]** 预分析

- **已确认** \`worker_bridge\`

1. 第一步

| 字段 | 结论 |
| --- | --- |
| 状态 | 已确认 |

\`\`\`html
<script>alert(1)</script>
\`\`\`

[安全链接](https://example.com)

[不安全链接](javascript:alert(1))

<script>alert(2)</script>`);
  assert.match(rendered, /<h2>核心结论<\/h2>/);
  assert.match(rendered, /<blockquote><strong>\[System\]<\/strong> 预分析<\/blockquote>/);
  assert.match(rendered, /<li><strong>已确认<\/strong> <code>worker_bridge<\/code><\/li>/);
  assert.match(rendered, /<ol><li>第一步<\/li><\/ol>/);
  assert.match(rendered, /<table><thead><tr><th>字段<\/th><th>结论<\/th>/);
  assert.match(rendered, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">安全链接<\/a>/);
  assert.doesNotMatch(rendered, /<script>|href="javascript:/);
  assert.match(rendered, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(rendered, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
});

test('active Waker tasks are visible, restored and protected from duplicate clicks', () => {
  for (const id of ['active-task-indicator', 'active-task-session']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(css, /\.active-task-indicator::before/);
  assert.match(js, /function renderActiveTask\(action\)/);
  assert.match(js, /issue\.activeAction\?\.type === 'diagnose_issue'/);
  assert.match(js, /renderActionResult\(issue\.activeAction\)/);
  assert.match(js, /pollAction\(issue\.activeAction\.id\)/);
  assert.match(js, /button\.disabled = transferred \|\| \(active && button\.dataset\.action === action\.type\)/);
  assert.match(js, /diagnoseButton\.textContent = '诊断进行中'/);
  assert.match(js, /\['completed', 'failed', 'unknown', 'partial_email_sent'\]\.includes\(action\.status\)\) \{\s*await loadIssues\(\);\s*await refreshPipeline\(\);/);
});

test('Issue list renders persistent unread result dots and acknowledges only after details render', () => {
  assert.match(js, /item\.hasUpdate \? '<span class="issue-update-dot" role="status" aria-label="有新的处理结果"><\/span>' : ''/);
  assert.match(css, /\.issue-update-dot \{[^}]*width: 7px; height: 7px;[^}]*background: #d64545;/);
  const select = js.slice(js.indexOf('async function selectIssue'), js.indexOf('function applyIssueSync'));
  assert.ok(select.indexOf('renderPipeline();') < select.indexOf('await acknowledgeIssueUpdates(requestId, issue.updateEventKeys);'));
  assert.match(js, /\/api\/issues\/\$\{requestId\}\/updates\/read/);
  assert.match(js, /body: JSON\.stringify\(\{ eventKeys \}\)/);
  assert.match(js, /const result = await api\('\/api\/issue-updates'\)/);
  assert.match(js, /setInterval\(\(\) => \{ refreshIssueUpdates\(\)\.catch\(\(\) => \{\}\); \}, 15_000\)/);
});

test('diagnosis confirmation requires main and recent branch fix coverage verification', () => {
  assert.match(js, /修复去重：必须核验 main 及近期提交\/修复分支是否已覆盖当前问题/);
  assert.match(js, /记录对应提交与发布证据/);
});

test('unknown diagnosis recovers the original Session without another preview or confirmation', () => {
  assert.match(js, /id="verify-diagnosis-result"/);
  assert.match(js, /async function verifyDiagnosisResult\(id\)/);
  assert.match(js, /仅核验原 Session，不会重复发起诊断/);
  assert.match(css, /\.action-recovery /);
  const start = js.indexOf('async function verifyDiagnosisResult');
  const end = js.indexOf('async function pollAction', start);
  const recovery = js.slice(start, end);
  assert.match(recovery, /api\(`\/api\/actions\/\$\{id\}`\)/);
  assert.doesNotMatch(recovery, /preview|confirm|createSession|resumeSession/);
});

test('WAKER_RUN_UNKNOWN recovers with low-frequency polling of the original Session', async () => {
  const source = js.slice(js.indexOf('async function pollAction'), js.indexOf('async function loadHealth'));
  const scheduled = [];
  let action = {
    id: 'bugfix-action', type: 'dispatch_bugfix', status: 'unknown',
    errorCode: 'WAKER_RUN_UNKNOWN', wakerSessionId: 'bugfix-session',
  };
  const context = {
    state: { pollingActions: new Set(), current: null, pendingIssueId: null },
    api: async () => action,
    renderActionResult: () => {},
    loadIssues: async () => {},
    refreshPipeline: async () => {},
    selectIssue: async () => {},
    syncClosedActionTargets: async () => {},
    setTimeout: (callback, delay) => scheduled.push({ callback, delay }),
    toast: () => {},
  };
  new Script(`${source}\nthis.pollAction = pollAction;`).runInNewContext(context);
  await context.pollAction('bugfix-action');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 5000);
  action = { ...action, status: 'executing', errorCode: null };
  await context.pollAction('bugfix-action');
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].delay, 700);
  action = { ...action, status: 'unknown', errorCode: 'BUGFIX_RESULT_INVALID' };
  await context.pollAction('bugfix-action');
  assert.equal(scheduled.length, 2);
  assert.doesNotMatch(source, /preview|confirm|createSession|resumeSession/);
});

test('diagnosis preview refreshes restored results immediately without another confirmation', () => {
  const start = js.indexOf('async function openAction');
  const end = js.indexOf('async function previewDuplicateAction', start);
  const openAction = js.slice(start, end);
  assert.match(openAction, /type === 'diagnose_issue' && preview\.status === 'completed'/);
  assert.match(openAction, /await selectIssue\(preview\.primaryIssueId\)/);
  assert.match(openAction, /await loadIssues\(\)/);
  assert.match(openAction, /诊断结果已恢复，未重复发起诊断/);
  const completedBranch = openAction.match(/if \(type === 'diagnose_issue' && preview\.status === 'completed'\) \{[\s\S]*?return;/)?.[0] ?? '';
  assert.doesNotMatch(completedBranch, /confirm|createSession|resumeSession/);
});

test('issue titles stay on one line and expose full Markdown on hover or focus', () => {
  assert.match(css, /\.issue-header h2 \{[^}]*font-size: 17px;[^}]*white-space: nowrap; text-overflow: ellipsis;/);
  assert.match(css, /\.similar-title \{[^}]*white-space: nowrap; text-overflow: ellipsis;/);
  assert.match(css, /\.issue-item-title \{[^}]*white-space: nowrap; text-overflow: ellipsis;/);
  assert.match(html, /<h2 id="detail-description" tabindex="0" aria-describedby="markdown-hover"><\/h2>/);
  assert.match(html, /<div id="markdown-hover" class="markdown-hover markdown-body" role="tooltip" hidden><\/div>/);
  assert.match(js, /\$\('#detail-description'\)\.dataset\.markdownHover = issue\.description/);
  assert.match(js, /data-issue-id="\$\{item\.requestId\}">/);
  assert.doesNotMatch(js, /data-issue-id="\$\{item\.requestId\}" data-markdown-hover/);
  assert.match(js, /data-similar-id="\$\{item\.requestId\}" data-markdown-hover="\$\{escapeHtml\(item\.description\)\}"/);
  assert.match(js, /popup\.innerHTML = renderMarkdown\(content\)/);
  assert.match(js, /document\.addEventListener\('mouseover'/);
  assert.match(js, /document\.addEventListener\('focusin'/);
  assert.match(css, /\.markdown-hover \{[^}]*position: fixed;[^}]*pointer-events: none;/);
});

test('Markdown hover renderer preserves formatting and blocks executable markup', () => {
  const source = js.slice(js.indexOf('function positionMarkdownHover'), js.indexOf('function shortId'));
  const popup = { hidden: true, innerHTML: '', style: {}, offsetWidth: 320, offsetHeight: 120 };
  const context = {
    $: () => popup,
    window: { innerWidth: 1280, innerHeight: 800 },
    renderMarkdown,
  };
  new Script(`${source}\nthis.showMarkdownHover = showMarkdownHover; this.hideMarkdownHover = hideMarkdownHover;`).runInNewContext(context);
  context.showMarkdownHover('**完整标题**\n\n`code` <img src=x onerror=alert(1)>', 40, 60);
  assert.equal(popup.hidden, false);
  assert.match(popup.innerHTML, /<strong>完整标题<\/strong>/);
  assert.match(popup.innerHTML, /<code>code<\/code>/);
  assert.doesNotMatch(popup.innerHTML, /<img/);
  assert.match(popup.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(popup.style.left, '54px');
  assert.equal(popup.style.top, '76px');
  context.hideMarkdownHover();
  assert.equal(popup.hidden, true);
  assert.equal(popup.innerHTML, '');
});

test('sidebar and detail show Feedback user names and content-user tags without duplicate copy actions', () => {
  assert.doesNotMatch(html, /id="copy-user-id"|id="copy-id"/);
  assert.doesNotMatch(js, /navigator\.clipboard\.writeText/);
  assert.match(js, /用户 \$\{escapeHtml\(userNameLabel\(item\)\)\}/);
  assert.match(js, /function contentUserTag\(item\)/);
  assert.match(js, /'<span class="content-user-tag">内容用户<\/span>'/);
  assert.match(js, /`用户 \$\{userNameLabel\(issue\)\}`/);
  assert.match(css, /\.content-user-tag/);
  assert.doesNotMatch(js, /用户 \$\{escapeHtml\(shortUserId/);
  assert.match(js, /class="issue-status \$\{escapeHtml\(item\.diagnosisStatus \?\? 'not_diagnosed'\)\}"/);
  assert.match(css, /\.issue-status\.confirmed, \.issue-status\.completed/);
  assert.match(css, /\.issue-status\.active/);
  assert.match(js, /Math\.min\(4, queue\.length\)/);
  assert.match(js, /\/api\/issues\/\$\{item\.requestId\}\/user-id/);
  assert.match(js, /item\.userName = result\.userName/);
  assert.match(js, /item\.isContentUser = result\.isContentUser/);
});

test('detail Issue ID links to its original Feedback page in a safe new tab', () => {
  assert.match(js, /class="issue-id-chip"/);
  assert.match(js, /class="issue-original-link" href="https:\/\/feedback\.qoder\.alibaba-inc\.com\/issue\/\$\{encodeURIComponent\(issue\.requestId\)\}"/);
  assert.match(js, /target="_blank" rel="noopener noreferrer" title="查看原始 Feedback 页面"/);
  assert.match(css, /\.meta-row \.issue-id-chip \{ display: inline-flex; align-items: center;/);
  assert.match(css, /\.issue-original-link:hover/);
  assert.doesNotMatch(js, /cc1617e391684632a4cc588c40e9176a/);
});

test('current Issue title provides a visible refresh button for live Feedback synchronization', () => {
  const titleRow = html.match(/<div class="issue-title-row">[\s\S]*?<\/div>/)?.[0] ?? '';
  assert.match(titleRow, /id="live-issue-status"/);
  assert.match(titleRow, /id="sync-issue"[^>]*title="重新读取 Feedback 实时状态"/);
  assert.match(titleRow, /↻ 刷新状态/);
  assert.match(css, /\.sync-issue-button \{[^}]*flex-shrink: 0;/);
  assert.match(js, /function renderLiveIssue\(issue\)/);
  assert.match(js, /async function syncCurrentIssue\(\)/);
  assert.match(js, /\/api\/issues\/\$\{requestId\}\/sync`, \{ method: 'POST' \}/);
  assert.match(js, /button\.textContent = '同步中…'/);
  assert.match(js, /button\.textContent = '↻ 刷新状态'/);
  assert.match(js, /Feedback 状态已同步/);
  assert.match(css, /\.issue-status\.live-resolved/);
  const syncHandler = js.match(/async function syncCurrentIssue\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.doesNotMatch(syncHandler, /\/api\/actions|\/confirm/);
});

test('resolved live issues leave the pending list only after Feedback verification', () => {
  assert.match(js, /function isLiveResolved\(item\)/);
  assert.match(js, /state\.issues\.filter\(\(item\) => !isLiveResolved\(item\) && !isLiveTransferred\(item\)\)/);
  assert.match(js, /Object\.assign\(item, \{ liveIssue: result\.liveIssue/);
  assert.match(js, /async function syncClosedActionTargets\(action\)/);
  assert.match(js, /action\.targetIds\.map\(async \(requestId\)/);
  assert.match(js, /\['close_dws', 'close_duplicates', 'close_as_duplicate'\]\.includes\(action\.type\) && action\.status === 'completed'/);
  assert.match(js, /已确认完结/);
  assert.match(js, /已移出未处理列表/);
});

test('only a verified different assignee removes an Issue and disables its business actions', () => {
  assert.match(js, /const currentHandlerWorkNo = '400394'/);
  assert.match(js, /function isLiveTransferred\(item\)/);
  assert.match(js, /!isLiveResolved\(item\) && !isLiveTransferred\(item\)/);
  assert.match(js, /处理人工号：\$\{live\.assignedToWorkNo \?\? '待核验'\}/);
  assert.match(js, /已转派，已移出未处理列表/);
  assert.match(js, /归属待核验/);
  assert.match(js, /button\.disabled = transferred \|\| \(active && button\.dataset\.action === action\.type\)/);
  assert.match(js, /if \(isLiveTransferred\(state\.current\)\)/);
  const helper = js.match(/function isLiveTransferred\(item\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  const context = {};
  new Script(`const currentHandlerWorkNo = '400394';\n${helper}\nthis.isLiveTransferred = isLiveTransferred;`).runInNewContext(context);
  assert.equal(context.isLiveTransferred({ liveIssue: { assignedToWorkNo: '500000' } }), true);
  assert.equal(context.isLiveTransferred({ liveIssue: { assignedToWorkNo: '400394' } }), false);
  assert.equal(context.isLiveTransferred({ liveIssue: { assignedToWorkNo: null } }), false);
  assert.equal(context.isLiveTransferred({ liveIssue: {} }), false);
  assert.equal(context.isLiveTransferred({}), false);
});

test('reply actions confirm and display both email and Issue completion receipts', () => {
  assert.match(html, /<option value="reply_email">回复并完结<\/option>/);
  assert.match(js, /completeIssue: \['reply_email', 'close_duplicates'\]\.includes\(type\)/);
  assert.match(js, /业务结果要求：邮件发送成功并独立核验，且主 Issue 已完结并回查/);
  assert.match(js, /partial_email_sent: '邮件已发，完结未确认'/);
  assert.match(js, /business\?\.email/);
  assert.match(js, /business\.completion\.status === 'resolved'/);
});

test('close as duplicate asks for a target and previews a current-only no-email closure', () => {
  assert.match(html, /<option value="close_as_duplicate">标记为重复并关闭<\/option>/);
  assert.match(html, /id="duplicate-dialog"/);
  assert.match(html, /id="duplicate-target-id"[^>]*maxlength="32"/);
  assert.match(html, /不发送邮件，不修改或完结目标 Issue/);
  assert.match(js, /async function previewDuplicateAction\(\)/);
  assert.match(js, /openAction\('close_as_duplicate', \{ duplicateOfIssueId \}\)/);
  assert.match(js, /type === 'close_as_duplicate' \? \{ duplicateOfIssueId \}/);
  assert.match(js, /当前重复 Issue：\$\{input\.primaryIssueId\}/);
  assert.match(js, /重复目标 Issue：\$\{input\.payload\.duplicateOfIssueId\}/);
  assert.match(js, /仅将当前 Issue 标记为无需回复并完结；不发送邮件，不修改或完结重复目标 Issue/);
});

test('email body uses a larger reading area and smaller text', () => {
  assert.match(html, /<textarea id="email-body" rows="12"><\/textarea>/);
  assert.match(css, /#email-body \{ min-height: 340px; font-size: 12px; line-height: 1\.55; \}/);
});

test('pipeline bar renders five clickable stages with panels and settings entry', () => {
  for (const stage of ['intake', 'diagnosis', 'bugfix', 'cr', 'done']) {
    assert.match(html, new RegExp(`class="pipeline-node" data-stage="${stage}"`));
    assert.match(html, new RegExp(`id="panel-${stage}"`));
    assert.match(html, new RegExp(`id="stage-${stage}-status"`));
  }
  assert.match(html, /data-action="dispatch_cr"/);
  assert.match(html, /id="open-cr-session"/);
  assert.match(html, /id="cr-history"/);
  assert.match(html, /id="settings-dialog"/);
  assert.match(html, /id="setting-base-branch"/);
  assert.match(js, /function renderPipeline\(\)/);
  assert.match(js, /async function refreshPipeline\(\)/);
  assert.match(js, /state\.stage = stage \?\? pipeline\.activeStage \?\? 'intake'/);
  assert.match(js, /state\.stage = node\.dataset\.stage/);
  assert.match(js, /api\(`\/api\/issues\/\$\{requestId\}\/pipeline`\)/);
  assert.match(js, /new URLSearchParams\(location\.search\)\.get\('issue'\)/);
  assert.match(js, /async function openSettings\(\)/);
  assert.match(js, /async function saveSettings\(\)/);
  assert.match(js, /bugfixBaseBranch: \$\('#setting-base-branch'\)\.value\.trim\(\)/);
  assert.match(css, /\.pipeline-bar \{ display: grid; grid-template-columns: minmax\(0, 1fr\) 30px/);
  assert.match(css, /\.pipeline-node \{[^}]*min-height: 68px;/);
  assert.match(css, /\.pipeline-node\.active \{[^}]*box-shadow:/);
  assert.equal((html.match(/class="pipeline-node-index"/g) ?? []).length, 5);
  assert.match(css, /\.stage-panel\[hidden\] \{ display: none; \}/);
});

test('bugfix and CR panels render structured outcomes, history order and safe session links', () => {
  const start = js.indexOf('function bugfixResultMarkup');
  const end = js.indexOf('function renderPipeline', start);
  const source = js.slice(start, end);
  const context = {
    escapeHtml: (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]),
    actionStatusLabels: { completed: '已完成', executing: '执行中', unknown: '结果待核验' },
    formatTime: () => '2026-11-24 12:00',
    stageTone: (status) => status,
  };
  new Script(`${source}\nthis.bugfixResultMarkup = bugfixResultMarkup;\nthis.crEntryMarkup = crEntryMarkup;`).runInNewContext(context);
  const blocked = context.bugfixResultMarkup({
    status: 'completed', roundNo: 2, errorCode: null,
    businessResult: { outcome: 'blocked', blockedReason: '2 个测试未过' },
  });
  assert.match(blocked, /第 2 轮/);
  assert.match(blocked, /2 个测试未过/);
  const ready = context.bugfixResultMarkup({
    status: 'completed', roundNo: 1, errorCode: null,
    businessResult: {
      outcome: 'fix_ready', branch: 'fix/x', commits: ['abc'], mrUrl: 'https://mr/1',
      testSummary: '全部通过', gateEvidence: ['ci 通过'],
    },
  });
  assert.match(ready, /fix\/x/);
  assert.match(ready, /https:\/\/mr\/1/);
  assert.match(ready, /全部通过/);
  assert.match(ready, /ci 通过/);
  assert.match(ready, /不代表 MR 已合入/);
  const entry = context.crEntryMarkup({
    id: 'action-1', roundNo: 1, status: 'completed', verdict: 'blocking',
    reviewedSha: 'abc', summary: '存在阻塞', findings: ['P1 空指针'], sessionId: 'cr-session',
    createdAt: '2026-11-24T04:00:00Z', stale: false, mrUrl: 'https://mr/1', branch: 'fix/x',
  });
  assert.match(entry, /阻塞/);
  assert.match(entry, /P1 空指针/);
  assert.match(entry, /https:\/\/mr\/1/);
  assert.match(entry, /fix\/x/);
  assert.match(entry, /MR 评审页/);
  assert.match(entry, /\/api\/actions\/action-1\/session\/open/);
  const stale = context.crEntryMarkup({
    id: 'action-2', roundNo: 1, status: 'completed', verdict: 'non_blocking',
    reviewedSha: 'abc', findings: [], sessionId: null, createdAt: null, stale: true,
  });
  assert.match(stale, /已失效/);
  assert.doesNotMatch(stale, /session\/open/);
});

test('bugfix confirmation allows push and MR while CR stays read-only', () => {
  assert.match(js, /允许自动 push 并创建 MR（不合入）/);
  assert.match(js, /CR Waker 只读评审 MR 与诊断背景，不修改代码、不推送、不合入/);
  assert.match(js, /dispatch_cr: '发起代码评审'/);
  assert.match(js, /BUGFIX_FIX_READY_REQUIRED: '需要最近一次 Bugfix 已完成且为 fix_ready（已创建 MR）后才能发起 CR。'/);
  assert.doesNotMatch(js, /不自动提交或推送代码/);
});

test('stale responses cannot override the current issue and polling merges before rendering', () => {
  assert.match(js, /const seq = \+\+state\.selectSeq/);
  assert.match(js, /if \(seq !== state\.selectSeq\) return;/);
  assert.match(js, /if \(state\.current\?\.requestId !== requestId\) return;/);
  assert.match(js, /state\.pendingIssueId = requestId/);
  assert.match(js, /action\.type === 'diagnose_issue' && action\.status === 'completed'\s*&& \(state\.pendingIssueId \?\? state\.current\?\.requestId\) === action\.primaryIssueId/);
  const pollStart = js.indexOf('async function pollAction');
  const poll = js.slice(pollStart, js.indexOf('async function loadHealth', pollStart));
  assert.ok(poll.indexOf('renderActionResult(action);') < poll.indexOf('await refreshPipeline();'));
});
