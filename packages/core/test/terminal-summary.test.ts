import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationLimits, selectConversation } from '../src/agent-view.ts';
import {
  classifyTurnFailure,
  extractMentionDigest,
  type Detail,
  type Message,
  type TurnSummary,
} from '../src/index.ts';

const reason = '本轮上下文过长';
const question = 'q'.repeat(1400);
const answer = 'a'.repeat(1400);
const turnId = 'current';

function detail(messages: Message[], status: TurnSummary['status'] = 'failed'): Detail {
  return {
    session: {
      id: 'fixture.source.session',
      nativeId: 'session',
      agent: 'fixture',
      title: 'Test',
      cwd: '.',
      activity: { state: 'idle' },
      updatedAt: '2026-01-01T00:00:00Z',
    },
    acceptsImages: false,
    access: { mode: 'reply' },
    messages,
    turns: [{ id: turnId, status }],
  };
}

function notice(id: string, status: 'failed' | 'interrupted', title = reason): Message {
  return {
    id,
    turnId,
    role: 'system',
    text: 'PRIVATE_RAW',
    presentation: { kind: 'notice', status, title, detail: { log: 'PRIVATE_DETAIL' } },
  };
}

const prompt: Message = { id: 'user', turnId, role: 'user', text: question };
const reply: Message = {
  id: 'reply',
  turnId,
  role: 'assistant',
  phase: 'commentary',
  text: answer,
};
const progress = (length: number): Message => ({
  ...reply,
  id: 'progress',
  text: 'p'.repeat(length),
});
const failure = notice('reason', 'failed');

for (const length of [393, 399, 400]) {
  test(`reserves the short public failure title after ${length} units of progress`, () => {
    const input = detail([prompt, progress(length), reply, failure]);
    const [exchange] = selectConversation(input, 1).exchanges;
    assert.equal(exchange.turnStatus, 'failed');
    assert.equal(exchange.omittedMessages, 0);
    assert.deepEqual(
      exchange.messages.map((m) => [m.id, m.text, m.truncated]),
      [
        ['user', question, undefined],
        ['progress', 'p'.repeat(393), length > 393 ? true : undefined],
        ['reply', answer, undefined],
        ['reason', reason, undefined],
      ],
    );
    assert.equal(exchange.messages[3].status, 'failed');
    assert.doesNotMatch(JSON.stringify(exchange), /PRIVATE/);
    assert.equal(extractMentionDigest(input), reason);
  });
}

