import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../packages/core/src/index.ts';
import { isActivityWaiting, isDaemonIdleForUpdate } from '../apps/daemon/src/auto-update-idle.ts';

function sessionWithActivity(id: string, activity: Session['activity']): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt: '2026-12-27T00:00:00.000Z',
    activity,
  } as Session;
}

test('E23 (AutoUpdate): bare waiting-approval and waiting-input without waiting[] prevent idle restart', async () => {
  assert.equal(isActivityWaiting({ state: 'waiting-approval' }), true);
  assert.equal(isActivityWaiting({ state: 'waiting-input' }), true);
  assert.equal(isActivityWaiting({ state: 'waiting-approval', waiting: [] }), true);
  assert.equal(isActivityWaiting({ state: 'waiting-input', waiting: [] }), true);
  assert.equal(isActivityWaiting({ state: 'idle' }), false);
  assert.equal(isActivityWaiting({ state: 'idle', waiting: [{ kind: 'task' }] }), true);

  const bareApproval = await isDaemonIdleForUpdate({
    listLocalSessions: async () => [sessionWithActivity('s1', { state: 'waiting-approval' })],
  });
  assert.deepEqual(bareApproval, {
    idle: false,
    reason: 'session_waiting',
    runningCount: 0,
    waitingCount: 1,
  });

  const bareInput = await isDaemonIdleForUpdate({
    listLocalSessions: async () => [sessionWithActivity('s2', { state: 'waiting-input' })],
  });
  assert.deepEqual(bareInput, {
    idle: false,
    reason: 'session_waiting',
    runningCount: 0,
    waitingCount: 1,
  });

  const emptyWaitingArray = await isDaemonIdleForUpdate({
    listLocalSessions: async () => [
      sessionWithActivity('s3', { state: 'waiting-input', waiting: [] }),
    ],
  });
  assert.equal(emptyWaitingArray.idle, false);
  assert.equal(emptyWaitingArray.reason, 'session_waiting');
  assert.equal(emptyWaitingArray.waitingCount, 1);

  const trulyIdle = await isDaemonIdleForUpdate({
    listLocalSessions: async () => [sessionWithActivity('s4', { state: 'idle' })],
  });
  assert.deepEqual(trulyIdle, {
    idle: true,
    runningCount: 0,
    waitingCount: 0,
  });
});
