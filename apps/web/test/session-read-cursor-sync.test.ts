import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '@ai-pier/core';
import {
  createSessionReadCursorSyncController,
  resolveSessionReadWatermark,
} from '../src/useSessionReadCursorSync.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeSession(
  id: string,
  updatedAt: string,
  extra?: Partial<Pick<Session, 'lastCompletedAt' | 'recencyAt'>>,
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt,
    activity: { state: 'idle' },
    ...extra,
  };
}

test('writes deduplicated read cursor when visible and advances when session updatedAt progresses', async () => {
  const calls: Array<{ sessionIds: readonly string[]; readAt?: string }> = [];
  let currentNow = Date.parse('2026-12-26T10:00:00.000Z');
  const ctrl = createSessionReadCursorSyncController({
    debounceMs: 10,
    now: () => currentNow,
    isVisible: () => true,
    isShareGuest: () => false,
    async markSessionsRead(sessionIds, opts) {
      calls.push({ sessionIds: [...sessionIds], readAt: opts?.readAt });
      return { cursors: {}, updated: {} };
    },
  });

  // Remote session timestamp slightly ahead of local clock (+20s) is preserved via max(now, effectiveTs)
  const s1 = makeSession('s-1', '2026-12-26T10:00:20.000Z');
  ctrl.update({
    sessionId: s1.id,
    effectiveTs: resolveSessionReadWatermark(s1),
    active: true,
    disabled: false,
  });
  await sleep(25);
  assert.deepEqual(calls, [{ sessionIds: ['s-1'], readAt: '2026-12-26T10:00:20.000Z' }]);

  // Re-emitting identical (sessionId, effectiveTs) must strictly dedupe
  ctrl.update({
    sessionId: s1.id,
    effectiveTs: resolveSessionReadWatermark(s1),
    active: true,
    disabled: false,
  });
  await sleep(25);
  assert.equal(calls.length, 1);

  // Advancing lastCompletedAt / updatedAt triggers a fresh write
  currentNow = Date.parse('2026-12-26T10:02:00.000Z');
  const s1Next = makeSession('s-1', '2026-12-26T10:01:00.000Z', {
    lastCompletedAt: '2026-12-26T10:01:30.000Z',
  });
  ctrl.update({
    sessionId: s1Next.id,
    effectiveTs: resolveSessionReadWatermark(s1Next),
    active: true,
    disabled: false,
  });
  await sleep(25);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { sessionIds: ['s-1'], readAt: '2026-12-26T10:02:00.000Z' });
  ctrl.dispose();
});

test('does not mark hidden tabs read until returning to visible, and debounces rapid switching', async () => {
  const calls: Array<{ sessionIds: readonly string[]; readAt?: string }> = [];
  let visible = false;
  const ctrl = createSessionReadCursorSyncController({
    debounceMs: 15,
    now: () => Date.parse('2026-12-26T10:05:00.000Z'),
    isVisible: () => visible,
    isShareGuest: () => false,
    async markSessionsRead(sessionIds, opts) {
      calls.push({ sessionIds: [...sessionIds], readAt: opts?.readAt });
      return { cursors: {}, updated: {} };
    },
  });

  ctrl.update({
    sessionId: 's-hidden',
    effectiveTs: '2026-12-26T10:04:00.000Z',
    active: true,
    disabled: false,
  });
  await sleep(30);
  assert.equal(calls.length, 0);

  // Returning to visible flushes the currently viewed session
  visible = true;
  ctrl.onVisibilityChange();
  await sleep(30);
  assert.deepEqual(calls, [{ sessionIds: ['s-hidden'], readAt: '2026-12-26T10:05:00.000Z' }]);

  // Rapidly switching across multiple sessions only writes the final settled session
  ctrl.update({
    sessionId: 's-a',
    effectiveTs: '2026-12-26T10:04:10.000Z',
    active: true,
    disabled: false,
  });
  ctrl.update({
    sessionId: 's-b',
    effectiveTs: '2026-12-26T10:04:20.000Z',
    active: true,
    disabled: false,
  });
  await sleep(30);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { sessionIds: ['s-b'], readAt: '2026-12-26T10:05:00.000Z' });
  ctrl.dispose();
});

test('skips share guests, inactive views, disabled mode, and retries after transient failure', async () => {
  const calls: string[] = [];
  let shareGuest = true;
  let shouldFail = true;
  const ctrl = createSessionReadCursorSyncController({
    debounceMs: 0,
    now: () => Date.parse('2026-12-26T10:10:00.000Z'),
    isVisible: () => true,
    isShareGuest: () => shareGuest,
    async markSessionsRead(sessionIds) {
      calls.push(sessionIds[0]!);
      if (shouldFail) throw new Error('transient network error');
      return { cursors: {}, updated: {} };
    },
  });

  // Share guest must never call API
  ctrl.update({
    sessionId: 's-1',
    effectiveTs: '2026-12-26T10:09:00.000Z',
    active: true,
    disabled: false,
  });
  await sleep(10);
  assert.equal(calls.length, 0);

  // Inactive view or disabled (demo/offline) must not call API
  shareGuest = false;
  ctrl.update({
    sessionId: 's-1',
    effectiveTs: '2026-12-26T10:09:00.000Z',
    active: false,
    disabled: false,
  });
  ctrl.update({
    sessionId: 's-1',
    effectiveTs: '2026-12-26T10:09:00.000Z',
    active: true,
    disabled: true,
  });
  await sleep(10);
  assert.equal(calls.length, 0);

  // Transient failure rolls back dedupe slot so subsequent retry succeeds
  ctrl.update({
    sessionId: 's-1',
    effectiveTs: '2026-12-26T10:09:00.000Z',
    active: true,
    disabled: false,
  });
  await sleep(10);
  assert.deepEqual(calls, ['s-1']);

  shouldFail = false;
  ctrl.update({
    sessionId: 's-1',
    effectiveTs: '2026-12-26T10:09:00.000Z',
    active: true,
    disabled: false,
  });
  await sleep(10);
  assert.deepEqual(calls, ['s-1', 's-1']);
  ctrl.dispose();
});
