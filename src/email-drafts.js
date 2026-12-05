import { randomUUID } from 'node:crypto';
import { CATEGORIES } from './catalog.js';
import { ActionError } from './actions.js';

function validIssueId(value) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

function draftMessage(issue, diagnosis, category, coreContent) {
  const core = coreContent
    ? `用户提供的核心处理内容（必须保留要点原意，不得编造未经核验的修复承诺、内部日志、凭据或未经验证的解决时间）：\n${coreContent}`
    : '用户未提供核心处理内容，请完全基于诊断结果生成。';
  return `请仅基于本会话已经完成的诊断结果，生成一份可人工编辑的客户邮件草稿。不要重新诊断，不修改 Issue、代码或权限，不发送邮件，不调用任何发送接口。邮件必须包含“您好，”、感谢与适度致歉、问题影响和处理建议、必要编号步骤、问题持续时的反馈入口及补充信息建议、感谢配合耐心，署名“QoderWake 产品团队”。不要把内部日志、凭据、Session ID、原始堆栈或未经核验的修复承诺写入邮件。最终答复只输出一个 json 代码块，字段仅为 category、subject、body；category 必须为 ${category}，subject 不超过 500 字，body 为完整邮件正文。${core}\n原始问题描述：${issue.description}\n诊断结果：${JSON.stringify(diagnosis)}`;
}

function aiDraftFromReport(issue, report, category, coreContent) {
  const description = String(issue.description ?? '您反馈的问题').replace(/\s+/g, ' ').trim();
  const subjectDescription = description.length > 60 ? `${description.slice(0, 60)}…` : description;
  const subject = `关于「${subjectDescription}」的处理建议`;
  if (coreContent) {
    return {
      category,
      subject,
      body: `您好，\n\n感谢您反馈“${description}”问题，对此给您带来的使用困扰，我们深表歉意。\n\n${coreContent}\n\n如上述建议无法解决问题，或您有其他补充，请直接通过本 Feedback 回复，并提供当前版本、问题发生时间、复现步骤及错误截图，以便我们继续核验。\n\n感谢您的配合与耐心。\n\nQoderWake 产品团队`,
    };
  }
  const lines = String(report ?? '').replace(/\r\n?/g, '\n').split('\n');
  const selected = [];
  let include = false;
  let fenced = false;
  for (const line of lines) {
    if (/^```/.test(line.trim())) { fenced = !fenced; continue; }
    if (fenced || /^\s*\[System\]|^\s*模型[：:]|^\s*(?:\d+ 级分类|问题分类|二级分类)[：:]/.test(line)) continue;
    const heading = line.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      include = /核心结论|问题概述|处理建议|建议/.test(heading[1]);
      continue;
    }
    if ((!include && selected.length) || !line.trim() || /https?:\/\/|screenshots?\/|env_info/.test(line)) continue;
    const text = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/[*_`>#]/g, '').trim();
    if (text) selected.push(text);
    if (selected.join('\n').length >= 1600) break;
  }
  const summary = selected.join('\n').slice(0, 1600).trim();
  if (!summary) throw new ActionError('AI_REPORT_NOT_USABLE', 409);
  return {
    category,
    subject,
    body: `您好，\n\n感谢您反馈“${description}”问题，对此给您带来的使用困扰，我们深表歉意。\n\n根据当前 Feedback 的初步分析，我们整理了以下参考信息，相关结论仍需进一步核验：\n${summary}\n\n处理建议：\n1. 请优先参考上述初步分析与建议，并保留当前问题现场。\n2. 如问题仍然存在，请通过本 Feedback 补充当前版本、问题发生时间、复现步骤及错误截图，以便我们继续核验。\n\n感谢您的配合与耐心。\n\nQoderWake 产品团队`,
  };
}

function normalizeCoreContent(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ActionError('INVALID_CORE_CONTENT');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 5000) throw new ActionError('CORE_CONTENT_TOO_LONG');
  return trimmed;
}

export class EmailDraftService {
  constructor(store, adapter, provider, aiProvider) {
    this.store = store;
    this.adapter = adapter;
    this.provider = provider;
    this.aiProvider = aiProvider;
  }

