import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Activity, ActivityWaitItem } from '@ai-pier/core';
import { eventBatchSchema, listSchema, normalizeWireActivity } from '../src/device-wire.ts';

const sessionId = `claude.${'a'.repeat(24)}.s1`;
const observedAt = '2026-12-19T10:00:00.000Z';

function session(activity: unknown) {
  return {
    id: sessionId,
    nativeId: 'native-1',
    agent: 'claude',
    title: 'Sample',
    cwd: '/tmp/work',
    updatedAt: observedAt,
    activity,
  };
}

test('raw over-long waiting label is rejected by the list wire schema', () => {
  const result = listSchema.safeParse({
    sessions: [session({ state: 'running', waiting: [{ kind: 'task', label: 'x'.repeat(500) }] })],
    issues: [],
  });
  assert.equal(result.success, false, 'an unclamped label must fail the wire contract');
});

test('normalizeWireActivity makes list and event batch payloads schema-valid', () => {
  const waiting: ActivityWaitItem[] = [
    { kind: 'subagent', label: 'x'.repeat(500) },
    ...Array.from({ length: 250 }, (_, i) => ({ kind: 'timer' as const, id: `t${i}` })),
  ];
  const activity = normalizeWireActivity<Activity>({ state: 'running', waiting });
  assert.ok(activity?.waiting);
  assert.equal(activity.waiting?.[0]?.label?.length, 200);
  assert.equal(activity.waiting?.length, 200);

  const list = listSchema.safeParse({ sessions: [session(activity)], issues: [] });
  assert.ok(list.success, list.success ? '' : JSON.stringify(list.error.issues));

  const batch = eventBatchSchema.safeParse({
    epoch: randomUUID(),
    rows: [
      {
        cwd: '/tmp/work',
        event: {
          cursor: 1,
          sessionId,
          agent: 'claude',
          observedAt,
          type: 'session.activity',
          source: 'native',
          activity,
        },
      },
    ],
  });
  assert.ok(batch.success, batch.success ? '' : JSON.stringify(batch.error.issues));
});

test('normalizeWireActivity preserves other activity fields', () => {
  const activity: Activity = { state: 'idle', focus: { text: 'editing' } };
  const normalized = normalizeWireActivity(activity);
  assert.equal(normalized.state, 'idle');
  assert.deepEqual(normalized.focus, { text: 'editing' });
  assert.equal(normalized.waiting, undefined);
  assert.equal(normalizeWireActivity(undefined), undefined);
});
