import test from 'node:test';
import assert from 'node:assert/strict';
import { QoderLogFeedbackAiProvider } from '../src/feedback-ai.js';

const issueId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

test('qoder-log AI provider returns existing report content', async () => {
  const calls = [];
  const provider = new QoderLogFeedbackAiProvider({
    runner: async (...args) => {
      calls.push(args);
      return { stdout: JSON.stringify({ content: 'synthetic AI analysis' }) };
    },
  });
  const result = await provider.getAnalysis(issueId);
  assert.equal(result.status, 'available');
  assert.equal(result.content, 'synthetic AI analysis');
  assert.deepEqual(calls[0][1], ['ai', issueId]);
});

test('qoder-log AI provider distinguishes missing report and unavailable service', async () => {
  const missing = new QoderLogFeedbackAiProvider({
    runner: async () => ({ stdout: JSON.stringify({ code: 'AI_REPORT_NOT_FOUND' }) }),
  });
  assert.deepEqual(await missing.getAnalysis(issueId), { requestId: issueId, status: 'not_found' });
  const unavailable = new QoderLogFeedbackAiProvider({
    runner: async () => { throw Object.assign(new Error('failed'), { stderr: 'AUTH_REQUIRED' }); },
  });
  await assert.rejects(() => unavailable.getAnalysis(issueId), /AI_REPORT_AUTH_REQUIRED/);
});

test('qoder-log AI provider rejects an unrecognized response', async () => {
  const provider = new QoderLogFeedbackAiProvider({ runner: async () => ({ stdout: '{}' }) });
  await assert.rejects(() => provider.getAnalysis(issueId), /AI_REPORT_INVALID_RESPONSE/);
});
