import assert from 'node:assert/strict';
import test from 'node:test';
import { type Detail, type LiveMessage, type Message, submissionObserved } from '../src/index.ts';
import { applyLiveConversation, projectLiveMessages, projectLiveTranscript } from '../src/live.ts';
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
  assert.deepEqual(observed, before);
  const anchored = projectLiveMessages(observed, [preview]);
  assert.deepEqual(
    anchored.map((m) => m.id),
    ['first', 'second', preview.id, 'third'],
  );
  const stale = projectLiveMessages([before[0], anchored[2]], [preview]);
  assert.deepEqual(
    stale.map((m) => m.id),
    ['first'],
  );
});

test('late unbound stream is kept apart until the ordered snapshot proves its input', () => {
  const late = { ...preview, inputId: undefined, provisionalFrom: 'mid-message' as const };
  const history = [prompt('first'), prompt('second'), photo('l'), photo('r'), prompt('third')];
  const detail: Detail = {
    session: {
      id: 'cold',
      nativeId: 'cold',
      agent: 'fixture',
      title: 'fixture',
      cwd: '/sample',
      activity: { state: 'running' },
      updatedAt: preview.at,
    },
    acceptsImages: true,
    access: { mode: 'reply' },
    messages: history,
    liveVersion: { epoch: 'new', sequence: 1 },
    turns: [{ id: 't', status: 'running', liveInputs: [] }],
  };
  const live = { sessionId: 'cold', version: { epoch: 'new', sequence: 2 }, messages: [late] };
  const unbound = applyLiveConversation(detail, live);
  assert.deepEqual(unbound.messages, history);
  assert.deepEqual(unbound.pendingOutputs, [late]);
  const ahead = applyLiveConversation(unbound, {
    ...live,
    version: { epoch: 'new', sequence: 3 },
    messages: [],
  });
  assert.deepEqual(ahead.pendingOutputs, [late]);
  const other = { ...late, sourceMessageId: 'b', id: 'live:t:b', text: 'later' };
  const reordered = applyLiveConversation(
    {
      ...detail,
      turns: [
        {
          id: 't',
          status: 'running',
          liveInputs: [
            { itemId: 'a', inputId: 'second' },
            { itemId: 'b', inputId: 'second' },
          ],
        },
      ],
    },
    { ...live, messages: [other, late] },
  );
  assert.deepEqual(
    reordered.messages.map((m) => m.id),
    ['first', 'second', 'l', 'r', late.id, other.id, 'third'],
  );
  assert.deepEqual(applyLiveConversation({ ...detail, messages: [history[0]] }, live).messages, [
    history[0],
  ]);
  const liveInputs = [{ itemId: 'a', inputId: 'second' }];
  const resolved = applyLiveConversation(
    { ...detail, turns: [{ id: 't', status: 'running', liveInputs }] },
    live,
  );
  assert.deepEqual(
    resolved.messages.map((m) => m.id),
    ['first', 'second', 'l', 'r', preview.id, 'third'],
  );
  assert.equal(resolved.pendingOutputs, undefined);
  const conflict = applyLiveConversation(resolved, {
    ...live,
    version: { epoch: 'new', sequence: 3 },
    messages: [{ ...late, inputId: 'third' }],
  });
  assert.deepEqual(conflict.messages, history);
  assert.equal(conflict.pendingOutputs?.[0].id, preview.id);
  const legacy = projectLiveMessages([history[1], history[2], history[3]], [late]);
  assert.equal(legacy.at(-1)?.id, preview.id);
});

test('submission previews stay before newer native records in the same exchange', () => {
  const old: LiveMessage = {
    ...preview,
    id: 'live:second:old',
    anchor: 'submission',
    turnId: 'second',
    sourceMessageId: 'abandoned-branch',
    streamInterrupted: true,
  };
  const active: LiveMessage = {
    ...old,
    id: 'live:second:active',
    at: '2026-01-01T00:16:00.000Z',
    sourceMessageId: undefined,
    streamInterrupted: undefined,
  };
  const latest: Message = {
    id: 'latest',
    turnId: 't',
    role: 'assistant',
    text: 'new branch progress',
    at: '2026-01-01T00:15:00.000Z',
  };
  const messages = [prompt('second'), photo('left'), latest];
  const projected = projectLiveMessages(messages, [active, old]);
  assert.deepEqual(
    projected.map(({ id }) => id),
    ['second', 'left', old.id, 'latest', active.id],
  );
  assert.equal(projected[2].streamInterrupted, true);
  assert.deepEqual(projectLiveMessages(projected, [old, active]), projected);
});

