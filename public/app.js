import { renderMarkdown } from './markdown.js';

const state = { issues: [], current: null, health: null, pendingAction: null, pollingActions: new Set(), pollTimers: new Map(), observedActions: new Map(), openingActions: new Set(), projects: [], projectFilter: '', editingProject: null, authRequired: false, loadingUsers: false, loadingUpdates: false, pipeline: null, stage: 'intake', selectSeq: 0, pendingIssueId: null };
const currentHandlerWorkNo = '400394';
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const actionLabels = {
  diagnose_issue: '诊断当前问题',
  close_duplicates: '关闭重复问题并回复完结',
  close_as_duplicate: '标记为重复并关闭',
  close_dws: '钉钉沟通后关闭',
  dispatch_bugfix: '下发修复任务',
  dispatch_cr: '发起代码评审',
  reply_email: '回复并完结',
  accept_task: '人工验收任务',
};
const actionStatusLabels = {
  previewed: '待确认', queued: '排队中', waiting_input: '等待输入', executing: '执行中', completed: '已完成', failed: '失败',
  unknown: '结果待核验', partial_email_sent: '邮件已发，完结未确认',
};
const stageStatusLabels = {
  ready: '', not_started: '未开始', running: '执行中', confirmed: '已确定', unresolved: '未确定',
  fix_ready: '已就绪', blocked: '待人工', non_blocking: '未阻塞', blocking: '阻塞',
  stale: '已失效', attention: '待核验', failed: '失败', done: '已完成', queued: '排队中', waiting_input: '等待输入', unknown: '待核验',
};
const relationLabels = {
  confirmed_same_cause: '已确认同根因',
  same_failure_stage: '同失败阶段',
  similar_symptom: '现象相似',
};
const statusLabels = {
  confirmed: '已确认', completed: '已完成', active: '诊断中', insufficient: '材料不足',
  unlocated: '未定位', blocked: '已阻断', timeout: '超时', failed: '失败', error: '异常', not_diagnosed: '未诊断',
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

const legacyCapabilities = { feedback: true, customerReply: true, aiAnalysis: true, userIdentity: true, similarIssues: true, acceptTask: false };
function capabilitiesFor(issue = state.current) {
  return issue?.capabilities ?? (issue?.projectId || state.health?.bridgeEnabled ? {} : legacyCapabilities);
}
function safeLink(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
function originalLink(issue) {
  if (issue.originalUrl) return safeLink(issue.originalUrl);
  if (issue.projectId || issue.source || state.health?.bridgeEnabled || issue.capabilities?.feedback === false) return null;
  return safeLink(`https://feedback.qoder.alibaba-inc.com/issue/${encodeURIComponent(issue.requestId)}`);
}
function actionAllowed(type) {
  const capabilities = capabilitiesFor();
  if (type === 'accept_task') return capabilities.acceptTask === true;
  if (type === 'reply_email') return capabilities.customerReply === true;
  if (['close_as_duplicate', 'close_duplicates', 'close_dws'].includes(type)) {
    return capabilities.feedback === true && !state.health?.bridgeEnabled;
  }
  return ['diagnose_issue', 'dispatch_bugfix', 'dispatch_cr'].includes(type);
}
function showLogin() {
  state.authRequired = true;
  const dialog = $('#login-dialog');
  if (!dialog.open) dialog.showModal();
}
async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    credentials: 'same-origin',
    headers: { ...options.headers, 'Content-Type': 'application/json' },
  });
  const value = await response.json();
  if (!response.ok) {
    const error = new Error(value.error ?? `HTTP_${response.status}`);
    if (error.message === 'AUTH_REQUIRED') showLogin();
    throw error;
  }
  return value;
}

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { element.hidden = true; }, 3200);
}

function positionMarkdownHover(x, y) {
  const popup = $('#markdown-hover');
  const margin = 12;
  const left = Math.max(margin, Math.min(x + 14, window.innerWidth - popup.offsetWidth - margin));
  const top = Math.max(margin, Math.min(y + 16, window.innerHeight - popup.offsetHeight - margin));
  popup.style.left = `${left}px`;
  popup.style.top = `${top}px`;
}

function showMarkdownHover(content, x, y) {
  if (!content) return;
  const popup = $('#markdown-hover');
  popup.innerHTML = renderMarkdown(content);
  popup.hidden = false;
  positionMarkdownHover(x, y);
}

function hideMarkdownHover() {
  const popup = $('#markdown-hover');
  popup.hidden = true;
  popup.innerHTML = '';
}

function shortId(id) { return `${id.slice(0, 8)}…${id.slice(-4)}`; }
function userIdFor(item) { return item.userId ?? item.userKey ?? null; }
function userNameLabel(item) { return item.userName ?? (item.userIdUnavailable ? '暂不可用' : '加载中'); }
function contentUserTag(item) { return item.isContentUser ? '<span class="content-user-tag">内容用户</span>' : ''; }
function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(date);
  const get = (type) => { const p = parts.find((x) => x.type === type); return p ? p.value : ''; };
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}
function formatSnapshotTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function liveStatusLabel(live) {
  const labels = { pending: '待处理', processing: '处理中', completed: '已完结', closed: '已关闭', resolved: '已完结', done: '已完结', finished: '已完结' };
  return labels[live.issueStatus] ?? `状态 ${live.issueStatus || '未知'}`;
}

function isLiveResolved(item) {
  return ['completed', 'closed', 'resolved', 'done', 'finished'].includes(item.liveIssue?.issueStatus);
}

function isLiveTransferred(item) {
  const workNo = item?.liveIssue?.assignedToWorkNo;
  return typeof workNo === 'string' && workNo.trim().length > 0 && workNo.trim() !== currentHandlerWorkNo;
}

function renderLiveIssue(issue) {
  const live = issue.liveIssue;
  const element = $('#live-issue-status');
  if (!live) {
    element.hidden = true;
    element.textContent = '';
    element.removeAttribute('title');
    return;
  }
  const transferred = isLiveTransferred(issue);
  const statusClass = transferred ? 'live-transferred' : live.issueStatus === 'pending' ? 'live-pending'
    : live.issueStatus === 'processing' ? 'live-processing'
      : isLiveResolved(issue) ? 'live-resolved' : '';
  const ownership = transferred ? ' · 已转派' : live.assignedToWorkNo ? '' : ' · 归属待核验';
  element.className = `issue-status ${statusClass}`;
  element.textContent = `${issue.projectId || issue.source ? issue.source ?? '来源' : 'Feedback'} ${liveStatusLabel(live)}${ownership}`;
  element.title = [
    `平台状态：${live.issueStatus}`,
    `处理状态：${live.processState ?? '—'}`,
    `处理结果：${live.processResult ?? '—'}`,
    `处理人工号：${live.assignedToWorkNo ?? '待核验'}`,
    `处理人姓名：${live.assignedToName ?? '—'}`,
    `平台更新时间：${formatTime(live.gmtModified)}`,
    `同步时间：${formatTime(live.syncedAt)}`,
  ].join('\n');
  element.hidden = false;
}

function renderSnapshot(snapshot) {
  const banner = $('#snapshot-banner');
  if (!snapshot) {
    banner.hidden = true;
    banner.removeAttribute('title');
    return;
  }
  const observedAt = new Date(snapshot.observedAt).getTime();
  const stale = !Number.isFinite(observedAt) || Date.now() - observedAt > 90 * 60 * 1000;
  const time = formatSnapshotTime(snapshot.observedAt);
  let message;
  if (state.health?.bridgeEnabled || state.health?.feedbackMode === 'bridge') {
    message = `Waker 已上报快照：${time} · ${snapshot.visibleIssues} 条。刷新仅重读快照，不会重新查询来源。`;
  } else if (state.health.feedbackMode === 'demo') {
    message = `演示数据快照：${time} · ${snapshot.visibleIssues} 条。`;
  } else {
    message = stale
      ? `历史数据快照：${time} · ${snapshot.visibleIssues} 条。定时采集尚未恢复，当前列表不代表最新待办。`
      : `数据快照：${time} · ${snapshot.visibleIssues} 条，最近 90 分钟内有采集记录。`;
  }
  banner.className = `snapshot-banner${stale ? '' : ' fresh'}`;
  banner.textContent = message;
  banner.title = message;
  banner.hidden = false;
}

function renderList() {
  const query = $('#issue-search').value.trim().toLowerCase();
  const items = state.issues.filter((item) => !isLiveResolved(item) && !isLiveTransferred(item))
    .filter((item) => !state.projectFilter || item.projectId === state.projectFilter)
    .filter((item) => [item.requestId, item.externalId, item.title, item.source, item.projectName, item.userName, item.userId, item.userKey, item.description, item.product]
      .some((value) => String(value ?? '').toLowerCase().includes(query)));
  $('#issue-count').textContent = `${items.length} 项`;
  $('#issue-list').innerHTML = items.map((item) => `
    <button class="issue-item ${state.current?.requestId === item.requestId ? 'active' : ''}" data-issue-id="${item.requestId}">
      <div class="issue-item-title-row"><div class="issue-item-title">${escapeHtml(item.title ?? item.description)}</div>${item.hasUpdate ? '<span class="issue-update-dot" role="status" aria-label="有新的处理结果"></span>' : ''}</div>
      <div class="issue-item-meta">
        <span>${item.projectId ? `${escapeHtml(item.projectName)} · ${escapeHtml(item.source)} · ${escapeHtml(item.externalId)}` : `${escapeHtml(item.product)} · ${escapeHtml(item.version)}`}</span>
        <span class="issue-status ${escapeHtml(item.diagnosisStatus ?? 'not_diagnosed')}">${escapeHtml(statusLabels[item.diagnosisStatus] ?? item.diagnosisStatus)}</span>
      </div>
      <div class="issue-item-meta" style="margin-top:5px"><span class="issue-user">${capabilitiesFor(item).userIdentity ? `<span title="用户名称：${escapeHtml(userNameLabel(item))}；用户 ID：${escapeHtml(userIdFor(item) ?? '暂不可用')}">用户 ${escapeHtml(userNameLabel(item))}</span>${contentUserTag(item)}` : `<span>负责人 ${escapeHtml(item.assignee ?? item.userName ?? '未分配')}</span>`}</span><span>${formatTime(item.createdAt)}</span></div>
    </button>`).join('') || '<p class="muted" style="padding:16px">没有匹配的未处理问题。</p>';
  $$('[data-issue-id]').forEach((button) => button.addEventListener('click', () => selectIssue(button.dataset.issueId)));
}

