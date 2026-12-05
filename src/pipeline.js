const resolvedStatuses = new Set(['resolved', 'closed', 'completed', 'done', 'finished']);
const crResultStatuses = new Set(['completed']);

export function fixStatusOf(diagnosis) {
  if (['fixed', 'not_fixed', 'unknown', 'pending_verification'].includes(diagnosis?.fixStatus)) return diagnosis.fixStatus;
  const match = typeof diagnosis?.rootCause === 'string'
    ? diagnosis.rootCause.match(/^【修复：([^】]+)】/) : null;
  if (!match) return 'unknown';
  if (match[1] === '已修复') return 'fixed';
  if (match[1] === '未修复') return 'not_fixed';
  if (match[1] === '修复待核验') return 'pending_verification';
  return 'unknown';
}

function actionStatus(action) {
  if (!action) return 'not_started';
  if (action.status === 'previewed') return 'not_started';
  if (action.status === 'queued') return 'queued';
  if (action.status === 'waiting_input') return 'blocked';
  if (action.status === 'executing') return 'running';
  if (action.status === 'failed') return 'failed';
  if (action.status === 'unknown') return 'attention';
  return null;
}

function diagnosisStage(action) {
  const base = actionStatus(action);
  if (base) return { status: base };
  if (action.status !== 'completed') return { status: 'attention' };
  const result = action.diagnosisResult;
  if (!result) return { status: 'attention' };
  return {
    status: result.status === 'confirmed' ? 'confirmed' : 'unresolved',
    diagnosisStatus: result.status,
    fixStatus: fixStatusOf(result),
  };
}

function bugfixStage(action) {
  const base = actionStatus(action);
  if (base) return { status: base };
  if (action.status !== 'completed') return { status: 'attention' };
  const outcome = action.businessResult?.outcome;
  if (outcome === 'fix_ready') return { status: 'fix_ready' };
  if (outcome === 'blocked') return { status: 'blocked' };
  return { status: 'attention' };
}

function shaMatches(reviewedSha, commits) {
  if (!Array.isArray(commits) || !commits.length) return true;
  if (typeof reviewedSha !== 'string' || !reviewedSha) return false;
  return commits.some((sha) => typeof sha === 'string'
    && (sha.startsWith(reviewedSha) || reviewedSha.startsWith(sha)));
}

export function crValidity(action, latestBugfix) {
  if (latestBugfix && action.parentActionId !== latestBugfix.id) return { valid: false, reason: 'STALE_ROUND' };
  if (!shaMatches(action.businessResult?.reviewedSha, latestBugfix?.businessResult?.commits)) {
    return { valid: false, reason: 'SHA_MISMATCH' };
  }
  return { valid: true, reason: null };
}

function crStage(action, latestBugfix) {
  const base = actionStatus(action);
  const stale = Boolean(latestBugfix && action && action.parentActionId !== latestBugfix.id);
  if (base) return { status: stale && base !== 'not_started' ? 'stale' : base, stale };
  if (action.status !== 'completed') return { status: 'attention', stale };
  if (stale) return { status: 'stale', stale };
  const result = action.businessResult;
  if (!result || !crResultStatuses.has(action.status)) return { status: 'attention', stale };
  const validity = crValidity(action, latestBugfix);
  if (!validity.valid) return { status: 'attention', stale, shaMismatch: validity.reason === 'SHA_MISMATCH' };
  return { status: result.verdict === 'blocking' ? 'blocking' : 'non_blocking', stale };
}

