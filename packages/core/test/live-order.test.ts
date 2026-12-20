import assert from 'node:assert/strict';
import test from 'node:test';
import { type Detail, type LiveMessage, type Message, submissionObserved } from '../src/index.ts';
import { applyLiveConversation, projectLiveMessages } from '../src/live.ts';
import { selectExchanges } from '../src/timeline.ts';

function prompt(id: string, turnId = 't'): Message {
  return { id, turnId, sourceMessageId: id, role: 'user', text: 'same' };
}

function photo(id: string): Message {
  return {
    ...prompt('second'),
    id,
    presentation: { kind: 'attachment', imageKey: id, name: 'image' },
  };
}

const preview = {
  id: 'live:t:a',
  anchor: 'turn',
  turnId: 't',
  inputId: 'second',
  sourceMessageId: 'a',
  at: '2026-01-01T00:00:01.000Z',
  text: 'reply',
} satisfies LiveMessage;

test('a delta waits for its exact input, then stays with its images across later steers and replay', () => {
  const first = [prompt('second', 'prior'), prompt('first')];
  assert.equal(projectLiveMessages(first, [preview]), first);
  const page = [...first, prompt('second'), photo('left'), photo('right'), prompt('third')];
  const later = { ...preview, id: 'live:t:b', sourceMessageId: 'b', inputId: 'third' };
  const result = projectLiveMessages(page, [later, preview, preview]);
  assert.deepEqual(
    result.map((m) => m.id),
    ['second', 'first', 'second', 'left', 'right', preview.id, 'third', later.id],
  );
  const groups = selectExchanges(result, { active: true });
  assert.deepEqual(
    groups.map((e) => [e.prompt.length, e.answer.length, e.live]),
    [
      [1, 0, false],
      [1, 0, false],
      [3, 1, false],
      [1, 1, true],
    ],
  );
  const persisted: Message = {
    id: 'native',
    turnId: 't',
    role: 'assistant',
    sourceMessageId: 'a',
    text: 'completed',
  };
  const fresh = [...page.slice(0, -1), persisted, page.at(-1)!];
  assert.equal(projectLiveMessages(fresh, [preview]), fresh);
  assert.equal(submissionObserved(fresh, 'second'), true);
  assert.equal(submissionObserved(fresh, 'another'), false);
});

test('submission streams retain the native turn and cannot cross into another turn', () => {
  const page = [prompt('second'), photo('left'), prompt('next', 't2')];
  const submission: LiveMessage = {
    anchor: 'submission',
    turnId: 'second',
    id: 'live:second:a',
    at: preview.at,
    text: 'delta',
  };
  const result = projectLiveMessages(page, [submission]);
  assert.deepEqual(
    result.map((m) => m.turnId),
    ['t', 't', 't', 't2'],
  );
  assert.deepEqual(
    selectExchanges(result).map((e) => e.answer.length),
    [1, 0],
  );
});

test('reconnect cannot regress a projection or reactivate a terminal turn', () => {
  const detail: Detail = {
    session: {
      id: 'session',
      nativeId: 'native',
      agent: 'fixture',
      cwd: '/sample',
      title: 'fixture',
      updatedAt: preview.at,
      activity: { state: 'running' },
    },
    access: { mode: 'reply' },
    acceptsImages: true,
    messages: [prompt('second')],
    liveVersion: { epoch: 'current', sequence: 1 },
  };
  const snapshot = {
    sessionId: detail.session.id,
    version: { epoch: 'current', sequence: 3 },
    messages: [preview],
  };
  const advanced = applyLiveConversation(detail, snapshot);
  assert.equal(advanced.messages.length, 2);
  for (const version of [
    { epoch: 'current', sequence: 2 },
    { epoch: 'current', sequence: 3 },
    { epoch: 'prior', sequence: 9 },
  ]) {
    assert.equal(
      applyLiveConversation(advanced, {
        ...snapshot,
        version,
        messages: [{ ...preview, text: 'old' }],
      }),
      advanced,
    );
  }
  for (const status of ['failed', 'interrupted'] as const) {
    const [exchange] = selectExchanges(advanced.messages, {
      active: true,
      turns: [{ id: 't', status }],
    });
    assert.equal(exchange.live, false);
    assert.equal(exchange.turn?.status, status);
    assert.equal(exchange.answer.length, 1);
  }
});

test('a later observer can establish a missing boundary without preserving the old position', () => {
  const before = [prompt('first'), prompt('second'), prompt('third')];
  const observed = projectLiveMessages(before, [{ ...preview, inputId: undefined }]);
  assert.equal(observed.at(-1)?.id, preview.id);
  const anchored = projectLiveMessages(observed, [preview]);
  assert.deepEqual(
    anchored.map((m) => m.id),
    ['first', 'second', preview.id, 'third'],
  );
  const stale = projectLiveMessages([before[0], observed.at(-1)!], [preview]);
  assert.deepEqual(
    stale.map((m) => m.id),
    ['first'],
  );
});
