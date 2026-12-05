import { createHash, randomUUID } from 'node:crypto';
import { ACTIONS, CATEGORIES } from './catalog.js';
import { normalizeDiagnosis, normalizeBugfixResult, normalizeCrResult } from './waker-adapter.js';

export class ActionError extends Error {
  constructor(code, statusCode = 400) {
    super(code);
    this.code = code;
    this.statusCode = statusCode;
  }
}

const issueId = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const sessionId = (value) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const text = (value, max = 20_000) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const replyTypes = new Set(['reply_email', 'close_duplicates']);
const resolvedStatuses = new Set(['resolved', 'closed', 'completed', 'done', 'finished']);
const sessionQueryFailureThreshold = 3;

function normalized(input) {
  if (!ACTIONS[input.type]) throw new ActionError('INVALID_ACTION_TYPE');
  if (!issueId(input.primaryIssueId)) throw new ActionError('INVALID_PRIMARY_ISSUE');
  const targetIds = [...new Set(input.targetIds ?? [])].sort();
  if (!targetIds.length || targetIds.some((id) => !issueId(id))) throw new ActionError('INVALID_TARGET_ISSUES');
  if (!targetIds.includes(input.primaryIssueId)) throw new ActionError('PRIMARY_ISSUE_NOT_IN_TARGETS');
  const payload = {
    category: input.payload?.category ?? 'CODE_DEFECT',
    emailSubject: String(input.payload?.emailSubject ?? ''),
    emailBody: String(input.payload?.emailBody ?? ''),
    diagnosisSummary: String(input.payload?.diagnosisSummary ?? ''),
    relationConfirmed: input.payload?.relationConfirmed === true,
    dwsConfirmed: input.payload?.dwsConfirmed === true,
    completeIssue: replyTypes.has(input.type),
  };
  if (input.type === 'close_as_duplicate') {
    payload.duplicateOfIssueId = String(input.payload?.duplicateOfIssueId ?? '').trim();
    if (targetIds.length !== 1 || targetIds[0] !== input.primaryIssueId) throw new ActionError('DUPLICATE_CLOSE_SCOPE_INVALID');
    if (!issueId(payload.duplicateOfIssueId) || payload.duplicateOfIssueId === input.primaryIssueId) {
      throw new ActionError('INVALID_DUPLICATE_TARGET');
    }
    if (!payload.relationConfirmed) throw new ActionError('DUPLICATE_RELATION_NOT_CONFIRMED');
  }
  if (!CATEGORIES.some((item) => item.value === payload.category)) throw new ActionError('INVALID_CATEGORY');
  if (input.type === 'close_duplicates') {
    if (targetIds.length < 2) throw new ActionError('DUPLICATE_TARGET_REQUIRED');
    if (!payload.relationConfirmed) throw new ActionError('DUPLICATE_RELATION_NOT_CONFIRMED');
  }
  if (input.type === 'close_dws' && !payload.dwsConfirmed) throw new ActionError('DWS_COMPLETION_NOT_CONFIRMED');
  if (['close_duplicates', 'reply_email'].includes(input.type)) {
    if (!text(payload.emailSubject, 500) || !text(payload.emailBody)) throw new ActionError('FINAL_EMAIL_REQUIRED');
  }
  if (['dispatch_bugfix', 'dispatch_cr'].includes(input.type) && !text(payload.diagnosisSummary)) {
    throw new ActionError('DIAGNOSIS_SUMMARY_REQUIRED');
  }
  return { type: input.type, primaryIssueId: input.primaryIssueId, targetIds, payload };
}

function actionKey(action) {
  return createHash('sha256').update(JSON.stringify(action)).digest('hex');
}

