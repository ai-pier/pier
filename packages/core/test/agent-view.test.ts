import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationLimits, selectConversation, selectSessions } from '../src/agent-view.ts';
import type { Agent, Detail, Message, Session, SessionList } from '../src/index.ts';

function session(id: string, title: string, cwd: string, agent: Agent = 'codex'): Session {
  return {
    id: agent + '.source.' + id,
    nativeId: id,
    agent,
    title,
    cwd,
    updatedAt: '2026-09-01T00:00:00Z',
    activity: { state: 'idle' },
  };
}
const current = session('native', '搜索验收', '/repo/search');
const issue = { agent: 'claude' as const, code: 'unavailable', message: 'source offline' };
function detail(messages: Message[]): Detail {
  return {
    session: current,
    access: { mode: 'read-only', reason: 'native transcript only' },
    acceptsImages: false,
    messages,
  };
}
const message = (
  id: string,
  role: Message['role'],
  text: string,
  fields: Partial<Message> = {},
): Message => ({ id, role, text, ...fields });

test('search ranks full identities, exact titles and projects, retains ambiguity and native source issues', () => {
  const title = session('t', 'Search', '/other');
  const project = session('p', 'Other', 'C:\\repo\\Search', 'claude');
  const duplicate = { ...title, id: 'claude.source.t', agent: 'claude' as const };
  const input: SessionList = {
    sessions: [project, current, title, duplicate],
    issues: [issue],
    machineId: 'machine',
  };
  assert.deepEqual(selectSessions(input, title.id).sessions, [title]);
  assert.deepEqual(
    selectSessions(input, 't')
      .sessions.slice(0, 2)
      .map((s) => s.id)
      .sort(),
    [title.id, duplicate.id].sort(),
  );
  const result = selectSessions(input, 'ＳＥＡＲＣＨ');
  assert.deepEqual(
    result.sessions
      .slice(0, 2)
      .map((s) => s.id)
      .sort(),
    [title.id, duplicate.id].sort(),
  );
  assert.ok(result.sessions.indexOf(project) > 1);
  assert.deepEqual(selectSessions(input, 'repo other', { agent: 'claude' }).sessions, [project]);
  assert.deepEqual(selectSessions(input, 'no match'), {
    machineId: 'machine',
    sessions: [],
    issues: [issue],
    totalMatches: 0,
    omittedMatches: 0,
  });
  assert.deepEqual(selectSessions(input, '', { agent: 'codex' }).issues, []);
  assert.deepEqual(input.sessions, [project, current, title, duplicate]);
});

test('no query returns the latest candidates within its default or explicit bounded limit', () => {
  const sessions = Array.from({ length: 63 }, (_, i) => ({
    ...current,
    id: 's' + i,
    updatedAt: new Date(i * 1000).toISOString(),
  }));
  const list = { sessions, issues: [] };
  const result = selectSessions(list);
  assert.equal(result.sessions.length, 10);
  assert.equal(result.sessions[0].id, 's62');
  assert.equal(result.omittedMatches, 53);
  assert.equal(selectSessions(list, '', { limit: 80 }).sessions.length, 50);
});

test('keeps the transcript’s native steering boundaries, user attachments, and a stopped session’s access', () => {
  const d = detail([
    message('a', 'user', 'first', { turnId: 'same' }),
    message('ra', 'assistant', 'first answer', { turnId: 'same' }),
    message('b', 'user', 'second', { turnId: 'same', sourceMessageId: 'b' }),
    message('image', 'user', 'image bytes must not travel', {
      turnId: 'same',
      sourceMessageId: 'b',
      presentation: { kind: 'attachment', name: 'picture.png', imageKey: 'private-resource' },
    }),
    message('c', 'user', 'last', { turnId: 'same', sourceMessageId: 'c' }),
    message('rc', 'assistant', 'last answer', { turnId: 'same', phase: 'final_answer' }),
  ]);
  const r = selectConversation(d);
  assert.equal(r.hasEarlier, true);
  assert.deepEqual(r.access, d.access);
  assert.deepEqual(r.session, current);
  assert.deepEqual(
    r.exchanges.map((e) => [e.id, e.turnId, e.messages.map((m) => m.id)]),
    [
      ['b', 'same', ['b', 'image']],
      ['c', 'same', ['c', 'rc']],
    ],
  );
  assert.equal(r.exchanges[0].messages[1].text, 'picture.png');
  assert.ok(!JSON.stringify(r).includes('private-resource'));
  assert.equal(selectConversation(d, 10).hasEarlier, false);
});

