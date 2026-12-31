import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deduplicateProjectedUserInputs,
  reconcileProjectedDetailMetadata,
  reconcileStaleProvisionalUserMessages,
  type Adapter,
  type Detail,
  type Message,
  type TurnSummary,
} from '../src/index.ts';
import { PierService } from '../src/service.ts';
import { selectConversation } from '../src/agent-view.ts';
import { applyLiveConversation } from '../src/live.ts';
import { advanceTranscript } from '../src/timeline.ts';

const T0 = Date.UTC(2026, 11, 31, 14, 19, 21, 0); // 22:19:21+08:00
const iso = (ms: number) => new Date(ms).toISOString();

function makeDetail(
  messages: Message[],
  turns: TurnSummary[],
  steerableTurnId = 'pending-74bef5f6',
): Detail {
  return {
    session: {
      id: 'agy-app.test.session-1',
      nativeId: 'session-1',
      agent: 'agy-app',
      title: 'Mobile PWA Visibility Check',
      cwd: '/tmp/workspace',
      updatedAt: iso(T0 + 7 * 60_000),
      activity: {
        state: 'running',
        since: iso(T0 + 210),
        waiting: [
          {
            kind: 'task',
            count: 1,
            label: 'Watchdog tick: monitor background shards',
            since: iso(T0 + 135_000),
            id: 'session-1/task-23957',
          },
        ],
      },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages,
    turns,
    steerableTurnId,
  };
}

test('retires ghost trailing provisional user turns whose committed turns already replied and restores idle+waiting activity', () => {
  const peerAt = T0; // 14:19:21.000Z
  const peerPendingAt = T0 + 210; // 14:19:21.210Z
  const askAt = T0 + 226_000; // 14:23:07.000Z
  const askPendingAt = askAt + 1_008; // 14:23:08.008Z (whole-second JSONL truncation + RPC RTT)
  const askReplyAt = askAt + 14_000; // 14:23:21.000Z
  const wakeAt = askAt + 159_000; // 14:25:46.000Z
  const wakeReplyAt = wakeAt + 26_000; // 14:26:12.000Z

  const rawMessages: Message[] = [
    {
      id: 'turn-23949/step-23949',
      turnId: 'turn-23949',
      role: 'user',
      text: '<pier-peer-message replyMode="none">\n跨会话通知\n</pier-peer-message>\n\n补充已定位的直接原因，请并入故障记录。',
      at: iso(peerAt),
    },
    {
      id: 'turn-23949/step-23952',
      turnId: 'turn-23949',
      role: 'assistant',
      phase: 'final_answer',
      text: '已并入故障台账。',
      at: iso(peerAt + 19_000),
    },
    {
      id: 'turn-23959/step-23959',
      turnId: 'turn-23959',
      role: 'user',
      text: '目前你恢复执行了吗',
      at: iso(askAt),
    },
    {
      id: 'turn-23959/step-23962',
      turnId: 'turn-23959',
      role: 'assistant',
      phase: 'final_answer',
      text: '已经完全恢复正常执行了！当前任务均正常推进中。',
      at: iso(askReplyAt),
    },
    {
      id: 'turn-23963/step-23963',
      turnId: 'turn-23963',
      role: 'system',
      text: '后台任务唤醒',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
      at: iso(wakeAt),
    },
    {
      id: 'turn-23963/step-23969',
      turnId: 'turn-23963',
      role: 'assistant',
      phase: 'final_answer',
      text: '后台回归任务持续推进中，等待收口。',
      at: iso(wakeReplyAt),
    },
    // Ghost provisional duplicates appended at the tail (exact :4477 v0.16.53 + agy-app@0.3.25 shape)
    {
      id: 'pending-1788b66f/user',
      turnId: 'pending-1788b66f',
      sourceMessageId: '7c742fa9-1c51-583c-a1fa-f127232073e6',
      role: 'user',
      text: '<pier-peer-message replyMode="none">\n跨会话通知\n</pier-peer-message>\n\n补充已定位的直接原因，请并入故障记录。',
      at: iso(peerPendingAt),
      provisional: true,
    },
    {
      id: 'pending-74bef5f6/user',
      turnId: 'pending-74bef5f6',
      sourceMessageId: 'ace331ec-d49a-49a7-bc60-e7531cdf3a13',
      role: 'user',
      text: '目前你恢复执行了吗',
      at: iso(askPendingAt),
      provisional: true,
    },
  ];

  const rawTurns: TurnSummary[] = [
    {
      id: 'turn-23949',
      status: 'completed',
      startedAt: iso(peerAt),
      completedAt: iso(peerAt + 19_000),
    },
    { id: 'turn-23959', status: 'completed', startedAt: iso(askAt), completedAt: iso(askReplyAt) },
    {
      id: 'turn-23963',
      status: 'completed',
      startedAt: iso(wakeAt),
      completedAt: iso(wakeReplyAt),
    },
    { id: 'pending-1788b66f', status: 'running', startedAt: iso(peerPendingAt) },
    { id: 'pending-74bef5f6', status: 'running', startedAt: iso(askPendingAt) },
  ];

  const detail = makeDetail(rawMessages, rawTurns);
  const projectedMessages = deduplicateProjectedUserInputs(rawMessages);
  const reconciled = reconcileProjectedDetailMetadata(detail, rawMessages, projectedMessages);

  assert.deepEqual(
    reconciled.messages.map((m) => m.id),
    [
      'turn-23949/step-23949',
      'turn-23949/step-23952',
      'turn-23959/step-23959',
      'turn-23959/step-23962',
      'turn-23963/step-23963',
      'turn-23963/step-23969',
    ],
  );
  assert.deepEqual(
    reconciled.turns?.map((t) => t.id),
    ['turn-23949', 'turn-23959', 'turn-23963'],
  );
  assert.equal(reconciled.steerableTurnId, undefined);
  assert.equal(reconciled.session.activity.state, 'idle');
  assert.equal(reconciled.session.activity.waiting?.length, 1);

  // applyLiveConversation produces the exact same clean metadata and conversation tail.
  const viaLive = applyLiveConversation(detail, undefined);
  assert.equal(viaLive.messages.length, 6);
  assert.equal(viaLive.turns?.length, 3);
  assert.equal(viaLive.session.activity.state, 'idle');

  const conv = selectConversation(reconciled, 10);
  assert.equal(conv.exchanges.at(-1)?.turnId, 'turn-23963');
  assert.equal(
    conv.exchanges.some((ex) => ex.turnId?.startsWith('pending-')),
    false,
  );
});

test('chronologically repositions an unreconciled older provisional turn ahead of strictly newer committed replies while keeping fresh tail pending at the bottom', () => {
  const olderPendingAt = T0 + 10_000;
  const newerWakeAt = T0 + 180_000;
  const newerWakeReplyAt = T0 + 195_000;
  const newestPendingAt = T0 + 210_000;

  const rawMessages: Message[] = [
    {
      id: 'turn-10/u1',
      turnId: 'turn-10',
      role: 'user',
      text: '最早一轮',
      at: iso(T0),
    },
    {
      id: 'turn-10/a1',
      turnId: 'turn-10',
      role: 'assistant',
      phase: 'final_answer',
      text: '最早回复',
      at: iso(T0 + 5_000),
    },
    {
      id: 'turn-11/wake',
      turnId: 'turn-11',
      role: 'system',
      text: '后台任务唤醒',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
      at: iso(newerWakeAt),
    },
    {
      id: 'turn-11/a2',
      turnId: 'turn-11',
      role: 'assistant',
      phase: 'final_answer',
      text: '最新后台任务完整回复',
      at: iso(newerWakeReplyAt),
    },
    {
      id: 'pending-older/user',
      turnId: 'pending-older',
      sourceMessageId: '11111111-1111-4111-8111-111111111111',
      role: 'user',
      text: '尚未落盘的早先消息',
      at: iso(olderPendingAt),
      provisional: true,
    },
    {
      id: 'pending-newest/user',
      turnId: 'pending-newest',
      sourceMessageId: '22222222-2222-4222-8222-222222222222',
      role: 'user',
      text: '刚刚新发的追问',
      at: iso(newestPendingAt),
      provisional: true,
    },
  ];
  const rawTurns: TurnSummary[] = [
    { id: 'turn-10', status: 'completed', startedAt: iso(T0), completedAt: iso(T0 + 5_000) },
    {
      id: 'turn-11',
      status: 'completed',
      startedAt: iso(newerWakeAt),
      completedAt: iso(newerWakeReplyAt),
    },
    { id: 'pending-older', status: 'running', startedAt: iso(olderPendingAt) },
    { id: 'pending-newest', status: 'running', startedAt: iso(newestPendingAt) },
  ];

  const projected = reconcileStaleProvisionalUserMessages(rawMessages);
  assert.deepEqual(
    projected.map((m) => m.id),
    [
      'turn-10/u1',
      'turn-10/a1',
      'pending-older/user',
      'turn-11/wake',
      'turn-11/a2',
      'pending-newest/user',
    ],
  );

  const reconciled = reconcileProjectedDetailMetadata(
    makeDetail(rawMessages, rawTurns, 'pending-newest'),
    rawMessages,
    projected,
  );
  assert.deepEqual(
    reconciled.turns?.map((t) => t.id),
    ['turn-10', 'pending-older', 'turn-11', 'pending-newest'],
  );
  // Surviving provisional keeps active running state intact.
  assert.equal(reconciled.session.activity.state, 'running');
});

test('consecutive identical prompts: never drops a second same-text provisional send using the first turn reply', () => {
  const firstAt = T0;
  const firstReplyAt = T0 + 3_000;
  const secondAt = T0 + 4_500;

  // Case A: only turn-1 committed + replied, then user sends identical text again at T0 + 4.5s.
  const caseA: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '继续推进', at: iso(firstAt) },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '第一轮已完成',
      at: iso(firstReplyAt),
    },
    {
      id: 'pending-second/user',
      turnId: 'pending-second',
      sourceMessageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      role: 'user',
      text: '继续推进',
      at: iso(secondAt),
      provisional: true,
    },
  ];
  const outA = deduplicateProjectedUserInputs(caseA);
  assert.deepEqual(
    outA.map((m) => m.id),
    ['turn-1/u', 'turn-1/a', 'pending-second/user'],
  );

  // Case B: both pending-first and pending-second present while only turn-1 landed -> retires only pending-first!
  const caseB: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '继续推进', at: iso(firstAt) },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '第一轮已完成',
      at: iso(firstReplyAt),
    },
    {
      id: 'pending-first/user',
      turnId: 'pending-first',
      sourceMessageId: '11111111-1111-4111-8111-111111111111',
      role: 'user',
      text: '继续推进',
      at: iso(firstAt + 400),
      provisional: true,
    },
    {
      id: 'pending-second/user',
      turnId: 'pending-second',
      sourceMessageId: '22222222-2222-4222-8222-222222222222',
      role: 'user',
      text: '继续推进',
      at: iso(secondAt),
      provisional: true,
    },
  ];
  const outB = deduplicateProjectedUserInputs(caseB);
  assert.deepEqual(
    outB.map((m) => m.id),
    ['turn-1/u', 'turn-1/a', 'pending-second/user'],
  );

  // Case C: committed turn carries UUID sourceMessageId belonging to send #1 -> send #2 even within 200ms is NEVER dropped.
  const caseC: Message[] = [
    {
      id: 'turn-1/u',
      turnId: 'turn-1',
      sourceMessageId: '11111111-1111-4111-8111-111111111111',
      role: 'user',
      text: '继续推进',
      at: iso(firstAt),
    },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '极速回复',
      at: iso(firstAt + 100),
    },
    {
      id: 'pending-second/user',
      turnId: 'pending-second',
      sourceMessageId: '22222222-2222-4222-8222-222222222222',
      role: 'user',
      text: '继续推进',
      at: iso(firstAt + 200),
      provisional: true,
    },
  ];
  const outC = deduplicateProjectedUserInputs(caseC);
  assert.deepEqual(
    outC.map((m) => m.id),
    ['turn-1/u', 'turn-1/a', 'pending-second/user'],
  );
});

