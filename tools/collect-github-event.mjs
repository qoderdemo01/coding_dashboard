import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DashboardBridgeClient } from '../../skill/dashboard-bridge/scripts/client.mjs';
import { prepareGithubDelivery } from '../src/github-events.js';

export async function readGitHubSnapshot(target, exec = promisify(execFile)) {
  try {
    const { stdout } = await exec('gh', ['api', '--hostname', target.host, '--method', 'GET', target.endpoint], { timeout: 30_000, maxBuffer: 1_000_000 });
    return JSON.parse(stdout);
  } catch { throw new Error('GITHUB_READBACK_UNAVAILABLE'); }
}
async function main() {
  const [projectId, notificationPath] = process.argv.slice(2);
  if (typeof projectId !== 'string' || !/^[a-f0-9]{32}$/.test(projectId) || !notificationPath) throw Error('COLLECTOR_INPUT_REQUIRED');
  const stat = lstatSync(notificationPath);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > 1_000_000) throw Error('PRIVATE_FILE_REQUIRED');
  const notification = JSON.parse(readFileSync(notificationPath, 'utf8'));
  const client = new DashboardBridgeClient({ origin: process.env.DASHBOARD_BRIDGE_ORIGIN, token: process.env.DASHBOARD_BRIDGE_TOKEN,
    stateDir: process.env.DASHBOARD_BRIDGE_STATE_DIR, wakerId: process.env.QODER_AGENT_ID, sessionId: process.env.QODERWAKE_SESSION_ID });
  const projects = await client.request('/api/bridge/projects');
  const project = projects.items.find((item) => item.id === projectId);
  if (!project || project.roles.collector !== client.wakerId) throw Error('COLLECTOR_MISMATCH');
  const prepared = await prepareGithubDelivery({ client, project, notification, readSnapshot: readGitHubSnapshot });
  console.log(JSON.stringify(prepared));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(JSON.stringify({ error: /^[A-Z_]+$/.test(error.message) ? error.message : 'GITHUB_COLLECTOR_FAILED' })); process.exitCode = 1; });
}