function messageFor(action, { bugfixBaseBranch = 'main' } = {}) {
  const common = `Dashboard 动作 ${action.actionKey}\n主 Issue：${action.primaryIssueId}\n目标 Issue：${action.targetIds.join(', ')}\n仅处理上述明确目标，不扩展到其他 Issue。`;
  if (action.type === 'diagnose_issue') {
    return `${common}\n请加载 diagnose-qoder-issue 与 qoder-log，由当前 Waker 使用当前模型在已授权范围内完成只读诊断，不调用外部 Codex，不修改 Issue、源码或权限，不发送客户邮件。复用本 Issue 已核实的诊断会话；执行前核对共享去重账本，存在活跃诊断时返回原会话而不新建。在提出修复建议或下发修复前，必须只读核验客户版本、main 分支和近期提交/修复分支是否已覆盖当前问题，记录实际检查的分支、提交和发布证据；已覆盖时明确对应分支与提交，未覆盖或证据不足时如实说明，不得重复修复。上述核验证据纳入 evidence，缺失材料纳入 missingMaterials。rootCause 必须以【修复：已修复】、【修复：未修复】或【修复：修复待核验】之一开头，随后紧邻【复现：已复现】、【复现：未复现】、【复现：未进行】或【复现：复现待核验】之一；修复结论必须有对应分支、提交和发布证据，证据不足时标修复待核验。复现状态必须基于实际本地执行，已执行但未匹配客户现象标未复现，未执行标未进行，日志相符或代码推断不得冒充已复现，也不得为了标签擅自执行本地模拟或修改环境。rootCause 在状态前缀后只写简明根因，不堆叠证据。evidence 每项必须以【直接证据】、【代码定位】、【修复核验】、【复现核验】或【排除与边界】之一开头，可用 Markdown 粗体突出关键结论；修复覆盖证据归入修复核验，本地复现环境、步骤、结果及与客户现象对照归入复现核验。missingMaterials 每项严格写成【材料】材料名称｜【操作】具体获取或补充步骤｜【用途】用于判断的问题，操作必须可执行，不得只写缺少日志。最终答复须附一个 json 代码块，字段仅为 status、rootCause、confidence、category、evidence、missingMaterials；status 取 confirmed、unlocated 或 insufficient，category 按根因取 INFRA、CODE_DEFECT、USER_ENVIRONMENT、AMBIGUITY、CONSULTATION_SUGGESTION、INVALID、VERSION_OUTDATED 或 OTHER，evidence 与 missingMaterials 为字符串数组，不包含客户原始日志或凭据。\n最后，无论诊断结论如何，请执行 qoderwake session rename --waker-id "$QODER_AGENT_ID" --session-id "$QODERWAKE_SESSION_ID" --title "diagnosis ${action.primaryIssueId}" 将本会话重命名为 diagnosis ${action.primaryIssueId}，覆盖首轮自动命名，便于后续查询；重命名只影响会话显示名，不影响诊断结论、结构化结果与 Dashboard 回写。`;
  }
  if (action.type === 'close_as_duplicate') {
    return `${common}\n当前 Issue 是用户确认需要关闭的重复 Issue。请按 feedback-customer-response 的无需回复分支，仅将当前 Issue 标记为无需回复并完结，原因填写“与 Feedback ${action.payload.duplicateOfIssueId} 重复”。目标 Issue ${action.payload.duplicateOfIssueId} 仅用于该原因引用，不得向当前或目标 Issue 发送邮件，不得修改、转派或完结目标 Issue。提交后独立回查当前 Issue 的无需回复记录、原因和 issueStatus；结果未知时不重复提交，不以 Waker Session 完成代替业务完结。`;
  }
  if (action.type === 'close_duplicates') {
    return `${common}\n先按 feedback-customer-response 处理除主 Issue 外的重复目标，逐条选择无需回复，原因填写“与 feedback ${action.primaryIssueId} 重复”并回查。全部重复目标核验成功后，再按 feedback-email-reply 仅向主 Issue 发送以下最终邮件，将 intent.completion_required 设为 true，并要求主 Issue 同时完结；邮件或任一完结结果未知则停止且不盲目重试。最终答复须附一个 json 代码块，字段仅为 email 和 completion；email.recordId 填本次独立回查到的成功邮件记录 ID，completion.receipt 填主 Issue 完成处理回执。若邮件已发但主 Issue 未完结，completion.receipt 填 partial_email_sent，不得重发邮件，不得改用专用状态接口或无需回复冒充完结。\n分类：${action.payload.category}\n标题：${action.payload.emailSubject}\n正文：\n${action.payload.emailBody}`;
  }
  if (action.type === 'close_dws') {
    return `${common}\n用户已确认钉钉沟通完成。请按 feedback-customer-response 逐条选择无需回复，原因填写“已通过钉钉完成沟通”，逐条回查，不发送邮件。结果未知时不重复提交。`;
  }
  if (action.type === 'reply_email') {
    return `${common}\n请按 feedback-email-reply 仅向主 Issue 发送以下最终邮件，将 intent.completion_required 设为 true，并要求主 Issue 同时完结。不得修改最终分类、标题或正文。发送后独立回查成功邮件记录、issueStatus 和完成处理记录；只有邮件与完结均核验一致才算成功。若邮件已发但主 Issue 未完结，标记 partial_email_sent，不得重发邮件，不得改用专用状态接口、错改分类、切换场景或无需回复冒充完结。最终答复须附一个 json 代码块，字段仅为 email 和 completion；email.recordId 填本次独立回查到的成功邮件记录 ID，completion.receipt 填主 Issue 完成处理回执，未完结核验时填 partial_email_sent。\n分类：${action.payload.category}\n标题：${action.payload.emailSubject}\n正文：\n${action.payload.emailBody}`;
  }
  if (action.type === 'dispatch_cr') {
    const mrUrl = action.payload.mrUrl ?? '未提供';
    const branch = action.payload.branch ?? '未提供';
    const commits = Array.isArray(action.payload.commits) && action.payload.commits.length
      ? action.payload.commits.join(', ') : '未提供';
    return `${common}\n请基于以下 MR 与诊断背景执行代码评审。评审保持只读：不修改代码、不提交、不推送、不合入 MR。评审目标 MR：${mrUrl}\n修复分支：${branch}\n目标基础分支：${bugfixBaseBranch}\n被审提交：${commits}\n请评审修复正确性、回归风险以及是否因过度设计引入主链路稳定性风险，逐条核对上游诊断根因与修复的对应关系。诊断背景：\n${action.payload.diagnosisSummary}\n最终答复须附一个 json 代码块，字段仅为 verdict、findings、reviewedSha、summary；verdict 取 blocking 或 non_blocking；findings 为字符串数组，每项含严重级别与问题说明，无发现时为空数组；reviewedSha 填实际评审的提交 SHA；summary 为简明评审结论。存在阻塞性问题时 verdict=blocking，否则为 non_blocking，不得以自然语言代替结构化结果。\n最后，请执行 qoderwake session rename --waker-id "$QODER_AGENT_ID" --session-id "$QODERWAKE_SESSION_ID" --title "cr ${action.primaryIssueId}" 将本会话重命名为 cr ${action.primaryIssueId}，覆盖首轮自动命名，便于后续查询；重命名只影响会话显示名，不影响评审执行。`;
  }
  return `${common}\n请基于以下诊断交接执行 Bugfix。先核对授权目录、已有修复会话和复现条件。目标基础分支：${bugfixBaseBranch}。已获授权：可以基于 ${bugfixBaseBranch} 新建修复分支、提交修复代码、自动 push 该新修复分支并创建 MR；禁止合入 MR，禁止直接提交或推送到 ${bugfixBaseBranch}、main 或任何 release 分支，禁止修改他人分支。若测试用例未通过或未达到提交代码门禁，停止推进并输出 outcome=blocked，不得强行提交；全部测试用例与验收门禁通过后，push 修复分支并创建 MR，输出 outcome=fix_ready。最终答复须附一个 json 代码块，字段仅为 outcome、branch、commits、mrUrl、mrId、testSummary、gateEvidence、blockedReason；outcome 取 blocked 或 fix_ready；fix_ready 时 branch、commits、mrUrl 必填且为真实创建结果，testSummary 记录实际执行的测试与结果，gateEvidence 为实际验收门禁证据字符串数组；blocked 时 blockedReason 说明需要人工介入的具体原因。诊断交接：\n${action.payload.diagnosisSummary}\n最后，请执行 qoderwake session rename --waker-id "$QODER_AGENT_ID" --session-id "$QODERWAKE_SESSION_ID" --title "bugfix ${action.primaryIssueId}" 将本会话重命名为 bugfix ${action.primaryIssueId}，覆盖首轮自动命名，便于后续查询；重命名只影响会话显示名，不影响修复执行。`;
}