test('image-bearing provisional turn never retires against a text-only committed turn, and real running turn preserves running activity', () => {
  const withImage: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '看下这张图', at: iso(T0) },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '收到',
      at: iso(T0 + 2_000),
    },
    {
      id: 'pending-img/user',
      turnId: 'pending-img',
      sourceMessageId: '33333333-3333-4333-8333-333333333333',
      role: 'user',
      text: '看下这张图',
      at: iso(T0 + 200),
      provisional: true,
    },
    {
      id: 'pending-img/image-0',
      turnId: 'pending-img',
      sourceMessageId: '33333333-3333-4333-8333-333333333333',
      role: 'user',
      text: 'shot.webp',
      at: iso(T0 + 200),
      provisional: true,
      presentation: { kind: 'attachment', name: 'shot.webp', mediaType: 'image/webp' },
    },
  ];
  assert.equal(deduplicateProjectedUserInputs(withImage).length, 4);

  // Real active turn running alongside an older ghost provisional -> ghost retires, real running turn stays active.
  const activeRealMessages: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '第一问', at: iso(T0) },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '第一答',
      at: iso(T0 + 3_000),
    },
    { id: 'turn-2/u', turnId: 'turn-2', role: 'user', text: '第二问正在跑', at: iso(T0 + 10_000) },
    {
      id: 'pending-ghost/user',
      turnId: 'pending-ghost',
      role: 'user',
      text: '第一问',
      at: iso(T0 + 200),
      provisional: true,
    },
  ];
  const activeRealTurns: TurnSummary[] = [
    { id: 'turn-1', status: 'completed', startedAt: iso(T0), completedAt: iso(T0 + 3_000) },
    { id: 'turn-2', status: 'running', startedAt: iso(T0 + 10_000) },
    { id: 'pending-ghost', status: 'running', startedAt: iso(T0 + 200) },
  ];
  const activeDetail = makeDetail(activeRealMessages, activeRealTurns, 'pending-ghost');
  const projected = deduplicateProjectedUserInputs(activeRealMessages);
  const reconciled = reconcileProjectedDetailMetadata(activeDetail, activeRealMessages, projected);
  assert.equal(reconciled.session.activity.state, 'running');
  assert.equal(reconciled.steerableTurnId, 'turn-2');
  assert.deepEqual(
    reconciled.turns?.map((t) => t.id),
    ['turn-1', 'turn-2'],
  );
});

