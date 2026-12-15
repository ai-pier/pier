import assert from 'node:assert/strict';
import test from 'node:test';
import { submissionProgress, type Message, type TranscriptPage } from '../src/index.ts';
import {
  advanceTranscript,
  prependTranscript,
  selectExchanges,
  exchangeStartAt,
  groupWorkSteps,
} from '../src/timeline.ts';

test('reply waiting requires the exact persisted input and ends on progress or a terminal turn', () => {
  const input: Message = {
    id: 'prompt',
    sourceMessageId: 'operation',
    turnId: 'turn',
    role: 'user',
    text: 'same input',
  };
  const prior: Message = { id: 'previous', role: 'assistant', text: 'previous reply' };
  const messages = [prior, input];
  assert.equal(submissionProgress({ messages }, 'different-operation'), undefined);
  assert.equal(submissionProgress({ messages }, 'operation')?.awaitingReply, true);
  assert.equal(
    submissionProgress(
      { messages: [...messages, { ...prior, id: 'draft', provisional: true }] },
      'operation',
    )?.awaitingReply,
    false,
  );
  assert.equal(
    submissionProgress({ messages, turns: [{ id: 'turn', status: 'failed' }] }, 'operation')
      ?.awaitingReply,
    false,
  );
  assert.equal(
    submissionProgress(
      { messages: [...messages, { ...input, id: 'next', sourceMessageId: 'next-operation' }] },
      'operation',
    )?.awaitingReply,
    false,
  );
});

test('history follows exact boundaries as the recent window advances or the source replaces it', () => {
  const page = (ids: string[], before?: string): TranscriptPage => ({
    history: { before },
    turns: ids.map((id) => ({ id, status: 'completed' })),
    messages: ids.map((id) => ({ id, turnId: id, role: 'user', text: id })),
  });
  const initial = page(['c', 'd'], 'before-c');
  const shifted = advanceTranscript(initial, page(['d', 'e'], 'before-d'));
  const older = page(['a', 'b']);
  const full = prependTranscript(shifted, 'before-c', older);
  assert.deepEqual(
    full.messages.map(({ id }) => id),
    ['a', 'b', 'c', 'd', 'e'],
  );
  assert.equal(full.history?.before, undefined);
  const rewound = page(['a', 'b']);
  assert.equal(advanceTranscript(full, rewound), rewound);
  const replaced = page(['x', 'y'], 'before-x');
  assert.equal(advanceTranscript(full, replaced), replaced);
  assert.equal(prependTranscript(replaced, 'before-c', older), replaced);
  const revised = page(['c', 'd', 'e'], 'before-c-revised');
  revised.turns![0].previousRevision = 'new source revision';
  assert.equal(advanceTranscript(full, revised), revised);
});

test('one native exchange keeps only its complete public answer and deduplicated tool images outside work', () => {
  const items: Message[] = [
    { id: 'q', role: 'user', text: 'question' },
    {
      id: 'u-img',
      role: 'user',
      text: 'photo',
      presentation: { kind: 'attachment', imageKey: 'a' },
    },
    { id: 'p', role: 'assistant', phase: 'commentary', text: 'checking' },
    {
      id: 'private',
      role: 'assistant',
      text: '',
      presentation: { kind: 'reasoning', redacted: true },
    },
    { id: 'r', role: 'assistant', text: 'public', presentation: { kind: 'reasoning' } },
    {
      id: 'img1',
      role: 'tool',
      text: 'plot',
      presentation: { kind: 'attachment', imageKey: 'chart' },
    },
    {
      id: 'img2',
      role: 'tool',
      text: 'plot',
      presentation: { kind: 'attachment', imageKey: 'chart' },
    },
    {
      id: 'a1',
      role: 'assistant',
      sourceMessageId: 'response',
      phase: 'final_answer',
      text: 'first block',
    },
    {
      id: 'a2',
      role: 'assistant',
      sourceMessageId: 'response',
      phase: 'final_answer',
      text: 'second block',
    },
    { id: 'late', role: 'assistant', phase: 'commentary', text: 'late narration' },
  ].map((m) => ({ ...m, turnId: 'one' })) as Message[];
  const [exchange] = selectExchanges(items, {
    start: 7,
    turns: [{ id: 'one', durationMs: 1034000, status: 'completed' }],
    active: true,
  });
  assert.deepEqual(
    exchange.prompt.map((m) => m.id),
    ['q', 'u-img'],
  );
  assert.deepEqual(
    exchange.steps.map((m) => m.id),
    ['p', 'r', 'late'],
  );
  assert.deepEqual(
    exchange.answer.map((m) => m.id),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    exchange.images.map((m) => m.id),
    ['img1'],
  );
  assert.equal(exchange.durationMs, 1034000);
  assert.equal(exchange.live, false);
  assert.equal(exchangeStartAt(items, 7), 0);
});