test('retains full input and final slots ahead of recent commentary and failed tools, emits rows in native order', () => {
  const secret = 'raw-tool-or-hidden-payload';
  const notes = Array.from({ length: 18 }, (_, i) =>
    message('ok' + i, 'tool', secret, {
      presentation: {
        kind: 'tool',
        name: 'run ' + i,
        input: secret,
        output: { log: secret },
        status: 'completed',
      },
    }),
  );
  const d = detail([
    message('q', 'user', 'ask'),
    message('redacted', 'assistant', secret, {
      presentation: { kind: 'reasoning', redacted: true },
    }),
    message('empty', 'assistant', ' ', { presentation: { kind: 'reasoning' } }),
    message('error', 'tool', secret, {
      presentation: {
        kind: 'tool',
        name: 'run bootstrap',
        input: secret,
        output: secret,
        status: 'failed',
      },
    }),
    ...notes,
    message('answer', 'assistant', 'conclusion', { phase: 'final_answer' }),
    message('later', 'assistant', 'postscript', { phase: 'commentary' }),
    message('legacy', 'tool', secret),
  ]);
  const [e] = selectConversation(d).exchanges;
  assert.equal(e.messages.length, conversationLimits.messagesPerExchange);
  assert.deepEqual(
    e.messages.slice(0, 2).map((m) => m.id),
    ['q', 'error'],
  );
  assert.deepEqual(
    e.messages.slice(-3).map((m) => m.id),
    ['answer', 'later', 'legacy'],
  );
  assert.equal(e.messages[1].status, 'failed');
  assert.equal(e.messages.at(-1)?.text, '工具记录');
  assert.equal(e.messages.find((m) => m.id === 'answer')?.phase, 'final_answer');
  assert.equal(e.omittedMessages, d.messages.length - 2 - e.messages.length);
  assert.ok(!JSON.stringify(e).includes(secret));
});

test('budgets retain user and answer, bound each exchange and preserve Unicode code points', () => {
  const long = 'a'.repeat(conversationLimits.charactersPerMessage - 1) + '🧭' + 'b'.repeat(8000);
  const d = detail([
    message('q', 'user', long),
    ...Array.from({ length: 20 }, (_, i) => message('n' + i, 'system', long)),
    message('answer', 'assistant', long, { phase: 'final_answer' }),
  ]);
  const [e] = selectConversation(d).exchanges;
  for (const m of [e.messages[0], e.messages.at(-1)!]) {
    assert.equal(m.truncated, true);
    assert.equal(m.text, 'a'.repeat(conversationLimits.charactersPerMessage - 1));
  }
  assert.equal(e.messages[0].id, 'q');
  assert.equal(e.messages.at(-1)?.id, 'answer');
  assert.ok(
    e.messages.reduce((n, m) => n + m.text.length, 0) <= conversationLimits.charactersPerExchange,
  );
  assert.ok(e.omittedMessages > 0);
});

