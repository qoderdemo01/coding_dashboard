import test from 'node:test';
import assert from 'node:assert/strict';
import { RealWakerAdapter } from '../src/waker-adapter.js';

function adapter() {
  return new RealWakerAdapter({ diagnosisWakerId: '8eaf0ee9948a' });
}

function listResult(items) {
  return items.map(({ sessionId, title }) => ({ sessionId, title }));
}

test('findSessionByTitle falls back to create when the session list exceeds the CLI buffer', async () => {
  const real = adapter();
  const error = new Error('stdout maxBuffer length exceeded');
  error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  real.run = async () => { throw error; };
  assert.equal(await real.findSessionByTitle('cr aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'a0dfb461ea0e'), null);
});

test('findSessionByTitle degrades on any list failure instead of blocking the start', async () => {
  const real = adapter();
  real.run = async () => { throw new Error('ETIMEDOUT'); };
  assert.equal(await real.findSessionByTitle('bugfix bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '46fa52695068'), null);
});

test('findSessionByTitle returns null when no session matches the exact title', async () => {
  const real = adapter();
  real.run = async () => listResult([
    { sessionId: '00000000-0000-4000-8000-000000000001', title: 'cr other-issue' },
  ]);
  assert.equal(await real.findSessionByTitle('cr cccccccccccccccccccccccccccccccc', 'a0dfb461ea0e'), null);
});

test('findSessionByTitle returns the session id of an exact title match', async () => {
  const real = adapter();
  real.run = async () => listResult([
    { sessionId: '00000000-0000-4000-8000-000000000001', title: 'cr other-issue' },
    { sessionId: '00000000-0000-4000-8000-000000000002', title: 'cr aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  ]);
  assert.equal(await real.findSessionByTitle('cr aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'a0dfb461ea0e'), '00000000-0000-4000-8000-000000000002');
});

test('findSessionByTitle still rejects ambiguous duplicate titles', async () => {
  const real = adapter();
  real.run = async () => listResult([
    { sessionId: '00000000-0000-4000-8000-000000000001', title: 'cr aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    { sessionId: '00000000-0000-4000-8000-000000000002', title: 'cr aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  ]);
  await assert.rejects(() => real.findSessionByTitle('cr aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'a0dfb461ea0e'), /WAKER_SESSION_TITLE_AMBIGUOUS/);
});

function detailResult(overrides = {}) {
  return {
    runtimeState: 'waiting_input', status: 'stopped', pid: null,
    latestUserExecution: { status: 'success' }, ...overrides,
  };
}

test('getSession maps an interrupted session to failed instead of completed', async () => {
  const real = adapter();
  real.run = async () => detailResult({ runtimeState: 'interrupted', status: 'stopped', latestUserExecution: { status: 'cancelled' } });
  assert.deepEqual(await real.getSession('00000000-0000-4000-8000-000000000009'), { status: 'failed', raw: detailResult({ runtimeState: 'interrupted', status: 'stopped', latestUserExecution: { status: 'cancelled' } }) });
});

test('getSession maps a cancelled execution to failed even when the runtime state looks idle', async () => {
  const real = adapter();
  real.run = async () => detailResult({ runtimeState: 'stopped', status: 'stopped', latestUserExecution: { status: 'cancelled' } });
  const session = await real.getSession('00000000-0000-4000-8000-000000000010');
  assert.equal(session.status, 'failed');
});

test('getSession keeps waiting_input success sessions as completed', async () => {
  const real = adapter();
  real.run = async () => detailResult();
  const session = await real.getSession('00000000-0000-4000-8000-000000000011');
  assert.equal(session.status, 'completed');
});