export class ActionService {
  constructor(store, adapter, provider, { liveIssueProvider, emailRecordProvider, currentHandlerWorkNo = '400394', notifier = null, logger = console } = {}) {
    this.store = store;
    this.adapter = adapter;
    this.provider = provider;
    this.liveIssueProvider = liveIssueProvider;
    this.emailRecordProvider = emailRecordProvider;
    this.currentHandlerWorkNo = currentHandlerWorkNo;
    this.notifier = notifier;
    this.logger = logger;
    this.sessionQueryFailures = new Map();
  }

  recordSessionQueryFailure(action, error) {
    const failureCount = (this.sessionQueryFailures.get(action.id) ?? 0) + 1;
    this.sessionQueryFailures.set(action.id, failureCount);
    this.logger.error('[dashboard] Waker Session 状态查询失败', JSON.stringify({
      actionId: action.id,
      sessionId: action.wakerSessionId,
      failureCount,
      errorName: typeof error?.name === 'string' ? error.name : null,
      errorCode: typeof error?.code === 'string' || Number.isSafeInteger(error?.code) ? error.code : null,
      errorSignal: typeof error?.signal === 'string' ? error.signal : null,
      errorKilled: error?.killed === true,
      errorMessage: String(error?.message ?? error).slice(0, 500),
    }));
    return failureCount;
  }

  notify(action) {
    if (!this.notifier || !action) return;
    Promise.resolve(this.notifier.onActionCompleted(action)).catch(() => {});
  }

  updateIfActive(id, fields) {
    this.store.completeWithStatus(id, ['executing', 'unknown'], fields);
    return this.store.get(id);
  }

  assertIssueOwnership(issueId) {
    const workNo = this.store.liveIssue(issueId)?.assignedToWorkNo;
    if (typeof workNo === 'string' && workNo.trim() && workNo.trim() !== this.currentHandlerWorkNo) {
      throw new ActionError('ISSUE_ASSIGNED_TO_OTHER', 409);
    }
  }

  preview(input) {
    const action = normalized(input);
    this.assertIssueOwnership(action.primaryIssueId);
    const retryableStartUnknown = (existing) => existing?.status === 'unknown'
      && existing.errorCode === 'WAKER_START_UNKNOWN' && !existing.wakerSessionId;
    if (action.type === 'dispatch_cr') {
      const existing = this.store.latestCrAction(action.primaryIssueId);
      if (existing && ['previewed', 'executing', 'unknown'].includes(existing.status) && !retryableStartUnknown(existing)) return existing;
      const bugfix = this.store.latestBugfixAction(action.primaryIssueId);
      const fix = bugfix?.businessResult;
      if (bugfix?.status !== 'completed' || fix?.outcome !== 'fix_ready') {
        throw new ActionError('BUGFIX_FIX_READY_REQUIRED', 409);
      }
      action.payload = {
        ...action.payload,
        mrUrl: fix.mrUrl ?? null,
        branch: fix.branch ?? null,
        commits: Array.isArray(fix.commits) ? fix.commits : [],
      };
      return this.store.createPreview({
        ...action,
        actionKey: `${actionKey(action)}:${randomUUID()}`,
        roundNo: this.store.nextRound(action.primaryIssueId, 'dispatch_cr'),
        parentActionId: bugfix.id,
      });
    }
    const key = actionKey(action);
    if (action.type === 'diagnose_issue') {
      const existing = this.store.latestDiagnosisAction(action.primaryIssueId);
      if (existing && ['previewed', 'executing', 'unknown'].includes(existing.status) && !retryableStartUnknown(existing)) return existing;
      return this.store.createPreview({ ...action, actionKey: `${key}:${randomUUID()}` });
    }
    if (action.type === 'dispatch_bugfix') {
      const latest = this.store.actionsForIssue(action.primaryIssueId, 'dispatch_bugfix')[0];
      if (latest && ['previewed', 'executing', 'unknown'].includes(latest.status) && !retryableStartUnknown(latest)) return latest;
      return this.store.createPreview({
        ...action,
        actionKey: `${key}:${randomUUID()}`,
        roundNo: this.store.nextRound(action.primaryIssueId, 'dispatch_bugfix'),
        parentActionId: this.store.latestDiagnosisAction(action.primaryIssueId)?.id ?? null,
      });
    }
    return this.store.createPreview({ ...action, actionKey: key });
  }

  async previewWithRecovery(input) {
    const action = this.preview(input);
    if (action.type === 'diagnose_issue' && action.status === 'unknown'
      && action.errorCode === 'WAKER_RUN_UNKNOWN' && action.wakerSessionId) {
      return this.refresh(action.id);
    }
    return action;
  }

