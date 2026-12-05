import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describeFeedbackIssue, sentFeedbackEmails } from '../src/feedback-live.js';

test('live Feedback provider maps the current assignee without contact fields', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-feedback-assignee-'));
  const cliPath = join(directory, 'qoder-log');
  const requestId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const payload = JSON.stringify({
    success: true,
    data: {
      requestId,
      issueStatus: 'processing',
      processState: null,
      processResult: null,
      gmtModified: '2026-11-11T10:00:00+08:00',
      assignedToWorkNo: '400394',
      assignedToName: '王彦彬(言宥)',
      userId: 'customer-user-id',
      userName: '247255',
      userEmail: 'private@example.com',
    },
  });
  writeFileSync(cliPath, `#!/bin/sh\nprintf '%s' '${payload}'\n`);
  chmodSync(cliPath, 0o755);
  try {
    const live = await describeFeedbackIssue(requestId, { cliPath });
    assert.equal(live.assignedToWorkNo, '400394');
    assert.equal(live.assignedToName, '王彦彬(言宥)');
    assert.equal(live.userName, '247255');
    assert.equal(live.userEmail, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('sent Feedback email provider returns only verification metadata', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-feedback-live-'));
  const cliPath = join(directory, 'qoder-log');
  const requestId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const payload = JSON.stringify({
    success: true,
    data: {
      requestId,
      emails: [{
        id: 31858,
        requestId,
        type: 'sent',
        status: 1,
        successfullySent: true,
        subject: '关于安全审核卡住的处理建议',
        emailDate: '2026-11-09 14:51:03.221+08',
        triggerSceneCode: 'issue_manual_reply',
        toAddress: 'private@example.com',
        content: 'private body',
      }],
    },
  });
  writeFileSync(cliPath, `#!/bin/sh\nprintf '%s' '${payload}'\n`);
  chmodSync(cliPath, 0o755);
  try {
    const records = await sentFeedbackEmails(requestId, { cliPath });
    assert.deepEqual(records, [{
      id: '31858',
      requestId,
      status: 1,
      successfullySent: true,
      subject: '关于安全审核卡住的处理建议',
      emailDate: '2026-11-09 14:51:03.221+08',
      triggerSceneCode: 'issue_manual_reply',
    }]);
    assert.equal(records[0].toAddress, undefined);
    assert.equal(records[0].content, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