test('the last matching interruption owns a slot, keeping the stream flags and source order', () => {
  const interrupted = notice('stop', 'interrupted', 'Paused');
  const stream: Message = {
    ...reply,
    provisional: true,
    provisionalFrom: 'mid-message',
    streamInterrupted: true,
  };
  const updates = Array.from({ length: 15 }, (_, i) => ({ ...progress(1), id: 'p' + i }));
  const input = detail(
    [
      prompt,
      ...updates,
      notice('old', 'interrupted', 'Earlier'),
      failure,
      interrupted,
      stream,
      notice('different', 'failed', 'Other'),
    ],
    'interrupted',
  );
  const [exchange] = selectConversation(input).exchanges;
  assert.equal(exchange.turnStatus, 'interrupted');
  assert.equal(exchange.messages.length, 12);
  assert.equal(exchange.omittedMessages, 9);
  assert.deepEqual(
    exchange.messages.map((m) => m.id),
    ['user', 'p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'stop', 'reply'],
  );
  assert.deepEqual(exchange.messages.at(-2), {
    id: 'stop',
    role: 'system',
    kind: 'notice',
    text: 'Paused',
    status: 'interrupted',
  });
  assert.deepEqual(exchange.messages.at(-1), {
    id: 'reply',
    role: 'assistant',
    kind: 'text',
    text: answer,
    phase: 'commentary',
    provisional: true,
    provisionalFrom: 'mid-message',
    streamInterrupted: true,
  });
  assert.equal(extractMentionDigest(input), 'Paused');
});

test('only the latest matching failure takes priority, including under the message limit', () => {
  const input = detail([
    prompt,
    ...Array.from({ length: 13 }, (_, i) => notice('n' + i, 'failed', 'event ' + i)),
    reply,
    failure,
    notice('stop', 'interrupted', 'other'),
  ]);
  const [exchange] = selectConversation(input).exchanges;
  assert.equal(exchange.messages.length, 12);
  assert.equal(exchange.omittedMessages, 5);
  assert.deepEqual(
    exchange.messages.slice(-2).map((m) => m.id),
    ['reply', 'reason'],
  );
  assert.equal(extractMentionDigest(input), reason);
  assert.doesNotMatch(JSON.stringify(exchange), /PRIVATE/);
});

test('a successful turn keeps its answer when a historical failure is still visible', () => {
  const input = detail([prompt, progress(400), reply, failure], 'completed');
  const [exchange] = selectConversation(input).exchanges;
  assert.equal(exchange.turnStatus, 'completed');
  assert.deepEqual(
    exchange.messages.map((m) => m.id),
    ['user', 'progress', 'reply'],
  );
  assert.equal(exchange.omittedMessages, 1);
  assert.equal(extractMentionDigest(input), 'a'.repeat(299) + '…');
  const small = detail([prompt, { ...reply, text: 'Recovered' }, failure], 'completed');
  assert.equal(selectConversation(small).exchanges[0].messages.at(-1)?.text, reason);
  assert.equal(extractMentionDigest(small), 'Recovered');
});

test('a failed tool, matching prose and stream interruption cannot supply a missing notice', () => {
  const tool: Message = {
    id: 'tool',
    turnId,
    role: 'tool',
    text: 'PRIVATE',
    presentation: { kind: 'tool', name: reason, status: 'failed', output: 'PRIVATE' },
  };
  const input = detail([prompt, progress(400), { ...reply, streamInterrupted: true }, tool]);
  const [exchange] = selectConversation(input).exchanges;
  assert.equal(exchange.turnStatus, 'failed');
  assert.deepEqual(
    exchange.messages.map((m) => m.id),
    ['user', 'progress', 'reply'],
  );
  assert.equal(exchange.omittedMessages, 1);
  assert.equal(exchange.messages.at(-1)?.streamInterrupted, true);
  assert.equal(extractMentionDigest(input), 'a'.repeat(299) + '…');
  const live = detail(
    [prompt, tool, { ...reply, text: reason, streamInterrupted: true }],
    'running',
  );
  const [running] = selectConversation(live).exchanges;
  assert.equal(running.turnStatus, 'running');
  assert.deepEqual(
    running.messages.map((m) => m.kind),
    ['text', 'tool', 'text'],
  );
  assert.doesNotMatch(JSON.stringify(running), /PRIVATE/);
});

test('terminal priority belongs to the last exchange of its native turn, within steering boundaries', () => {
  const success = (id: string): Message => ({
    ...reply,
    id,
    turnId: id,
    text: id,
    phase: 'final_answer',
  });
  const input = detail([
    success('before'),
    prompt,
    progress(400),
    reply,
    notice('old', 'failed', 'Old'),
    { ...prompt, id: 'steer' },
    { ...progress(400), id: 'p2' },
    { ...reply, id: 'r2' },
    failure,
    success('after'),
  ]);
  input.turns = [
    { id: 'before', status: 'completed' },
    { id: turnId, status: 'failed' },
    { id: 'after', status: 'completed' },
  ];
  const all = selectConversation(input, 4);
  assert.deepEqual(
    all.exchanges.map((e) => [e.turnStatus, e.messages.map((m) => m.id)]),
    [
      ['completed', ['before']],
      ['failed', ['user', 'progress', 'reply']],
      ['failed', ['steer', 'p2', 'r2', 'reason']],
      ['completed', ['after']],
    ],
  );
  assert.equal(extractMentionDigest(input), 'after');
  const ending = { ...input, messages: input.messages.slice(0, -1) };
  assert.equal(extractMentionDigest(ending), reason);
  const narrow = selectConversation(ending, 1);
  assert.equal(narrow.hasEarlier, true);
  assert.deepEqual(narrow.exchanges, [all.exchanges[2]]);
  const missing = { ...input, messages: input.messages.slice(0, -2) };
  assert.equal(extractMentionDigest(missing), 'a'.repeat(299) + '…');
  assert.equal(
    selectConversation(missing, 1).exchanges[0].messages.some((m) => m.kind === 'notice'),
    false,
  );
});

test('no terminal status is inferred from a notice without a matching native turn', () => {
  const input = detail([prompt, progress(400), reply, failure]);
  input.turns = [{ id: 'different', status: 'failed' }];
  const [exchange] = selectConversation(input).exchanges;
  assert.equal(exchange.turnStatus, undefined);
  assert.equal(exchange.omittedMessages, 1);
  assert.deepEqual(
    exchange.messages.map((m) => m.id),
    ['user', 'progress', 'reply'],
  );
  assert.equal(extractMentionDigest(input), 'a'.repeat(299) + '…');
});

test('UTF-16 limits preserve pairs, and the remaining step budget uses actual clipped lengths', () => {
  const title = 't'.repeat(298) + '🧭' + 's'.repeat(19) + '🧭' + '!';
  const input = detail([prompt, progress(400), reply, notice('large', 'failed', title)]);
  const [exchange] = selectConversation(input).exchanges;
  assert.equal(exchange.omittedMessages, 0);
  assert.equal(exchange.messages[1].text, 'p'.repeat(81));
  assert.equal(exchange.messages[1].truncated, true);
  assert.equal(exchange.messages[3].text, title.slice(0, 319));
  assert.equal(exchange.messages[3].truncated, true);
  assert.equal(
    exchange.messages.reduce((sum, m) => sum + m.text.length, 0),
    3200,
  );
  assert.equal(extractMentionDigest(input), 't'.repeat(298) + '…');
  assert.equal(conversationLimits.charactersPerStep, 320);
});

test('a one-unit remainder cannot fit half a pair and counts the excluded message exactly once', () => {
  const input = detail([
    prompt,
    progress(392),
    { ...reply, id: 'pair', text: '🧭' },
    reply,
    failure,
  ]);
  const [exchange] = selectConversation(input).exchanges;
  assert.equal(exchange.omittedMessages, 1);
  assert.deepEqual(
    exchange.messages.map((m) => [m.id, m.truncated]),
    [
      ['user', undefined],
      ['progress', undefined],
      ['reply', undefined],
      ['reason', undefined],
    ],
  );
});

test('a historical failed notice cannot take the main structured answer slot', () => {
  const card: Message = {
    ...reply,
    text: 'PRIVATE_CARD',
    presentation: {
      kind: 'card',
      card: { type: 'result', version: 1, summary: 'Result', data: null },
    },
  };
  const input = detail(
    [prompt, ...Array.from({ length: 12 }, (_, i) => notice('old' + i, 'failed')), card, failure],
    'completed',
  );
  const [exchange] = selectConversation(input).exchanges;
  assert.equal(exchange.turnStatus, 'completed');
  assert.equal(exchange.messages.length, 12);
  assert.equal(exchange.omittedMessages, 3);
  assert.equal(exchange.messages.at(-1)?.text, 'Result');
  assert.doesNotMatch(JSON.stringify(exchange), /PRIVATE/);
});

test('a final answer retains its full budget when it shares a native item with the notice', () => {
  const input = detail([
    prompt,
    progress(400),
    { ...reply, phase: 'final_answer', sourceMessageId: 'item' },
    { ...failure, sourceMessageId: 'item' },
    { ...reply, id: 'later', text: 'Afterword' },
  ]);
  const [exchange] = selectConversation(input).exchanges;
  assert.deepEqual(
    exchange.messages.map((m) => [m.id, m.text.length]),
    [
      ['user', 1400],
      ['progress', 393],
      ['reply', 1400],
      ['reason', 7],
    ],
  );
  assert.equal(exchange.messages[2].phase, 'final_answer');
  assert.equal(exchange.omittedMessages, 1);
  assert.equal(extractMentionDigest(input), reason);
});

test('failed mention digest includes redacted lastFailure detail without leaking raw notice detail or repeating generic titles', () => {
  const genericFailure = notice('reason', 'failed', '本轮执行失败');
  const withSpecificFailure: Detail = {
    ...detail([prompt, genericFailure]),
    session: {
      ...detail([prompt, genericFailure]).session,
      activity: { state: 'failed' },
    },
    lastFailure: {
      kind: 'unknown',
      detail: 'workspace routing discovery failed (Bearer sk-1234567890abcdef)',
      retryable: false,
    },
  };
  assert.equal(
    extractMentionDigest(withSpecificFailure),
    '[执行失败] 本轮执行失败：workspace routing discovery failed (Bearer [REDACTED])',
  );
  assert.doesNotMatch(extractMentionDigest(withSpecificFailure), /PRIVATE|sk-1234567890/);

  const withClassifiedBareSecret: Detail = {
    ...withSpecificFailure,
    lastFailure: classifyTurnFailure({
      text: '本轮执行失败',
      detail:
        'upstream failed: api_key=top_secret_val password=hunter2 Authorization: Bearer sk-1234567890abcdef',
    }),
  };
  const bareSecretDigest = extractMentionDigest(withClassifiedBareSecret);
  assert.doesNotMatch(bareSecretDigest, /top_secret_val|hunter2|sk-1234567890|\[REDACTED\]\]/);
  assert.match(bareSecretDigest, /api_key=\[REDACTED\]/);
  assert.match(bareSecretDigest, /password=\[REDACTED\]/);

  const withGenericFallback: Detail = {
    ...withSpecificFailure,
    lastFailure: { kind: 'unknown', detail: 'Turn failed', retryable: false },
  };
  assert.equal(extractMentionDigest(withGenericFallback), '[执行失败] 本轮执行失败');

  const interrupted = notice('stop', 'interrupted', '本轮已中断');
  const interruptedWithPriorFailure: Detail = {
    ...detail([prompt, interrupted], 'interrupted'),
    lastFailure: {
      kind: 'unknown',
      detail: 'stale error from previous turn',
      retryable: false,
    },
  };
  assert.equal(extractMentionDigest(interruptedWithPriorFailure), '本轮已中断');
});