  async resolveDuplicateTarget(requestId) {
    if (this.liveIssueProvider) {
      try {
        const live = await this.liveIssueProvider(requestId);
        if (live?.requestId === requestId && typeof live.issueStatus === 'string') {
          return { requestId, issueStatus: live.issueStatus };
        }
      } catch {}
    }
    const issue = await this.provider.getIssue(requestId);
    if (!issue) throw new ActionError('DUPLICATE_TARGET_NOT_FOUND', 404);
    return { requestId, issueStatus: issue.liveIssue?.issueStatus ?? null };
  }

  async previewDuplicate(input) {
    const action = normalized(input);
    this.assertIssueOwnership(action.primaryIssueId);
    const duplicateTarget = await this.resolveDuplicateTarget(action.payload.duplicateOfIssueId);
    return { ...this.preview(input), duplicateTarget };
  }

  async resolveBugfixWaker() {
    try {
      const wakerId = typeof this.adapter.resolveWaker === 'function'
        ? await this.adapter.resolveWaker('bugfix') : this.adapter.bugfixWakerId;
      if (!wakerId) throw new Error('BUGFIX_WAKER_UNAVAILABLE');
      return wakerId;
    } catch {
      throw new ActionError('BUGFIX_WAKER_UNAVAILABLE', 409);
    }
  }

  async resolveCrWaker() {
    const wakerId = this.store.getSettings().crWakerId ?? this.adapter.crWakerId;
    if (!wakerId) throw new ActionError('CR_WAKER_UNAVAILABLE', 409);
    return wakerId;
  }

  async verifyExternalSession(sessionId, expectedWakerId = this.adapter.diagnosisWakerId) {
    let session;
    try {
      session = await this.adapter.getSession(sessionId);
    } catch {
      throw new ActionError('WAKER_SESSION_UNKNOWN', 409);
    }
    if (!expectedWakerId || session.raw?.agentId !== expectedWakerId) {
      throw new ActionError('WAKER_SESSION_OWNER_MISMATCH', 403);
    }
    if (['failed', 'error', 'timeout', 'unknown'].includes(session.status)) {
      throw new ActionError('WAKER_SESSION_UNKNOWN', 409);
    }
    return session;
  }

  async claimDiagnosisSession({ issueId: primaryIssueId, sessionId: externalSessionId } = {}) {
    if (!issueId(primaryIssueId)) throw new ActionError('INVALID_PRIMARY_ISSUE');
    if (!sessionId(externalSessionId)) throw new ActionError('INVALID_WAKER_SESSION');
    const issue = await this.provider.getIssue(primaryIssueId);
    if (!issue) throw new ActionError('ISSUE_NOT_FOUND', 404);
    await this.verifyExternalSession(externalSessionId);
    const existing = this.store.diagnosisBySession(primaryIssueId, externalSessionId);
    const latest = this.store.latestDiagnosisAction(primaryIssueId);
    if (latest && ['previewed', 'executing', 'unknown'].includes(latest.status)) {
      if (latest.wakerSessionId === externalSessionId && latest.status === 'executing') return latest;
      if (latest.wakerSessionId === externalSessionId && latest.status === 'unknown') {
        if (latest.errorCode === 'WAKER_RUN_UNKNOWN') return this.refresh(latest.id);
        throw new ActionError('DIAGNOSIS_SESSION_UNKNOWN', 409);
      }
      throw new ActionError('DIAGNOSIS_SESSION_CONFLICT', 409);
    }
    if (existing) return existing;
    const action = this.store.createPreview({
      actionKey: `console-diagnosis:${primaryIssueId}:${externalSessionId}`,
      type: 'diagnose_issue',
      primaryIssueId,
      targetIds: [primaryIssueId],
      payload: {},
    });
    if (action.status !== 'previewed') return action;
    return this.store.update(action.id, { status: 'executing', wakerSessionId: externalSessionId, errorCode: null });
  }

  async claimBugfixSession({ issueId: primaryIssueId, sessionId: externalSessionId } = {}) {
    if (!issueId(primaryIssueId)) throw new ActionError('INVALID_PRIMARY_ISSUE');
    if (!sessionId(externalSessionId)) throw new ActionError('INVALID_WAKER_SESSION');
    const issue = await this.provider.getIssue(primaryIssueId);
    if (!issue) throw new ActionError('ISSUE_NOT_FOUND', 404);
    this.assertIssueOwnership(primaryIssueId);
    const wakerId = await this.resolveBugfixWaker();
    await this.verifyExternalSession(externalSessionId, wakerId);
    const existing = this.store.bugfixBySession(externalSessionId);
    if (existing && existing.primaryIssueId !== primaryIssueId) throw new ActionError('BUGFIX_SESSION_CONFLICT', 409);
    const latest = this.store.latestBugfixAction(primaryIssueId);
    if (latest && latest.wakerSessionId !== externalSessionId
      && ['previewed', 'executing', 'unknown'].includes(latest.status)) {
      throw new ActionError('BUGFIX_SESSION_CONFLICT', 409);
    }
    if (existing) return existing.status === 'executing' ? this.refresh(existing.id) : existing;
    const action = this.store.createPreview({
      actionKey: `console-bugfix:${primaryIssueId}:${externalSessionId}`,
      type: 'dispatch_bugfix',
      primaryIssueId,
      targetIds: [primaryIssueId],
      payload: { diagnosisSummary: '从已核实的 Bugfix Waker Session 回填关联，未重新下发任务。' },
      roundNo: this.store.nextRound(primaryIssueId, 'dispatch_bugfix'),
      parentActionId: this.store.latestDiagnosisAction(primaryIssueId)?.id ?? null,
    });
    const claimed = this.store.update(action.id, {
      status: 'executing', wakerSessionId: externalSessionId, wakerId, errorCode: null,
    });
    return this.refresh(claimed.id);
  }