function emptyIssueUpdate() {
  return { hasUpdate: false, updateCount: 0, latestUpdateStage: null, updateEventKeys: [] };
}

function applyIssueUpdate(requestId, summary) {
  const update = summary ?? emptyIssueUpdate();
  state.issues = state.issues.map((item) => item.requestId === requestId ? { ...item, ...update } : item);
  if (state.current?.requestId === requestId) Object.assign(state.current, update);
  renderList();
}

async function acknowledgeIssueUpdates(requestId, eventKeys) {
  if (!eventKeys?.length) return;
  try {
    const summary = await api(`/api/issues/${requestId}/updates/read`, {
      method: 'POST', body: JSON.stringify({ eventKeys }),
    });
    applyIssueUpdate(requestId, summary);
  } catch {}
}

async function refreshIssueUpdates() {
  if (state.authRequired || state.loadingUpdates) return;
  state.loadingUpdates = true;
  try {
    const result = await api('/api/issue-updates');
    let changed = false;
    const items = state.issues.map((item) => {
      const update = result.updates[item.requestId] ?? emptyIssueUpdate();
      const same = item.hasUpdate === update.hasUpdate && item.updateCount === update.updateCount
        && item.latestUpdateStage === update.latestUpdateStage
        && JSON.stringify(item.updateEventKeys ?? []) === JSON.stringify(update.updateEventKeys);
      if (same) return item;
      changed = true;
      return { ...item, ...update };
    });
    if (changed) {
      state.issues = items;
      renderList();
    }
  } finally {
    state.loadingUpdates = false;
  }
}

function diagnosisPresentation(diagnosis) {
  const rootLocations = {
    confirmed: { label: '根因已定位', tone: 'success' },
    unlocated: { label: '根因未定位', tone: 'danger' },
    insufficient: { label: '暂未定位，材料不足', tone: 'warning' },
  };
  const rootLocation = rootLocations[diagnosis.status] ?? { label: '根因状态待核验', tone: 'neutral' };
  const issueType = diagnosis.status !== 'confirmed' ? { label: '不确定', tone: 'neutral' }
    : diagnosis.category === 'CODE_DEFECT' ? { label: '代码问题', tone: 'info' }
      : diagnosis.category === 'USER_ENVIRONMENT' ? { label: '用户环境问题', tone: 'warning' }
        : { label: '不确定', tone: 'neutral' };
  const fixValues = new Set(['已修复', '未修复', '修复待核验']);
  const reproductionValues = new Set(['已复现', '未复现', '未进行', '复现待核验']);
  let summary = String(diagnosis.rootCause ?? '').trim();
  let fix = '修复待核验';
  let reproduction = '待核验';
  while (summary) {
    const match = summary.match(/^【(修复|复现)：([^】]+)】/);
    if (!match) break;
    if (match[1] === '修复' && !fixValues.has(match[2])) break;
    if (match[1] === '复现' && !reproductionValues.has(match[2])) break;
    if (match[1] === '修复') fix = match[2];
    else reproduction = match[2] === '复现待核验' ? '待核验' : match[2];
    summary = summary.slice(match[0].length).trim();
  }
  if (diagnosis.fixStatus) fix = { fixed: '已修复', not_fixed: '未修复', unknown: '修复待核验', pending_verification: '修复待核验' }[diagnosis.fixStatus] ?? fix;
  if (diagnosis.reproductionStatus) reproduction = { reproduced: '已复现', not_reproduced: '未复现', not_performed: '未进行', unknown: '待核验' }[diagnosis.reproductionStatus] ?? reproduction;
  const confidenceLabels = { high: '高置信度', medium: '中置信度', low: '低置信度', 高: '高置信度', 中: '中置信度', 低: '低置信度' };
  const confidenceValue = String(diagnosis.confidence ?? '待核验');
  return {
    rootLocation,
    issueType,
    fix,
    reproduction,
    confidence: confidenceLabels[confidenceValue] ?? `置信度：${confidenceValue}`,
    summary: summary || '未提供根因摘要',
  };
}

function diagnosisEvidenceGroups(items) {
  const titles = ['直接证据', '代码定位', '修复核验', '复现核验', '排除与边界', '其他证据'];
  const groups = new Map(titles.map((title) => [title, []]));
  for (const value of items ?? []) {
    const text = String(value);
    const match = text.match(/^【(直接证据|代码定位|修复核验|复现核验|排除与边界)】/);
    const title = match?.[1] ?? '其他证据';
    groups.get(title).push(match ? text.slice(match[0].length).trim() : text);
  }
  return titles.filter((title) => groups.get(title).length).map((title) => ({ title, items: groups.get(title) }));
}

function missingMaterialParts(value, { feedback = true } = {}) {
  const text = String(value);
  const match = text.match(/^【材料】([^｜]+)｜【操作】([^｜]+)｜【用途】([\s\S]+)$/);
  if (match) return { material: match[1].trim(), action: match[2].trim(), purpose: match[3].trim() };
  return { material: text, action: feedback ? '请通过原 Feedback 上传或回复这项材料。' : '请在原任务或已有 Session 补充这项材料。', purpose: '' };
}

function diagnosisMarkup(diagnosis, { feedback = true, stale = false } = {}) {
  if (!diagnosis) return '<p class="muted">尚未生成 Waker 诊断结果。可先查看 Feedback AI 预分析，或确认后交给诊断 Waker 分析。</p>';
  const presentation = diagnosisPresentation(diagnosis);
  const badges = [stale ? { label: '历史诊断：已失效', tone: 'warning' } : presentation.rootLocation, presentation.issueType];
  if (diagnosis.status === 'confirmed' && diagnosis.category === 'CODE_DEFECT') {
    badges.push({ label: presentation.fix, tone: presentation.fix === '已修复' ? 'success' : presentation.fix === '未修复' ? 'danger' : 'neutral' });
  }
  badges.push({
    label: `本地复现：${presentation.reproduction}`,
    tone: presentation.reproduction === '已复现' ? 'success' : presentation.reproduction === '未复现' ? 'warning' : 'neutral',
  }, { label: presentation.confidence, tone: 'neutral' });
  const evidenceGroups = diagnosisEvidenceGroups(diagnosis.evidence);
  const evidence = evidenceGroups.length ? evidenceGroups.map((group) => `
    <div class="diagnosis-evidence-group"><h5>${group.title}</h5><ol class="diagnosis-evidence-items">
      ${group.items.map((item) => `<li class="diagnosis-markdown">${renderMarkdown(item)}</li>`).join('')}
    </ol></div>`).join('') : '<p class="diagnosis-empty">暂无结论依据。</p>';
  const missing = diagnosis.missingMaterials?.length ? `<ol class="diagnosis-missing-list">${diagnosis.missingMaterials.map((value, index) => {
    const parts = missingMaterialParts(value, { feedback });
    return `<li><span class="diagnosis-missing-index">${index + 1}</span><div class="diagnosis-missing-content">
      <div class="diagnosis-missing-name diagnosis-markdown">${renderMarkdown(parts.material)}</div>
      <div class="diagnosis-missing-detail"><strong>操作</strong><div class="diagnosis-markdown">${renderMarkdown(parts.action)}</div></div>
      ${parts.purpose ? `<div class="diagnosis-missing-detail"><strong>用途</strong><div class="diagnosis-markdown">${renderMarkdown(parts.purpose)}</div></div>` : ''}
    </div></li>`;
  }).join('')}</ol>` : '<p class="diagnosis-empty">当前无需补充材料。</p>';
  return `
    ${stale ? '<p class="form-error">任务材料或仓库已变化，以下为历史诊断，不能作为当前修复或验收依据；请重新诊断。</p>' : ''}
    <div class="diagnosis-summary"><div class="diagnosis-badges">${badges.map((badge) => `<span class="diagnosis-badge ${badge.tone}">${escapeHtml(badge.label)}</span>`).join('')}</div>
      <div class="diagnosis-root diagnosis-markdown">${renderMarkdown(presentation.summary)}</div></div>
    <div class="diagnosis-section"><h4>结论依据</h4>${evidence}</div>
    <div class="diagnosis-section"><h4>待补充信息</h4>${missing}</div>
    <div class="diagnosis-meta">诊断会话：${escapeHtml(diagnosis.sessionId ?? '未创建')}<br>诊断时间：${formatTime(diagnosis.diagnosedAt)}</div>`;
}

async function openAiAnalysis() {
  if (!state.current || !capabilitiesFor().aiAnalysis) return;
  const requestId = state.current.requestId;
  $('#ai-report').textContent = '正在只读获取 Feedback AI 预分析…';
  $('#ai-dialog').showModal();
  try {
    const result = await api(`/api/issues/${requestId}/ai-analysis`);
    if (state.current?.requestId !== requestId || !capabilitiesFor().aiAnalysis) return;
    if (result.available === true) {
      result.status = 'available';
      result.content = (result.reports ?? []).map((report) => report.content ?? '').join('\n\n');
    }
    if (result.status === 'available') {
      $('#ai-report').innerHTML = renderMarkdown(result.content);
    } else {
      $('#ai-report').textContent = '该 Issue 暂无 Feedback AI 预分析。可确认后发起 Waker 诊断。';
    }
  } catch (error) {
    if (state.current?.requestId !== requestId || !capabilitiesFor().aiAnalysis) return;
    const messages = {
      AI_REPORT_AUTH_REQUIRED: 'Feedback 登录已失效，请完成 qoder-log 登录后重试。',
      AI_REPORT_UNAVAILABLE: 'Feedback AI 预分析暂时不可用，请稍后重试。',
      AI_REPORT_INVALID_RESPONSE: 'Feedback AI 返回格式无法识别，未展示未经核验的内容。',
    };
    $('#ai-report').textContent = messages[error.message] ?? '获取 AI 预分析失败，未发起新的诊断。';
  }
}

