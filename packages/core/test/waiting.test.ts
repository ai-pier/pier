import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampWaitLabel,
  earliestWaitSince,
  hasWaiting,
  isActivityWaitKind,
  normalizeWaiting,
  WAIT_ITEMS_MAX,
  WAIT_LABEL_MAX_LENGTH,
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

test('normalizeWaiting truncates an over-long label to the wire limit', () => {
  const long = 'a'.repeat(500);
  const items = normalizeWaiting([{ kind: 'subagent', label: long }]);
  assert.ok(items);
  assert.equal(items[0]!.label!.length, WAIT_LABEL_MAX_LENGTH);
  assert.equal(items[0]!.label, 'a'.repeat(200));
  // Labels already within the limit are preserved verbatim.
  const short = 'x'.repeat(WAIT_LABEL_MAX_LENGTH);
  assert.equal(normalizeWaiting([{ kind: 'task', label: short }])![0]!.label, short);
});

test('clampWaitLabel avoids a lone surrogate at the cut', () => {
  // All emoji: index 199 is the low surrogate of a complete pair, so the cut
  // keeps 100 whole emoji (200 units) with no dangling surrogate.
  const emoji = '😀'.repeat(200);
  const clampedEmoji = clampWaitLabel(emoji);
  assert.equal(clampedEmoji.length, WAIT_LABEL_MAX_LENGTH);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify({ label: clampedEmoji })));

  // A high surrogate sits exactly at index 199 (its low partner is cut off):
  // pull the cut back one unit so no lone high surrogate survives.
  const dangling = 'a'.repeat(199) + '😀' + 'b'.repeat(50);
  const clampedDangling = clampWaitLabel(dangling);
  assert.equal(clampedDangling.length, WAIT_LABEL_MAX_LENGTH - 1);
  assert.equal(clampedDangling.charCodeAt(clampedDangling.length - 1), 0x61);

  // A complete pair straddles the cut (high at 198, low at 199): keep 200.
  const paired = 'a'.repeat(198) + '😀' + 'b'.repeat(50);
  assert.equal(clampWaitLabel(paired).length, WAIT_LABEL_MAX_LENGTH);
});

test('normalizeWaiting caps the number of items to the wire limit', () => {
  const many: ActivityWaitItem[] = Array.from({ length: WAIT_ITEMS_MAX + 50 }, (_, i) => ({
    kind: 'task',
    id: `t${i}`,
  }));
  const items = normalizeWaiting(many);
  assert.ok(items);
  assert.equal(items.length, WAIT_ITEMS_MAX);
  // The first valid items win so ordering is deterministic.
  assert.equal(items[0]!.id, 't0');
  assert.equal(items[WAIT_ITEMS_MAX - 1]!.id, `t${WAIT_ITEMS_MAX - 1}`);
});

test('normalizeWaiting counts only valid items toward the cap', () => {
  const items = normalizeWaiting([
    { kind: 'bogus' } as unknown as ActivityWaitItem,
    ...Array.from({ length: WAIT_ITEMS_MAX + 10 }, (_, i) => ({
      kind: 'timer' as const,
      id: `v${i}`,
    })),
  ]);
  assert.equal(items!.length, WAIT_ITEMS_MAX);
});