test('a long running exchange retains its latest progress under the summary budget', () => {
  const d = detail([
    message('q', 'user', 'Run the job', { turnId: 'same' }),
    ...Array.from({ length: 750 }, (_, index) =>
      message('old-' + index, 'assistant', 'x'.repeat(1400), {
        turnId: 'same',
        phase: 'commentary',
      }),
    ),
    message('latest-comment', 'assistant', 'Download finished', { turnId: 'same' }),
    message('latest-step', 'tool', '', {
      turnId: 'same',
      presentation: { kind: 'tool', name: 'Verify download', status: 'running' },
    }),
  ]);
  d.session = { ...d.session, activity: { state: 'running' } };
  const [exchange] = selectConversation(d).exchanges;
  assert.equal(exchange.messages.at(-2)?.id, 'latest-comment');
  assert.equal(exchange.messages.at(-1)?.text, 'Verify download');
  assert.ok(exchange.omittedMessages > 700);
});

test('redacted-only history does not produce a visible exchange, count, identifier or earlier hint', () => {
  const hidden = message('private-id', 'assistant', 'private', {
    turnId: 'first',
    presentation: { kind: 'reasoning', redacted: true },
  });
  const r = selectConversation(
    detail([hidden, message('visible', 'assistant', 'answer', { turnId: 'tail' })]),
    1,
  );
  assert.equal(r.hasEarlier, false);
  assert.deepEqual(selectConversation(detail([hidden])).exchanges, []);
  assert.ok(!JSON.stringify(r).includes('private-id'));
  const open = selectConversation(
    detail([hidden, { ...message('a', 'assistant', 'public!'), turnId: 'first' }]),
  );
  assert.equal(open.exchanges[0].id, 'a');
});

test('full view is capped at ten recent exchanges and keeps its chronology', () => {
  const history = Array.from({ length: 15 }, (_, i) => message('m' + i, 'user', 'q' + i));
  const r = selectConversation(detail(history), 100);
  assert.equal(r.exchanges.length, 10);
  assert.equal(r.exchanges[0].id, 'm5');
  assert.equal(r.exchanges.at(-1)?.id, 'm14');
  assert.equal(r.hasEarlier, true);
});

test('multi-round wakeups inside one turnId project as independent exchanges so every final_answer keeps its own budget', () => {
  const pad = (label: string) => label + ':' + 'x'.repeat(1200);
  const tools = (prefix: string) =>
    Array.from({ length: 15 }, (_, i) =>
      message(`${prefix}-t${i}`, 'tool', 'raw', {
        turnId: 'wake',
        presentation: { kind: 'tool', name: `${prefix} step ${i}`, status: 'completed' },
      }),
    );
  const d = detail([
    message('u', 'user', 'Run background checks', { turnId: 'wake' }),
    ...tools('r1'),
    message('a1', 'assistant', pad('round-1'), {
      turnId: 'wake',
      sourceMessageId: 's1',
      phase: 'final_answer',
    }),
    ...tools('r2'),
    message('a2', 'assistant', pad('round-2'), {
      turnId: 'wake',
      sourceMessageId: 's2',
      phase: 'final_answer',
    }),
    ...tools('r3'),
    message('a3', 'assistant', pad('round-3'), {
      turnId: 'wake',
      sourceMessageId: 's3',
      phase: 'final_answer',
    }),
  ]);
  const r = selectConversation(d, 5);
  assert.equal(r.hasEarlier, false);
  assert.equal(r.exchanges.length, 3);
  assert.deepEqual(
    r.exchanges.map((e) => e.messages.find((m) => m.phase === 'final_answer')?.id),
    ['a1', 'a2', 'a3'],
  );
  for (const [idx, label] of ['round-1', 'round-2', 'round-3'].entries()) {
    const final = r.exchanges[idx].messages.find((m) => m.phase === 'final_answer');
    assert.ok(final?.text.startsWith(label + ':'));
    assert.equal(final?.truncated, undefined);
  }
});