async function loadAiAnalysisInline() {
  const report = $('#ai-report-inline');
  if (!capabilitiesFor().aiAnalysis) { report.innerHTML = ''; return; }
  if (!state.current) {
    report.innerHTML = '<p class="muted">请选择 Issue 后查看 AI 预分析。</p>';
    return;
  }
  const requestId = state.current.requestId;
  report.innerHTML = '<p class="muted">正在加载 AI 预分析…</p>';
  try {
    const result = await api(`/api/issues/${requestId}/ai-analysis`);
    if (state.current?.requestId !== requestId || !capabilitiesFor().aiAnalysis) return;
    if (result.available === true) {
      result.status = 'available';
      result.content = (result.reports ?? []).map((report) => report.content ?? '').join('\n\n');
    }
    if (result.status === 'available') {
      report.innerHTML = renderMarkdown(result.content);
    } else {
      report.innerHTML = '<p class="muted">该 Issue 暂无 Feedback AI 预分析。可确认后发起 Waker 诊断。</p>';
    }
  } catch (error) {
    if (state.current?.requestId !== requestId || !capabilitiesFor().aiAnalysis) return;
    const messages = {
      AI_REPORT_AUTH_REQUIRED: 'Feedback 登录已失效，请完成 qoder-log 登录后重试。',
      AI_REPORT_UNAVAILABLE: 'Feedback AI 预分析暂时不可用，请稍后重试。',
      AI_REPORT_INVALID_RESPONSE: 'Feedback AI 返回格式无法识别，未展示未经核验的内容。',
    };
    report.innerHTML = `<p class="muted">${messages[error.message] ?? '获取 AI 预分析失败。'}</p>`;
  }
}

function toggleAiAnalysis() {
  if (!capabilitiesFor().aiAnalysis) return;
  const panel = $('#ai-analysis-panel');
  const button = $('#toggle-ai-analysis');
  const isExpanded = button.getAttribute('aria-expanded') === 'true';
  if (isExpanded) {
    panel.style.display = 'none';
    button.textContent = '展开 AI 预分析';
    button.setAttribute('aria-expanded', 'false');
  } else {
    panel.style.display = 'block';
    button.textContent = '收起 AI 预分析';
    button.setAttribute('aria-expanded', 'true');
  }
}

function similarMarkup(items, selectable) {
  if (!items?.length) return '<p class="muted">暂无相似问题。</p>';
  return items.map((item) => `
    <div class="similar-item">
      <div class="similar-item-main">
        ${selectable ? `<input class="similar-select" type="checkbox" value="${item.requestId}" data-relation="${item.relation}" aria-label="选择相似问题 ${item.requestId}">` : ''}
        <div>
          <button type="button" class="similar-title similar-link" data-similar-id="${item.requestId}" data-markdown-hover="${escapeHtml(item.description)}">${escapeHtml(item.description)}</button>
          <div class="similar-meta">
            <span>${shortId(item.requestId)}</span><span>${escapeHtml(item.version)}</span>
            <span class="relation ${item.relation}">${relationLabels[item.relation] ?? item.relation}</span>
            <span>相似度 ${Math.round(item.score * 100)}%</span>
            <a class="similar-external" href="https://feedback.qoder.alibaba-inc.com/feedback/my-work?issueId=${item.requestId}" target="_blank" rel="noopener noreferrer">原 Feedback ↗</a>
          </div>
        </div>
      </div>
    </div>`).join('');
}

function generateEmail({ announce = false } = {}) {
  if (!state.current || (state.current.capabilities ?? (state.current.projectId || state.health?.bridgeEnabled ? {} : { customerReply: true })).customerReply !== true) return;
  const diagnosis = state.current.diagnosis;
  const description = String(state.current.description ?? '您反馈的问题').replace(/\s+/g, ' ').trim();
  const subjectDescription = description.length > 60 ? `${description.slice(0, 60)}…` : description;
  $('#email-subject').value = `关于「${subjectDescription}」的处理建议`;
  const guidance = diagnosis?.status === 'confirmed'
    ? `我们已完成初步诊断：${diagnosisPresentation(diagnosis).summary}\n\n处理建议：\n1. 请留意本 Feedback 的后续处理进展，我们会在修复或明确解决方案后及时同步。\n2. 在此之前，如问题现象发生变化，请保留现场并补充最新操作时间和错误截图。`
    : '我们目前正在结合现有诊断信息进一步排查，尚未确认最终根因。\n\n处理建议：\n1. 请保留当前问题现场，暂不建议进行可能影响现有环境的操作。\n2. 如问题仍然存在，请通过本 Feedback 补充当前版本、问题发生时间、复现步骤及错误截图。';
  const missing = diagnosis?.missingMaterials?.length
    ? `\n\n为继续定位，请重点补充：${diagnosis.missingMaterials.map((item) => missingMaterialParts(item).material).join('、')}。`
    : '';
  $('#email-body').value = `您好，\n\n感谢您反馈“${description}”问题，对此给您带来的使用困扰，我们深表歉意。\n\n${guidance}${missing}\n\n如上述建议无法解决问题，或您有其他补充，请直接通过本 Feedback 回复，以便我们继续核验。\n\n感谢您的配合与耐心。\n\nQoderWake 产品团队`;
  const message = announce ? '草稿已重新生成，可继续编辑；尚未发送。' : '草稿已生成，可继续编辑；尚未发送。';
  $('#editor-state').textContent = message;
  if (announce) {
    toast(message);
    const button = $('#generate-email');
    button.textContent = '已重新生成';
    clearTimeout(generateEmail.timer);
    generateEmail.timer = setTimeout(() => { button.textContent = '重新生成草稿'; }, 1600);
  }
}

function applyGeneratedEmailDraft(action) {
  const draft = action.businessResult;
  if (!draft || typeof draft.subject !== 'string' || typeof draft.body !== 'string'
    || !state.health.categories.some((item) => item.value === draft.category)) {
    throw new Error('EMAIL_DRAFT_RESULT_INVALID');
  }
  $('#category').value = draft.category;
  $('#email-subject').value = draft.subject;
  $('#email-body').value = draft.body;
  const generatedBySession = draft.source === 'diagnosis_session';
  $('#category-source').textContent = generatedBySession ? '来自原诊断 Session 草稿' : '来自 Feedback AI 草稿';
  $('#editor-state').textContent = generatedBySession
    ? '草稿已由原诊断 Session 生成，可继续编辑；尚未发送。'
    : '草稿已基于 Feedback AI 预分析生成，需人工核对；尚未发送。';
  toast(generatedBySession ? '原诊断 Session 已生成新草稿。' : '已基于 Feedback AI 预分析生成新草稿。');
}

async function waitForEmailDraft(id) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const action = await api(`/api/email-drafts/${id}`);
    if (action.status === 'completed') return action;
    if (['failed', 'unknown'].includes(action.status)) throw new Error(action.errorCode ?? 'EMAIL_DRAFT_RUN_FAILED');
    if (Date.now() >= deadline) throw new Error('EMAIL_DRAFT_TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, ['queued', 'waiting_input'].includes(action.status) ? 5000 : 700));
  }
}

function openDraftInputDialog() {
  if (!state.current || !capabilitiesFor().customerReply || $('#generate-email').disabled) return;
  $('#draft-core-content').value = '';
  $('#draft-input-dialog').showModal();
  $('#draft-core-content').focus();
}

async function confirmDraftInput() {
  $('#draft-input-dialog').close();
  await regenerateEmailDraft({ coreContent: $('#draft-core-content').value.trim() });
}

async function regenerateEmailDraft({ coreContent = '' } = {}) {
  if (!state.current || !capabilitiesFor().customerReply || $('#generate-email').disabled) return;
  const button = $('#generate-email');
  const requestId = state.current.requestId;
  button.disabled = true;
  button.textContent = '生成中…';
  $('#editor-state').textContent = state.current.diagnosis
    ? '正在复用原诊断 Session 结合核心内容生成草稿，现有内容暂未覆盖。'
    : '正在基于 Feedback AI 预分析结合核心内容生成草稿，现有内容暂未覆盖。';
  try {
    const started = await api(`/api/issues/${state.current.requestId}/email-draft`, {
      method: 'POST', body: JSON.stringify({ category: $('#category').value, coreContent }),
    });
    const action = started.status === 'completed' ? started : await waitForEmailDraft(started.id);
    if (state.current?.requestId !== requestId || !capabilitiesFor().customerReply) return;
    applyGeneratedEmailDraft(action);
  } catch (error) {
    if (state.current?.requestId !== requestId || !capabilitiesFor().customerReply) return;
    const messages = {
      AI_REPORT_NOT_FOUND: '该 Issue 暂无 Feedback AI 预分析，无法生成新草稿。',
      AI_REPORT_NOT_USABLE: 'Feedback AI 预分析缺少可用于邮件的内容。',
      CORE_CONTENT_TOO_LONG: '核心处理内容过长（最多 5000 字），请精简后重试。',
      INVALID_CORE_CONTENT: '核心处理内容格式无效，未发起生成。',
      DIAGNOSIS_SESSION_BUSY: '原诊断 Session 正在执行，请完成后再生成草稿。',
      DIAGNOSIS_SESSION_UNAVAILABLE: '原诊断 Session 当前不可用，现有草稿未覆盖。',
      EMAIL_DRAFT_START_UNKNOWN: '草稿请求回执未知，请在原诊断 Session 核验，未重复发送。',
      EMAIL_DRAFT_RUN_UNKNOWN: '草稿结果待核验，请在原诊断 Session 查看。',
      EMAIL_DRAFT_RESULT_INVALID: '诊断 Session 未返回完整草稿，现有内容未覆盖。',
      EMAIL_DRAFT_TIMEOUT: '草稿生成仍在进行，请稍后重试查看结果。',
    };
    const message = messages[error.message] ?? '草稿生成失败，现有内容未覆盖。';
    $('#editor-state').textContent = message;
    toast(message);
  } finally {
    button.disabled = false;
    button.textContent = '重新生成草稿';
  }
}

function renderBugfixSessionLink(action) {
  const present = action?.type === 'dispatch_bugfix';
  const link = $('#open-bugfix-session');
  const available = present && Boolean(action.wakerSessionId);
  link.hidden = !available;
  link.href = available ? `/api/actions/${action.id}/session/open` : '#';
}

function stageTone(status) {
  if (['confirmed', 'fix_ready', 'non_blocking', 'done'].includes(status)) return 'success';
  if (['unresolved', 'blocked', 'blocking', 'failed'].includes(status)) return 'danger';
  if (['running', 'queued'].includes(status)) return 'active';
  if (['attention', 'stale', 'waiting_input', 'unknown'].includes(status)) return 'warning';
  return 'neutral';
}