  async start(issueId, { category = 'CODE_DEFECT', coreContent = null } = {}) {
    if (!validIssueId(issueId)) throw new ActionError('INVALID_PRIMARY_ISSUE');
    if (!CATEGORIES.some((item) => item.value === category)) throw new ActionError('INVALID_CATEGORY');
    const core = normalizeCoreContent(coreContent);
    const issue = await this.provider.getIssue(issueId);
    if (!issue) throw new ActionError('ISSUE_NOT_FOUND', 404);
    const existing = this.store.actionsForIssue(issueId, 'generate_email')[0];
    if (existing && ['executing', 'unknown'].includes(existing.status)) return this.refresh(existing.id);
    const diagnosis = this.store.latestDiagnosis(issueId) ?? issue.diagnosis;
    const diagnosisSessionId = diagnosis?.sessionId
      ?? (diagnosis ? this.store.latestDiagnosisAction(issueId)?.wakerSessionId : null);
    if (!diagnosis || !diagnosisSessionId) {
      const report = await this.aiProvider.getAnalysis(issueId);
      if (report.status !== 'available') throw new ActionError('AI_REPORT_NOT_FOUND', 409);
      const draft = aiDraftFromReport(issue, report.content, category, core);
      const action = this.store.createPreview({
        actionKey: `email-draft:${issueId}:${randomUUID()}`,
        type: 'generate_email', primaryIssueId: issueId, targetIds: [issueId],
        payload: { source: 'feedback_ai', category, coreContent: core }, roundNo: this.store.nextRound(issueId, 'generate_email'),
      });
      this.store.claimStart(action.id);
      return this.store.update(action.id, {
        status: 'completed', errorCode: null,
        businessResult: { ...draft, source: 'feedback_ai', sessionId: null },
      });
    }
    const current = await this.adapter.getSession(diagnosisSessionId);
    if (current.raw?.agentId !== this.adapter.diagnosisWakerId) {
      throw new ActionError('WAKER_SESSION_OWNER_MISMATCH', 403);
    }
    if (['pending', 'starting', 'running', 'active', 'executing'].includes(current.status)) {
      throw new ActionError('DIAGNOSIS_SESSION_BUSY', 409);
    }
    if (!['completed', 'success', 'succeeded', 'finished'].includes(current.status)) {
      throw new ActionError('DIAGNOSIS_SESSION_UNAVAILABLE', 409);
    }
    const cursor = typeof this.adapter.getSessionCursor === 'function'
      ? await this.adapter.getSessionCursor(diagnosisSessionId) : null;
    const action = this.store.createPreview({
      actionKey: `email-draft:${issueId}:${randomUUID()}`,
      type: 'generate_email', primaryIssueId: issueId, targetIds: [issueId],
      payload: { source: 'diagnosis_session', category, coreContent: core }, roundNo: this.store.nextRound(issueId, 'generate_email'),
      parentActionId: this.store.latestDiagnosisAction(issueId)?.id ?? null,
    });
    this.store.claimStart(action.id);
    this.store.update(action.id, {
      wakerSessionId: diagnosisSessionId, wakerId: this.adapter.diagnosisWakerId, startCursor: cursor,
    });
    try {
      await this.adapter.resumeSession({
        sessionId: diagnosisSessionId,
        message: draftMessage(issue, diagnosis, category, core),
      });
      return this.store.update(action.id, { status: 'executing', errorCode: null });
    } catch {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'EMAIL_DRAFT_START_UNKNOWN' });
    }
  }

  async refresh(id) {
    const action = this.store.get(id);
    if (!action || action.type !== 'generate_email') throw new ActionError('EMAIL_DRAFT_NOT_FOUND', 404);
    if (!['executing', 'unknown'].includes(action.status)) return action;
    if (!action.wakerSessionId) return action;
    let session;
    try {
      session = await this.adapter.getSession(action.wakerSessionId);
    } catch {
      return this.store.update(id, { status: 'unknown', errorCode: 'EMAIL_DRAFT_RUN_UNKNOWN' });
    }
    if (['pending', 'starting', 'running', 'active', 'executing'].includes(session.status)) {
      return this.store.update(id, { status: 'executing', errorCode: null });
    }
    if (['failed', 'error', 'timeout'].includes(session.status)) {
      return this.store.update(id, { status: 'failed', errorCode: 'EMAIL_DRAFT_RUN_FAILED' });
    }
    if (!['completed', 'success', 'succeeded', 'finished'].includes(session.status)) {
      return this.store.update(id, { status: 'unknown', errorCode: 'EMAIL_DRAFT_RUN_UNKNOWN' });
    }
    if (Number.isInteger(action.startCursor) && typeof this.adapter.getSessionCursor === 'function') {
      const cursor = await this.adapter.getSessionCursor(action.wakerSessionId);
      if (!(cursor > action.startCursor)) {
        return this.store.update(id, { status: 'unknown', errorCode: 'EMAIL_DRAFT_RUN_UNKNOWN' });
      }
    }
    const draft = await this.adapter.getEmailDraftResult(action.wakerSessionId, action.startCursor ?? null);
    if (!draft) return this.store.update(id, { status: 'unknown', errorCode: 'EMAIL_DRAFT_RESULT_INVALID' });
    this.store.completeWithStatus(id, ['executing', 'unknown'], {
      status: 'completed', errorCode: null,
      businessResult: { ...draft, source: 'diagnosis_session', sessionId: action.wakerSessionId },
    });
    return this.store.get(id);
  }
}
