import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { CATEGORIES } from './catalog.js';

const execFileAsync = promisify(execFile);

function eventText(event) {
  if (event?.event_type !== 'assistant') return '';
  const content = event.payload?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((item) => item?.type === 'text').map((item) => item.text ?? '').join('\n');
}

export function normalizeDiagnosis(value) {
  if (!value || !['confirmed', 'unlocated', 'insufficient'].includes(value.status)) return null;
  if (typeof value.rootCause !== 'string' || !value.rootCause.trim()) return null;
  if (!Array.isArray(value.evidence) || !Array.isArray(value.missingMaterials)) return null;
  if (value.evidence.some((item) => typeof item !== 'string') || value.missingMaterials.some((item) => typeof item !== 'string')) return null;
  if (value.category !== undefined && !CATEGORIES.some((item) => item.value === value.category)) return null;
  return {
    status: value.status,
    rootCause: value.rootCause,
    confidence: typeof value.confidence === 'string' ? value.confidence : '待核验',
    category: value.category ?? null,
    evidence: value.evidence,
    missingMaterials: value.missingMaterials,
  };
}

function* jsonObjects(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const text = eventText(events[index]);
    if (!text) continue;
    const candidates = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)].map((match) => match[1]);
    candidates.push(text);
    for (const candidate of candidates.reverse()) {
      try {
        yield JSON.parse(candidate);
      } catch {}
    }
  }
}

export function normalizeBugfixResult(value) {
  if (!value || !['blocked', 'fix_ready'].includes(value.outcome)) return null;
  if (value.outcome === 'fix_ready') {
    if (typeof value.branch !== 'string' || !value.branch.trim()) return null;
    if (!Array.isArray(value.commits) || !value.commits.length
      || value.commits.some((item) => typeof item !== 'string' || !item.trim())) return null;
    if (typeof value.mrUrl !== 'string' || !value.mrUrl.trim()) return null;
  } else if (typeof value.blockedReason !== 'string' || !value.blockedReason.trim()) return null;
  return {
    outcome: value.outcome,
    branch: typeof value.branch === 'string' ? value.branch : null,
    commits: Array.isArray(value.commits) ? value.commits : [],
    mrUrl: typeof value.mrUrl === 'string' ? value.mrUrl : null,
    mrId: value.mrId === undefined || value.mrId === null ? null : String(value.mrId),
    testSummary: typeof value.testSummary === 'string' ? value.testSummary : '',
    gateEvidence: Array.isArray(value.gateEvidence) ? value.gateEvidence.filter((item) => typeof item === 'string') : [],
    blockedReason: typeof value.blockedReason === 'string' ? value.blockedReason : null,
  };
}

export function normalizeCrResult(value) {
  if (!value || !['blocking', 'non_blocking'].includes(value.verdict)) return null;
  if (!Array.isArray(value.findings) || value.findings.some((item) => typeof item !== 'string')) return null;
  if (typeof value.reviewedSha !== 'string' || !value.reviewedSha.trim()) return null;
  return {
    verdict: value.verdict,
    findings: value.findings,
    reviewedSha: value.reviewedSha,
    summary: typeof value.summary === 'string' ? value.summary : '',
  };
}

export function normalizeEmailDraft(value) {
  if (!value || typeof value.subject !== 'string' || !value.subject.trim() || value.subject.length > 500) return null;
  if (typeof value.body !== 'string' || !value.body.trim() || value.body.length > 20_000) return null;
  if (!CATEGORIES.some((item) => item.value === value.category)) return null;
  return { subject: value.subject.trim(), body: value.body.trim(), category: value.category };
}

export function diagnosisFromEvents(events) {
  for (const value of jsonObjects(events)) {
    const diagnosis = normalizeDiagnosis(value);
    if (diagnosis) return diagnosis;
  }
  return null;
}

export function emailDraftFromEvents(events) {
  for (const value of jsonObjects(events)) {
    const draft = normalizeEmailDraft(value);
    if (draft) return draft;
  }
  return null;
}

export function bugfixFromEvents(events) {
  for (const value of jsonObjects(events)) {
    const result = normalizeBugfixResult(value);
    if (result) return result;
  }
  return null;
}

export function crFromEvents(events) {
  for (const value of jsonObjects(events)) {
    const result = normalizeCrResult(value);
    if (result) return result;
  }
  return null;
}

export function businessFromEvents(events) {
  for (const value of jsonObjects(events)) {
    const recordId = value?.email?.recordId;
    if ((typeof recordId === 'string' && recordId.trim()) || Number.isSafeInteger(recordId)) {
      value.email.recordId = String(recordId);
      return value;
    }
  }
  return null;
}