function bugfixResultMarkup(action) {
  if (!action) return '<p class="muted">尚未下发修复任务。诊断确认根因后可在此发起 Bugfix。</p>';
  const result = action.businessResult;
  const lines = [`<p><strong>状态：${escapeHtml(actionStatusLabels[action.status] ?? action.status)}</strong>（第 ${action.roundNo ?? 1} 轮）</p>`];
  if (action.errorCode) lines.push(`<p class="form-error">状态说明：${escapeHtml(action.errorCode)}</p>`);
  if (result?.outcome === 'blocked') {
    lines.push(`<p class="form-error">修复暂停，需要人工介入：${escapeHtml(result.blockedReason ?? '测试或提交门禁未通过')}</p>`);
  }
  if (result?.outcome === 'fix_ready') {
    lines.push(`<p>修复分支：${escapeHtml(result.branch)}</p>`);
    lines.push(`<p>提交：${(result.commits ?? []).map((item) => escapeHtml(item)).join(', ')}</p>`);
    const mrUrl = typeof safeLink === 'function' ? safeLink(result.mrUrl) : null;
    lines.push(`<p>MR：${mrUrl ? `<a href="${escapeHtml(mrUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(result.mrUrl)}</a>` : escapeHtml(result.mrUrl ?? '未上报')}</p>`);
    if (result.testSummary) lines.push(`<p>测试：${escapeHtml(result.testSummary)}</p>`);
    if (result.gateEvidence?.length) {
      lines.push(`<p>门禁证据：</p><ul>${result.gateEvidence.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`);
    }
  }
  lines.push('<p class="section-hint">仅表示修复 Session 执行与结构化结果，不代表 MR 已合入；worker_reported 仅为 Waker 上报，不代表已发布。</p>');
  return lines.join('');
}

function renderBugfixPanel() {
  const stage = state.pipeline?.stages?.bugfix;
  const status = ['queued', 'waiting_input'].includes(stage?.action?.status) ? stage.action.status : stage?.status;
  $('#bugfix-stage-status').textContent = stageStatusLabels[status] ?? '未开始';
  $('#bugfix-stage-status').className = `status-pill ${stageTone(stage?.status)}`;
  $('#bugfix-content').innerHTML = bugfixResultMarkup(state.current?.bugfixAction ?? null);
  const nextAction = $('#bugfix-primary-action');
  const fixReady = stage?.status === 'fix_ready';
  nextAction.dataset.action = fixReady ? 'dispatch_cr' : 'dispatch_bugfix';
  nextAction.textContent = fixReady ? '下发 CR 任务' : '下发修复任务';
  nextAction.title = fixReady ? '基于当前 MR 发起代码评审' : '基于诊断结果下发修复任务';
}

function crVerdictLabel(verdict) {
  return verdict === 'blocking' ? '阻塞' : verdict === 'non_blocking' ? '未阻塞' : '待核验';
}

function crEntryMarkup(entry) {
  const tone = entry.stale ? 'stale' : entry.verdict === 'blocking' ? 'blocking'
    : entry.verdict === 'non_blocking' ? 'non_blocking' : 'attention';
  const parts = [`<div class="cr-entry${entry.stale ? ' stale' : ''}">`,
    `<div class="cr-entry-head"><strong>第 ${entry.roundNo ?? 1} 轮 · ${crVerdictLabel(entry.verdict)}</strong>`,
    `<span class="status-pill ${stageTone(tone)}">${entry.stale ? '已失效' : escapeHtml(actionStatusLabels[entry.status] ?? entry.status)}</span></div>`];
  if (entry.summary) parts.push(`<p>${escapeHtml(entry.summary)}</p>`);
  if (entry.findings?.length) parts.push(`<ul>${entry.findings.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`);
  const mrUrl = typeof safeLink === 'function' ? safeLink(entry.mrUrl) : null;
  parts.push(`<p class="section-hint">提交 ${escapeHtml(entry.reviewedSha ?? '待核验')}${entry.branch ? ` · ${escapeHtml(entry.branch)}` : ''} · ${formatTime(entry.createdAt)}${entry.mrUrl ? ` · ${mrUrl ? `<a href="${escapeHtml(mrUrl)}" target="_blank" rel="noopener noreferrer">MR 评审页 ↗</a>` : `MR 评审页：${escapeHtml(entry.mrUrl)}`}` : ''}${entry.sessionId ? ` · <a href="/api/actions/${entry.id}/session/open" target="_blank" rel="noopener noreferrer">打开 CR 会话 ↗</a>` : ''}</p>`);
  return `${parts.join('')}</div>`;
}

function renderCrPanel() {
  const history = state.pipeline?.crHistory ?? [];
  const latest = history[0] ?? null;
  const stage = state.pipeline?.stages?.cr;
  const status = ['queued', 'waiting_input'].includes(stage?.action?.status) ? stage.action.status : stage?.status;
  $('#cr-stage-status').textContent = stageStatusLabels[status] ?? '未开始';
  $('#cr-stage-status').className = `status-pill ${stageTone(stage?.status)}`;
  $('#cr-content').innerHTML = latest
    ? crEntryMarkup(latest)
    : '<p class="muted">尚未发起代码评审。最近一次 Bugfix 为 fix_ready（已创建 MR）后可发起 CR。</p>';
  const link = $('#open-cr-session');
  link.hidden = !latest?.sessionId;
  link.href = latest?.sessionId ? `/api/actions/${latest.id}/session/open` : '#';
  $('#cr-history').innerHTML = history.length
    ? history.map((entry) => crEntryMarkup(entry)).join('')
    : '<p class="muted">暂无历史 CR 记录。</p>';
}

function renderDonePanel() {
  const done = state.pipeline?.stages?.done;
  $('#done-stage-status').textContent = stageStatusLabels[done?.status] ?? '未开始';
  $('#done-stage-status').className = `status-pill ${stageTone(done?.status)}`;
  const action = done?.action;
  if (!action) {
    $('#done-content').innerHTML = state.health?.bridgeEnabled
      ? '<p class="muted">尚未人工验收。最新 CR 未阻塞且匹配当前修复后，可预览并确认内部验收；不会关闭源任务。</p>'
      : '<p class="muted">尚未完成结束动作。邮件发送并核验完结后，此处展示回执。</p>';
    return;
  }
  const lines = [`<p><strong>${escapeHtml(actionLabels[action.type] ?? '结束动作')} · ${escapeHtml(actionStatusLabels[action.status] ?? action.status)}</strong></p>`];
  if (action.acceptance) {
    lines.push('<p>内部人工验收：已验收；源任务未由此关闭，不代表 MR 合入或发布。</p>');
  }
  if (action.email) {
    lines.push(`<p>邮件：已发送并核验（记录 ${escapeHtml(action.email.recordId)}，场景 ${escapeHtml(action.email.scene ?? '—')}）</p>`);
  }
  if (action.completion) {
    lines.push(`<p>Issue 完结：${action.completion.status === 'resolved' ? '已完结并核验' : '尚未确认完结（不会重发邮件或重复关闭）'}</p>`);
  }
  if (action.targets?.length) {
    lines.push(`<ul>${action.targets.map((item) => `<li>${escapeHtml(item.requestId)}：${escapeHtml(item.issueStatus)}</li>`).join('')}</ul>`);
  }
  $('#done-content').innerHTML = lines.join('');
}

function renderDiagnosisPanel() {
  const issue = state.current;
  if (!issue) return;
  const stale = issue.diagnosis?.stale === true || state.pipeline?.stages?.diagnosis?.status === 'stale';
  const diagnosing = issue.activeAction?.type === 'diagnose_issue' && ['queued', 'executing', 'waiting_input', 'unknown'].includes(issue.activeAction.status);
  $('#diagnosis-status').textContent = stale ? '历史诊断已失效' : diagnosing ? actionStatusLabels[issue.activeAction.status] ?? '诊断中' : statusLabels[issue.diagnosis?.status] ?? '未诊断';
  $('#diagnosis-status').className = `status-pill ${stale ? 'warning' : diagnosing ? 'active' : issue.diagnosis?.status ?? ''}`;
  $('#diagnosis-content').innerHTML = !issue.diagnosis && !capabilitiesFor(issue).aiAnalysis
    ? '<p class="muted">尚未生成 Waker 诊断结果。可预览确认后交给诊断 Waker 分析。</p>' : diagnosisMarkup(issue.diagnosis, { feedback: capabilitiesFor(issue).feedback, stale });
}

function renderPipeline() {
  const pipeline = state.pipeline;
  renderDiagnosisPanel();
  $$('.pipeline-node').forEach((node) => {
    const stage = node.dataset.stage;
    const stageAction = pipeline?.stages?.[stage]?.action;
    const status = ['queued', 'waiting_input'].includes(stageAction?.status)
      ? stageAction.status : pipeline?.stages?.[stage]?.status ?? 'not_started';
    const pill = $(`#stage-${stage}-status`);
    pill.textContent = stage === 'intake' ? '' : stageStatusLabels[status] ?? status;
    pill.className = `pipeline-node-status ${stageTone(status)}`;
    node.classList.toggle('active', state.stage === stage);
  });
  for (const stage of ['intake', 'diagnosis', 'bugfix', 'cr', 'done']) {
    $(`#panel-${stage}`).hidden = state.stage !== stage;
  }
  const bugfixBtn = $('#goto-bugfix');
  const hasConfirmedDiagnosis = state.current?.diagnosis?.status === 'confirmed' && state.current.diagnosis.stale !== true && pipeline?.stages?.diagnosis?.status !== 'stale';
  bugfixBtn.disabled = !hasConfirmedDiagnosis;
  bugfixBtn.title = hasConfirmedDiagnosis
    ? '基于诊断结果下发修复任务'
    : '诊断未确定根因，建议先完成诊断再下发修复';
  renderBugfixPanel();
  renderCrPanel();
  renderDonePanel();
  renderActiveTask(state.current?.activeAction ?? null);
  const acceptance = $('#accept-task');
  acceptance.hidden = !capabilitiesFor().acceptTask;
  acceptance.disabled = acceptance.disabled || pipeline?.stages?.cr?.status !== 'non_blocking' || pipeline?.stages?.done?.status === 'done';
  acceptance.title = pipeline?.stages?.done?.status === 'done' ? '当前评审已人工验收' : '需最新 CR 未阻塞且匹配当前修复；仅内部验收，不关闭源任务';
}

async function refreshPipeline() {
  const requestId = state.current?.requestId;
  if (!requestId) return;
  const pipeline = await api(`/api/issues/${requestId}/pipeline`);
  if (state.current?.requestId !== requestId) return;
  state.pipeline = pipeline;
  renderPipeline();
}

function renderActiveTask(action) {
  const active = ['queued', 'executing', 'waiting_input', 'unknown'].includes(action?.status);
  const indicator = $('#active-task-indicator');
  const session = $('#active-task-session');
  indicator.hidden = !active;
  session.hidden = !active;
  if (active) {
    indicator.className = `active-task-indicator ${action.status}`;
    indicator.textContent = `${actionLabels[action.type] ?? '任务'} · ${actionStatusLabels[action.status] ?? action.status}`;
    session.textContent = action.wakerSessionId
      ? `Waker 会话：${shortId(action.wakerSessionId)}${action.status === 'waiting_input' ? ' · 请在原会话补充输入' : ''}`
      : action.status === 'queued' ? '等待 Waker 领取，尚无 Session；不会重复下发'
        : action.status === 'waiting_input' ? '等待 Waker 输入，尚无 Session；不会重建'
          : action.status === 'unknown' ? '结果待核验，尚无 Session；不会重建'
            : state.health?.bridgeEnabled ? '等待 Waker 上报 Session' : '正在创建 Waker 会话';
  } else {
    indicator.textContent = '';
    session.textContent = '';
  }
  const transferred = isLiveTransferred(state.current);
  $$('[data-action]').forEach((button) => {
    button.disabled = transferred || (active && button.dataset.action === action.type);
    button.disabled ||= !actionAllowed(button.dataset.action);
    if (button.dataset.action === 'dispatch_bugfix') button.disabled ||= state.current?.diagnosis?.stale === true || state.pipeline?.stages?.diagnosis?.status === 'stale';
    if (button.dataset.action === 'accept_task') button.disabled ||= state.pipeline?.stages?.cr?.status !== 'non_blocking' || state.pipeline?.stages?.done?.status === 'done';
    button.title = transferred ? '当前 Issue 已转派，不能继续执行处理动作' : active && button.dataset.action === action.type ? '已有动作，等待原动作回执；不会重复确认' : '';
  });
  const diagnoseButton = $('[data-action="diagnose_issue"]');
  if (active && action.type === 'diagnose_issue') {
    diagnoseButton.textContent = '诊断进行中';
    state.issues = state.issues.map((item) => item.requestId === action.primaryIssueId
      ? { ...item, diagnosisStatus: 'active' } : item);
    renderList();
  } else if (state.current) {
    diagnoseButton.textContent = state.current.diagnosis ? '继续诊断' : '发起诊断';
  }
  renderActionEntry(action);
}

function renderActionEntry(activeAction) {
  const select = $('#action-select');
  const button = $('#open-selected-action');
  const transferred = isLiveTransferred(state.current);
  const active = ['queued', 'executing', 'waiting_input', 'unknown'].includes(activeAction?.status);
  const selected = select.value;
  select.disabled = !state.current || transferred;
  button.disabled = !state.current || transferred || !selected || (active && selected === activeAction.type);
  button.disabled ||= !actionAllowed(selected);
  button.textContent = active && selected === activeAction.type ? actionStatusLabels[activeAction.status] ?? '待核验' : '执行';
}

function renderUserDetails(issue) {
  if (issue.projectId || issue.source || state.health?.bridgeEnabled || issue.capabilities?.feedback === false) {
    const url = originalLink(issue);
    const values = [`项目 ${issue.projectName ?? issue.product ?? '—'}`, `来源 ${issue.source ?? '—'}`, `外部 ID ${issue.externalId ?? '—'}`, `负责人 ${issue.assignee ?? issue.userName ?? '未分配'}`, `上报时间 ${formatTime(issue.createdAt)}`];
    $('#detail-meta').innerHTML = values.map((value) => `<span>${escapeHtml(value)}</span>`).join('')
      + `<span class="issue-id-chip">内部 ID ${escapeHtml(issue.requestId)}${url ? `<a class="issue-original-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="查看来源原任务">↗</a>` : ''}</span>`;
    return;
  }
  const userId = userIdFor(issue);
  const values = [
    `用户 ${userNameLabel(issue)}`, issue.requestId, `${issue.product} ${issue.version}`, `上报时间 ${formatTime(issue.createdAt)}`,
  ];
  const chips = values.map((value) => `<span>${escapeHtml(value)}</span>`);
  const issueIdChip = `<span class="issue-id-chip">${escapeHtml(issue.requestId)}<a class="issue-original-link" href="https://feedback.qoder.alibaba-inc.com/issue/${encodeURIComponent(issue.requestId)}" target="_blank" rel="noopener noreferrer" title="查看原始 Feedback 页面" aria-label="查看原始 Feedback 页面">↗</a></span>`;
  $('#detail-meta').innerHTML = chips[0] + contentUserTag(issue) + issueIdChip + chips.slice(2).join('');
  $('#detail-meta span:first-child').title = `用户名称：${userNameLabel(issue)}；用户 ID：${userId ?? '暂不可用'}`;
  if (issue.originalUrl) {
    const link = $('.issue-original-link');
    const url = safeLink(issue.originalUrl);
    if (url) link.href = url;
    else link.remove();
  }
}

function renderCapabilities(issue) {
  const capabilities = capabilitiesFor(issue);
  $('.email-card').hidden = !capabilities.customerReply;
  $('#toggle-ai-analysis').hidden = !capabilities.aiAnalysis;
  $('#ai-analysis-panel').hidden = !capabilities.aiAnalysis;
  $('#similar-section').hidden = !capabilities.similarIssues;
  $('#bridge-verification-hint').hidden = !state.health?.bridgeEnabled;
  $('#intake-title').textContent = capabilities.feedback ? '原始 Feedback 与处理入口' : '原始任务与处理入口';
  if (!capabilities.customerReply) {
    $('#email-subject').value = '';
    $('#email-body').value = '';
  }
  if (!capabilities.aiAnalysis) {
    $('#ai-report-inline').textContent = '';
    if ($('#ai-dialog').open) $('#ai-dialog').close();
  }
  for (const option of $('#action-select').options) {
    option.hidden = !actionAllowed(option.value);
    option.disabled = option.hidden;
  }
  const sync = $('#sync-issue');
  sync.title = state.health?.bridgeEnabled ? '仅重读 Waker 已上报快照，不重新查询来源' : '重新读取 Feedback 实时状态';
  sync.textContent = state.health?.bridgeEnabled ? '↻ 重读快照' : '↻ 刷新状态';
}

async function selectIssue(requestId, { stage } = {}) {
  const seq = ++state.selectSeq;
  state.pendingIssueId = requestId;
  state.pendingAction = null;
  if ($('#confirm-dialog').open) $('#confirm-dialog').close();
  const [issue, pipeline] = await Promise.all([
    api(`/api/issues/${requestId}`),
    api(`/api/issues/${requestId}/pipeline`),
  ]);
  if (seq !== state.selectSeq) return;
  hideMarkdownHover();
  state.current = issue;
  state.pipeline = pipeline;
  state.stage = stage ?? pipeline.activeStage ?? 'intake';
  $('#empty-state').hidden = true;
  $('#issue-detail').hidden = false;
  $('#action-select').value = 'reply_email';
  renderCapabilities(issue);
  $('.detail-scroll').scrollTop = 0;
  $('#detail-description').textContent = issue.title ?? issue.description;
  $('#detail-description').dataset.markdownHover = issue.description;
  renderLiveIssue(issue);
  renderUserDetails(issue);
  const diagnosing = issue.activeAction?.type === 'diagnose_issue' && ['queued', 'executing', 'waiting_input', 'unknown'].includes(issue.activeAction.status);
  $('[data-action="diagnose_issue"]').textContent = diagnosing ? '诊断进行中' : issue.diagnosis ? '继续诊断' : '发起诊断';
  const sessionLink = $('#open-diagnosis-session');
  const diagnosisSessionId = issue.diagnosis?.sessionId
    ?? (issue.activeAction?.type === 'diagnose_issue' ? issue.activeAction.wakerSessionId : null);
  sessionLink.hidden = !diagnosisSessionId;
  sessionLink.href = diagnosisSessionId ? `/api/issues/${issue.requestId}/diagnosis-session/open` : '#';
  renderBugfixSessionLink(issue.bugfixAction);
  const diagnosisCategory = state.health.categories.some((item) => item.value === issue.diagnosis?.category)
    ? issue.diagnosis.category : null;
  $('#category').value = diagnosisCategory ?? 'CODE_DEFECT';
  $('#category-source').textContent = diagnosisCategory
    ? '来自 Waker 诊断，可人工修改'
    : issue.diagnosis ? '诊断未提供分类，人工选择' : '人工选择（默认代码缺陷）';
  $('#similar-current').innerHTML = capabilitiesFor(issue).similarIssues ? similarMarkup(issue.similarCurrentUser, true) : '';
  $('#similar-other').innerHTML = capabilitiesFor(issue).similarIssues ? similarMarkup(issue.similarOtherUsers, false) : '';
  $$('[data-similar-id]').forEach((button) => button.addEventListener('click', async () => {
    try {
      await selectIssue(button.dataset.similarId);
    } catch (error) { toast(error.message); }
  }));
  if (capabilitiesFor(issue).customerReply) generateEmail();
  if (capabilitiesFor(issue).aiAnalysis) loadAiAnalysisInline();
  renderPipeline();
  renderList();
  await acknowledgeIssueUpdates(requestId, issue.updateEventKeys);
  if (issue.activeAction) {
    renderActionResult(issue.activeAction);
    pollAction(issue.activeAction.id);
  } else {
    $('#action-result').hidden = true;
    renderActiveTask(null);
  }
}

function applyIssueSync(result) {
  const requestId = result.liveIssue.requestId;
  const identity = result.userId ? {
    userId: result.userId, userName: result.userName, isContentUser: result.isContentUser,
  } : {};
  const item = state.issues.find((entry) => entry.requestId === requestId);
  if (item) Object.assign(item, { liveIssue: result.liveIssue, ...identity });
  if (state.current?.requestId === requestId) {
    Object.assign(state.current, { liveIssue: result.liveIssue, ...identity });
    renderLiveIssue(state.current);
    renderUserDetails(state.current);
    renderActiveTask(state.current.activeAction ?? null);
  }
  renderList();
  return result.liveIssue;
}

async function syncIssue(requestId) {
  const result = await api(`/api/issues/${requestId}/sync`, { method: 'POST' });
  return applyIssueSync(result);
}

async function syncCurrentIssue() {
  if (!state.current || $('#sync-issue').disabled) return;
  const button = $('#sync-issue');
  button.disabled = true;
  button.textContent = '同步中…';
  try {
    const liveIssue = await syncIssue(state.current.requestId);
    const hint = isLiveResolved({ liveIssue }) ? '，已移出未处理列表'
      : isLiveTransferred({ liveIssue }) ? '，已转派，已移出未处理列表'
        : liveIssue.assignedToWorkNo ? '' : '，归属待核验';
    if (state.health?.bridgeEnabled || state.health?.feedbackMode === 'bridge') {
      toast(`已重读 Waker 上报快照：${liveStatusLabel(liveIssue)}；未重新查询来源，不代表最新状态。`);
    } else {
      toast(`Feedback 状态已同步：${liveStatusLabel(liveIssue)}${hint}`);
    }
  } catch (error) {
    toast(`同步失败，未更新当前状态：${error.message}`);
  } finally {
    button.disabled = false;
    button.textContent = '↻ 刷新状态';
    if (state.health?.bridgeEnabled) button.textContent = '↻ 重读快照';
  }
}

async function syncClosedActionTargets(action) {
  const results = await Promise.all(action.targetIds.map(async (requestId) => {
    try {
      const liveIssue = await syncIssue(requestId);
      return isLiveResolved({ liveIssue }) ? 'resolved' : 'open';
    } catch {
      return 'failed';
    }
  }));
  const resolved = results.filter((status) => status === 'resolved').length;
  const failed = results.filter((status) => status === 'failed').length;
  toast(`关闭动作回查完成：${resolved}/${results.length} 个 Issue 已确认完结${failed ? `，${failed} 个回查失败` : ''}`);
}

function selectedSimilar() {
  return $$('.similar-select:checked').map((input) => input.value);
}

function actionInput(type, { duplicateOfIssueId } = {}) {
  const current = state.current;
  if (state.health?.bridgeEnabled) {
    return { type, primaryIssueId: current.requestId, targetIds: [current.requestId], payload: {
      diagnosisSummary: current.diagnosis ? diagnosisPresentation(current.diagnosis).summary : '',
      ...(type === 'reply_email' && capabilitiesFor(current).customerReply ? {
        category: $('#category').value, emailSubject: $('#email-subject').value, emailBody: $('#email-body').value,
      } : {}),
    } };
  }
  const duplicates = type === 'close_duplicates';
  const targetIds = [current.requestId, ...(duplicates || type === 'close_dws' ? selectedSimilar() : [])];
  return {
    type,
    primaryIssueId: current.requestId,
    targetIds: [...new Set(targetIds)],
    payload: {
      category: $('#category').value,
      emailSubject: $('#email-subject').value,
      emailBody: $('#email-body').value,
      diagnosisSummary: current.diagnosis
        ? `根因：${diagnosisPresentation(current.diagnosis).summary}\n证据：${(current.diagnosis.evidence ?? []).join('；')}\n缺失材料：${(current.diagnosis.missingMaterials ?? []).map((item) => missingMaterialParts(item).material).join('；')}\n诊断会话：${current.diagnosis.sessionId ?? '未创建'}`
        : '',
      relationConfirmed: true,
      dwsConfirmed: true,
      completeIssue: ['reply_email', 'close_duplicates'].includes(type),
      ...(type === 'close_as_duplicate' ? { duplicateOfIssueId } : {}),
    },
  };
}

function confirmationText(type, input, preview) {
  const lines = [`主 Issue：${input.primaryIssueId}`, `目标数量：${input.targetIds.length}`, '', '目标 Issue：', ...input.targetIds];
  if (type === 'diagnose_issue') {
    lines.push('', '执行方式：复用已有诊断 Session 或创建一个新 Session，由诊断 Waker 只读分析。', '修复去重：必须核验 main 及近期提交/修复分支是否已覆盖当前问题，并记录对应提交与发布证据。', '不会修改 Issue、源码或权限，不会发送客户邮件。');
  }
  if (['close_duplicates', 'reply_email'].includes(type)) {
    lines.push('', `分类：${$('#category').selectedOptions[0].textContent}`, `标题：${input.payload.emailSubject}`, '', '正文：', input.payload.emailBody,
      '', '业务结果要求：邮件发送成功并独立核验，且主 Issue 已完结并回查。');
  }
  if (type === 'close_as_duplicate') {
    lines.push('', `当前重复 Issue：${input.primaryIssueId}`, `重复目标 Issue：${input.payload.duplicateOfIssueId}`,
      `目标实时状态：${preview.duplicateTarget?.issueStatus ?? '已核验存在'}`,
      `无需回复原因：与 Feedback ${input.payload.duplicateOfIssueId} 重复`,
      '执行影响：仅将当前 Issue 标记为无需回复并完结；不发送邮件，不修改或完结重复目标 Issue。');
  }
  if (type === 'close_dws') lines.push('', '无需回复原因：已通过钉钉完成沟通；本动作不发送邮件。');
  if (type === 'dispatch_bugfix') {
    lines.push('', '执行方式：基于设置的基础分支新建修复分支。是否允许自动 push 并创建 MR（不合入），仍需独立权限及门禁确认；项目配置不是自动授权。', input.payload.diagnosisSummary);
  }
  if (type === 'dispatch_cr') {
    lines.push('', '执行方式：CR Waker 只读评审 MR 与诊断背景，不修改代码、不推送、不合入。',
      `MR：${preview.payload?.mrUrl ?? '待核验'}`, `修复分支：${preview.payload?.branch ?? '待核验'}`);
  }
  if (state.health?.bridgeEnabled) {
    lines.push('', `项目：${state.current.projectName ?? '—'} · 来源：${state.current.source ?? '—'} · 外部 ID：${state.current.externalId ?? '—'}`,
      'worker_reported：结果仅由 Waker 上报，不代表 MR 合入或发布。');
    if (type === 'reply_email') {
      return lines.concat('客户邮件是可选业务动作；发送和源任务完结均须独立核验，不等同于内部人工验收。').join('\n');
    }
  }
  if (type === 'accept_task') {
    lines.push('', '人工验收：仅在最新 CR 为 non_blocking 且匹配当前修复后记录内部验收。', '不表示源任务已关闭，不表示 MR 已合入或已发布；不会发送邮件。');
  }
  return lines.join('\n');
}

async function openAction(type, { duplicateOfIssueId } = {}) {
  if (!state.current || !actionAllowed(type)) return;
  const requestId = state.current.requestId;
  const existing = state.current.activeAction?.type === type ? state.current.activeAction : null;
  if (existing && ['queued', 'executing', 'waiting_input', 'unknown'].includes(existing.status)) {
    renderActionResult(existing);
    pollAction(existing.id);
    toast('已有动作，等待原动作回执；不会重复确认或重建 Session。');
    return;
  }
  const key = `${requestId}:${type}`;
  if (state.openingActions.has(key) || state.pendingAction?.primaryIssueId === requestId && state.pendingAction.type === type) return;
  if (isLiveTransferred(state.current)) {
    toast('当前 Issue 已转派，不能继续执行处理动作。');
    return;
  }
  if (type === 'close_as_duplicate' && !duplicateOfIssueId) {
    $('#duplicate-target-error').hidden = true;
    $('#duplicate-dialog').showModal();
    $('#duplicate-target-id').focus();
    return;
  }
  state.openingActions.add(key);
  try {
    const input = actionInput(type, { duplicateOfIssueId });
    const preview = await api('/api/actions/preview', { method: 'POST', body: JSON.stringify(input) });
    if (state.current?.requestId !== requestId || state.pendingIssueId !== requestId) return;
    state.pendingAction = preview.status === 'previewed' ? preview : null;
    if (type === 'close_as_duplicate') $('#duplicate-dialog').close();
    if (preview.status !== 'previewed') {
      if (type === 'diagnose_issue' && preview.status === 'completed') {
        await selectIssue(preview.primaryIssueId);
        await loadIssues();
        renderActionResult(preview);
        toast('诊断结果已恢复，未重复发起诊断。');
        return;
      }
      renderActionResult(preview);
      if (['queued', 'executing', 'waiting_input', 'unknown'].includes(preview.status)) pollAction(preview.id);
      if (type === 'diagnose_issue' && preview.status === 'unknown') {
        toast('已有诊断动作结果待核验，可重新核验，不会重复发起。');
      }
      return;
    }
    $('#confirm-title').textContent = actionLabels[type];
    $('#confirm-content').textContent = confirmationText(type, { ...input, payload: { ...input.payload, ...preview.payload } }, preview);
    $('#confirm-action').disabled = false;
    $('#confirm-dialog').showModal();
  } catch (error) {
    if (type === 'close_as_duplicate') {
      const messages = {
        INVALID_DUPLICATE_TARGET: '请输入与当前 Issue 不同的完整 32 位目标 Issue ID。',
        DUPLICATE_TARGET_NOT_FOUND: '目标 Issue 不存在或暂时无法核验，请检查 ID 后重试。',
      };
      const element = $('#duplicate-target-error');
      element.textContent = messages[error.message] ?? `核验失败：${error.message}`;
      element.hidden = false;
    } else {
      const messages = {
        BUGFIX_FIX_READY_REQUIRED: '需要最近一次 Bugfix 已完成且为 fix_ready（已创建 MR）后才能发起 CR。',
        CR_WAKER_UNAVAILABLE: 'CR Waker 未配置，请先在设置中确认 CR Waker ID。',
        CURRENT_CR_REQUIRED: '人工验收需最新 CR 未阻塞，且与当前修复提交匹配。',
        WAKER_NOT_CONFIGURED: '请先在项目设置中配置对应 Waker 角色。',
        REPOSITORY_SCOPE_REQUIRED: '请先配置仓库 URL、项目引用及授权路径范围。',
        PREVIEW_CONFIG_CHANGED: '项目或任务已变化，请重新预览。',
      };
      toast(messages[error.message] ?? error.message);
    }
  } finally {
    state.openingActions.delete(key);
  }
}

async function previewDuplicateAction() {
  if (!state.current) return;
  const duplicateOfIssueId = $('#duplicate-target-id').value.trim();
  const element = $('#duplicate-target-error');
  if (!/^[a-f0-9]{32}$/.test(duplicateOfIssueId) || duplicateOfIssueId === state.current.requestId) {
    element.textContent = '请输入与当前 Issue 不同的完整 32 位目标 Issue ID。';
    element.hidden = false;
    return;
  }
  element.hidden = true;
  const button = $('#duplicate-preview');
  button.disabled = true;
  button.textContent = '核验中…';
  try {
    await openAction('close_as_duplicate', { duplicateOfIssueId });
  } finally {
    button.disabled = false;
    button.textContent = '核验并预览';
  }
}

async function confirmAction() {
  const action = state.pendingAction;
  if (!action || $('#confirm-action').disabled || state.current?.requestId !== action.primaryIssueId) return;
  $('#confirm-action').disabled = true;
  $('#confirm-dialog').close();
  state.pendingAction = null;
  renderActionResult({ ...action, status: 'executing' });
  try {
    const result = await api(`/api/actions/${action.id}/confirm`, {
      method: 'POST', body: JSON.stringify({ confirmedByUser: true }),
    });
    renderActionResult(result);
    await refreshPipeline();
    pollAction(action.id);
  } catch (error) {
    toast(error.message);
    renderActionResult(action);
  }
}

function renderActionResult(action) {
  if (state.current?.requestId !== action.primaryIssueId) return;
  if (['queued', 'executing', 'waiting_input', 'unknown'].includes(action.status)) state.current.activeAction = action;
  else if (state.current.activeAction?.id === action.id) state.current.activeAction = null;
  renderActiveTask(state.current.activeAction ?? action);
  if (action.type === 'dispatch_bugfix') {
    state.current.bugfixAction = action;
    renderBugfixSessionLink(action);
  }
  const element = $('#action-result');
  const business = action.businessResult;
  const recoverDiagnosis = action.type === 'diagnose_issue' && action.status === 'unknown'
    && action.errorCode === 'WAKER_RUN_UNKNOWN' && action.wakerSessionId;
  element.hidden = false;
  element.innerHTML = `<strong>${escapeHtml(actionLabels[action.type])} · ${escapeHtml(actionStatusLabels[action.status] ?? action.status)}</strong><br>
    动作 ID：${escapeHtml(action.id)}<br>Waker 会话：${escapeHtml(action.wakerSessionId ?? '尚未创建')}<br>
    ${action.diagnosisResult ? `诊断结论：${escapeHtml(diagnosisPresentation(action.diagnosisResult).summary)}<br>` : ''}
    ${business?.acceptance ? '内部人工验收：已验收；不关闭源任务，不代表合入或发布。<br>' : ''}
    ${action.progress ? `进展：${escapeHtml(action.progress)}<br>` : ''}
    ${state.health?.bridgeEnabled ? 'worker_reported：仅 Waker 上报，不代表 MR 合入或发布。<br>' : ''}
    ${business?.email ? `邮件：${business.email.status === 'reported_sent' ? 'Waker 上报已发送，待独立核验' : '已发送并核验'}（记录 ${escapeHtml(business.email.recordId)}）<br>` : ''}
    ${business?.completion ? `Issue 完结：${business.completion.status === 'resolved' ? '已完结并核验' : ['reply_email', 'close_duplicates'].includes(action.type) ? '尚未确认，不能重发邮件' : '尚未确认完结，不会重复关闭'}<br>` : ''}
    ${action.errorCode ? `状态说明：${escapeHtml(action.errorCode)}` : '预览与执行使用同一内容哈希，未触发其他 Issue。'}
    ${recoverDiagnosis ? `<div class="action-recovery"><button id="verify-diagnosis-result" type="button" class="secondary-button">重新核验诊断结果</button><a href="/api/issues/${action.primaryIssueId}/diagnosis-session/open" target="_blank" rel="noopener" class="secondary-button session-link">打开诊断会话</a><span>仅核验原 Session，不会重复发起诊断。</span></div>` : ''}`;
  if (recoverDiagnosis) $('#verify-diagnosis-result').addEventListener('click', () => verifyDiagnosisResult(action.id));
}

async function verifyDiagnosisResult(id) {
  const button = $('#verify-diagnosis-result');
  if (!button || button.disabled) return;
  button.disabled = true;
  button.textContent = '核验中…';
  try {
    const action = await api(`/api/actions/${id}`);
    if (action.type === 'diagnose_issue' && action.status === 'completed') {
      await selectIssue(action.primaryIssueId);
      await loadIssues();
      toast('诊断结果已恢复，未重复发起诊断。');
    } else {
      renderActionResult(action);
      toast('原 Session 结果仍待核验，未重复发起诊断。');
    }
  } catch (error) {
    toast(error.message);
  } finally {
    const current = $('#verify-diagnosis-result');
    if (current) {
      current.disabled = false;
      current.textContent = '重新核验诊断结果';
    }
  }
}

async function pollAction(id) {
  if (state.authRequired || state.pollingActions.has(id)) return;
  state.pollTimers ??= new Map();
  state.observedActions ??= new Map();
  if (state.pollTimers.has(id)) {
    if (typeof clearTimeout === 'function') clearTimeout(state.pollTimers.get(id));
    state.pollTimers.delete(id);
  }
  state.pollingActions.add(id);
  try {
    const action = await api(`/api/actions/${id}`);
    const signature = JSON.stringify([action.status, action.errorCode, action.businessResult, action.diagnosisResult, action.wakerSessionId]);
    const changed = state.observedActions.get(id) !== signature;
    state.observedActions.set(id, signature);
    if (changed) {
      if (action.type === 'diagnose_issue' && action.status === 'completed'
        && (state.pendingIssueId ?? state.current?.requestId) === action.primaryIssueId) {
        await selectIssue(action.primaryIssueId);
        toast(state.current?.capabilities?.customerReply === false ? '诊断结果已回流。' : '诊断结果已回流，邮件草稿已同步更新。');
      }
      if (['close_dws', 'close_duplicates', 'close_as_duplicate'].includes(action.type) && action.status === 'completed') {
        await syncClosedActionTargets(action);
      }
    }
    renderActionResult(action);
    if (changed) {
      if (['completed', 'failed', 'unknown', 'partial_email_sent'].includes(action.status)) {
        await loadIssues();
        await refreshPipeline();
      } else {
        await refreshPipeline();
      }
    }
    let delay = null;
    if (action.status === 'executing') delay = state.health?.bridgeEnabled ? 5000 : 700;
    else if (['queued', 'waiting_input'].includes(action.status)) delay = 5000;
    else if (action.status === 'unknown' && ((action.errorCode === 'WAKER_RUN_UNKNOWN' && action.wakerSessionId) || state.health?.bridgeEnabled)) delay = 5000;
    if (delay !== null) {
      const timer = setTimeout(() => { state.pollTimers.delete(id); pollAction(id); }, delay);
      state.pollTimers.set(id, timer);
    }
  } catch (error) {
    toast(error.message);
  } finally {
    state.pollingActions.delete(id);
  }
}

async function loadHealth() {
  state.health = await api('/api/health');
  if (state.health.bridgeEnabled) {
    document.title = 'Waker 任务协作工作台';
    $('.topbar-title .eyebrow').textContent = 'Waker Dashboard';
  }
  $('#category').innerHTML = state.health.categories.map((item) => `<option value="${escapeHtml(item.value)}" ${item.value === 'CODE_DEFECT' ? 'selected' : ''}>${escapeHtml(item.label)}</option>`).join('');
  renderSnapshot(state.health.snapshot);
}

async function loadIssues() {
  const result = await api('/api/issues');
  state.issues = result.items;
  renderList();
  loadUserIdentities();
}

async function loadUserIdentities() {
  if (state.loadingUsers) return;
  const queue = state.issues.filter((item) => capabilitiesFor(item).userIdentity && !item.userName && !item.userIdUnavailable);
  if (!queue.length) return;
  state.loadingUsers = true;
  try {
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const item = queue.shift();
        try {
          const result = await api(`/api/issues/${item.requestId}/user-id`);
          item.userId = result.userId;
          item.userName = result.userName;
          item.isContentUser = result.isContentUser;
        } catch {
          item.userIdUnavailable = true;
        }
        renderList();
      }
    });
    await Promise.all(workers);
  } finally {
    state.loadingUsers = false;
  }
}

