import assert from 'node:assert/strict';
import test from 'node:test';
import type { Detail, Session } from '@ai-pier/core';
import { resolveSessionRecencyAt, withStoredSessionMetadata } from '../src/storage/event-logic.ts';

function makeSession(patch: Partial<Session> = {}): Session {
  return {
    id: 'src.s1',
    nativeId: 's1',
    agent: 'codex',
    title: 'Test Session',
    cwd: '/tmp/work',
    updatedAt: '2026-12-24T10:00:00.000Z',
    activity: { state: 'idle' },
    ...patch,
  };
}

test('resolveSessionRecencyAt locks on turn start and ignores tool ticks, approval resume, and turn completion', () => {
  // 1. Fresh idle -> running transition locks activity.since
  const running1 = makeSession({
    updatedAt: '2026-12-24T10:00:05.000Z',
    activity: { state: 'running', since: '2026-12-24T10:00:00.000Z' },
  });
  const stored1 = withStoredSessionMetadata(running1, undefined, 'idle');
  assert.equal(stored1.recencyAt, '2026-12-24T10:00:00.000Z');

  // 2. Subsequent running ticks advance updatedAt (and even if since shifted) without moving recencyAt
  const running2 = makeSession({
    updatedAt: '2026-12-24T10:04:30.000Z',
    activity: { state: 'running', since: '2026-12-24T10:02:00.000Z' },
  });
  const stored2 = withStoredSessionMetadata(running2, JSON.stringify(stored1), 'running');
  assert.equal(stored2.recencyAt, '2026-12-24T10:00:00.000Z');

  // 3. Resuming from waiting-approval -> running keeps the same turn recencyAt
  const resumed = makeSession({
    updatedAt: '2026-12-24T10:06:00.000Z',
    activity: { state: 'running', since: '2026-12-24T10:06:00.000Z' },
  });
  const storedResumed = withStoredSessionMetadata(
    resumed,
    JSON.stringify(stored2),
    'waiting-approval',
  );
  assert.equal(storedResumed.recencyAt, '2026-12-24T10:00:00.000Z');

  // 4. Turn completion (running -> idle) preserves turn-start recencyAt despite newer updatedAt
  const completed = makeSession({
    updatedAt: '2026-12-24T10:08:00.000Z',
    activity: { state: 'idle' },
  });
  const storedDone = withStoredSessionMetadata(completed, JSON.stringify(storedResumed), 'running');
  assert.equal(storedDone.recencyAt, '2026-12-24T10:00:00.000Z');

  // 5. Next user turn (idle -> running) advances recencyAt cleanly once
  const nextTurn = makeSession({
    updatedAt: '2026-12-24T10:20:03.000Z',
    activity: { state: 'running', since: '2026-12-24T10:20:00.000Z' },
  });
  const storedNext = withStoredSessionMetadata(nextTurn, JSON.stringify(storedDone), 'idle');
  assert.equal(storedNext.recencyAt, '2026-12-24T10:20:00.000Z');
});

test('resolveSessionRecencyAt extracts latest user message timestamp from detail while ignoring assistant replies', () => {
  const session = makeSession({
    updatedAt: '2026-12-24T10:15:00.000Z',
    activity: { state: 'idle' },
  });
  const detail: Pick<Detail, 'messages' | 'turns'> = {
    messages: [
      { id: 'm1', role: 'user', text: 'First prompt', at: '2026-12-24T10:00:00.000Z' },
      { id: 'm2', role: 'assistant', text: 'First reply', at: '2026-12-24T10:05:00.000Z' },
      { id: 'm3', role: 'user', text: 'Second prompt', at: '2026-12-24T10:10:00.000Z' },
      { id: 'm4', role: 'assistant', text: 'Second reply', at: '2026-12-24T10:15:00.000Z' },
    ],
  };
  assert.equal(
    resolveSessionRecencyAt(session, undefined, 'idle', detail),
    '2026-12-24T10:10:00.000Z',
  );

  // Fallback to turns[].startedAt when user messages omit timestamps
  const turnsOnlyDetail: Pick<Detail, 'messages' | 'turns'> = {
    messages: [{ id: 'm1', role: 'user', text: 'No timestamp' }],
    turns: [
      { id: 't1', status: 'completed', startedAt: '2026-12-24T10:00:00.000Z' },
      { id: 't2', status: 'completed', startedAt: '2026-12-24T10:12:00.000Z' },
    ],
  };
  assert.equal(
    resolveSessionRecencyAt(session, undefined, 'idle', turnsOnlyDetail),
    '2026-12-24T10:12:00.000Z',
  );
});

test('withStoredSessionMetadata respects native adapter recencyAt and preserves lastFailure simultaneously', () => {
  const prior = makeSession({
    activity: { state: 'failed' },
    recencyAt: '2026-12-24T10:00:00.000Z',
    lastFailure: {
      kind: 'rate_limited',
      retryable: true,
      detail: 'upstream timeout',
      observedAt: '2026-12-24T10:05:00.000Z',
    },
  });
  const incoming = makeSession({
    updatedAt: '2026-12-24T10:06:00.000Z',
    recencyAt: '2026-12-24T10:01:00.000Z',
    activity: { state: 'failed' },
  });
  const merged = withStoredSessionMetadata(incoming, JSON.stringify(prior), 'failed');
  assert.equal(merged.recencyAt, '2026-12-24T10:01:00.000Z');
  assert.deepEqual(merged.lastFailure, prior.lastFailure);
});
