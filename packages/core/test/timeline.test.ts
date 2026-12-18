import assert from 'node:assert/strict';
import test from 'node:test';
import { submissionProgress, type Message, type TranscriptPage } from '../src/index.ts';
import {
  advanceTranscript,
  prependTranscript,
  selectExchanges,
  selectActivePlan,
  selectLatestPlan,
  exchangeStartAt,
  groupWorkSteps,
  isStepsPlan,
  isStepsPlanPresentation,
  normalizePlanStepStatus,
  supersededPlanIds,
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
  const head = page(['d', 'e'], 'before-d');
  head.latestPlan = {
    messageId: 'plan',
    exchangeId: 'a',
    steps: [{ text: 'Run', status: 'pending' }],
    text: '',
  };
  const shifted = advanceTranscript(initial, head);
  assert.deepEqual(shifted.latestPlan, head.latestPlan);
  const older = page(['a', 'b']);
  older.latestPlan = { ...head.latestPlan, messageId: 'stale' };
  const full = prependTranscript(shifted, 'before-c', older);
  assert.deepEqual(full.latestPlan, head.latestPlan);
  assert.equal(advanceTranscript(full, page(['e', 'f'], 'before-e')).latestPlan, undefined);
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

test('one native exchange keeps every public reply and deduplicated tool images outside work', () => {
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
    ['r'],
  );
  assert.deepEqual(
    exchange.answer.map((m) => m.id),
    ['p', 'a1', 'a2', 'late'],
  );
  assert.deepEqual(
    exchange.images.map((m) => m.id),
    ['img1'],
  );
  assert.equal(exchange.durationMs, 1034000);
  assert.equal(exchange.live, false);
  assert.equal(exchangeStartAt(items, 7), 0);
});

test('legacy exchanges start at real user input and commentary remains public when the final arrives', () => {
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
    [],
  );
  assert.deepEqual(
    done.answer.map((m) => m.id),
    ['progress', 'a2'],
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
    ['opening', 'newest'],
  );
  assert.deepEqual(
    turn.steps.map((m) => m.id),
    ['1', '2', '3', '4'],
  );
  assert.deepEqual(
    turn.workEntries.map((e) =>
      e.kind === 'actions' ? e.messages.map((m) => m.id) : e.message.id,
    ),
    [
      ['1', '2'],
      ['3', '4'],
    ],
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

test('unclassified tooling keeps its position and is counted alongside recognized actions', () => {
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
    { kind: 'tool', name: 'provider.update', count: 1 },
    { kind: 'command', name: '', count: 1 },
  ]);
  assert.deepEqual(known.kind === 'actions' && known.messages, [other, command]);
  assert.deepEqual(groupWorkSteps([other]), [{ kind: 'step', message: other }]);
});