test('legacy exchanges start at real user input and active commentary moves into history as soon as the final arrives', () => {
  const messages: Message[] = [
    { id: 'q1', role: 'user', text: 'first' },
    { id: 'a1', role: 'assistant', text: 'first answer' },
    { id: 'q2', role: 'user', text: 'second' },
    { id: 'progress', role: 'assistant', phase: 'commentary', text: 'working' },
  ];
  const current = selectExchanges(messages, { start: 3, active: true })[0];
  assert.equal(current.id, 'q2');
  assert.equal(current.durationMs, undefined);
  assert.deepEqual(
    current.answer.map((m) => m.id),
    ['progress'],
  );
  assert.equal(exchangeStartAt(messages, 3), 2);
  const [past, done] = selectExchanges([
    ...messages,
    { id: 'a2', role: 'assistant', phase: 'final_answer', text: 'done' },
  ]);
  assert.equal(past.id, 'q1');
  assert.deepEqual(
    done.steps.map((m) => m.id),
    ['progress'],
  );
  assert.deepEqual(
    done.answer.map((m) => m.id),
    ['a2'],
  );
});
test('narration separates action groups; thinking and notices sit among their commands in native order', () => {
  const cmd = (id: string): Message => ({
    id,
    role: 'tool',
    text: '',
    presentation: {
      kind: 'tool',
      status: 'completed',
      name: 'Localized shell',
      actionKind: 'command',
    },
  });
  const thought: Message = {
    id: 'r',
    role: 'assistant',
    text: 'analysis',
    presentation: { kind: 'reasoning' },
  };
  const notice: Message = {
    id: 'event',
    role: 'system',
    text: '',
    presentation: { kind: 'notice', title: 'event' },
  };
  const narration: Message = {
    id: 'narration',
    role: 'assistant',
    text: 'progress',
    phase: 'commentary',
  };
  const list = groupWorkSteps([thought, cmd('1'), notice, cmd('2'), cmd('3'), narration, cmd('4')]);
  assert.deepEqual(
    list.map((n) => (n.kind === 'actions' ? n.messages.map((m) => m.id) : n.message.id)),
    [['r', '1', 'event', '2', '3'], 'narration', ['4']],
  );
  assert.deepEqual(list[0].kind === 'actions' && list[0].actions, [
    { kind: 'command', name: '', count: 3 },
  ]);
});

test('native item clocks and user-entry segments separate steers and their pictures within a turn', () => {
  const iso = (s: number) => new Date(Date.UTC(2026, 4, 2, 10) + s * 1000).toISOString();
  const user = (id: string, text: string, s: number): Message => ({
    id,
    sourceMessageId: id,
    turnId: 'native',
    role: 'user',
    text,
    at: iso(s),
  });
  const image = (id: string, source: string, role: 'user' | 'tool', s: number): Message => ({
    id,
    sourceMessageId: source,
    turnId: 'native',
    role,
    text: id,
    at: iso(s),
    presentation: {
      kind: 'attachment',
      imageKey: id,
      imageSource: role === 'user' ? 'input' : 'viewed',
    },
  });
  const answer = (
    id: string,
    phase: 'commentary' | 'final_answer',
    s: number,
    end: number,
  ): Message => ({
    id,
    turnId: 'native',
    role: 'assistant',
    text: id,
    phase,
    at: iso(s),
    completedAt: iso(end),
  });
  const items = [
    user('first', '检查记录', 0),
    image('img1', 'v1', 'tool', 30),
    answer('输出一', 'final_answer', 1000, 1034),
    user('steer-a', '还要补充一个', 1200),
    image('img2', 'v2', 'tool', 1300),
    answer('正在确认', 'commentary', 1600, 1633),
    user('steer-b', '履约和非履约一起', 1650),
    image('upload', 'steer-b', 'user', 1650),
    user('steer-c', '请继续', 1652),
    answer('输出三', 'final_answer', 1750, 1754),
  ];
  const result = selectExchanges(items, {
    turns: [{ id: 'native', status: 'completed', durationMs: 9999000 }],
  });
  assert.deepEqual(
    result.map((s) => s.prompt.map((m) => m.id)),
    [['first'], ['steer-a'], ['steer-b', 'upload'], ['steer-c']],
  );
  assert.deepEqual(
    result.map((s) => s.answer.map((m) => m.id)),
    [['输出一'], ['正在确认'], [], ['输出三']],
  );
  assert.deepEqual(
    result.map((s) => s.images.map((m) => m.id)),
    [['img1'], ['img2'], [], []],
  );
  assert.deepEqual(
    result.map((s) => s.durationMs),
    [1034000, 433000, undefined, 102000],
  );
  assert.equal(result[2].showWork, false);
  assert.deepEqual(
    result.map((e) => e.lastInput),
    [false, false, false, true],
  );
  assert.equal(exchangeStartAt(items, 7), 6);
});