export class MockWakerAdapter {
  constructor() {
    this.mode = 'mock';
    this.diagnosisWakerId = 'mock-diagnosis-waker';
    this.bugfixWakerId = 'mock-bugfix-waker';
    this.crWakerId = 'mock-cr-waker';
    this.sessions = new Map();
    this.created = [];
    this.resumed = [];
  }

  async createSession(request) {
    const sessionId = `mock-${randomUUID()}`;
    const wakerId = request.target === 'bugfix' ? this.bugfixWakerId
      : request.target === 'cr' ? this.crWakerId : this.diagnosisWakerId;
    this.created.push({ ...request, sessionId });
    this.sessions.set(sessionId, { createdAt: Date.now(), status: 'running', request, wakerId, cursor: 1 });
    return { sessionId, status: 'running', wakerId };
  }

  async resumeSession(request) {
    this.resumed.push({ ...request });
    const cursor = (this.sessions.get(request.sessionId)?.cursor ?? 0) + 1;
    this.sessions.set(request.sessionId, { createdAt: Date.now(), status: 'running', request, cursor });
    return { sessionId: request.sessionId, status: 'running', reused: true };
  }

  async getSessionCursor(sessionId) {
    return this.sessions.get(sessionId)?.cursor ?? 0;
  }

  async findSessionByTitle(title) {
    const matches = [...this.sessions.entries()].filter(([, session]) => session.request?.title === title);
    if (matches.length > 1) throw new Error('WAKER_SESSION_TITLE_AMBIGUOUS');
    return matches.length === 1 ? matches[0][0] : null;
  }

  async getSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return {
      status: sessionId.startsWith('demo-') ? 'completed' : 'unknown',
      raw: {
        agentId: this.diagnosisWakerId,
        ...(sessionId.startsWith('demo-') ? { remoteSessionId: `qs_${sessionId.replaceAll('-', '_')}` } : {}),
      },
    };
    if (Date.now() - session.createdAt > 25) session.status = 'completed';
    return {
      status: session.status,
      raw: {
        agentId: session.wakerId ?? session.request?.agentId
          ?? (session.request?.target === 'bugfix' ? this.bugfixWakerId : this.diagnosisWakerId),
        remoteSessionId: 'qs_mock_session',
      },
    };
  }

  async getDiagnosisResult(sessionId) {
    return {
      status: 'confirmed',
      rootCause: 'Mock Waker 已完成结构化诊断，真实根因需在 Real Waker 模式核验。',
      confidence: 'Mock',
      category: 'CODE_DEFECT',
      evidence: [`诊断会话 ${sessionId} 返回了符合约定的结构化结果`],
      missingMaterials: [],
    };
  }

  async getEmailDraftResult() {
    return {
      category: 'CODE_DEFECT',
      subject: '关于「Mock 问题」的处理建议',
      body: '您好，\n\n感谢您反馈该问题。\n\nMock 诊断 Session 已生成完整草稿。\n\n感谢您的配合与耐心。\n\nQoderWake 产品团队',
    };
  }

  async getActionResult() {
    return {
      email: { recordId: 'mock-email-record' },
      completion: { receipt: 'mock-verified-completion' },
    };
  }

  async getBugfixResult() {
    return {
      outcome: 'fix_ready',
      branch: 'fix/mock-branch',
      commits: ['mocksha1'],
      mrUrl: 'https://mock.mr/1',
      mrId: '1',
      testSummary: 'Mock 全部测试通过',
      gateEvidence: ['Mock 门禁通过'],
      blockedReason: null,
    };
  }

  async getCrResult() {
    return {
      verdict: 'non_blocking',
      findings: [],
      reviewedSha: 'mocksha1',
      summary: 'Mock CR 未阻塞',
    };
  }
}

export class RealWakerAdapter {
  constructor({ diagnosisWakerId, bugfixWakerId, crWakerId, cliPath }) {
    this.mode = 'real';
    this.diagnosisWakerId = diagnosisWakerId;
    this.bugfixWakerId = bugfixWakerId;
    this.crWakerId = crWakerId ?? null;
    this.cliPath = cliPath || process.env.QODERWAKE_CLI_PATH || 'qoderwake';
  }

  async run(args) {
    const { stdout } = await execFileAsync(this.cliPath, args, {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
      env: process.env,
    });
    return JSON.parse(stdout);
  }

  async resolveWaker(target) {
    if (target === 'diagnosis') return this.diagnosisWakerId;
    if (target === 'cr') {
      if (!this.crWakerId) throw new Error('CR_WAKER_UNAVAILABLE');
      return this.crWakerId;
    }
    if (this.bugfixWakerId) return this.bugfixWakerId;
    const result = await this.run(['waker', 'list', '--json']);
    const matches = result.filter((item) => item.executionLocation === 'local'
      && String(item.name ?? '').toLowerCase() === 'bugfix waker');
    if (matches.length !== 1) throw new Error('BUGFIX_WAKER_NOT_UNIQUE');
    return matches[0].agentId;
  }