test('multi-round wakeups within one turnId split after each final_answer with independent clocks and consistent exchangeStartAt', () => {
  const iso = (s: number) => new Date(Date.UTC(2026, 4, 2, 10) + s * 1000).toISOString();
  const tool = (id: string, name: string, s: number, end: number): Message => ({
    id,
    turnId: 'wake-turn',
    role: 'tool',
    text: name,
    at: iso(s),
    completedAt: iso(end),
    presentation: { kind: 'tool', name, actionKind: 'command', status: 'completed' },
  });
  const items: Message[] = [
    {
      id: 'u',
      turnId: 'wake-turn',
      sourceMessageId: 'step-0',
      role: 'user',
      text: 'Kick off background jobs',
      at: iso(0),
    },
    tool('t1', 'spawn-jobs', 2, 28),
    {
      id: 'a1',
      turnId: 'wake-turn',
      sourceMessageId: 'step-2',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Formal reply 1',
      at: iso(31),
    },
    {
      id: 'n2',
      turnId: 'wake-turn',
      role: 'system',
      text: 'subagent completed',
      at: iso(90),
      presentation: { kind: 'notice', title: '工具输出', detail: 'subagent completed' },
    },
    tool('t2', 'collect-results', 92, 148),
    {
      id: 'a2',
      turnId: 'wake-turn',
      sourceMessageId: 'step-5',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Formal reply 2',
      at: iso(150),
    },
    {
      id: 'c3',
      turnId: 'wake-turn',
      sourceMessageId: 'step-6',
      role: 'assistant',
      phase: 'commentary',
      text: 'Inspecting final notification',
      at: iso(200),
    },
    tool('t3', 'verify-final', 202, 228),
    {
      id: 'a3',
      turnId: 'wake-turn',
      sourceMessageId: 'step-8',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Formal reply 3',
      at: iso(230),
    },
  ];

  const result = selectExchanges(items, {
    turns: [{ id: 'wake-turn', status: 'completed', durationMs: 999_000 }],
    active: true,
  });
  assert.equal(result.length, 3);
  assert.deepEqual(
    result.map((e) => e.prompt.map((m) => m.id)),
    [['u'], [], []],
  );
  assert.deepEqual(
    result.map((e) => e.steps.map((m) => m.id)),
    [['t1'], ['n2', 't2'], ['t3']],
  );
  assert.deepEqual(
    result.map((e) => e.answer.map((m) => m.id)),
    [['a1'], ['a2'], ['c3', 'a3']],
  );
  assert.deepEqual(
    result.map((e) => e.durationMs),
    [31_000, 60_000, 30_000],
  );
  assert.deepEqual(
    result.map((e) => e.live),
    [false, false, false],
  );
  assert.deepEqual(
    result.map((e) => e.showWork),
    [true, true, true],
  );

  // exchangeStartAt matches the exact boundaries across every index and paginated start slice.
  assert.deepEqual(
    items.map((_, idx) => exchangeStartAt(items, idx)),
    [0, 0, 0, 3, 3, 3, 6, 6, 6],
  );
  const sliced = selectExchanges(items, {
    start: 4,
    turns: [{ id: 'wake-turn', status: 'completed', durationMs: 999_000 }],
  });
  assert.deepEqual(
    sliced.map((e) => ({ id: e.id, answer: e.answer.map((m) => m.id), durationMs: e.durationMs })),
    [
      { id: 'n2', answer: ['a2'], durationMs: 60_000 },
      { id: 'c3', answer: ['c3', 'a3'], durationMs: 30_000 },
    ],
  );
});

test('active second wakeup round keeps first final_answer visible while only latest round is live', () => {
  const iso = (s: number) => new Date(Date.UTC(2026, 4, 2, 10) + s * 1000).toISOString();
  const items: Message[] = [
    { id: 'u', turnId: 'live-wake', role: 'user', text: 'start', at: iso(0) },
    {
      id: 't1',
      turnId: 'live-wake',
      role: 'tool',
      text: 'step1',
      at: iso(1),
      completedAt: iso(10),
      presentation: { kind: 'tool', name: 'step1', status: 'completed' },
    },
    {
      id: 'a1',
      turnId: 'live-wake',
      sourceMessageId: 's1',
      role: 'assistant',
      phase: 'final_answer',
      text: 'First reply stays on top',
      at: iso(12),
    },
    {
      id: 'r2',
      turnId: 'live-wake',
      role: 'assistant',
      text: 'Checking wakeup result',
      at: iso(60),
      presentation: { kind: 'reasoning' },
    },
    {
      id: 't2',
      turnId: 'live-wake',
      role: 'tool',
      text: 'step2',
      at: iso(62),
      presentation: { kind: 'tool', name: 'step2', status: 'running' },
    },
  ];
  const result = selectExchanges(items, {
    active: true,
    turns: [{ id: 'live-wake', status: 'running', startedAt: iso(0) }],
  });
  assert.equal(result.length, 2);
  assert.equal(result[0].live, false);
  assert.equal(result[0].durationMs, 12_000);
  assert.deepEqual(
    result[0].answer.map((m) => m.id),
    ['a1'],
  );
  assert.deepEqual(
    result[0].steps.map((m) => m.id),
    ['t1'],
  );
  assert.equal(result[1].live, true);
  assert.equal(result[1].startedAtMs, Date.parse(iso(60)));
  assert.deepEqual(
    result[1].steps.map((m) => m.id),
    ['r2', 't2'],
  );
  assert.deepEqual(result[1].answer, []);
});