test('latest visible narration splits the work before and after it even when drawn outside the trace', () => {
  const cmd = (id: string): Message => ({
    id,
    turnId: 't',
    role: 'tool',
    text: '',
    presentation: { kind: 'tool', name: 'shell', actionKind: 'command', status: 'completed' },
  });
  const word = (id: string): Message => ({
    id,
    turnId: 't',
    role: 'assistant',
    phase: 'commentary',
    text: id,
  });
  const [turn] = selectExchanges([
    { id: 'user', turnId: 't', role: 'user', text: 'request' },
    word('opening'),
    cmd('1'),
    cmd('2'),
    word('newest'),
    cmd('3'),
    cmd('4'),
  ]);
  assert.deepEqual(
    turn.answer.map((m) => m.id),
    ['newest'],
  );
  assert.deepEqual(
    turn.steps.map((m) => m.id),
    ['opening', '1', '2', '3', '4'],
  );
  assert.deepEqual(
    turn.workEntries.map((e) =>
      e.kind === 'actions' ? e.messages.map((m) => m.id) : e.message.id,
    ),
    ['opening', ['1', '2'], ['3', '4']],
  );
});

test('action headings count each read path once and preserve source notices in the trace', () => {
  const read = (id: string, path?: string): Message => ({
    id,
    role: 'tool',
    text: '',
    presentation: {
      kind: 'tool',
      actionKind: 'read',
      readPath: path,
      name: 'Read',
      status: 'completed',
    },
  });
  const notice: Message = {
    id: 'status',
    role: 'system',
    text: '',
    presentation: {
      kind: 'notice',
      title: 'update_running_summary',
      detail: { input: 'updating title' },
    },
  };
  const [entry] = groupWorkSteps([
    read('a', '/a'),
    notice,
    read('repeat', '/a'),
    read('b', '/b'),
    read('anon'),
  ]);
  assert.deepEqual(entry.kind === 'actions' && entry.actions, [
    { kind: 'read', name: '', count: 3 },
  ]);
  assert.deepEqual(entry.kind === 'actions' && entry.messages.map((m) => m.id), [
    'a',
    'status',
    'repeat',
    'b',
    'anon',
  ]);
});

test('unclassified tooling stays in its original position without displacing a recognized action heading', () => {
  const other: Message = {
    id: 'provider',
    role: 'tool',
    text: '',
    presentation: {
      kind: 'tool',
      name: 'provider.update',
      status: 'completed',
      input: { title: 'status' },
      output: 'ok',
    },
  };
  const command: Message = {
    id: 'command',
    role: 'tool',
    text: '',
    presentation: { kind: 'tool', actionKind: 'command', name: 'shell', status: 'completed' },
  };
  const [known] = groupWorkSteps([other, command]);
  assert.deepEqual(known.kind === 'actions' && known.actions, [
    { kind: 'command', name: '', count: 1 },
  ]);
  assert.deepEqual(known.kind === 'actions' && known.messages, [other, command]);
  assert.deepEqual(groupWorkSteps([other]), [{ kind: 'step', message: other }]);
});
