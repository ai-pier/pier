import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message, TurnSummary } from '../src/index.ts';
import {
  exchangeStartAt,
  groupWorkSteps,
  selectExchanges,
  visibleAnswer,
} from '../src/timeline.ts';

const word = (id: string, phase?: Message['phase']): Message => ({
  id,
  turnId: 'turn',
  role: 'assistant',
  text: id,
  ...(phase && { phase }),
});
const tool = (id: string, name = 'shell', actionKind?: 'command'): Message => ({
  id,
  turnId: 'turn',
  role: 'tool',
  text: '',
  presentation: { kind: 'tool', name, status: 'completed', ...(actionKind && { actionKind }) },
});
const input: Message = { id: 'input', turnId: 'turn', role: 'user', text: 'Check the report' };

for (const status of [
  'running',
  'completed',
  'interrupted',
  'incomplete',
  'failed',
  'unknown',
] as const) {
  test(`public commentary remains visible exactly once in native order on ${status} turns`, () => {
    const messages = [
      input,
      word('Checking', 'commentary'),
      tool('first'),
      word('## Report\nThe first stage is complete.', 'commentary'),
      tool('second'),
      word('All validations passed.', 'commentary'),
      tool('last'),
    ];
    const [exchange] = selectExchanges(messages, { active: true, turns: [{ id: 'turn', status }] });
    assert.deepEqual(
      exchange.answer.map((m) => m.id),
      [messages[1].id, messages[3].id, messages[5].id],
    );
    assert.deepEqual(
      exchange.steps.map((m) => m.id),
      ['first', 'second', 'last'],
    );
    assert.deepEqual(
      exchange.content.flatMap((entry) =>
        entry.kind === 'answer' ? entry.message.id : entry.steps.map((m) => m.id),
      ),
      messages.slice(1).map((m) => m.id),
    );
    assert.equal(exchange.live, status === 'running' || status === 'unknown');
    assert.equal(exchange.content.at(-1)?.kind, 'work');
    assert.ok(
      exchange.content
        .filter((entry) => entry.kind === 'work')
        .every((entry) => entry.steps.every((m) => m.role !== 'assistant')),
    );
  });
}

test('phases are preserved without text classification; public blocks and late commentary are all visible', () => {
  const messages: Message[] = [
    word('Short.', 'commentary'),
    word('## Results\nDone.', 'commentary'),
    { ...word('Final', 'final_answer'), sourceMessageId: 'answer' },
    {
      ...word('HTML', 'final_answer'),
      sourceMessageId: 'answer',
      presentation: { kind: 'visualization', htmlKey: 'key', title: 'HTML', mode: 'regular' },
    },
    word('late update', 'commentary'),
    word('untagged'),
    { ...word('private'), presentation: { kind: 'reasoning', redacted: true } },
  ];
  assert.deepEqual(visibleAnswer(messages), messages.slice(0, -1));
  assert.equal(messages[0].phase, 'commentary');
});

test('steer and explicit final wakeup boundaries do not discard public replies or steal completed work', () => {
  const messages: Message[] = [
    input,
    word('Stage 1', 'commentary'),
    tool('one'),
    word('Summary 1', 'final_answer'),
    word('Stage 2', 'commentary'),
    tool('two'),
    word('Summary 2', 'final_answer'),
    { ...input, id: 'steer', sourceMessageId: 'steer', text: 'Continue' },
    word('Stage 3', 'commentary'),
    tool('three'),
  ];
  const turns: TurnSummary[] = [{ id: 'turn', status: 'running' }];
  const exchanges = selectExchanges(messages, { active: true, turns });
  assert.deepEqual(
    exchanges.map((e) => e.answer.map((m) => m.id)),
    [['Stage 1', 'Summary 1'], ['Stage 2', 'Summary 2'], ['Stage 3']],
  );
  assert.deepEqual(
    exchanges.map((e) => e.live),
    [false, false, true],
  );
  for (let i = 0; i < messages.length; i++) {
    const start = exchangeStartAt(messages, i);
    assert.equal(
      selectExchanges(messages, { start: i, active: true, turns })[0].id,
      messages[start].id,
    );
  }
});