test('single-round commentary, shared-sourceMessageId blocks, and trailing attachments never split; empty sub-answers hide showWork', () => {
  const singleRound: Message[] = [
    { id: 'u', turnId: 'single', role: 'user', text: 'check repo' },
    { id: 'c1', turnId: 'single', role: 'assistant', phase: 'commentary', text: 'looking' },
    {
      id: 't1',
      turnId: 'single',
      role: 'tool',
      text: '',
      presentation: { kind: 'tool', name: 'read', status: 'completed' },
    },
    { id: 'c2', turnId: 'single', role: 'assistant', text: 'untagged narration' },
    {
      id: 't2',
      turnId: 'single',
      role: 'tool',
      text: '',
      presentation: { kind: 'tool', name: 'test', status: 'completed' },
    },
    { id: 'a1', turnId: 'single', role: 'assistant', phase: 'final_answer', text: 'All green' },
  ];
  const [merged] = selectExchanges(singleRound, {
    turns: [{ id: 'single', status: 'completed', durationMs: 9_000 }],
  });
  assert.equal(selectExchanges(singleRound).length, 1);
  assert.deepEqual(
    merged.steps.map((m) => m.id),
    ['t1', 't2'],
  );
  assert.deepEqual(
    merged.answer.map((m) => m.id),
    ['c1', 'c2', 'a1'],
  );

  // Shared sourceMessageId text + visualization + card + trailing assistant attachment stay in 1 exchange.
  const multiBlock: Message[] = [
    { id: 'u', turnId: 'viz-turn', role: 'user', text: 'render dashboard' },
    {
      id: 'res',
      turnId: 'viz-turn',
      sourceMessageId: 'summary-1',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Summary text',
    },
    {
      id: 'viz',
      turnId: 'viz-turn',
      sourceMessageId: 'summary-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '',
      presentation: { kind: 'visualization', htmlKey: 'report', mode: 'regular', title: 'Report' },
    },
    {
      id: 'card',
      turnId: 'viz-turn',
      role: 'assistant',
      text: '',
      presentation: {
        kind: 'card',
        card: { type: 'pier.test', version: 1, summary: 'Verified', data: {} },
      },
    },
    {
      id: 'att',
      turnId: 'viz-turn',
      role: 'assistant',
      text: 'chart.png',
      presentation: { kind: 'attachment', imageKey: 'img-1', imageSource: 'generated' },
    },
    {
      id: 'tail',
      turnId: 'viz-turn',
      sourceMessageId: 'summary-1',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Action block',
    },
  ];
  const vizExchanges = selectExchanges(multiBlock);
  assert.equal(vizExchanges.length, 1);
  assert.deepEqual(
    vizExchanges[0].answer.map((m) => m.id),
    ['res', 'viz', 'card', 'tail'],
  );
  assert.deepEqual(
    vizExchanges[0].images.map((m) => m.id),
    ['att'],
  );

  // Consecutive final_answers with distinct/missing sourceMessageIds split, and a stepless/timeless
  // sub-exchange does not render an empty work disclosure.
  const backToBack: Message[] = [
    { id: 'u', turnId: 'direct', role: 'user', text: 'notify me' },
    {
      id: 'f1',
      turnId: 'direct',
      sourceMessageId: 'm1',
      role: 'assistant',
      phase: 'final_answer',
      text: 'First direct reply',
    },
    {
      id: 'f2',
      turnId: 'direct',
      sourceMessageId: 'm2',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Second direct reply',
    },
    {
      id: 'f3',
      turnId: 'direct',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Third direct reply',
    },
  ];
  const directExchanges = selectExchanges(backToBack, {
    turns: [{ id: 'direct', status: 'completed' }],
  });
  assert.equal(directExchanges.length, 3);
  assert.deepEqual(
    directExchanges.map((e) => e.answer.map((m) => m.id)),
    [['f1'], ['f2'], ['f3']],
  );
  assert.deepEqual(
    directExchanges.map((e) => e.showWork),
    [false, false, false],
  );
});

