import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizePinnedSessionIds,
  togglePinnedSessionId,
} from '../src/sidebar/usePinnedSessions.ts';

test('normalizePinnedSessionIds deduplicates and filters invalid values', () => {
  assert.deepEqual(normalizePinnedSessionIds(null), []);
  assert.deepEqual(normalizePinnedSessionIds('not-an-array'), []);
  assert.deepEqual(normalizePinnedSessionIds(['s1', '', 123, 's2', 's1', null, 's3']), [
    's1',
    's2',
    's3',
  ]);
});

test('togglePinnedSessionId prepends newly pinned ids and removes existing ones', () => {
  const afterFirst = togglePinnedSessionId([], 's1');
  assert.deepEqual(afterFirst, ['s1']);

  const afterSecond = togglePinnedSessionId(afterFirst, 's2');
  assert.deepEqual(afterSecond, ['s2', 's1']);

  const afterUnpin = togglePinnedSessionId(afterSecond, 's2');
  assert.deepEqual(afterUnpin, ['s1']);

  assert.deepEqual(togglePinnedSessionId(afterUnpin, ''), ['s1']);
});