test('appending tools, a later commentary or a final does not hide or duplicate prior public replies', () => {
  const messages = [
    input,
    tool('read'),
    word('Stage report', 'commentary'),
    tool('test'),
    word('Done', 'final_answer'),
  ];
  for (let end = 3; end <= messages.length; end++) {
    const [exchange] = selectExchanges(messages.slice(0, end), { active: true });
    assert.equal(exchange.answer.filter((m) => m.id === 'Stage report').length, 1);
    assert.ok(!exchange.steps.some((m) => m.id === 'Stage report'));
    assert.ok(
      !exchange.content.some(
        (entry) => entry.kind === 'work' && entry.steps.some((m) => m.id === 'Stage report'),
      ),
    );
  }
});

test('mixed action headings account for every tool category, including more than three tool names', () => {
  const steps = [
    tool('mcp-a', 'catalog.lookup'),
    tool('mcp-b', 'catalog.lookup'),
    ...Array.from({ length: 10 }, (_, i) => tool('cmd-' + i, 'shell', 'command')),
  ];
  const [group] = groupWorkSteps(steps);
  assert.equal(group.kind, 'actions');
  if (group.kind !== 'actions') throw new Error('Expected grouped actions');
  assert.deepEqual(group.actions, [
    { kind: 'tool', name: 'catalog.lookup', count: 2 },
    { kind: 'command', name: '', count: 10 },
  ]);
  assert.equal(group.messages.length, 12);
});

test('answered question cards stay visible in chronological exchange order and never fold into work steps', () => {
  const qa: Message = {
    id: 'qa-1',
    turnId: 'turn',
    role: 'tool',
    text: 'Choose a style?',
    presentation: {
      kind: 'questions',
      status: 'answered',
      items: [
        {
          question: 'Choose a style?',
          answers: ['Minimal Q-style'],
          writeIn: false,
        },
      ],
    },
  };
  const asyncQa: Message = {
    id: 'qa-2',
    turnId: 'turn',
    role: 'user',
    text: 'Yes, proceed',
    presentation: {
      kind: 'questions',
      status: 'answered',
      items: [{ question: 'Proceed?', answers: ['Yes, proceed'] }],
    },
  };
  const messages: Message[] = [
    input,
    tool('pre-read'),
    word('First decide the style:', 'commentary'),
    qa,
    tool('post-read'),
    word('Great, continuing.', 'commentary'),
    asyncQa,
    word('All done.', 'final_answer'),
  ];
  const exchanges = selectExchanges(messages);
  assert.equal(exchanges.length, 1);
  const [exchange] = exchanges;
  assert.deepEqual(
    exchange.prompt.map((m) => m.id),
    ['input'],
  );
  assert.deepEqual(
    exchange.answer.map((m) => m.id),
    ['First decide the style:', 'qa-1', 'Great, continuing.', 'qa-2', 'All done.'],
  );
  assert.deepEqual(
    exchange.steps.map((m) => m.id),
    ['pre-read', 'post-read'],
  );
  assert.deepEqual(
    exchange.content.map((entry) =>
      entry.kind === 'answer'
        ? `answer:${entry.message.id}`
        : `work:${entry.steps.map((s) => s.id).join(',')}`,
    ),
    [
      'work:pre-read',
      'answer:First decide the style:',
      'answer:qa-1',
      'work:post-read',
      'answer:Great, continuing.',
      'answer:qa-2',
      'answer:All done.',
    ],
  );
});

test('answered question card after a completed final_answer opens a fresh sub-exchange', () => {
  const qa: Message = {
    id: 'qa-late',
    turnId: 'turn',
    role: 'user',
    text: 'Option B',
    presentation: {
      kind: 'questions',
      status: 'answered',
      items: [{ question: 'Late question?', answers: ['Option B'] }],
    },
  };
  const messages: Message[] = [
    input,
    word('Initial answer.', 'final_answer'),
    qa,
    word('Follow-up answer.', 'final_answer'),
  ];
  const exchanges = selectExchanges(messages);
  assert.equal(exchanges.length, 2);
  assert.deepEqual(
    exchanges[0].answer.map((m) => m.id),
    ['Initial answer.'],
  );
  assert.deepEqual(
    exchanges[1].answer.map((m) => m.id),
    ['qa-late', 'Follow-up answer.'],
  );
  for (let i = 0; i < messages.length; i++) {
    const start = exchangeStartAt(messages, i);
    assert.equal(selectExchanges(messages, { start: i })[0].id, messages[start].id);
  }
});