async function loadProjects() {
  if (!state.health?.bridgeEnabled) return;
  const result = await api('/api/projects');
  state.projects = result.items;
  const options = state.projects.map((project) => `<option value="${escapeHtml(project.id)}">${escapeHtml(project.name)}</option>`).join('');
  $('#project-filter-label').hidden = false;
  $('#project-filter').innerHTML = '<option value="">全部项目</option>' + options;
  $('#project-filter').value = state.projectFilter;
  $('#setting-project').innerHTML = '<option value="">新建项目</option>' + options;
}

function switchProject(projectId) {
  state.projectFilter = projectId;
  $('#project-filter').value = projectId;
  if (state.current && projectId && state.current.projectId !== projectId) {
    ++state.selectSeq;
    state.current = null;
    state.pendingIssueId = null;
    state.pipeline = null;
    state.pendingAction = null;
    if ($('#confirm-dialog').open) $('#confirm-dialog').close();
    $('#issue-detail').hidden = true;
    $('#empty-state').hidden = false;
  }
  renderList();
}

function renderSourceFeatures() {
  const feedback = $('#project-source-type').value === 'feedback';
  $('#feedback-features').hidden = !feedback;
  $('#project-customer-reply').disabled = !feedback;
  $('#project-ai-analysis').disabled = !feedback;
  if (!feedback) {
    $('#project-customer-reply').checked = false;
    $('#project-ai-analysis').checked = false;
  }
}

