import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class DwsCliSender {
  constructor({ cliPath } = {}) {
    this.cliPath = cliPath ?? process.env.QODERWAKE_DWS_CLI_PATH ?? null;
  }

  available() {
    return typeof this.cliPath === 'string' && this.cliPath.length > 0;
  }

  async run(args) {
    const { stdout } = await execFileAsync(this.cliPath, args, {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
      env: process.env,
    });
    return JSON.parse(stdout);
  }

  async resolveUserId(workNo) {
    const result = await this.run(['contact', 'user', 'search', '--query', workNo, '--format', 'json']);
    const candidates = Array.isArray(result) ? result : result.data ?? result.users ?? [];
    const ids = [...new Set(candidates.map((item) => item.userId ?? item.id).filter(Boolean))];
    if (ids.length !== 1) throw new Error('DWS_USER_NOT_UNIQUE');
    return ids[0];
  }

  async sendDirectMessage({ userId, title, content }) {
    return this.run([
      'chat', 'message', 'send', '-y', '--user', userId,
      '--title', title, '--content', content, '--format', 'json',
    ]);
  }

  async listDirectMessages({ userId, since }) {
    const result = await this.run([
      'chat', 'message', 'list-direct', '--user', userId,
      '--time', since, '--limit', '50', '--format', 'json',
    ]);
    return Array.isArray(result) ? result : result.data ?? result.messages ?? result.list ?? [];
  }
}