  async completeDiagnosisSession({ issueId: primaryIssueId, sessionId: externalSessionId, result } = {}) {
    if (!issueId(primaryIssueId)) throw new ActionError('INVALID_PRIMARY_ISSUE');
    if (!sessionId(externalSessionId)) throw new ActionError('INVALID_WAKER_SESSION');
    const diagnosis = normalizeDiagnosis(result);
    if (!diagnosis) throw new ActionError('DIAGNOSIS_RESULT_INVALID');
    const action = this.store.diagnosisBySession(primaryIssueId, externalSessionId);
    if (!action) throw new ActionError('DIAGNOSIS_SESSION_NOT_CLAIMED', 404);
    await this.verifyExternalSession(externalSessionId);
    if (action.status === 'completed') {
      if (JSON.stringify(normalizeDiagnosis(action.diagnosisResult)) !== JSON.stringify(diagnosis)) {
        throw new ActionError('DIAGNOSIS_RESULT_CONFLICT', 409);
      }
      return action;
    }
    const recoverable = action.status === 'unknown'
      && ['WAKER_RUN_UNKNOWN', 'DIAGNOSIS_RESULT_INVALID'].includes(action.errorCode);
    if (action.status !== 'executing' && !recoverable) throw new ActionError('ACTION_NOT_CONFIRMABLE', 409);
    const { action: current, updated } = this.store.completeWithStatus(action.id, ['executing', 'unknown'], {
      status: 'completed',
      diagnosisResult: { ...diagnosis, sessionId: externalSessionId },
      diagnosedAt: new Date().toISOString(),
      errorCode: null,
    });
    if (!updated) {
      if (current?.status === 'completed'
        && JSON.stringify(normalizeDiagnosis(current.diagnosisResult)) === JSON.stringify(diagnosis)) return current;
      throw new ActionError('DIAGNOSIS_RESULT_CONFLICT', 409);
    }
    this.notify(current);
    return current;
  }

  async completeBugfixSession({ issueId: primaryIssueId, sessionId: externalSessionId, result } = {}) {
    if (!issueId(primaryIssueId)) throw new ActionError('INVALID_PRIMARY_ISSUE');
    if (!sessionId(externalSessionId)) throw new ActionError('INVALID_WAKER_SESSION');
    const bugfix = normalizeBugfixResult(result);
    if (!bugfix) throw new ActionError('BUGFIX_RESULT_INVALID');
    const action = this.store.bugfixBySession(externalSessionId);
    if (!action) throw new ActionError('BUGFIX_SESSION_NOT_CLAIMED', 404);
    if (action.primaryIssueId !== primaryIssueId) throw new ActionError('BUGFIX_SESSION_CONFLICT', 409);
    const wakerId = await this.resolveBugfixWaker();
    await this.verifyExternalSession(externalSessionId, wakerId);
    if (action.status === 'completed') {
      if (JSON.stringify(action.businessResult) !== JSON.stringify(bugfix)) {
        throw new ActionError('BUGFIX_RESULT_CONFLICT', 409);
      }
      return action;
    }
    const recoverable = action.status === 'unknown'
      && ['WAKER_RUN_UNKNOWN', 'BUGFIX_RESULT_INVALID'].includes(action.errorCode);
    if (action.status !== 'executing' && !recoverable) throw new ActionError('ACTION_NOT_CONFIRMABLE', 409);
    const { action: current, updated } = this.store.completeWithStatus(action.id, ['executing', 'unknown'], {
      status: 'completed', businessResult: bugfix, errorCode: null,
    });
    if (!updated) {
      if (current?.status === 'completed'
        && JSON.stringify(current.businessResult) === JSON.stringify(bugfix)) return current;
      throw new ActionError('BUGFIX_RESULT_CONFLICT', 409);
    }
    this.notify(current);
    return current;
  }

  async claimCrSession({ issueId: primaryIssueId, sessionId: externalSessionId } = {}) {
    if (!issueId(primaryIssueId)) throw new ActionError('INVALID_PRIMARY_ISSUE');
    if (!sessionId(externalSessionId)) throw new ActionError('INVALID_WAKER_SESSION');
    const issue = await this.provider.getIssue(primaryIssueId);
    if (!issue) throw new ActionError('ISSUE_NOT_FOUND', 404);
    this.assertIssueOwnership(primaryIssueId);
    const wakerId = await this.resolveCrWaker();
    await this.verifyExternalSession(externalSessionId, wakerId);
    const existing = this.store.crBySession(externalSessionId);
    if (existing && existing.primaryIssueId !== primaryIssueId) throw new ActionError('CR_SESSION_CONFLICT', 409);
    const latest = this.store.latestCrAction(primaryIssueId);
    if (latest && latest.wakerSessionId !== externalSessionId
      && ['previewed', 'executing', 'unknown'].includes(latest.status)) {
      throw new ActionError('CR_SESSION_CONFLICT', 409);
    }
    if (existing) return existing.status === 'executing' ? this.refresh(existing.id) : existing;
    const action = this.store.createPreview({
      actionKey: `console-cr:${primaryIssueId}:${externalSessionId}`,
      type: 'dispatch_cr',
      primaryIssueId,
      targetIds: [primaryIssueId],
      payload: { diagnosisSummary: '从已核实的 CR Waker Session 回填关联，未重新下发任务。' },
      roundNo: this.store.nextRound(primaryIssueId, 'dispatch_cr'),
      parentActionId: this.store.latestBugfixAction(primaryIssueId)?.id ?? null,
    });
    const claimed = this.store.update(action.id, {
      status: 'executing', wakerSessionId: externalSessionId, wakerId, errorCode: null,
    });
    return this.refresh(claimed.id);
  }