function editProject(project = null) {
  state.editingProject = project;
  $('#setting-project').value = project?.id ?? '';
  $('#project-name').value = project?.name ?? '';
  $('#project-source-type').value = project?.source.type ?? 'manual';
  $('#project-source-instance').value = project?.source.instance ?? '';
  $('#project-source-scope').value = project?.source.scope ?? '';
  for (const selector of ['#project-source-type', '#project-source-instance', '#project-source-scope']) $(selector).disabled = Boolean(project);
  $('#project-customer-reply').checked = project?.source.features.customerReply ?? false;
  $('#project-ai-analysis').checked = project?.source.features.aiAnalysis ?? false;
  $('#project-repo-url').value = project?.repository.url ?? '';
  $('#project-ref').value = project?.repository.projectRef ?? '';
  $('#project-base-branch').value = project?.repository.baseBranch ?? 'main';
  $('#project-allowed-paths').value = JSON.stringify(project?.repository.allowedPaths ?? [], null, 2);
  $('#project-tests').value = JSON.stringify(project?.repository.tests ?? [], null, 2);
  for (const role of ['diagnosis', 'bugfix', 'cr', 'collector', 'verifier', 'notification']) $(`#project-role-${role}`).value = project?.roles[role] ?? '';
  $('#project-notifications-enabled').checked = project?.notifications.enabled ?? false;
  $('#project-notification-recipients').value = JSON.stringify(project?.notifications.recipients ?? [], null, 2);
  $('#project-settings-error').hidden = true;
  renderSourceFeatures();
}

