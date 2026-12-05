import { fixStatusOf, crValidity } from './pipeline.js';

export class DwsNotifier {
  constructor(store, sender, { dashboardOrigin = 'http://127.0.0.1:4174', enabled = true } = {}) {
    this.store = store;
    this.sender = sender;
    this.dashboardOrigin = dashboardOrigin;
    this.enabled = enabled && Boolean(sender);
  }

  buildNotification(action) {
    const issueId = action.primaryIssueId;
    const marker = `[#${action.id.slice(0, 8)}]`;
    const detailUrl = `${this.dashboardOrigin}/?issue=${issueId}`;
    const diagnosisSessionUrl = `${this.dashboardOrigin}/api/issues/${issueId}/diagnosis-session/open`;
    const actionSessionUrl = `${this.dashboardOrigin}/api/actions/${action.id}/session/open`;
    const base = {
      dedupeKey: `${action.type}:${action.id}:completed`,
      issueId,
      recipientWorkNo: this.store.getSettings().notifyWorkNo,
    };
    if (action.type === 'diagnose_issue' && action.status === 'completed') {
      const result = action.diagnosisResult;
      if (!result) return null;
      if (result.status !== 'confirmed') {
        const missing = (result.missingMaterials ?? []).slice(0, 2).join('\n');
        return {
          ...base, stage: 'diagnosis', kind: 'diagnosis_unlocated',
          title: `Feedback 诊断未定位 ${issueId.slice(0, 8)}`,
          text: `问题 ${issueId} 诊断未定位根因（${result.status}），需要补充信息后继续。\n${missing}\n诊断会话：${diagnosisSessionUrl}\n详情：${detailUrl}\n${marker}`,
        };
      }
      if (fixStatusOf(result) === 'fixed') {
        return {
          ...base, stage: 'diagnosis', kind: 'diagnosis_fixed_email',
          title: `Feedback 已有修复 ${issueId.slice(0, 8)}`,
          text: `问题 ${issueId} 诊断确认已有分支/发布修复覆盖。对客邮件草稿请在 Dashboard 核对，确认后再发送（不会自动发送）。\n详情：${detailUrl}\n${marker}`,
        };
      }
      return {
        ...base, stage: 'diagnosis', kind: 'diagnosis_confirmed',
        title: `Feedback 诊断已定位 ${issueId.slice(0, 8)}`,
        text: `问题 ${issueId} 已定位根因，修复状态：${fixStatusOf(result)}。可在 Dashboard 下发 Bugfix。\n诊断会话：${diagnosisSessionUrl}\n详情：${detailUrl}\n${marker}`,
      };
    }
    if (action.type === 'dispatch_bugfix' && action.status === 'completed') {
      const result = action.businessResult;
      if (result?.outcome === 'blocked') {
        return {
          ...base, stage: 'bugfix', kind: 'bugfix_blocked',
          title: `Bugfix 待人工介入 ${issueId.slice(0, 8)}`,
          text: `问题 ${issueId} 修复流程暂停：${result.blockedReason ?? '测试或提交门禁未通过'}。请人工介入处理。\n修复会话：${actionSessionUrl}\n详情：${detailUrl}\n${marker}`,
        };
      }
      if (result?.outcome === 'fix_ready') {
        return {
          ...base, stage: 'bugfix', kind: 'bugfix_fix_ready',
          title: `Bugfix 已就绪 ${issueId.slice(0, 8)}`,
          text: `问题 ${issueId} 修复已通过测试与门禁并创建 MR：${result.mrUrl}\n可在 Dashboard 发起 CR。\n详情：${detailUrl}\n${marker}`,
        };
      }
      return null;
    }
    if (action.type === 'dispatch_cr' && action.status === 'completed') {
      const result = action.businessResult;
      if (!result) return null;
      const validity = crValidity(action, this.store.latestBugfixAction(issueId));
      if (!validity.valid) {
        return {
          ...base, stage: 'cr', kind: 'cr_attention',
          title: `CR 结果待核验 ${issueId.slice(0, 8)}`,
          text: `问题 ${issueId} 的 CR 结果与当前修复轮次或提交不一致（${validity.reason}），不采用其 ${result.verdict} 结论，请人工核验。\n详情：${detailUrl}\n${marker}`,
        };
      }
      if (result.verdict === 'blocking') {
        return {
          ...base, stage: 'cr', kind: 'cr_blocking',
          title: `CR 阻塞 ${issueId.slice(0, 8)}`,
          text: `问题 ${issueId} 代码评审存在阻塞问题，流程暂停。请确认是否需要二次修复。\n${(result.findings ?? []).slice(0, 3).join('\n')}\nCR 会话：${actionSessionUrl}\n详情：${detailUrl}\n${marker}`,
        };
      }
      return {
        ...base,
        stage: 'cr', kind: 'cr_non_blocking',
        recipientWorkNo: action.payload?.reviewerWorkNo ?? base.recipientWorkNo,
        title: `CR 未阻塞 ${issueId.slice(0, 8)}`,
        text: `问题 ${issueId} 代码评审未阻塞（提交 ${result.reviewedSha}）。请进行第二次人工 CR 复核。\n详情：${detailUrl}\n${marker}`,
      };
    }
    return null;
  }

  async onActionCompleted(action) {
    if (!this.enabled || !action) return null;
    const plan = this.buildNotification(action);
    if (!plan) return null;
    const { created, notification } = this.store.reserveNotification({
      dedupeKey: plan.dedupeKey,
      issueId: plan.issueId,
      stage: plan.stage,
      kind: plan.kind,
      payload: { title: plan.title, text: plan.text },
      recipientWorkNo: plan.recipientWorkNo,
    });
    if (!created || notification.status !== 'reserved') return notification;
    return this.deliver(notification, plan);
  }

  async deliver(notification, plan) {
    let userId;
    try {
      userId = await this.sender.resolveUserId(notification.recipientWorkNo);
      await this.sender.sendDirectMessage({
        userId, title: plan.title, content: plan.text,
      });
    } catch {
      return this.store.updateNotification(notification.id, { status: 'unknown', errorCode: 'DWS_SEND_UNKNOWN' });
    }
    return this.recheck(notification, userId);
  }

  async recheck(notification, userId = null) {
    const marker = `[#${notification.dedupeKey.split(':')[1].slice(0, 8)}]`;
    try {
      const recipient = userId ?? await this.sender.resolveUserId(notification.recipientWorkNo);
      const messages = await this.sender.listDirectMessages({
        userId: recipient, since: notification.createdAt,
      });
      const matched = messages.some((message) => JSON.stringify(message).includes(marker));
      if (!matched) {
        return this.store.updateNotification(notification.id, { status: 'unknown', errorCode: 'DWS_RECEIPT_UNKNOWN' });
      }
      return this.store.updateNotification(notification.id, { status: 'sent', errorCode: null });
    } catch {
      return this.store.updateNotification(notification.id, { status: 'unknown', errorCode: 'DWS_RECEIPT_UNKNOWN' });
    }
  }

  async recover() {
    if (!this.enabled) return { rechecked: 0, delivered: 0 };
    let rechecked = 0;
    let delivered = 0;
    for (const notification of this.store.notificationsByStatus('reserved')) {
      await this.recheck(notification);
      rechecked += 1;
    }
    for (const action of this.store.completedNotifyActions()) {
      const result = await this.onActionCompleted(action);
      if (result?.status === 'sent') delivered += 1;
    }
    return { rechecked, delivered };
  }
}