  async completeCrSession({ issueId: primaryIssueId, sessionId: externalSessionId, result } = {}) {
    if (!issueId(primaryIssueId)) throw new ActionError('INVALID_PRIMARY_ISSUE');
    if (!sessionId(externalSessionId)) throw new ActionError('INVALID_WAKER_SESSION');
    const cr = normalizeCrResult(result);
    if (!cr) throw new ActionError('CR_RESULT_INVALID');
    const action = this.store.crBySession(externalSessionId);
    if (!action) throw new ActionError('CR_SESSION_NOT_CLAIMED', 404);
    if (action.primaryIssueId !== primaryIssueId) throw new ActionError('CR_SESSION_CONFLICT', 409);
    const wakerId = await this.resolveCrWaker();
    await this.verifyExternalSession(externalSessionId, wakerId);
    if (action.status === 'completed') {
      if (JSON.stringify(action.businessResult) !== JSON.stringify(cr)) {
        throw new ActionError('CR_RESULT_CONFLICT', 409);
      }
      return action;
    }
    const recoverable = action.status === 'unknown'
      && ['WAKER_RUN_UNKNOWN', 'CR_RESULT_INVALID'].includes(action.errorCode);
    if (action.status !== 'executing' && !recoverable) throw new ActionError('ACTION_NOT_CONFIRMABLE', 409);
    const { action: current, updated } = this.store.completeWithStatus(action.id, ['executing', 'unknown'], {
      status: 'completed', businessResult: cr, errorCode: null,
    });
    if (!updated) {
      if (current?.status === 'completed'
        && JSON.stringify(current.businessResult) === JSON.stringify(cr)) return current;
      throw new ActionError('CR_RESULT_CONFLICT', 409);
    }
    this.notify(current);
    return current;
  }