test('groupWorkSteps omits structured steps checklists so adjacent tools merge while preserving document plans as boundaries', () => {
  const cmd = (id: string): Message => ({
    id,
    role: 'tool',
    text: '',
    presentation: { kind: 'tool', name: 'shell', actionKind: 'command', status: 'completed' },
  });
  const structuredPlan: Message = {
    id: 'plan-1',
    role: 'assistant',
    text: '',
    presentation: {
      kind: 'plan',
      steps: [
        { text: 'Read code', status: 'completed' },
        { text: 'Edit files', status: 'in_progress' },
      ],
    },
  };
  const docPlan: Message = {
    id: 'plan-doc',
    role: 'assistant',
    text: '## Proposal\nDetailed plan doc',
    presentation: { kind: 'plan' },
  };
  const entries = groupWorkSteps([
    cmd('c1'),
    cmd('c2'),
    structuredPlan,
    cmd('c3'),
    docPlan,
    cmd('c4'),
    cmd('c5'),
  ]);
  assert.deepEqual(
    entries.map((entry) =>
      entry.kind === 'actions' ? entry.messages.map((m) => m.id) : entry.message.id,
    ),
    [['c1', 'c2', 'c3'], 'plan-doc', ['c4', 'c5']],
  );
  assert.deepEqual(groupWorkSteps([structuredPlan]), []);

  // Trailing hidden structured steps must not trick narration detection for an outside final answer.
  const answerOutside: Message = {
    id: 'a-out',
    role: 'assistant',
    text: 'Done',
  };
  const trailingHidden = groupWorkSteps(
    [cmd('only'), answerOutside, structuredPlan],
    new Set([answerOutside.id]),
  );
  assert.deepEqual(trailingHidden, [{ kind: 'step', message: cmd('only') }]);
});