test('an obsolete missing submission stays out of pending outputs on a newer history window', () => {
  const history = [
    {
      ...prompt('new-branch'),
      at: '2026-01-01T00:15:00.000Z',
    },
  ];
  const detail: Detail = {
    session: {
      id: 'session',
      nativeId: 'native',
      agent: 'fixture',
      title: 'fixture',
      cwd: '/sample',
      updatedAt: history[0].at,
      activity: { state: 'running' },
    },
    acceptsImages: false,
    access: { mode: 'reply' },
    messages: history,
    liveVersion: { epoch: 'current', sequence: 1 },
  };
  const obsolete: LiveMessage = { ...preview, anchor: 'submission', turnId: 'old-input' };
  const active: LiveMessage = {
    ...obsolete,
    id: 'live:pending:active',
    turnId: 'pending',
    at: '2026-01-01T00:16:00.000Z',
  };
  const projected = applyLiveConversation(detail, {
    sessionId: 'session',
    version: { epoch: 'current', sequence: 2 },
    messages: [obsolete, active],
  });
  assert.equal(projected.messages, history);
  assert.deepEqual(projected.pendingOutputs, [active]);
});

test('terminal turns retire ambiguous multi-input fragments even without the original answer', () => {
  const messages = [prompt('first'), prompt('second')];
  const unlinked = { ...preview, inputId: undefined };
  const running = { id: 't', status: 'running' as const, liveInputs: [] };
  assert.deepEqual(projectLiveTranscript({ messages, turns: [running] }, [unlinked]), {
    messages,
    pendingOutputs: [unlinked],
  });
  for (const status of ['completed', 'failed', 'interrupted'] as const) {
    const detail = { messages, turns: [{ ...running, status }] };
    assert.deepEqual(projectLiveTranscript(detail, [unlinked, preview]), { messages });
  }
});

test('native history advances past missing turns without dropping a reply ahead of its input', () => {
  const later = '2026-01-01T00:16:00.000Z';
  const newPage = [prompt('new-input', 'new-turn')];
  const next = { ...preview, id: 'live:next:b', turnId: 'next', at: '2026-01-01T00:17:00.000Z' };
  const earlier = { ...preview, inputId: undefined };
  const sameTurnProgress: Message = { ...prompt('another'), at: later };
  const synthetic: Message = { ...newPage[0], at: later, provisional: true };
  assert.deepEqual(
    projectLiveTranscript({ messages: [sameTurnProgress, synthetic] }, [earlier]).pendingOutputs,
    undefined,
  );
  // Multiple distinct inputs leave the same-turn stream unlinked. A later
  // same-turn record or a provisional row cannot retire it.
  const activePage = [prompt('first'), sameTurnProgress, synthetic];
  assert.deepEqual(projectLiveTranscript({ messages: activePage }, [earlier]).pendingOutputs, [
    earlier,
  ]);
  const prior = [{ ...prompt('previous', 'prior'), at: next.at }];
  assert.deepEqual(
    projectLiveTranscript(
      {
        messages: prior,
        turns: [{ id: 'prior', status: 'completed', startedAt: '2026-01-01T00:00:00.000Z' }],
      },
      [earlier],
    ).pendingOutputs,
    [earlier],
  );
  for (const detail of [
    { messages: [{ ...newPage[0], at: later }] },
    {
      messages: newPage,
      turns: [{ id: 'new-turn', status: 'completed' as const, startedAt: later }],
    },
  ]) {
    assert.deepEqual(projectLiveTranscript(detail, [earlier, next]), {
      messages: detail.messages,
      pendingOutputs: [next],
    });
  }
  const messages = [...newPage, prompt('first', 'next'), prompt('second', 'next')];
  const turns = [
    {
      id: 'next',
      status: 'running' as const,
      startedAt: later,
      liveInputs: [{ itemId: next.sourceMessageId, inputId: 'second' }],
    },
  ];
  const bound = projectLiveTranscript({ messages, turns }, [earlier, next]);
  assert.equal(bound.messages.at(-1)?.id, next.id);
  assert.equal(bound.pendingOutputs, undefined);
});