  async verifyReplyCompletion(action) {
    if (!this.liveIssueProvider || !this.emailRecordProvider) {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'BUSINESS_VERIFIER_UNAVAILABLE' });
    }
    const claimed = await this.adapter.getActionResult(action.wakerSessionId);
    const recordId = claimed?.email?.recordId;
    if (typeof recordId !== 'string' || !recordId.trim()) {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'ACTION_RESULT_INVALID' });
    }
    let record;
    try {
      const records = await this.emailRecordProvider(action.primaryIssueId);
      record = records.find((item) => item.id === recordId && item.requestId === action.primaryIssueId
        && item.successfullySent === true && item.status === 1);
    } catch {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'EMAIL_RESULT_NOT_CONFIRMED' });
    }
    if (!record) return this.store.update(action.id, { status: 'unknown', errorCode: 'EMAIL_RESULT_NOT_CONFIRMED' });
    if (record.subject !== action.payload.emailSubject
      || !['issue_manual_reply', 'issue_resolution_reply'].includes(record.triggerSceneCode)) {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'EMAIL_RESULT_CONFLICT' });
    }
    const email = {
      status: 'sent', recordId, subject: record.subject,
      scene: record.triggerSceneCode, emailDate: record.emailDate,
    };
    let targets;
    try {
      targets = await Promise.all(action.targetIds.map(async (requestId) => {
        const live = await this.liveIssueProvider(requestId);
        const saved = this.store.saveLiveIssue(live);
        return { requestId, issueStatus: saved.issueStatus, syncedAt: saved.syncedAt };
      }));
    } catch {
      return this.store.update(action.id, {
        status: 'partial_email_sent', errorCode: 'ISSUE_COMPLETION_UNKNOWN',
        businessResult: { email, completion: { status: 'unknown' }, targets: [] },
      });
    }
    const unresolved = targets.filter((item) => !resolvedStatuses.has(item.issueStatus));
    const businessResult = {
      email,
      completion: {
        status: unresolved.length ? 'unconfirmed' : 'resolved',
        receipt: typeof claimed.completion?.receipt === 'string' ? claimed.completion.receipt : null,
      },
      targets,
    };
    if (unresolved.length) {
      return this.store.update(action.id, {
        status: 'partial_email_sent', errorCode: 'ISSUE_COMPLETION_NOT_CONFIRMED', businessResult,
      });
    }
    return this.store.update(action.id, { status: 'completed', errorCode: null, businessResult });
  }

  async verifyDuplicateCompletion(action) {
    if (!this.liveIssueProvider) {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'BUSINESS_VERIFIER_UNAVAILABLE' });
    }
    let saved;
    try {
      const live = await this.liveIssueProvider(action.primaryIssueId);
      if (live?.requestId !== action.primaryIssueId) throw new Error('ISSUE_COMPLETION_UNKNOWN');
      saved = this.store.saveLiveIssue(live);
    } catch {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'ISSUE_COMPLETION_UNKNOWN' });
    }
    const completion = {
      requestId: action.primaryIssueId,
      status: saved.issueStatus,
      duplicateOfIssueId: action.payload.duplicateOfIssueId,
      syncedAt: saved.syncedAt,
    };
    const businessResult = { completion, targets: [completion] };
    if (!resolvedStatuses.has(saved.issueStatus)) {
      return this.store.update(action.id, {
        status: 'unknown', errorCode: 'ISSUE_COMPLETION_NOT_CONFIRMED', businessResult,
      });
    }
    return this.store.update(action.id, { status: 'completed', errorCode: null, businessResult });
  }

  async verifyDwsCompletion(action) {
    if (!this.liveIssueProvider) {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'BUSINESS_VERIFIER_UNAVAILABLE' });
    }
    let saved;
    try {
      const live = await this.liveIssueProvider(action.primaryIssueId);
      if (live?.requestId !== action.primaryIssueId) throw new Error('ISSUE_COMPLETION_UNKNOWN');
      saved = this.store.saveLiveIssue(live);
    } catch {
      return this.store.update(action.id, { status: 'unknown', errorCode: 'ISSUE_COMPLETION_UNKNOWN' });
    }
    const completion = {
      requestId: action.primaryIssueId,
      status: saved.issueStatus,
      syncedAt: saved.syncedAt,
    };
    const businessResult = { completion, targets: [completion] };
    if (!resolvedStatuses.has(saved.issueStatus)) {
      return this.store.update(action.id, {
        status: 'unknown', errorCode: 'ISSUE_COMPLETION_NOT_CONFIRMED', businessResult,
      });
    }
    return this.store.update(action.id, { status: 'completed', errorCode: null, businessResult });
  }

  async startSession(action) {
    const sessionTitle = action.type === 'diagnose_issue' ? `diagnosis ${action.primaryIssueId}`
      : action.type === 'dispatch_bugfix' ? `bugfix ${action.primaryIssueId}`
        : action.type === 'dispatch_cr' ? `cr ${action.primaryIssueId}`
          : `${ACTIONS[action.type]} · ${action.primaryIssueId.slice(0, 8)}`;
    const bugfixBaseBranch = this.store.getSettings().bugfixBaseBranch ?? 'main';
    if (action.type === 'dispatch_cr') this.adapter.crWakerId = await this.resolveCrWaker();
    const request = {
      target: action.type === 'dispatch_bugfix' ? 'bugfix'
        : action.type === 'dispatch_cr' ? 'cr' : 'diagnosis',
      actionType: action.type,
      title: sessionTitle,
      message: messageFor(action, { bugfixBaseBranch }),
    };
    if (['dispatch_bugfix', 'dispatch_cr'].includes(action.type)) {
      if (typeof this.adapter.findSessionByTitle === 'function') {
        const wakerId = action.type === 'dispatch_cr' ? this.adapter.crWakerId : await this.resolveBugfixWaker();
        const existing = await this.adapter.findSessionByTitle(sessionTitle, wakerId);
        if (existing) {
          const registered = action.type === 'dispatch_bugfix'
            ? this.store.bugfixBySession(existing) : this.store.crBySession(existing);
          if (registered) {
            const cursor = typeof this.adapter.getSessionCursor === 'function'
              ? await this.adapter.getSessionCursor(existing) : null;
            this.store.update(action.id, { wakerSessionId: existing, startCursor: cursor });
            return this.adapter.resumeSession({ ...request, sessionId: existing });
          }
          return { sessionId: existing, status: 'running', reused: true };
        }
      }
      return this.adapter.createSession(request);
    }
    if (action.type !== 'diagnose_issue') return this.adapter.createSession(request);
    const issue = await this.provider.getIssue(action.primaryIssueId);
    if (!issue) throw new ActionError('ISSUE_NOT_FOUND', 404);
    const sessionId = this.store.latestDiagnosis(action.primaryIssueId)?.sessionId ?? issue.diagnosis?.sessionId;
    if (!sessionId) return this.adapter.createSession(request);
    const current = await this.adapter.getSession(sessionId);
    if (['pending', 'starting', 'running', 'active', 'executing'].includes(current.status)) {
      return { sessionId, status: 'running', reused: true };
    }
    if (current.status === 'unknown') throw new ActionError('WAKER_SESSION_UNKNOWN', 409);
    const cursor = typeof this.adapter.getSessionCursor === 'function'
      ? await this.adapter.getSessionCursor(sessionId) : null;
    this.store.update(action.id, { wakerSessionId: sessionId, startCursor: cursor });
    return this.adapter.resumeSession({ ...request, sessionId });
  }

  async confirm(id, { confirmedByUser } = {}) {
    if (confirmedByUser !== true) throw new ActionError('EXPLICIT_CONFIRMATION_REQUIRED');
    const action = this.store.get(id);
    if (!action) throw new ActionError('ACTION_NOT_FOUND', 404);
    if (action.status === 'executing') return action;
    if (action.status !== 'previewed') throw new ActionError('ACTION_NOT_CONFIRMABLE', 409);
    this.assertIssueOwnership(action.primaryIssueId);
    if (action.type === 'close_as_duplicate') {
      await this.resolveDuplicateTarget(action.payload.duplicateOfIssueId);
    }
    if (!this.store.claimStart(id)) {
      const current = this.store.get(id);
      if (current.status === 'executing') return current;
      throw new ActionError('ACTION_NOT_CONFIRMABLE', 409);
    }
    try {
      const session = await this.startSession(action);
      const fields = { status: 'executing', wakerSessionId: session.sessionId, errorCode: null };
      if (action.type === 'dispatch_bugfix') fields.wakerId = session.wakerId ?? this.adapter.bugfixWakerId ?? null;
      if (action.type === 'dispatch_cr') fields.wakerId = session.wakerId ?? this.adapter.crWakerId ?? null;
      return this.store.update(id, fields);
    } catch (error) {
      this.logger.error('[dashboard] confirm start failed', JSON.stringify({
        actionId: id,
        actionType: action.type,
        errorName: typeof error?.name === 'string' ? error.name : null,
        errorCode: typeof error?.code === 'string' ? error.code : null,
        errorSignal: typeof error?.signal === 'string' ? error.signal : null,
        errorKilled: error?.killed === true,
        errorMessage: String(error?.message ?? error).slice(0, 500),
      }));
      return this.store.update(id, { status: 'unknown', errorCode: 'WAKER_START_UNKNOWN' });
    }
  }

  async refresh(id) {
    const action = this.store.get(id);
    if (!action) throw new ActionError('ACTION_NOT_FOUND', 404);
    if (action.status === 'partial_email_sent' && replyTypes.has(action.type)) {
      try { return await this.verifyReplyCompletion(action); } catch {
        return this.store.update(id, { status: 'unknown', errorCode: 'ACTION_RESULT_INVALID' });
      }
    }
    if (action.type === 'close_as_duplicate' && action.status === 'unknown'
      && ['ISSUE_COMPLETION_UNKNOWN', 'ISSUE_COMPLETION_NOT_CONFIRMED'].includes(action.errorCode)) {
      return this.verifyDuplicateCompletion(action);
    }
    if (action.type === 'close_dws' && action.status === 'unknown'
      && ['ISSUE_COMPLETION_UNKNOWN', 'ISSUE_COMPLETION_NOT_CONFIRMED'].includes(action.errorCode)) {
      return this.verifyDwsCompletion(action);
    }
    const recoverDiagnosis = ['diagnose_issue', 'dispatch_bugfix', 'dispatch_cr'].includes(action.type)
      && action.status === 'unknown' && action.wakerSessionId
      && ['WAKER_RUN_UNKNOWN', 'WAKER_START_UNKNOWN', 'DIAGNOSIS_RESULT_INVALID', 'BUGFIX_RESULT_INVALID', 'CR_RESULT_INVALID'].includes(action.errorCode);
    const recoverDwsClose = action.type === 'close_dws' && action.status === 'unknown'
      && action.wakerSessionId && ['WAKER_RUN_UNKNOWN', 'WAKER_START_UNKNOWN'].includes(action.errorCode);
    if (action.status === 'executing' && !action.wakerSessionId) {
      const claimedAt = new Date(action.updatedAt).getTime();
      if (Number.isFinite(claimedAt) && Date.now() - claimedAt > 60_000) {
        return this.updateIfActive(id, { status: 'unknown', errorCode: 'WAKER_START_UNKNOWN' });
      }
      return action;
    }
    if ((action.status !== 'executing' && !recoverDiagnosis && !recoverDwsClose) || !action.wakerSessionId) return action;
    let session;
    try {
      session = await this.adapter.getSession(action.wakerSessionId);
    } catch (error) {
      const failureCount = this.recordSessionQueryFailure(action, error);
      if (action.status === 'executing' && failureCount < sessionQueryFailureThreshold) return action;
      return this.updateIfActive(id, { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN' });
    }
    this.sessionQueryFailures.delete(id);
    if (['completed', 'success', 'succeeded', 'finished'].includes(session.status)) {
      if (['diagnose_issue', 'dispatch_bugfix', 'dispatch_cr'].includes(action.type)
        && Number.isInteger(action.startCursor) && typeof this.adapter.getSessionCursor === 'function') {
        try {
          const currentCursor = await this.adapter.getSessionCursor(action.wakerSessionId);
          if (!(currentCursor > action.startCursor)) {
            return this.updateIfActive(id, { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN' });
          }
        } catch {
          return this.updateIfActive(id, { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN' });
        }
      }
      if (replyTypes.has(action.type)) {
        try { return await this.verifyReplyCompletion(action); } catch {
          return this.store.update(id, { status: 'unknown', errorCode: 'ACTION_RESULT_INVALID' });
        }
      }
      if (action.type === 'close_as_duplicate') return this.verifyDuplicateCompletion(action);
      if (action.type === 'close_dws') return this.verifyDwsCompletion(action);
      if (action.type === 'dispatch_bugfix') {
        try {
          const result = await this.adapter.getBugfixResult(action.wakerSessionId, action.startCursor ?? null);
          if (!result) {
            if (session.raw?.runtimeState === 'waiting_input') {
              return this.updateIfActive(id, { status: 'executing', errorCode: null });
            }
            return this.updateIfActive(id, { status: 'unknown', errorCode: 'BUGFIX_RESULT_INVALID' });
          }
          const updated = this.updateIfActive(id, { status: 'completed', businessResult: result, errorCode: null });
          this.notify(updated);
          return updated;
        } catch {
          return this.updateIfActive(id, { status: 'unknown', errorCode: 'BUGFIX_RESULT_INVALID' });
        }
      }
      if (action.type === 'dispatch_cr') {
        try {
          const result = await this.adapter.getCrResult(action.wakerSessionId, action.startCursor ?? null);
          if (!result) {
            if (session.raw?.runtimeState === 'waiting_input') {
              return this.updateIfActive(id, { status: 'executing', errorCode: null });
            }
            return this.updateIfActive(id, { status: 'unknown', errorCode: 'CR_RESULT_INVALID' });
          }
          const updated = this.updateIfActive(id, { status: 'completed', businessResult: result, errorCode: null });
          this.notify(updated);
          return updated;
        } catch {
          return this.updateIfActive(id, { status: 'unknown', errorCode: 'CR_RESULT_INVALID' });
        }
      }
      if (action.type !== 'diagnose_issue') return this.updateIfActive(id, { status: 'completed' });
      try {
        const diagnosis = await this.adapter.getDiagnosisResult(action.wakerSessionId, action.startCursor ?? null);
        if (!diagnosis) return this.updateIfActive(id, { status: 'unknown', errorCode: 'DIAGNOSIS_RESULT_INVALID' });
        const updated = this.updateIfActive(id, {
          status: 'completed',
          diagnosisResult: { ...diagnosis, sessionId: action.wakerSessionId },
          diagnosedAt: new Date().toISOString(),
          errorCode: null,
        });
        this.notify(updated);
        return updated;
      } catch {
        return this.updateIfActive(id, { status: 'unknown', errorCode: 'DIAGNOSIS_RESULT_INVALID' });
      }
    }
    if (['failed', 'error', 'timeout'].includes(session.status)) {
      return this.updateIfActive(id, { status: 'failed', errorCode: 'WAKER_RUN_FAILED' });
    }
    if ((recoverDiagnosis || recoverDwsClose) && ['pending', 'starting', 'running', 'active', 'executing'].includes(session.status)) {
      return this.updateIfActive(id, { status: 'executing', errorCode: null });
    }
    if (session.status === 'unknown') return this.updateIfActive(id, { status: 'unknown', errorCode: 'WAKER_RUN_UNKNOWN' });
    return action;
  }
}
