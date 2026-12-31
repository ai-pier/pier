import assert from 'node:assert/strict';
import test from 'node:test';
import type { Detail, Message, TurnSummary } from '../packages/core/src/index.ts';
import {
  evaluateUnlinkedSubmission,
  HISTORY_WINDOW_PASSED_MS,
  TEXT_MATCH_AFTER_MS,
} from '../apps/web/src/submission-reconcile.ts';
import {
  captureSubmissionBaseline,
  evaluateTailWindowRollout,
  inspectCommittedTailWindow,
  projectSubmissions,
  releaseSubmissionBaseline,
  type SubmissionInputEntry,
} from '../apps/web/src/submission/index.ts';

const NOW = Date.UTC(2027, 0, 1, 1, 8, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

function makeTailWindowDetail(overrides?: Partial<Detail>): Detail {
  const sessionId = 'agy-app.local.coord-main';
  const turns: TurnSummary[] = [
    {
      id: 'turn-100',
      status: 'completed',
      startedAt: iso(NOW - 18 * MIN),
      completedAt: iso(NOW - 17 * MIN),
    },
    {
      id: 'turn-101',
      status: 'completed',
      startedAt: iso(NOW - 13 * MIN),
      completedAt: iso(NOW - 12 * MIN),
    },
    {
      id: 'turn-102',
      status: 'completed',
      startedAt: iso(NOW - 6 * MIN),
      completedAt: iso(NOW - 5 * MIN),
    },
    {
      id: 'turn-103',
      status: 'running',
      startedAt: iso(NOW - 1 * MIN),
    },
  ];
  const messages: Message[] = [
    {
      id: 'turn-100/u',
      turnId: 'turn-100',
      role: 'user',
      text: '<pier-matter-events>\n[completed] sub-task A finished\n</pier-matter-events>',
      at: iso(NOW - 18 * MIN),
    },
    {
      id: 'turn-100/a',
      turnId: 'turn-100',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Sub-task A collected and verified.',
      at: iso(NOW - 17 * MIN),
    },
    {
      id: 'turn-101/u',
      turnId: 'turn-101',
      role: 'system',
      presentation: { kind: 'notice', title: 'Background task wakeup' },
      text: 'Background task wakeup',
      at: iso(NOW - 13 * MIN),
    },
    {
      id: 'turn-101/a',
      turnId: 'turn-101',
      role: 'assistant',
      phase: 'final_answer',
      text: 'Dispatched next verification step.',
      at: iso(NOW - 12 * MIN),
    },
    {
      id: 'turn-102/u',
      turnId: 'turn-102',
      role: 'user',
      text: '<pier-peer-message replyMode="none">\nChild report\n</pier-peer-message>\n\nVerification green.',
      at: iso(NOW - 6 * MIN),
    },
    {
      id: 'turn-102/a',
      turnId: 'turn-102',
      role: 'assistant',
      phase: 'final_answer',
      text: 'All checks green, continuing.',
      at: iso(NOW - 5 * MIN),
    },
    {
      id: 'turn-103/s',
      turnId: 'turn-103',
      role: 'assistant',
      presentation: { kind: 'tool', name: 'Run check', status: 'running' },
      text: '',
      at: iso(NOW - 30_000),
    },
  ];
  return {
    session: {
      id: sessionId,
      nativeId: 'coord-main',
      agent: 'agy-app',
      title: 'Coordinator Session',
      cwd: '/workspace',
      updatedAt: iso(NOW - 5_000),
      activity: {
        state: 'running',
        since: iso(NOW - 1 * MIN),
        waiting: [{ kind: 'task', count: 2, label: 'Waiting for background tasks' }],
      },
    },
    access: { mode: 'reply' },
    acceptsImages: true,
    steerableTurnId: 'turn-103',
    messages,
    turns,
    history: { before: 'cursor-turn-99' },
    ...overrides,
  };
}

function runProject(
  detail: Detail,
  sends: Map<string, SubmissionInputEntry>,
  options?: {
    baselines?: Map<string, ReturnType<typeof captureSubmissionBaseline>>;
    now?: number;
  },
) {
  const now = options?.now ?? NOW;
  return projectSubmissions({
    sessionId: detail.session.id,
    scopeEpoch: 1,
    detail,
    detailUpdatedAt: now,
    sends,
    localImages: new Map(),
    decodedKeys: new Set(),
    baselines: options?.baselines ?? new Map(),
    monotonicStages: new Map(),
    canCompose: true,
    now,
    resolvePreviewUrl: () => '',
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
}

test('Rolled-out legacy strong-steer drafts settle cleanly on paginated recentTurns tail window even while session is running', () => {
  const detail = makeTailWindowDetail();
  const t2159 = NOW - (3 * HOUR + 9 * MIN);
  const t2223 = NOW - (2 * HOUR + 45 * MIN);

  // Two historical strong-identity steer copies left in localStorage from hours earlier:
  // one with a legacy receiptTurnId from 21:59, one without receiptTurnId from 22:23.
  const reqOldWithTurn = 'req-steer-2159';
  const reqOldNoTurn = 'req-steer-2223';
  const sends = new Map<string, SubmissionInputEntry>([
    [
      reqOldWithTurn,
      {
        outgoing: { requestId: reqOldWithTurn, text: '有进展了吗' },
        status: 'success',
        at: t2159,
        acceptedAt: t2159 + 200,
        clientId: reqOldWithTurn,
        receiptTurnId: 'turn-23926',
        deliveryMode: 'steer',
        stored: true,
        hasLiveMutation: false,
      },
    ],
    [
      reqOldNoTurn,
      {
        outgoing: { requestId: reqOldNoTurn, text: '目前你恢复执行了吗' },
        status: 'success',
        at: t2223,
        acceptedAt: t2223 + 180,
        clientId: reqOldNoTurn,
        deliveryMode: 'steer',
        stored: true,
        hasLiveMutation: false,
      },
    ],
  ]);

  const projected = runProject(detail, sends);
  assert.deepEqual(projected.settledRequestIds, [reqOldWithTurn, reqOldNoTurn]);
  assert.equal(projected.copies.length, 0);
  assert.equal(projected.pending.length, 0);
  assert.equal(projected.unconfirmed.length, 0);

  // Direct evaluateUnlinkedSubmission contract produces the exact same result when hasEarlier=true.
  const direct = evaluateUnlinkedSubmission({
    candidate: {
      requestId: reqOldWithTurn,
      text: '有进展了吗',
      imageCount: 0,
      status: 'success',
      at: t2159,
      acceptedAt: t2159 + 200,
      clientId: reqOldWithTurn,
      receiptTurnId: 'turn-23926',
      deliveryMode: 'steer',
      stored: true,
    },
    messages: detail.messages,
    turns: detail.turns,
    hasEarlier: true,
    sessionUpdatedAt: detail.session.updatedAt,
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    activeTurnIds: new Set(['turn-103']),
    sessionActivityState: 'running',
    authoritativeHistoryUpdatedAt: NOW,
    now: NOW,
  });
  assert.equal(direct.autoSettled, true);
  assert.equal(direct.reason, 'history_window_passed');
  assert.equal(direct.unlinked, false);
});

test('Long-lived open tab with live mutation and rolled-out baseline settles instead of sticking or falsely triggering unconfirmed', () => {
  const tOld = NOW - 2 * HOUR;
  const reqId = 'req-live-tab-rolled';
  const detail = makeTailWindowDetail({
    messages: [
      ...makeTailWindowDetail().messages,
      // Even if a much later tail-window message happens to reuse the same short text,
      // Rule 4b settles the 2h-old rolled-out draft before Rule 5 can mis-correlate it.
      {
        id: 'turn-103/u-later-same-text',
        turnId: 'turn-103',
        role: 'user',
        text: '继续',
        at: iso(NOW - 45_000),
      },
    ],
  });

  const rolledOutBaseline = captureSubmissionBaseline(
    detail.session.id,
    reqId,
    [{ id: 'turn-10/u-ancient', turnId: 'turn-10', role: 'user', text: 'earlier', at: iso(tOld) }],
    tOld,
  );
  try {
    const result = runProject(
      detail,
      new Map([
        [
          reqId,
          {
            outgoing: { requestId: reqId, text: '继续' },
            status: 'success',
            at: tOld,
            acceptedAt: tOld + 100,
            clientId: reqId,
            deliveryMode: 'steer',
            stored: true,
            hasLiveMutation: true,
          },
        ],
      ]),
      { baselines: new Map([[reqId, rolledOutBaseline]]) },
    );
    assert.deepEqual(result.settledRequestIds, [reqId]);
    assert.equal(result.unconfirmed.length, 0);
    assert.equal(result.copies.length, 0);
  } finally {
    releaseSubmissionBaseline(detail.session.id, reqId);
  }

  // Negative contrast: if ANY baseline committed user message is still inside the current window,
  // rollout MUST fail closed even when timestamps are older.
  const reqOverlap = 'req-live-tab-overlap';
  const overlappingBaseline = captureSubmissionBaseline(
    detail.session.id,
    reqOverlap,
    [detail.messages[0]!],
    tOld,
  );
  try {
    const blocked = runProject(
      detail,
      new Map([
        [
          reqOverlap,
          {
            outgoing: { requestId: reqOverlap, text: '未滚出基线的旧插入' },
            status: 'success',
            at: tOld,
            acceptedAt: tOld + 100,
            clientId: reqOverlap,
            receiptTurnId: 'turn-23926',
            deliveryMode: 'steer',
            stored: true,
            hasLiveMutation: true,
          },
        ],
      ]),
      { baselines: new Map([[reqOverlap, overlappingBaseline]]) },
    );
    assert.deepEqual(blocked.settledRequestIds, []);
    assert.equal(blocked.copies.length, 1);
  } finally {
    releaseSubmissionBaseline(detail.session.id, reqOverlap);
  }
});

test('Negative safety guards: fresh/active/in-window/unpaginated/behind-clock/un-timestamped steers are NEVER evicted', () => {
  const baseDetail = makeTailWindowDetail();

  // 1. Fresh steer inside the currently active turn (turn-103 started at NOW - 1m, steer at NOW - 30s)
  const freshActive = runProject(
    baseDetail,
    new Map([
      [
        'req-fresh-active',
        {
          outgoing: { requestId: 'req-fresh-active', text: '正在发送中的新鲜补充' },
          status: 'success',
          at: NOW - 30_000,
          acceptedAt: NOW - 29_500,
          clientId: 'req-fresh-active',
          receiptTurnId: 'turn-103',
          deliveryMode: 'steer',
          stored: true,
          hasLiveMutation: true,
        },
      ],
    ]),
  );
  assert.deepEqual(freshActive.settledRequestIds, []);
  assert.equal(freshActive.pending.length, 1);
  assert.equal(freshActive.pending[0]?.reconcilePhase, 'awaiting-record');

  // 2. Long-running active turn (15m reasoning): even when now - anchorAt >> 120s and hasEarlier=true,
  //    BOTH with receiptTurnId AND without receiptTurnId must remain protected.
  const longTurnStartedAt = NOW - 15 * MIN;
  const longSteerAt = NOW - 10 * MIN;
  const longTurnDetail = makeTailWindowDetail({
    turns: [{ id: 'turn-long', status: 'running', startedAt: iso(longTurnStartedAt) }],
    messages: [
      {
        id: 'turn-long/u',
        turnId: 'turn-long',
        role: 'user',
        text: 'Long analysis prompt',
        at: iso(longTurnStartedAt),
      },
      {
        id: 'turn-long/a',
        turnId: 'turn-long',
        role: 'assistant',
        phase: 'commentary',
        text: 'Still reasoning…',
        at: iso(NOW - 30_000),
      },
    ],
    steerableTurnId: 'turn-long',
    history: { before: 'cursor-prev' },
  });
  for (const receiptTurnId of ['turn-long', undefined] as const) {
    const res = runProject(
      longTurnDetail,
      new Map([
        [
          'req-long-steer',
          {
            outgoing: { requestId: 'req-long-steer', text: '长推理期间插入的引导' },
            status: 'success',
            at: longSteerAt,
            acceptedAt: longSteerAt + 100,
            clientId: 'req-long-steer',
            ...(receiptTurnId ? { receiptTurnId } : {}),
            deliveryMode: 'steer',
            stored: true,
            hasLiveMutation: false,
          },
        ],
      ]),
    );
    assert.deepEqual(
      res.settledRequestIds,
      [],
      `long-running steer (receiptTurnId=${String(receiptTurnId)}) must never be evicted`,
    );
    assert.equal(res.pending.length, 1);
    assert.equal(res.pending[0]?.reconcilePhase, 'needs-review');
  }

  // 3. Genuinely dropped steer whose target turn (turn-101) already ended but is STILL in the tail window
  const droppedInWindow = runProject(
    baseDetail,
    new Map([
      [
        'req-dropped-in-window',
        {
          outgoing: { requestId: 'req-dropped-in-window', text: '本窗口内真实未落盘的插入' },
          status: 'success',
          at: NOW - 12 * MIN - 30_000,
          acceptedAt: NOW - 12 * MIN - 29_000,
          clientId: 'req-dropped-in-window',
          receiptTurnId: 'turn-101',
          deliveryMode: 'steer',
          stored: true,
          hasLiveMutation: false,
        },
      ],
    ]),
  );
  assert.deepEqual(droppedInWindow.settledRequestIds, []);
  assert.equal(droppedInWindow.copies.length, 1);

  // 4. Full unpaginated history (`hasEarlier === false`): even 3h-old strong steer stays recoverable!
  const unpaginatedDetail = makeTailWindowDetail({ history: {} });
  const unpaginatedRes = runProject(
    unpaginatedDetail,
    new Map([
      [
        'req-unpaginated-steer',
        {
          outgoing: { requestId: 'req-unpaginated-steer', text: '全量历史中确实缺失的插入' },
          status: 'success',
          at: NOW - 3 * HOUR,
          acceptedAt: NOW - 3 * HOUR + 100,
          clientId: 'req-unpaginated-steer',
          receiptTurnId: 'turn-old',
          deliveryMode: 'steer',
          stored: true,
          hasLiveMutation: false,
        },
      ],
    ]),
  );
  assert.deepEqual(unpaginatedRes.settledRequestIds, []);
  assert.equal(unpaginatedRes.copies.length, 1);

  // 5. Behind-clock mobile device (phone clock 5 minutes behind server):
  //    A steer sent 150s ago on phone (real server time NOW - 150s) while server tail starts 4m ago
  //    appears > anchorAt + 60s in raw epoch comparison, but clockLeadMs prevents false eviction!
  const serverNow = NOW + 5 * MIN;
  const skewedDetail = makeTailWindowDetail({
    session: {
      ...baseDetail.session,
      updatedAt: iso(serverNow - 2_000),
    },
    turns: [
      {
        id: 'turn-skew-1',
        status: 'completed',
        startedAt: iso(serverNow - 4 * MIN),
        completedAt: iso(serverNow - 3 * MIN),
      },
      {
        id: 'turn-skew-2',
        status: 'running',
        startedAt: iso(serverNow - 1 * MIN),
      },
    ],
    messages: [
      {
        id: 'turn-skew-1/u',
        turnId: 'turn-skew-1',
        role: 'user',
        text: 'Earlier turn before steer',
        at: iso(serverNow - 4 * MIN),
      },
      {
        id: 'turn-skew-1/a',
        turnId: 'turn-skew-1',
        role: 'assistant',
        phase: 'final_answer',
        text: 'Done',
        at: iso(serverNow - 3 * MIN),
      },
    ],
    steerableTurnId: 'turn-skew-2',
    history: { before: 'cursor-skew' },
  });
  const skewedRecent = runProject(
    skewedDetail,
    new Map([
      [
        'req-skew-fresh',
        {
          outgoing: { requestId: 'req-skew-fresh', text: '时钟偏慢设备上的近期插入' },
          status: 'success',
          at: NOW - 150_000,
          acceptedAt: NOW - 150_000,
          clientId: 'req-skew-fresh',
          deliveryMode: 'steer',
          stored: true,
          hasLiveMutation: false,
        },
      ],
    ]),
  );
  assert.deepEqual(
    skewedRecent.settledRequestIds,
    [],
    'Server clock lead must not falsely evict a recent steer on a behind-clock device',
  );

  // Contrast: a 3h-old stale steer on the exact same behind-clock device STILL settles cleanly.
  const skewedStale = runProject(
    skewedDetail,
    new Map([
      [
        'req-skew-stale',
        {
          outgoing: { requestId: 'req-skew-stale', text: '时钟偏慢设备上的3小时前陈旧插入' },
          status: 'success',
          at: NOW - 3 * HOUR,
          acceptedAt: NOW - 3 * HOUR,
          clientId: 'req-skew-stale',
          receiptTurnId: 'turn-ancient',
          deliveryMode: 'steer',
          stored: true,
          hasLiveMutation: false,
        },
      ],
    ]),
  );
  assert.deepEqual(skewedStale.settledRequestIds, ['req-skew-stale']);

  // 6. Fresh-send age guard (< 120s) wakes up deterministically via nextDeadline at anchorAt + 120s
  const sendAt = NOW - 90_000;
  const rapidDetail = makeTailWindowDetail({
    turns: [
      {
        id: 'turn-rapid',
        status: 'completed',
        startedAt: iso(sendAt + HISTORY_WINDOW_PASSED_MS + 5_000),
        completedAt: iso(sendAt + HISTORY_WINDOW_PASSED_MS + 10_000),
      },
    ],
    messages: [
      {
        id: 'turn-rapid/u',
        turnId: 'turn-rapid',
        role: 'user',
        text: 'Rapid follow-up',
        at: iso(sendAt + HISTORY_WINDOW_PASSED_MS + 5_000),
      },
      {
        id: 'turn-rapid/a',
        turnId: 'turn-rapid',
        role: 'assistant',
        phase: 'final_answer',
        text: 'Rapid reply',
        at: iso(sendAt + HISTORY_WINDOW_PASSED_MS + 10_000),
      },
    ],
    steerableTurnId: undefined,
    session: { ...baseDetail.session, activity: { state: 'idle' } },
  });
  const beforeAgeGuard = runProject(
    rapidDetail,
    new Map([
      [
        'req-age-guard',
        {
          outgoing: { requestId: 'req-age-guard', text: '快速多轮前的刚发插入' },
          status: 'success',
          at: sendAt,
          acceptedAt: sendAt,
          clientId: 'req-age-guard',
          receiptTurnId: 'turn-earlier',
          deliveryMode: 'steer',
          stored: true,
          hasLiveMutation: true,
        },
      ],
    ]),
    { now: NOW },
  );
  assert.deepEqual(beforeAgeGuard.settledRequestIds, []);
  assert.equal(beforeAgeGuard.nextDeadline, sendAt + TEXT_MATCH_AFTER_MS);

  const atAgeGuard = runProject(
    rapidDetail,
    new Map([
      [
        'req-age-guard',
        {
          outgoing: { requestId: 'req-age-guard', text: '快速多轮前的刚发插入' },
          status: 'success',
          at: sendAt,
          acceptedAt: sendAt,
          clientId: 'req-age-guard',
          receiptTurnId: 'turn-earlier',
          deliveryMode: 'steer',
          stored: true,
          hasLiveMutation: true,
        },
      ],
    ]),
    { now: sendAt + TEXT_MATCH_AFTER_MS },
  );
  assert.deepEqual(atAgeGuard.settledRequestIds, ['req-age-guard']);

  // 7. Fail-closed degenerate windows: provisional-only, reasoning-only, un-timestamped leading turn,
  //    pending HTTP send, and ghost provisional-only turn in `detail.turns` ignored.
  const reasoningOnlyWindow = inspectCommittedTailWindow({
    hasEarlier: true,
    messages: [
      {
        id: 'm-auto',
        turnId: 't-1',
        role: 'user',
        text: '<pier-matter-events>\n[tick]\n</pier-matter-events>',
        at: iso(NOW - 5 * MIN),
      },
      {
        id: 'm-reason',
        turnId: 't-1',
        role: 'assistant',
        presentation: { kind: 'reasoning' },
        text: 'thinking...',
        at: iso(NOW - 4 * MIN),
      },
    ],
  });
  assert.equal(
    evaluateTailWindowRollout({
      candidate: {
        requestId: 'req-reasoning-only',
        status: 'success',
        at: NOW - 2 * HOUR,
        acceptedAt: NOW - 2 * HOUR,
      },
      tailWindow: reasoningOnlyWindow,
      otherLocalRequestIds: new Set(),
      claimedMessageIds: new Set(),
      now: NOW,
    }).rolledOut,
    false,
    'Reasoning-only + automated-only window must not trigger rollout',
  );

  const untimestampedLeadingTurn = inspectCommittedTailWindow({
    hasEarlier: true,
    turns: [
      { id: 't-no-ts', status: 'completed' },
      { id: 't-later', status: 'completed', startedAt: iso(NOW - 5 * MIN) },
    ],
    messages: [
      { id: 'm-no-ts', turnId: 't-no-ts', role: 'user', text: 'no timestamp' },
      {
        id: 'm-later',
        turnId: 't-later',
        role: 'assistant',
        text: 'later',
        at: iso(NOW - 5 * MIN),
      },
    ],
  });
  assert.equal(untimestampedLeadingTurn.earliestWindowAt, undefined);

  const withGhostProvisionalTurn = inspectCommittedTailWindow({
    hasEarlier: true,
    turns: [
      { id: 'pending-ghost-2223', status: 'running', startedAt: iso(NOW - 3 * HOUR) },
      { id: 'turn-102', status: 'completed', startedAt: iso(NOW - 6 * MIN) },
    ],
    messages: [
      {
        id: 'pending-ghost-2223/u',
        turnId: 'pending-ghost-2223',
        role: 'user',
        text: 'ghost',
        at: iso(NOW - 3 * HOUR),
        provisional: true,
      },
      {
        id: 'turn-102/a',
        turnId: 'turn-102',
        role: 'assistant',
        phase: 'final_answer',
        text: 'Committed reply',
        at: iso(NOW - 5 * MIN),
      },
    ],
  });
  assert.equal(withGhostProvisionalTurn.earliestWindowAt, NOW - 6 * MIN);
  assert.equal(withGhostProvisionalTurn.windowTurnIds.has('pending-ghost-2223'), false);

  assert.equal(
    evaluateTailWindowRollout({
      candidate: {
        requestId: 'req-inflight-pending',
        status: 'pending',
        at: NOW - 2 * HOUR,
      },
      tailWindow: inspectCommittedTailWindow({
        messages: baseDetail.messages,
        turns: baseDetail.turns,
        hasEarlier: true,
        sessionUpdatedAt: baseDetail.session.updatedAt,
      }),
      otherLocalRequestIds: new Set(),
      claimedMessageIds: new Set(),
      now: NOW,
    }).rolledOut,
    false,
    'In-flight pending request must never be auto-settled',
  );
});