function projectConfigInput() {
  const array = (selector, label) => {
    let value;
    try { value = JSON.parse($(selector).value); } catch { throw new Error(`${label}必须为有效 JSON 数组`); }
    if (!Array.isArray(value)) throw new Error(`${label}必须为 JSON 数组`);
    return value;
  };
  const project = state.editingProject;
  const sourceType = project?.source.type ?? $('#project-source-type').value;
  return {
    name: $('#project-name').value.trim(),
    source: { type: sourceType, instance: project?.source.instance ?? $('#project-source-instance').value.trim(),
      scope: project?.source.scope ?? $('#project-source-scope').value.trim(),
      features: { customerReply: sourceType === 'feedback' && $('#project-customer-reply').checked,
        aiAnalysis: sourceType === 'feedback' && $('#project-ai-analysis').checked } },
    repository: { url: $('#project-repo-url').value.trim() || null, projectRef: $('#project-ref').value.trim() || null,
      baseBranch: $('#project-base-branch').value.trim(), allowedPaths: array('#project-allowed-paths', '授权路径'), tests: array('#project-tests', '测试') },
    roles: Object.fromEntries(['diagnosis', 'bugfix', 'cr', 'collector', 'verifier', 'notification'].map((role) => [role, $(`#project-role-${role}`).value.trim() || null])),
    notifications: { enabled: $('#project-notifications-enabled').checked, recipients: array('#project-notification-recipients', '通知接收人') },
    ...(project ? { expectedRevision: project.revision } : {}),
  };
}

