import assert from 'node:assert/strict';
import test from 'node:test';
import {
  earliestWaitSince,
  hasWaiting,
  isActivityWaitKind,
  normalizeWaiting,
  waitingSignature,
  type ActivityWaitItem,
} from '../src/waiting.ts';

test('normalizeWaiting defaults count to 1 and drops empty input', () => {
  assert.deepEqual(normalizeWaiting(undefined), undefined);
  assert.deepEqual(normalizeWaiting([]), undefined);
  assert.deepEqual(normalizeWaiting([{ kind: 'subagent', id: 'a', label: 'Review' }]), [
    { kind: 'subagent', count: 1, id: 'a', label: 'Review' },
  ]);
});

test('normalizeWaiting rejects malformed kinds and non-positive counts', () => {
  const items = [
    { kind: 'nope' },
    { kind: 'task', count: 0 },
    { kind: 'timer', count: -2 },
    { kind: 'thread', count: Number.NaN },
    null,
    undefined,
    { kind: 'subagent', count: 3.9 },
  ] as unknown as ActivityWaitItem[];
  assert.deepEqual(normalizeWaiting(items), [{ kind: 'subagent', count: 3 }]);
  assert.equal(isActivityWaitKind('thread'), true);
  assert.equal(isActivityWaitKind('watcher'), false);
});

test('waitingSignature is stable and order-insensitive', () => {
  const a: ActivityWaitItem[] = [
    { kind: 'subagent', id: 'x', count: 2, since: '2026-12-18T10:00:00Z' },
    { kind: 'task', label: 'build' },
  ];
  const b: ActivityWaitItem[] = [
    { kind: 'task', label: 'build', count: 1 },
    { kind: 'subagent', id: 'x', count: 2, since: '2026-12-18T10:00:00Z' },
  ];
  assert.equal(waitingSignature(a), waitingSignature(b));
  assert.notEqual(waitingSignature(a), waitingSignature([a[0]!]));
  assert.equal(waitingSignature(undefined), '');
  assert.equal(waitingSignature([{ kind: 'bogus' }] as unknown as ActivityWaitItem[]), '');
});

test('hasWaiting only reports normalized facts', () => {
  assert.equal(hasWaiting(undefined), false);
  assert.equal(hasWaiting({}), false);
  assert.equal(hasWaiting({ waiting: [] }), false);
  assert.equal(hasWaiting({ waiting: [{ kind: 'task' }] }), true);
  assert.equal(
    hasWaiting({ waiting: [{ kind: 'bad', count: 1 }] } as unknown as {
      waiting: ActivityWaitItem[];
    }),
    false,
  );
});

test('earliestWaitSince picks the earliest parseable start', () => {
  assert.equal(earliestWaitSince(undefined), undefined);
  assert.equal(earliestWaitSince([{ kind: 'timer' }]), undefined);
  assert.equal(
    earliestWaitSince([
      { kind: 'task', since: 'not-a-date' },
      { kind: 'subagent', since: '2026-12-18T10:05:00.000Z' },
      { kind: 'subagent', since: '2026-12-18T09:50:00.000Z' },
    ]),
    '2026-12-18T09:50:00.000Z',
  );
});