function doneStage(store, issueId, actions) {
  const live = store.liveIssue(issueId);
  const liveResolved = live ? resolvedStatuses.has(live.issueStatus) : false;
  const latest = actions.find((action) => ['reply_email', 'close_duplicates', 'close_as_duplicate', 'close_dws'].includes(action.type)
    && ['completed', 'partial_email_sent'].includes(action.status));
  if (!latest) return { status: 'not_started' };
  if (['reply_email', 'close_duplicates'].includes(latest.type)) {
    const action = {
      ...stageAction(latest),
      email: latest.businessResult?.email ?? null,
      completion: latest.businessResult?.completion ?? null,
      targets: latest.businessResult?.targets ?? null,
    };
    if (latest.status === 'partial_email_sent') return { status: 'attention', reason: 'ISSUE_COMPLETION_NOT_CONFIRMED', action };
    if (latest.businessResult?.completion?.status === 'resolved' || liveResolved) return { status: 'done', action };
    return { status: 'attention', action };
  }
  const action = { ...stageAction(latest), completion: latest.businessResult?.completion ?? null };
  return liveResolved ? { status: 'done', action } : { status: 'attention', reason: 'ISSUE_COMPLETION_NOT_CONFIRMED', action };
}

function stageAction(action) {
  if (!action) return null;
  return {
    id: action.id,
    type: action.type,
    status: action.status,
    roundNo: action.roundNo,
    sessionId: action.wakerSessionId ?? null,
    errorCode: action.errorCode,
    parentActionId: action.parentActionId,
    createdAt: action.createdAt,
  };
}

export function derivePipeline(store, issueId, { internalCompletion = false, taskRevision = null, repository = null, snapshotFor = null } = {}) {
  const actions = store.actionsForIssue(issueId);
  const diagnosisAction = actions.find((action) => action.type === 'diagnose_issue');
  const bugfixAction = actions.find((action) => action.type === 'dispatch_bugfix');
  const crAction = actions.find((action) => action.type === 'dispatch_cr');
  const current = (action) => {
    if (!action || !snapshotFor) return true;
    const snapshot = snapshotFor(action);
    return snapshot?.task.revision === taskRevision && (!repository || JSON.stringify(snapshot.project.repository) === JSON.stringify(repository));
  };
  const diagnosis = current(diagnosisAction) ? diagnosisStage(diagnosisAction) : { status: 'stale' };
  const bugfix = current(bugfixAction) ? bugfixStage(bugfixAction) : { status: 'stale' };
  const cr = current(crAction) && current(bugfixAction) ? crStage(crAction, bugfixAction) : { status: 'stale', stale: true };
  const acceptance = actions.find((action) => action.type === 'accept_task' && action.status === 'completed');
  const acceptedCurrent = current(acceptance) && acceptance?.businessResult?.acceptance?.reviewedActionId === crAction?.id && cr.status === 'non_blocking';
  const done = internalCompletion ? { status: acceptedCurrent ? 'done' : 'not_started',
    action: acceptedCurrent ? { ...stageAction(acceptance), acceptance: acceptance.businessResult.acceptance } : null }
    : doneStage(store, issueId, actions);
  const activeStage = done.status === 'done' ? 'done'
    : crAction ? 'cr'
      : bugfixAction ? 'bugfix'
        : diagnosisAction ? 'diagnosis' : 'intake';
  const crHistory = actions.filter((action) => action.type === 'dispatch_cr').map((action) => ({
    ...stageAction(action),
    verdict: action.businessResult?.verdict ?? null,
    reviewedSha: action.businessResult?.reviewedSha ?? null,
    summary: action.businessResult?.summary ?? null,
    findings: action.businessResult?.findings ?? null,
    mrUrl: action.payload?.mrUrl ?? null,
    branch: action.payload?.branch ?? null,
    stale: Boolean(bugfixAction && action.parentActionId !== bugfixAction.id),
  }));
  return {
    issueId,
    activeStage,
    stages: {
      intake: { status: 'ready' },
      diagnosis: { ...diagnosis, action: stageAction(diagnosisAction) },
      bugfix: { ...bugfix, action: stageAction(bugfixAction) },
      cr: { ...cr, action: stageAction(crAction) },
      done: { ...done },
    },
    crHistory,
  };
}