async function saveProjectSettings() {
  const config = projectConfigInput();
  const project = state.editingProject;
  const saved = await api(project ? `/api/projects/${project.id}` : '/api/projects', { method: 'POST', body: JSON.stringify(config) });
  await loadProjects();
  editProject(saved);
  switchProject(saved.id);
  await loadIssues();
  if (state.current?.projectId === saved.id) await selectIssue(state.current.requestId, { stage: state.stage });
  $('#settings-dialog').close();
  toast('项目配置已保存；未启动任务，也未自动授予执行权限。');
}

async function openSettings() {
  try {
    $('#legacy-settings').hidden = Boolean(state.health?.bridgeEnabled);
    $('#project-settings').hidden = !state.health?.bridgeEnabled;
    if (state.health?.bridgeEnabled) {
      await loadProjects();
      editProject(state.projects.find((project) => project.id === (state.projectFilter || state.current?.projectId)) ?? state.projects[0] ?? null);
      $('#settings-dialog').showModal();
      return;
    }
    const settings = await api('/api/settings');
    $('#setting-base-branch').value = settings.bugfixBaseBranch;
    $('#setting-cr-waker').value = settings.crWakerId ?? '';
    $('#setting-notify-work-no').value = settings.notifyWorkNo;
    $('#settings-dialog').showModal();
  } catch (error) {
    toast(error.message);
  }
}

async function saveSettings() {
  const button = $('#save-settings');
  button.disabled = true;
  try {
    if (state.health?.bridgeEnabled) {
      await saveProjectSettings();
      return;
    }
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        bugfixBaseBranch: $('#setting-base-branch').value.trim(),
        crWakerId: $('#setting-cr-waker').value.trim(),
        notifyWorkNo: $('#setting-notify-work-no').value.trim(),
      }),
    });
    $('#settings-dialog').close();
    toast('设置已保存，后续 Bugfix/CR 将使用新配置。');
  } catch (error) {
    if (state.health?.bridgeEnabled) {
      const messages = { PROJECT_REVISION_CONFLICT: '项目已被其他人修改，请关闭设置并重新打开后核对；未覆盖其他人的配置。', SOURCE_IDENTITY_IMMUTABLE: '来源身份创建后不可更改。' };
      $('#project-settings-error').textContent = messages[error.message] ?? `保存失败：${error.message}`;
      $('#project-settings-error').hidden = false;
    }
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

$('#refresh-button').addEventListener('click', () => loadIssues().catch((error) => toast(error.message)));
$('#project-filter').addEventListener('change', () => switchProject($('#project-filter').value));
$('#setting-project').addEventListener('change', () => {
  const project = state.projects.find((item) => item.id === $('#setting-project').value) ?? null;
  editProject(project);
  if (project) switchProject(project.id);
});
$('#new-project').addEventListener('click', () => editProject(null));
$('#project-source-type').addEventListener('change', renderSourceFeatures);
$('#confirm-dialog').addEventListener('close', () => { state.pendingAction = null; });
$('#login-dialog').addEventListener('cancel', (event) => event.preventDefault());
$('#login-form').addEventListener('submit', loginDashboard);
$('#sync-issue').addEventListener('click', syncCurrentIssue);
$('#issue-search').addEventListener('input', renderList);
$('#action-select').addEventListener('change', () => renderActionEntry(state.current?.activeAction ?? null));
$('#open-selected-action').addEventListener('click', () => {
  const type = $('#action-select').value;
  if (type) openAction(type);
});
$('#generate-email').addEventListener('click', openDraftInputDialog);
$('#confirm-draft-input').addEventListener('click', confirmDraftInput);
$('#duplicate-preview').addEventListener('click', previewDuplicateAction);
$('#duplicate-target-id').addEventListener('input', () => { $('#duplicate-target-error').hidden = true; });
$('#toggle-ai-analysis').addEventListener('click', toggleAiAnalysis);
$('#goto-bugfix').addEventListener('click', () => {
  if (!state.current) return;
  if (state.current.diagnosis?.status !== 'confirmed') {
    toast('诊断未确定根因，建议先完成诊断再下发修复。');
  }
  state.stage = 'bugfix';
  renderPipeline();
});
$('#category').addEventListener('change', () => { $('#category-source').textContent = '分类已人工修改，尚未发送。'; });
$('#email-subject').addEventListener('input', () => { $('#editor-state').textContent = '标题已手动修改，尚未发送。'; });
$('#email-body').addEventListener('input', () => { $('#editor-state').textContent = '正文已手动修改，尚未发送。'; });
$$('[data-action]').forEach((button) => button.addEventListener('click', () => openAction(button.dataset.action)));
$('#confirm-action').addEventListener('click', confirmAction);
$$('.pipeline-node').forEach((node) => node.addEventListener('click', () => {
  if (!state.current) return;
  state.stage = node.dataset.stage;
  renderPipeline();
}));
$('#open-settings').addEventListener('click', openSettings);
$('#save-settings').addEventListener('click', saveSettings);
document.addEventListener('mouseover', (event) => {
  const target = event.target.closest?.('[data-markdown-hover]');
  if (!target || target.contains(event.relatedTarget)) return;
  showMarkdownHover(target.dataset.markdownHover, event.clientX, event.clientY);
});
document.addEventListener('mousemove', (event) => {
  if ($('#markdown-hover').hidden || !event.target.closest?.('[data-markdown-hover]')) return;
  positionMarkdownHover(event.clientX, event.clientY);
});
document.addEventListener('mouseout', (event) => {
  const target = event.target.closest?.('[data-markdown-hover]');
  if (target && !target.contains(event.relatedTarget)) hideMarkdownHover();
});
document.addEventListener('focusin', (event) => {
  const target = event.target.closest?.('[data-markdown-hover]');
  if (!target) return;
  const rect = target.getBoundingClientRect();
  showMarkdownHover(target.dataset.markdownHover, rect.left, rect.bottom);
});
document.addEventListener('focusout', (event) => {
  if (event.target.closest?.('[data-markdown-hover]')) hideMarkdownHover();
});

async function initializeDashboard() {
  try {
    await loadHealth();
    await Promise.all([loadIssues(), loadProjects()]);
    const initialIssue = new URLSearchParams(location.search).get('issue');
    const requestId = state.current?.requestId ?? initialIssue;
    if (requestId && /^[a-f0-9]{32}$/.test(requestId)) await selectIssue(requestId);
  } catch (error) {
    if (error.message === 'AUTH_REQUIRED') showLogin();
    else toast(`加载失败：${error.message}`);
  }
}

async function loginDashboard(event) {
  event.preventDefault();
  const button = $('#login-submit');
  if (button.disabled) return;
  button.disabled = true;
  $('#login-error').hidden = true;
  try {
    const loggingIn = api('/api/login', { method: 'POST', body: JSON.stringify({ token: $('#dashboard-token').value }) });
    $('#dashboard-token').value = '';
    await loggingIn;
    state.authRequired = false;
    $('#login-dialog').close();
    await initializeDashboard();
  } catch {
    $('#login-error').textContent = '登录失败，请核对控制令牌后重新输入。';
    $('#login-error').hidden = false;
  } finally {
    $('#dashboard-token').value = '';
    button.disabled = false;
  }
}

await initializeDashboard();
setInterval(() => { refreshIssueUpdates().catch(() => {}); }, 15_000);