test('plan helpers normalize statuses, mark superseded snapshots per exchange, and retain unfinished steps after a turn', () => {
  assert.equal(normalizePlanStepStatus('pending'), 'pending');
  assert.equal(normalizePlanStepStatus('todo'), 'pending');
  assert.equal(normalizePlanStepStatus('in_progress'), 'in_progress');
  assert.equal(normalizePlanStepStatus('inProgress'), 'in_progress');
  assert.equal(normalizePlanStepStatus('running'), 'in_progress');
  assert.equal(normalizePlanStepStatus('completed'), 'completed');
  assert.equal(normalizePlanStepStatus('done'), 'completed');
  assert.equal(normalizePlanStepStatus('skipped'), 'skipped');
  assert.equal(normalizePlanStepStatus('failed'), 'failed');
  assert.equal(normalizePlanStepStatus('cancelled'), 'cancelled');
  assert.equal(normalizePlanStepStatus('canceled'), 'cancelled');
  assert.equal(normalizePlanStepStatus('interrupted'), 'cancelled');
  assert.equal(normalizePlanStepStatus('custom_status'), 'unknown');

  const stepsPlan = (
    id: string,
    turnId: string,
    text: string,
    steps: { text: string; status: string }[],
  ): Message => ({
    id,
    turnId,
    role: 'assistant',
    text,
    presentation: { kind: 'plan', steps },
  });
  const docPlan = (id: string, turnId: string, text: string, emptySteps = false): Message => ({
    id,
    turnId,
    role: 'assistant',
    text,
    presentation: emptySteps ? { kind: 'plan', steps: [] } : { kind: 'plan' },
  });

  const p1 = stepsPlan('p1', 't1', '', [{ text: 'Step 1', status: 'in_progress' }]);
  const p2 = stepsPlan('p2', 't1', 'Progress note', [
    { text: 'Step 1', status: 'done' },
    { text: 'Step 2', status: 'in_progress' },
  ]);
  const d1 = docPlan('d1', 't1', '# Architecture Plan');
  const d2 = docPlan('d2', 't1', '# Empty Steps Doc', true);

  assert.equal(isStepsPlan(p1), true);
  assert.equal(isStepsPlan(d1), false);
  assert.equal(isStepsPlan(d2), false);
  assert.equal(isStepsPlanPresentation(p1.presentation), true);
  assert.equal(isStepsPlanPresentation(d2.presentation), false);

  assert.deepEqual([...supersededPlanIds([p1, d1, p2, d2])], ['p1']);

  const liveTranscript: Message[] = [
    { id: 'u1', turnId: 't1', role: 'user', text: 'Build feature' },
    p1,
    d1,
    p2,
    d2,
  ];
  const [liveExchange] = selectExchanges(liveTranscript, {
    active: true,
    turns: [{ id: 't1', status: 'running' }],
  });
  assert.deepEqual(
    liveExchange.steps.map((m) => m.id),
    ['d1', 'd2'],
  );
  assert.deepEqual(
    liveExchange.workEntries.map((entry) =>
      entry.kind === 'actions' ? entry.messages.map((m) => m.id) : entry.message.id,
    ),
    ['d1', 'd2'],
  );
  assert.deepEqual([...liveExchange.supersededPlanIds], ['p1']);
  assert.equal(liveExchange.activeStepId, 'd2');
  assert.equal(liveExchange.latestStepsPlan?.messageId, 'p2');
  assert.equal(liveExchange.latestStepsPlan?.turnId, 't1');
  assert.equal(liveExchange.latestStepsPlan?.text, 'Progress note');
  assert.equal(liveExchange.latestStepsPlan?.steps.length, 2);

  // Completed document plan followed by a hidden structured steps snapshot must not stay marked as streaming.
  const [docFollowedBySteps] = selectExchanges(
    [
      { id: 'u-seq', turnId: 't-seq', role: 'user', text: 'Plan then track' },
      docPlan('d-table', 't-seq', '| Col |\n| --- |\n| LastRow |'),
      stepsPlan('p-after', 't-seq', '', [{ text: 'Execute', status: 'in_progress' }]),
    ],
    { active: true, turns: [{ id: 't-seq', status: 'running' }] },
  );
  assert.deepEqual(
    docFollowedBySteps.steps.map((m) => m.id),
    ['d-table'],
  );
  assert.equal(docFollowedBySteps.activeStepId, undefined);
  assert.equal(docFollowedBySteps.latestStepsPlan?.messageId, 'p-after');

  const [completedDocExchange] = selectExchanges(
    [
      { id: 'u-done', turnId: 't-done', role: 'user', text: 'Plan' },
      docPlan('d-done', 't-done', '| Col |\n| --- |\n| DoneRow |'),
    ],
    { active: false, turns: [{ id: 't-done', status: 'completed' }] },
  );
  assert.equal(completedDocExchange.activeStepId, undefined);

  // Live exchange with only structured steps keeps steps/workEntries empty while still feeding PlanDock.
  const stepsOnlyMessages: Message[] = [
    { id: 'u-only', turnId: 't-only', role: 'user', text: 'Track steps only' },
    stepsPlan('p-only', 't-only', '', [{ text: 'Only step', status: 'in_progress' }]),
  ];
  const [stepsOnlyExchange] = selectExchanges(stepsOnlyMessages, {
    active: true,
    turns: [{ id: 't-only', status: 'running' }],
  });
  assert.deepEqual(stepsOnlyExchange.steps, []);
  assert.deepEqual(stepsOnlyExchange.workEntries, []);
  assert.equal(stepsOnlyExchange.latestStepsPlan?.messageId, 'p-only');
  assert.equal(
    selectActivePlan(stepsOnlyMessages, {
      active: true,
      turns: [{ id: 't-only', status: 'running' }],
    })?.messageId,
    'p-only',
  );

  // Active running exchange returns latest structured steps plan (not doc plan).
  const activePlan = selectActivePlan(liveTranscript, {
    active: true,
    turns: [{ id: 't1', status: 'running' }],
  });
  assert.deepEqual(activePlan, {
    messageId: 'p2',
    exchangeId: 'u1',
    turnId: 't1',
    text: 'Progress note',
    steps: [
      { text: 'Step 1', status: 'done' },
      { text: 'Step 2', status: 'in_progress' },
    ],
  });

  // Completing the native turn does not complete its checklist.
  for (const active of [true, false]) {
    assert.deepEqual(
      selectActivePlan(liveTranscript, { active, turns: [{ id: 't1', status: 'completed' }] }),
      activePlan,
    );
  }

  // Pure document plan never enters PlanDock.
  assert.equal(
    selectActivePlan(
      [
        { id: 'u-doc', turnId: 't-doc', role: 'user', text: 'Plan it' },
        docPlan('doc-only', 't-doc', '## Doc'),
        docPlan('doc-empty', 't-doc', '## Empty', true),
      ],
      { active: true, turns: [{ id: 't-doc', status: 'running' }] },
    ),
    undefined,
  );

  // New live turn without steps inherits unfinished work.
  const twoTurns: Message[] = [
    ...liveTranscript,
    { id: 'a1', turnId: 't1', role: 'assistant', phase: 'final_answer', text: 'Done 1' },
    { id: 'u2', turnId: 't2', role: 'user', text: 'Next task' },
  ];
  assert.deepEqual(
    selectActivePlan(twoTurns, {
      active: true,
      turns: [
        { id: 't1', status: 'completed' },
        { id: 't2', status: 'running' },
      ],
    }),
    activePlan,
  );

  // New running turn with no messages yet also keeps unfinished work.
  assert.deepEqual(
    selectActivePlan(liveTranscript, {
      active: true,
      turns: [
        { id: 't1', status: 'unknown' },
        { id: 't2', status: 'running' },
      ],
    }),
    activePlan,
  );

  for (const status of ['completed', 'done', 'skipped', 'cancelled', 'failed']) {
    const settled = stepsPlan('p3', 't2', '', [{ text: 'Closed', status }]);
    const all = [...twoTurns, settled];
    const latestPlan = selectLatestPlan(all);
    assert.equal(latestPlan?.messageId, 'p3');
    assert.equal(selectActivePlan(all, { active: false }), undefined);
    assert.equal(selectActivePlan(all, { active: true })?.messageId, 'p3');
    assert.equal(selectActivePlan(liveTranscript, { active: true, latestPlan }), undefined);
  }
  assert.equal(selectActivePlan([], { latestPlan: activePlan })?.messageId, 'p2');
  assert.equal(
    selectActivePlan([stepsPlan('todo', 't1', '', [{ text: 'Later', status: 'todo' }])])?.messageId,
    'todo',
  );

  // Wakeup round 2 within the same turnId does not leak round 1's plan.
  const wakeup: Message[] = [
    { id: 'wu', turnId: 'tw', role: 'user', text: 'Run async' },
    stepsPlan('wp1', 'tw', '', [{ text: 'Spawn', status: 'completed' }]),
    {
      id: 'wa1',
      turnId: 'tw',
      sourceMessageId: 's1',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Spawned',
    },
    {
      id: 'wt2',
      turnId: 'tw',
      role: 'tool',
      text: '',
      presentation: { kind: 'tool', name: 'check', status: 'running' },
    },
  ];
  assert.equal(
    selectActivePlan(wakeup, { active: true, turns: [{ id: 'tw', status: 'running' }] }),
    undefined,
  );

  // Wakeup round 2 opening directly with a structured steps plan starts a new round for PlanDock
  // without leaking into workEntries.
  const wakeupWithNewPlan: Message[] = [
    ...wakeup.slice(0, 3),
    stepsPlan('wp2', 'tw', '', [{ text: 'Verify wakeup', status: 'in_progress' }]),
  ];
  const wakeupRounds = selectExchanges(wakeupWithNewPlan, {
    active: true,
    turns: [{ id: 'tw', status: 'running' }],
  });
  assert.equal(wakeupRounds.length, 2);
  assert.deepEqual(wakeupRounds[1].steps, []);
  assert.equal(wakeupRounds[1].latestStepsPlan?.messageId, 'wp2');
  assert.equal(
    selectActivePlan(wakeupWithNewPlan, {
      active: true,
      turns: [{ id: 'tw', status: 'running' }],
    })?.messageId,
    'wp2',
  );
});
