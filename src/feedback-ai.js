import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class FeedbackAiError extends Error {
  constructor(code, statusCode = 500) {
    super(code);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function reportContent(value) {
  return value?.content ?? value?.data?.content ?? value?.report?.content ?? null;
}

export class MockFeedbackAiProvider {
  constructor() {
    this.mode = 'mock';
  }

  async getAnalysis(requestId) {
    if (requestId === 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb') {
      return { requestId, status: 'not_found' };
    }
    return {
      requestId,
      status: 'available',
      content: 'Mock Feedback AI 预分析：建议结合日志核验配置同步与连接断开的先后关系。',
    };
  }
}

export class QoderLogFeedbackAiProvider {
  constructor({ cliPath, runner } = {}) {
    this.mode = 'qoder-log';
    this.cliPath = cliPath || process.env.QODER_LOG_CLI_PATH || 'qoder-log';
    this.runner = runner || execFileAsync;
  }

  async getAnalysis(requestId) {
    let stdout;
    try {
      const result = await this.runner(this.cliPath, ['ai', requestId], {
        maxBuffer: 2 * 1024 * 1024,
        timeout: 30_000,
        env: process.env,
      });
      stdout = result.stdout;
    } catch (error) {
      const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
      if (output.includes('AI_REPORT_NOT_FOUND')) return { requestId, status: 'not_found' };
      if (output.includes('AUTH_REQUIRED')) throw new FeedbackAiError('AI_REPORT_AUTH_REQUIRED', 503);
      throw new FeedbackAiError('AI_REPORT_UNAVAILABLE', 503);
    }
    let value;
    try {
      value = JSON.parse(stdout);
    } catch {
      throw new FeedbackAiError('AI_REPORT_INVALID_RESPONSE', 502);
    }
    if (value?.code === 'AI_REPORT_NOT_FOUND' || value?.error === 'AI_REPORT_NOT_FOUND') {
      return { requestId, status: 'not_found' };
    }
    const content = reportContent(value);
    if (typeof content !== 'string' || !content.trim()) {
      throw new FeedbackAiError('AI_REPORT_INVALID_RESPONSE', 502);
    }
    return { requestId, status: 'available', content };
  }
}

export function createFeedbackAiProvider({ demoData }) {
  return demoData ? new MockFeedbackAiProvider() : new QoderLogFeedbackAiProvider();
}