test('selectConversation summarizes structured steps plans with empty text and preserves plan notes', () => {
  const d = detail([
    message('u', 'user', 'Track steps'),
    message('p-empty', 'assistant', '', {
      presentation: {
        kind: 'plan',
        steps: [
          { text: 'Inspect timeline', status: 'completed' },
          { text: 'Build dock', status: 'in_progress' },
          { text: 'Verify UI', status: 'pending' },
        ],
      },
    }),
    message('p-note', 'assistant', 'Updated execution checklist', {
      presentation: {
        kind: 'plan',
        steps: [{ text: 'Verify UI', status: 'completed' }],
      },
    }),
    message('p-doc', 'assistant', '## Architecture doc', {
      presentation: { kind: 'plan' },
    }),
  ]);
  const [exchange] = selectConversation(d).exchanges;
  assert.deepEqual(
    exchange.messages.map((m) => ({ id: m.id, kind: m.kind, text: m.text })),
    [
      { id: 'u', kind: 'text', text: 'Track steps' },
      { id: 'p-empty', kind: 'plan', text: '计划（3 步）' },
      { id: 'p-note', kind: 'plan', text: 'Updated execution checklist' },
      { id: 'p-doc', kind: 'plan', text: '## Architecture doc' },
    ],
  );
});

test('notice compact text independently carries the terminal phrase while status stays structured and detail stays out of the summary', () => {
  const quotaDetail = 'API 额度已用尽（rate limit reached），请稍后重试';
  const d = detail([
    message('out-failed', 'system', '本轮执行失败', {
      turnId: 'turn-failed',
      nativeType: 'turn/failed',
      presentation: {
        kind: 'notice',
        title: '本轮执行失败',
        status: 'failed',
        detail: '示例错误：exit code 1',
      },
    }),
    message('out-quota', 'system', '本轮执行失败', {
      turnId: 'turn-quota',
      nativeType: 'turn/failed',
      presentation: {
        kind: 'notice',
        title: '本轮执行失败',
        status: 'failed',
        detail: quotaDetail,
      },
    }),
    message('out-interrupted', 'system', '本轮已中断', {
      turnId: 'turn-interrupted',
      nativeType: 'turn/interrupted',
      presentation: { kind: 'notice', title: '本轮已中断', status: 'interrupted' },
    }),
  ]);
  // The raw message contract keeps the complete state phrase as well.
  assert.equal(d.messages[0].text, '本轮执行失败');
  const rows = selectConversation(d, 10).exchanges.flatMap((e) => e.messages);
  const failed = rows.find((m) => m.id === 'out-failed');
  const quota = rows.find((m) => m.id === 'out-quota');
  const interrupted = rows.find((m) => m.id === 'out-interrupted');
  assert.ok(failed && quota && interrupted);
  assert.equal(failed.text, '本轮执行失败');
  assert.equal(failed.status, 'failed');
  assert.doesNotMatch(failed.text, /示例错误|exit code/);
  assert.equal(quota.text, '本轮执行失败');
  assert.equal(quota.status, 'failed');
  assert.doesNotMatch(quota.text, /额度|rate limit/);
  assert.equal(interrupted.text, '本轮已中断');
  assert.equal(interrupted.status, 'interrupted');
});

test('selectConversation summarizes answered and skipped question cards with full Q&A text', () => {
  const d = detail([
    message('u', 'user', 'Design the icon'),
    message('qa-1', 'tool', 'ask_question', {
      presentation: {
        kind: 'questions',
        status: 'answered',
        items: [
          { question: 'Which style?', answers: ['Minimal Q-style'] },
          { question: 'Which eyes?', answers: ['Try all three'], writeIn: true },
          { question: 'Extra notes?', answers: [], skipped: true },
        ],
      },
    }),
    message('a', 'assistant', 'Got it, moving ahead.', { phase: 'final_answer' }),
  ]);
  const [exchange] = selectConversation(d).exchanges;
  const qa = exchange.messages.find((m) => m.id === 'qa-1');
  assert.ok(qa);
  assert.equal(qa.kind, 'questions');
  assert.equal(
    qa.text,
    'Which style?\n答：Minimal Q-style\n\nWhich eyes?\n答：Try all three（自填）\n\nExtra notes?\n答：已跳过',
  );
});