test('drained multi-user batch sharing a trailing turn reply retires stale provisional turns and fails closed on non-user boundaries or unreplied batches', () => {
  const t27 = T0 - 20 * 60_000; // 21:59:33
  const t28 = T0 - 10 * 60_000; // 22:09:15
  const t29 = t28 + 13_000; // 22:09:28
  const t30 = T0 - 3 * 60_000; // 22:15:55
  const replyAt = T0 - 47_000; // 22:18:34

  // Positive: turn-23927/28/29 pure user inputs drained together into turn-23930's shared reply.
  const drainedBatch: Message[] = [
    {
      id: 'turn-23927/step-23927',
      turnId: 'turn-23927',
      sourceMessageId: 'step-23927',
      role: 'user',
      text: '有进展了吗',
      at: iso(t27),
    },
    {
      id: 'turn-23928/step-23928',
      turnId: 'turn-23928',
      sourceMessageId: 'step-23928',
      role: 'user',
      text: '<pier-peer-message replyMode="none">\n跨会话通知\n</pier-peer-message>\n\n分片 1 已回报。',
      at: iso(t28),
    },
    {
      id: 'turn-23929/step-23929',
      turnId: 'turn-23929',
      sourceMessageId: 'step-23929',
      role: 'user',
      text: '顺便看下日志',
      at: iso(t29),
    },
    {
      id: 'turn-23930/step-23930',
      turnId: 'turn-23930',
      sourceMessageId: 'step-23930',
      role: 'user',
      text: '最后汇总一下',
      at: iso(t30),
    },
    {
      id: 'turn-23930/step-23931',
      turnId: 'turn-23930',
      role: 'assistant',
      presentation: { kind: 'reasoning' },
      text: '检查四条排队输入',
      at: iso(replyAt - 10_000),
    },
    {
      id: 'turn-23930/step-23948',
      turnId: 'turn-23930',
      role: 'assistant',
      phase: 'final_answer',
      text: '已汇总回复前面全部四条输入。',
      at: iso(replyAt),
    },
    {
      id: 'pending-23927/user',
      turnId: 'pending-23927',
      sourceMessageId: 'efcaa010-1111-4111-8111-111111111111',
      role: 'user',
      text: '有进展了吗',
      at: iso(t27 + 400),
      provisional: true,
    },
    {
      id: 'pending-23929/user',
      turnId: 'pending-23929',
      sourceMessageId: 'efcaa010-2222-4222-8222-222222222222',
      role: 'user',
      text: '顺便看下日志',
      at: iso(t29 + 300),
      provisional: true,
    },
  ];
  const projectedBatch = deduplicateProjectedUserInputs(drainedBatch);
  assert.deepEqual(
    projectedBatch.map((m) => m.id),
    [
      'turn-23927/step-23927',
      'turn-23928/step-23928',
      'turn-23929/step-23929',
      'turn-23930/step-23930',
      'turn-23930/step-23931',
      'turn-23930/step-23948',
    ],
  );

  // Negative 1: unreplied consecutive user turns -> neither provisional retires.
  const unrepliedBatch: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '排队一', at: iso(T0) },
    { id: 'turn-2/u', turnId: 'turn-2', role: 'user', text: '排队二', at: iso(T0 + 2_000) },
    {
      id: 'pending-1/user',
      turnId: 'pending-1',
      sourceMessageId: 'aaaaaaaa-1111-4111-8111-111111111111',
      role: 'user',
      text: '排队一',
      at: iso(T0 + 200),
      provisional: true,
    },
    {
      id: 'pending-2/user',
      turnId: 'pending-2',
      sourceMessageId: 'aaaaaaaa-2222-4222-8222-222222222222',
      role: 'user',
      text: '排队二',
      at: iso(T0 + 2_200),
      provisional: true,
    },
  ];
  assert.equal(deduplicateProjectedUserInputs(unrepliedBatch).length, 4);

  // Negative 2: system wakeup intervening between user-only turn and later assistant reply -> fail-closed.
  const systemIntervened: Message[] = [
    { id: 'turn-10/u', turnId: 'turn-10', role: 'user', text: '先记一下', at: iso(T0) },
    {
      id: 'turn-11/wake',
      turnId: 'turn-11',
      role: 'system',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
      text: '后台任务唤醒',
      at: iso(T0 + 3_000),
    },
    {
      id: 'turn-11/a',
      turnId: 'turn-11',
      role: 'assistant',
      phase: 'final_answer',
      text: '后台任务回报',
      at: iso(T0 + 5_000),
    },
    {
      id: 'pending-10/user',
      turnId: 'pending-10',
      sourceMessageId: 'bbbbbbbb-1111-4111-8111-111111111111',
      role: 'user',
      text: '先记一下',
      at: iso(T0 + 200),
      provisional: true,
    },
  ];
  const projectedIntervened = deduplicateProjectedUserInputs(systemIntervened);
  assert.ok(
    projectedIntervened.some((m) => m.id === 'pending-10/user'),
    'Must not cross a system wakeup notice to retire an earlier user-only turn',
  );

  // Negative 3: new identical prompt sent AFTER a drained batch's shared reply must NEVER be retired.
  const postBatchSameText: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '继续', at: iso(T0) },
    { id: 'turn-2/u', turnId: 'turn-2', role: 'user', text: '附带检查', at: iso(T0 + 1_000) },
    {
      id: 'turn-2/a',
      turnId: 'turn-2',
      role: 'assistant',
      phase: 'final_answer',
      text: '已合并处理',
      at: iso(T0 + 3_000),
    },
    {
      id: 'pending-new/user',
      turnId: 'pending-new',
      sourceMessageId: 'cccccccc-1111-4111-8111-111111111111',
      role: 'user',
      text: '继续',
      at: iso(T0 + 4_500),
      provisional: true,
    },
  ];
  assert.deepEqual(
    deduplicateProjectedUserInputs(postBatchSameText).map((m) => m.id),
    ['turn-1/u', 'turn-2/u', 'turn-2/a', 'pending-new/user'],
  );
});

