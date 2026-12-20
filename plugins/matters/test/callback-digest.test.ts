import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMatterCallbackEnvelope } from '../src/model.ts';

test('callback digest truncation never splits a surrogate pair at the 260-unit boundary', () => {
  for (const length of [257, 258, 259]) {
    const prefix = 'a'.repeat(length);
    const digest = prefix + '🧭more';
    const callback = formatMatterCallbackEnvelope([
      {
        delegationId: 'task',
        childSessionId: 'child',
        childTitle: 'Child',
        matterId: 'matter',
        matterTitle: 'Matter',
        goal: 'Check',
        status: 'reviewing',
        autoRounds: 1,
        maxAutoRounds: 2,
        digest,
      },
    ]);
    const expected = prefix + (length === 257 ? '🧭' : '') + '…';
    assert.equal(callback.split('\n')[1].split(' | digest=')[1], JSON.stringify(expected));
  }
});