test('idle submission with later stream timestamp than persisted reply is retired without duplicating pendingOutputs', () => {
  const session: Detail['session'] = {
    id: 'idle-session',
    nativeId: 'idle-native',
    agent: 'fixture',
    title: 'Idle sync',
    cwd: '/sample',
    updatedAt: '2026-12-30T12:20:35.000Z',
    activity: { state: 'idle' },
  };
  const persistedMessages: Message[] = [
    {
      id: 'u-1',
      turnId: 'turn-1',
      role: 'user',
      at: '2026-12-30T12:20:30.000Z',
      text: 'check status',
    },
    {
      id: 'a-1',
      turnId: 'turn-1',
      sourceMessageId: 'step-1002',
      role: 'assistant',
      at: '2026-12-30T12:20:35.000Z',
      text: '[SILENT]',
    },
  ];
  const stalePreview: LiveMessage = {
    id: 'live:req-99:m0',
    anchor: 'submission',
    turnId: 'req-99',
    sourceMessageId: 'turn-X:s0',
    at: '2026-12-30T12:20:48.969Z',
    text: '[SILENT]',
  };
  const projected = projectLiveTranscript(
    {
      session,
      messages: persistedMessages,
      turns: [{ id: 'turn-1', status: 'completed', startedAt: '2026-12-30T12:20:30.000Z' }],
    },
    [stalePreview],
  );
  assert.equal(projected.messages, persistedMessages);
  assert.equal(projected.pendingOutputs, undefined);
});

test('terminal turn retires submission after restart even when persisted sourceMessageId degrades to step-N', () => {
  const session: Detail['session'] = {
    id: 'restart-session',
    nativeId: 'restart-native',
    agent: 'fixture',
    title: 'Restarted broker',
    cwd: '/sample',
    updatedAt: '2026-12-30T12:20:35.000Z',
    activity: { state: 'running' },
  };
  const messages: Message[] = [
    {
      id: 'u-1',
      turnId: 'turn-1',
      sourceMessageId: 'req-restarted',
      role: 'user',
      at: '2026-12-30T12:20:30.000Z',
      text: 'run task',
    },
    {
      id: 'a-1',
      turnId: 'turn-1',
      sourceMessageId: 'step-1002',
      role: 'assistant',
      at: '2026-12-30T12:20:35.000Z',
      text: 'formatted final reply',
    },
  ];
  const completedSubmission: LiveMessage = {
    id: 'live:req-restarted:m0',
    anchor: 'submission',
    turnId: 'req-restarted',
    sourceMessageId: 'turn-X:s0',
    at: '2026-12-30T12:20:48.969Z',
    text: 'raw streamed reply',
  };
  const interruptedSubmission: LiveMessage = {
    id: 'live:req-restarted:m1',
    anchor: 'submission',
    turnId: 'req-restarted',
    at: '2026-12-30T12:20:49.000Z',
    text: 'interrupted partial',
    streamInterrupted: true,
  };
  const projected = projectLiveTranscript(
    {
      session,
      messages,
      turns: [{ id: 'turn-1', status: 'completed', startedAt: '2026-12-30T12:20:30.000Z' }],
    },
    [completedSubmission, interruptedSubmission],
  );
  assert.equal(projected.pendingOutputs, undefined);
  assert.deepEqual(
    projected.messages.map((m) => m.id),
    ['u-1', 'a-1', interruptedSubmission.id],
  );
  assert.equal(projected.messages.at(-1)?.streamInterrupted, true);
});

test('applyLiveConversation drops retired pendingOutputs once session is idle instead of sticking', () => {
  const stale: LiveMessage = {
    id: 'live:req-stale:m0',
    anchor: 'submission',
    turnId: 'req-stale',
    at: '2026-12-30T12:20:48.969Z',
    text: 'different unsynced text',
  };
  const idleDetail: Detail = {
    session: {
      id: 'idle-clear',
      nativeId: 'idle-clear',
      agent: 'fixture',
      title: 'Idle',
      cwd: '/sample',
      updatedAt: '2026-12-30T12:20:35.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [
      {
        id: 'a-1',
        turnId: 'turn-1',
        role: 'assistant',
        at: '2026-12-30T12:20:35.000Z',
        text: 'done',
      },
    ],
    pendingOutputs: [stale],
    liveVersion: { epoch: 'current', sequence: 4 },
  };
  const cleared = applyLiveConversation(idleDetail, {
    sessionId: 'idle-clear',
    version: { epoch: 'current', sequence: 5 },
    messages: [],
  });
  assert.equal(cleared.pendingOutputs, undefined);
  assert.equal(cleared.liveVersion?.sequence, 5);
});