test('windowed recentTurns=4 expands past trailing provisional turns (including text+image with generated native filename) and stays stable after TTL removal', async () => {
  const t49 = T0; // 22:19:21
  const t59 = T0 + 226_000; // 22:23:07
  const t63 = t59 + 159_000; // 22:25:46
  const t70 = t59 + 356_000; // 22:29:03 (image prompt)
  const t89 = t70 + 240_000; // 22:33:03

  const realTurns: TurnSummary[] = [
    {
      id: 'turn-23949',
      status: 'completed',
      startedAt: iso(t49),
      completedAt: iso(t49 + 19_000),
      previousRevision: 'rev-0',
    },
    {
      id: 'turn-23959',
      status: 'completed',
      startedAt: iso(t59),
      completedAt: iso(t59 + 14_000),
      previousRevision: 'rev-1',
    },
    {
      id: 'turn-23963',
      status: 'completed',
      startedAt: iso(t63),
      completedAt: iso(t63 + 26_000),
      previousRevision: 'rev-2',
    },
    {
      id: 'turn-23970',
      status: 'completed',
      startedAt: iso(t70),
      completedAt: iso(t70 + 120_000),
      previousRevision: 'rev-3',
    },
    {
      id: 'turn-23989',
      status: 'completed',
      startedAt: iso(t89),
      completedAt: iso(t89 + 27_000),
      previousRevision: 'rev-4',
    },
  ];
  const realMessages: Message[] = [
    {
      id: 'turn-23949/u',
      turnId: 'turn-23949',
      role: 'user',
      text: '22:19 同步消息',
      at: iso(t49),
    },
    {
      id: 'turn-23949/a',
      turnId: 'turn-23949',
      role: 'assistant',
      phase: 'final_answer',
      text: '22:19 已收到。',
      at: iso(t49 + 19_000),
    },
    {
      id: 'turn-23959/step-23959',
      turnId: 'turn-23959',
      role: 'user',
      text: '目前你恢复执行了吗',
      at: iso(t59),
    },
    {
      id: 'turn-23959/step-23962',
      turnId: 'turn-23959',
      role: 'assistant',
      phase: 'final_answer',
      text: '已经恢复正常执行。',
      at: iso(t59 + 14_000),
    },
    {
      id: 'turn-23963/step-23963',
      turnId: 'turn-23963',
      role: 'system',
      text: '后台任务唤醒',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
      at: iso(t63),
    },
    {
      id: 'turn-23963/step-23969',
      turnId: 'turn-23963',
      role: 'assistant',
      phase: 'final_answer',
      text: '22:26:12 巡检汇报。',
      at: iso(t63 + 26_000),
    },
    {
      id: 'turn-23970/step-23970',
      turnId: 'turn-23970',
      role: 'user',
      text: '帮我看看这张手机截图',
      at: iso(t70),
    },
    {
      id: 'turn-23970/step-23970/image-0',
      turnId: 'turn-23970',
      role: 'user',
      nativeType: 'userImage',
      text: 'pier-1798727343489-0-c36b90c2.webp',
      at: iso(t70),
      presentation: {
        kind: 'attachment',
        name: 'pier-1798727343489-0-c36b90c2.webp',
        mediaType: 'image/webp',
        imageKey: 'native-path-hash-webp-0',
        imageSource: 'input',
      },
    },
    {
      id: 'turn-23970/step-23988',
      turnId: 'turn-23970',
      role: 'assistant',
      phase: 'final_answer',
      text: '已看到截图并定位原因。',
      at: iso(t70 + 120_000),
    },
    {
      id: 'turn-23989/step-23989',
      turnId: 'turn-23989',
      role: 'system',
      text: '后台任务唤醒',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
      at: iso(t89),
    },
    {
      id: 'turn-23989/step-23995',
      turnId: 'turn-23989',
      role: 'assistant',
      phase: 'final_answer',
      text: '22:33:30 全部正常推进。',
      at: iso(t89 + 27_000),
    },
  ];

  // Three ghost runtime pending turns appended at the tail (mirroring 22:29..22:39 before 10m TTL expiry).
  let pendingTurns: TurnSummary[] = [
    { id: 'pending-1788b66f', status: 'running', startedAt: iso(t49 + 300) },
    { id: 'pending-74bef5f6', status: 'running', startedAt: iso(t59 + 800) },
    { id: 'pending-64575abe', status: 'running', startedAt: iso(t70 + 600) },
  ];
  let pendingMessages: Message[] = [
    {
      id: 'pending-1788b66f/user',
      turnId: 'pending-1788b66f',
      sourceMessageId: '11111111-1111-4111-8111-111111111111',
      role: 'user',
      text: '22:19 同步消息',
      at: iso(t49 + 300),
      provisional: true,
    },
    {
      id: 'pending-74bef5f6/user',
      turnId: 'pending-74bef5f6',
      sourceMessageId: '22222222-2222-4222-8222-222222222222',
      role: 'user',
      text: '目前你恢复执行了吗',
      at: iso(t59 + 800),
      provisional: true,
    },
    {
      id: 'pending-64575abe/user',
      turnId: 'pending-64575abe',
      sourceMessageId: '33333333-3333-4333-8333-333333333333',
      role: 'user',
      text: '帮我看看这张手机截图',
      at: iso(t70 + 600),
      provisional: true,
    },
    {
      id: 'pending-64575abe/image-0',
      turnId: 'pending-64575abe',
      sourceMessageId: '33333333-3333-4333-8333-333333333333',
      role: 'user',
      nativeType: 'userImage',
      text: 'shot.webp',
      at: iso(t70 + 600),
      provisional: true,
      presentation: {
        kind: 'attachment',
        name: 'shot.webp',
        mediaType: 'image/webp',
        imageKey: 'upload-sha256-different-key',
        imageSource: 'input',
      },
    },
  ];

  const requestedTurnCounts: number[] = [];
  const nativeId = 'windowed-session-1';
  const adapter: Adapter = {
    agent: 'agy-app',
    async list() {
      return [
        {
          nativeId,
          title: 'Windowed Test',
          cwd: '/tmp/workspace',
          updatedAt: iso(t89 + 27_000),
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup(id) {
      if (id !== nativeId) throw new Error('not_found');
      return {
        nativeId,
        title: 'Windowed Test',
        cwd: '/tmp/workspace',
        updatedAt: iso(t89 + 27_000),
        activity: { state: 'idle' },
      };
    },
    async read(id, options) {
      if (id !== nativeId) throw new Error('not_found');
      const allTurns = [...realTurns, ...pendingTurns];
      const allMessages = [...realMessages, ...pendingMessages];
      const limit = options?.recentTurns;
      if (limit !== undefined) requestedTurnCounts.push(limit);
      const startIdx = limit !== undefined ? Math.max(0, allTurns.length - limit) : 0;
      const selectedTurns = allTurns.slice(startIdx);
      const selectedIds = new Set(selectedTurns.map((t) => t.id));
      return {
        session: {
          nativeId,
          title: 'Windowed Test',
          cwd: '/tmp/workspace',
          updatedAt: iso(t89 + 27_000),
          activity: {
            state: pendingTurns.length ? 'running' : 'idle',
            ...(pendingTurns.length ? { since: pendingTurns[0]!.startedAt } : {}),
            waiting: [{ kind: 'task', count: 1, label: 'Watchdog tick', since: iso(t59) }],
          },
        },
        access: { mode: 'reply' },
        messages: allMessages.filter((m) => m.turnId && selectedIds.has(m.turnId)),
        turns: selectedTurns,
        history: startIdx > 0 ? { before: `${nativeId}.${selectedTurns[0]!.id}` } : {},
      };
    },
    async send(id) {
      return { nativeId: id };
    },
  };

  const service = new PierService([{ adapter, source: 'test' }], () => true);
  const sid = (await service.list()).sessions[0]!.id;

  // Before 10m TTL expiry: client asks for recentTurns=4. Without expansion, 3 ghost pending turns
  // would evict turn-23959/23963/23970. Core expands once, retires all 3 ghosts (including image
  // turn with generated pier-*.webp filename!), and returns all real replies immediately!
  const beforeTtl = await service.read(sid, { recentTurns: 4 });
  assert.deepEqual(requestedTurnCounts, [4, 13]);
  assert.equal(
    beforeTtl.messages.some((m) => m.provisional),
    false,
    'All 3 ghost provisional turns (including image turn) must retire before TTL expiry',
  );
  assert.deepEqual(
    beforeTtl.turns?.map((t) => t.id),
    ['turn-23949', 'turn-23959', 'turn-23963', 'turn-23970', 'turn-23989'],
  );
  assert.equal(beforeTtl.session.activity.state, 'idle');
  assert.equal(beforeTtl.session.activity.waiting?.length, 1);

  // Now simulate 22:33 & 22:39 TTL expiration removing all pending-* turns from adapter.
  pendingTurns = [];
  pendingMessages = [];
  const afterTtl = await service.read(sid, { recentTurns: 4 });
  // Zero extra reads when no provisional turns remain!
  assert.deepEqual(requestedTurnCounts, [4, 13, 4]);
  assert.deepEqual(
    afterTtl.turns?.map((t) => t.id),
    ['turn-23959', 'turn-23963', 'turn-23970', 'turn-23989'],
  );

  // advanceTranscript merges smoothly with zero duplicates or reordering!
  const merged = advanceTranscript(beforeTtl, afterTtl);
  assert.deepEqual(
    merged.turns?.map((t) => t.id),
    ['turn-23949', 'turn-23959', 'turn-23963', 'turn-23970', 'turn-23989'],
  );
  assert.deepEqual(
    merged.messages.map((m) => m.id),
    beforeTtl.messages.map((m) => m.id),
  );

  // advanceTranscript also preserves earlier history when an unreconciled old provisional sits at turns[0]
  // and cleanly drops it from prefix turns once the provisional expires.
  const leadingProvisionalLatest = {
    history: { before: 'before-23959' },
    turns: [
      { id: 'pending-old', status: 'running' as const, startedAt: iso(t49 + 500) },
      realTurns[1]!,
      realTurns[2]!,
    ],
    messages: [
      {
        id: 'pending-old/user',
        turnId: 'pending-old',
        role: 'user' as const,
        text: '旧未落盘消息',
        at: iso(t49 + 500),
        provisional: true,
      },
      ...realMessages.filter((m) => m.turnId === 'turn-23959' || m.turnId === 'turn-23963'),
    ],
  };
  const withLeadingPending = advanceTranscript(beforeTtl, leadingProvisionalLatest);
  assert.deepEqual(
    withLeadingPending.turns?.map((t) => t.id),
    ['turn-23949', 'pending-old', 'turn-23959', 'turn-23963'],
  );
  const afterPendingCleared = advanceTranscript(withLeadingPending, afterTtl);
  assert.deepEqual(
    afterPendingCleared.turns?.map((t) => t.id),
    ['turn-23949', 'turn-23959', 'turn-23963', 'turn-23970', 'turn-23989'],
  );

  // Guard: pure-image provisional (no text) with mismatched key & filename still stays fail-closed,
  // and text+image provisional with mismatched mediaType stays fail-closed.
  const pureImageMismatch: Message[] = [
    {
      id: 'turn-img/image-0',
      turnId: 'turn-img',
      role: 'user',
      nativeType: 'userImage',
      text: 'pier-123.webp',
      at: iso(t70),
      presentation: {
        kind: 'attachment',
        name: 'pier-123.webp',
        mediaType: 'image/webp',
        imageKey: 'native-key-a',
        imageSource: 'input',
      },
    },
    {
      id: 'turn-img/a',
      turnId: 'turn-img',
      role: 'assistant',
      phase: 'final_answer',
      text: '收到图片',
      at: iso(t70 + 5_000),
    },
    {
      id: 'pending-pure/image-0',
      turnId: 'pending-pure',
      sourceMessageId: '44444444-4444-4444-8444-444444444444',
      role: 'user',
      nativeType: 'userImage',
      text: 'other.webp',
      at: iso(t70 + 200),
      provisional: true,
      presentation: {
        kind: 'attachment',
        name: 'other.webp',
        mediaType: 'image/webp',
        imageKey: 'different-key-b',
        imageSource: 'input',
      },
    },
  ];
  assert.equal(deduplicateProjectedUserInputs(pureImageMismatch).length, 3);

  const mediaTypeMismatch: Message[] = [
    { id: 'turn-m/u', turnId: 'turn-m', role: 'user', text: '看图', at: iso(t70) },
    {
      id: 'turn-m/image-0',
      turnId: 'turn-m',
      role: 'user',
      nativeType: 'userImage',
      text: 'pier-1.png',
      at: iso(t70),
      presentation: {
        kind: 'attachment',
        name: 'pier-1.png',
        mediaType: 'image/png',
        imageKey: 'native-png',
        imageSource: 'input',
      },
    },
    {
      id: 'turn-m/a',
      turnId: 'turn-m',
      role: 'assistant',
      phase: 'final_answer',
      text: '看完了',
      at: iso(t70 + 4_000),
    },
    {
      id: 'pending-m/user',
      turnId: 'pending-m',
      sourceMessageId: '55555555-5555-4555-8555-555555555555',
      role: 'user',
      text: '看图',
      at: iso(t70 + 200),
      provisional: true,
    },
    {
      id: 'pending-m/image-0',
      turnId: 'pending-m',
      sourceMessageId: '55555555-5555-4555-8555-555555555555',
      role: 'user',
      nativeType: 'userImage',
      text: 'shot.webp',
      at: iso(t70 + 200),
      provisional: true,
      presentation: {
        kind: 'attachment',
        name: 'shot.webp',
        mediaType: 'image/webp',
        imageKey: 'upload-webp',
        imageSource: 'input',
      },
    },
  ];
  assert.equal(deduplicateProjectedUserInputs(mediaTypeMismatch).length, 5);
});
