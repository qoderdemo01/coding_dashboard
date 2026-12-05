import { join } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { createApp } from './app.js';
import { DashboardStore } from './store.js';
import { ProjectTasks } from './project-tasks.js';
import { BridgeAuth } from './bridge-auth.js';
import { BridgeExecution } from './bridge-execution.js';

const mode = process.env.DASHBOARD_MODE ?? (process.env.WAKER_MODE || process.env.FEEDBACK_DB || process.env.FEEDBACK_DEMO ? 'legacy' : 'bridge');
const port = Number(process.env.PORT ?? 4174);
const host = process.env.HOST ?? '127.0.0.1';
let server;
let notifier;
if (mode === 'bridge') {
  const localControl = process.env.DASHBOARD_LOCAL_CONTROL === '1';
  if (localControl && !['127.0.0.1', '::1'].includes(host)) throw new Error('LOCAL_CONTROL_LOOPBACK_REQUIRED');
  const file = process.env.DASHBOARD_BRIDGE_CREDENTIALS_FILE;
  let agents = [];
  if (file) {
    const stat = statSync(file);
    if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('BRIDGE_CREDENTIALS_FILE_MUST_BE_PRIVATE');
    agents = JSON.parse(readFileSync(file, 'utf8')).agents.map(({ tokenEnv, ...agent }) => {
      if (typeof tokenEnv !== 'string' || !/^[A-Z][A-Z0-9_]+$/.test(tokenEnv)) throw new Error('INVALID_TOKEN_ENV');
      return { ...agent, token: process.env[tokenEnv] };
    });
  }
  const auth = new BridgeAuth({ controlToken: process.env.DASHBOARD_CONTROL_TOKEN, agents, localControl });
  const store = new DashboardStore(process.env.DASHBOARD_DB ?? join(process.cwd(), 'runtime', 'bridge.sqlite'));
  const tasks = new ProjectTasks(store);
  const bridge = new BridgeExecution(store, tasks, auth);
  server = createApp({ store, provider: tasks.provider(), adapter: bridge.sessionAdapter(), bridge, auth });
} else if (mode === 'legacy') {
  const [{ createFeedbackAiProvider }, { describeFeedbackIssue, sentFeedbackEmails }, { createFeedbackProvider },
    { FeedbackUserResolver }, { MockWakerAdapter, RealWakerAdapter }, { DwsCliSender }, { DwsNotifier }] = await Promise.all([
    import('./feedback-ai.js'), import('./feedback-live.js'), import('./feedback-provider.js'), import('./user-identity.js'),
    import('./waker-adapter.js'), import('./dws-sender.js'), import('./notifier.js'),
  ]);
  const demoData = process.env.FEEDBACK_DEMO === '1' || !process.env.FEEDBACK_DB;
  const provider = createFeedbackProvider({ feedbackDb: process.env.FEEDBACK_DB, demoData });
  const store = new DashboardStore(process.env.DASHBOARD_DB ?? join(process.cwd(), 'runtime', 'dashboard.sqlite'));
  const adapter = process.env.WAKER_MODE === 'real' ? new RealWakerAdapter({
    diagnosisWakerId: process.env.DIAGNOSIS_WAKER_ID ?? '8eaf0ee9948a', bugfixWakerId: process.env.BUGFIX_WAKER_ID,
    crWakerId: store.getSettings().crWakerId ?? process.env.CR_WAKER_ID ?? 'a0dfb461ea0e',
  }) : new MockWakerAdapter();
  const sender = new DwsCliSender();
  notifier = new DwsNotifier(store, sender.available() ? sender : null, {
    dashboardOrigin: process.env.DASHBOARD_ORIGIN ?? `http://127.0.0.1:${port}`, enabled: sender.available(),
  });
  server = createApp({ provider, store, adapter, aiProvider: createFeedbackAiProvider({ demoData }),
    userResolver: new FeedbackUserResolver(store), notifier, liveIssueProvider: describeFeedbackIssue, emailRecordProvider: sentFeedbackEmails,
    consoleOrigin: process.env.QODERWAKE_CONSOLE_ORIGIN ?? 'http://127.0.0.1:19820' });
} else {
  throw new Error('INVALID_DASHBOARD_MODE');
}
server.listen(port, host, () => {
  console.log(`Dashboard ready (${mode}, port ${port})`);
  notifier?.recover().catch(() => console.error('Notification reconciliation failed'));
});
