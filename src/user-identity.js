import { describeFeedbackIssue } from './feedback-live.js';

const issueIdPattern = /^[a-f0-9]{32}$/;
const userIdPattern = /^[A-Za-z0-9_.:-]{1,200}$/;

export class FeedbackUserResolver {
  constructor(store, { cliPath } = {}) {
    this.store = store;
    this.cliPath = cliPath || 'qoder-log';
    this.pending = new Map();
    this.failures = new Map();
  }

  async fetchUserIdentity(issueId) {
    const live = await describeFeedbackIssue(issueId, { cliPath: this.cliPath });
    if (!live.userId || !userIdPattern.test(live.userId) || !live.userName) {
      throw new Error('USER_ID_UNAVAILABLE');
    }
    return { userId: live.userId, userName: live.userName, isContentUser: live.isContentUser };
  }

  async getUserIdentity(issueId) {
    if (!issueIdPattern.test(issueId)) throw new Error('INVALID_PRIMARY_ISSUE');
    const cached = this.store.cachedUserIdentity(issueId);
    if (cached?.userId && cached.userName) return cached;
    if (this.pending.has(issueId)) return this.pending.get(issueId);
    const failedAt = this.failures.get(issueId) ?? 0;
    if (Date.now() - failedAt < 60_000) throw new Error('USER_ID_UNAVAILABLE');
    const request = this.fetchUserIdentity(issueId)
      .then((identity) => this.store.rememberUserIdentity(issueId, identity))
      .catch(() => {
        this.failures.set(issueId, Date.now());
        throw new Error('USER_ID_UNAVAILABLE');
      })
      .finally(() => this.pending.delete(issueId));
    this.pending.set(issueId, request);
    return request;
  }

  async getUserId(issueId) {
    return (await this.getUserIdentity(issueId)).userId;
  }
}