  async createSession(request) {
    const wakerId = await this.resolveWaker(request.target);
    const result = await this.run([
      'session', 'create', '--waker-id', wakerId,
      '--title', request.title,
      '--message', request.message,
      '--format', 'json',
    ]);
    const sessionId = result.sessionId ?? result.id ?? result.session?.id;
    if (!sessionId) throw new Error('WAKER_SESSION_ID_MISSING');
    return { sessionId, status: result.status ?? 'running', wakerId };
  }

  async resumeSession(request) {
    await this.run([
      'session', 'send', '--session-id', request.sessionId,
      '--message', request.message,
      '--format', 'json',
    ]);
    return { sessionId: request.sessionId, status: 'running', reused: true };
  }

  async findSessionByTitle(title, wakerId) {
    // 标题查重是启动前的尽力优化：会话列表过大（如 CR Waker 数千会话、JSON 超百 MB）
    // 时 list 会超过 maxBuffer 被杀，此时降级为“未找到”，改走 createSession，
    // 而不是让整个启动流程失败。已注册会话仍由 store 的 session→action 映射保证复用。
    let result;
    try {
      result = await this.run(['session', 'list', '--waker-id', wakerId, '--json']);
    } catch (error) {
      console.error(`[dashboard] session list failed for waker ${wakerId} (${error?.code ?? error?.message}); skipping title reuse`);
      return null;
    }
    const items = Array.isArray(result) ? result : result.data ?? result.sessions ?? [];
    const matches = items.filter((item) => (item.title ?? item.name) === title);
    if (matches.length > 1) throw new Error('WAKER_SESSION_TITLE_AMBIGUOUS');
    if (!matches.length) return null;
    return matches[0].sessionId ?? matches[0].id ?? null;
  }

  async getSession(sessionId) {
    const result = await this.run(['session', 'detail', '--session-id', sessionId, '--json']);
    if (['starting', 'running'].includes(result.runtimeState)) return { status: 'running', raw: result };
    if (['failed', 'error', 'timeout'].includes(result.runtimeState)) return { status: 'failed', raw: result };
    const executionStatus = result.latestUserExecution?.status;
    if (['failed', 'error', 'timeout'].includes(executionStatus)) return { status: 'failed', raw: result };
    if (['running', 'starting', 'pending'].includes(executionStatus)) return { status: 'running', raw: result };
    // 被中断/取消的会话任务未完成，不能当成 completed 去提取结构化结果，
    // 否则动作会长期显示执行中或反复落入 RESULT_INVALID
    if (result.runtimeState === 'interrupted' || executionStatus === 'cancelled') {
      return { status: 'failed', raw: result };
    }
    if (result.runtimeState === 'waiting_input' || executionStatus === 'success' || result.status === 'stopped') {
      return { status: 'completed', raw: result };
    }
    return { status: result.status ?? result.runtimeStatus ?? 'unknown', raw: result };
  }

  async sessionEvents(sessionId) {
    const events = [];
    let after = null;
    for (let page = 0; page < 100; page += 1) {
      const args = ['session', 'events', '--session-id', sessionId, '--limit', '500', '--json'];
      if (after !== null) args.push('--after-sequence-num', String(after));
      const result = await this.run(args);
      const batch = Array.isArray(result) ? result : result.data ?? [];
      events.push(...batch);
      const sequences = batch.filter((event) => event.sequence_num >= 0).map((event) => event.sequence_num);
      if (sequences.length < 500) break;
      const next = Math.max(...sequences);
      if (next === after) break;
      after = next;
    }
    return events;
  }

  async getSessionCursor(sessionId) {
    const events = await this.sessionEvents(sessionId);
    return events.reduce((max, event) => Math.max(max, event.sequence_num ?? -1), -1);
  }

  async eventsAfter(sessionId, afterCursor = null) {
    const events = await this.sessionEvents(sessionId);
    if (afterCursor === null || afterCursor === undefined) return events;
    return events.filter((event) => (event.sequence_num ?? -1) > afterCursor);
  }

  async getDiagnosisResult(sessionId, afterCursor = null) {
    return diagnosisFromEvents(await this.eventsAfter(sessionId, afterCursor));
  }

  async getEmailDraftResult(sessionId, afterCursor = null) {
    return emailDraftFromEvents(await this.eventsAfter(sessionId, afterCursor));
  }

  async getActionResult(sessionId, afterCursor = null) {
    return businessFromEvents(await this.eventsAfter(sessionId, afterCursor));
  }

  async getBugfixResult(sessionId, afterCursor = null) {
    return bugfixFromEvents(await this.eventsAfter(sessionId, afterCursor));
  }

  async getCrResult(sessionId, afterCursor = null) {
    return crFromEvents(await this.eventsAfter(sessionId, afterCursor));
  }
}
