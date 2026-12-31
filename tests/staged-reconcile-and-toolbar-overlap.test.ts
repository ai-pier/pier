import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import {
  collectObservedNativeBindings,
  projectInputBindingsOntoMessages,
  type Adapter,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService, runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { settleDraft } from '../apps/web/src/draft-settlement.ts';
import { writeComposerDraft } from '../apps/web/src/composer-draft.ts';
import { loadDraft, sentDraftId } from '../apps/web/src/environment.ts';
import {
  evaluateUnlinkedSubmission,
  isAutomatedOrForwardedUserMessage,
  stripStructuredPromptEnvelopes,
  TEXT_MATCH_AFTER_MS,
} from '../apps/web/src/submission-reconcile.ts';
import {
  captureSubmissionBaseline,
  projectSubmissions,
  releaseSubmissionBaseline,
  submissionScopeKey,
  type SubmissionInputEntry,
  type SubmissionLifecycleStage,
} from '../apps/web/src/submission/index.ts';

const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));
const T = Date.UTC(2026, 11, 31, 3, 32, 54, 250);
const iso = (ms: number) => new Date(ms).toISOString();

test('Core InputBinding: persists observed native-echo sourceMessageId and restores linkage across cold daemon restart without list()', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-observed-bind-'));
  const workDir = join(stateDir, 'work');
  await mkdir(workDir, { recursive: true });
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  const nativeId = 'sess-steer-restart';
  let overlayWiped = false;
  let listCallsAfterRestart = 0;
  let lastRequestId = '';

  const buildAdapter = (countList: boolean): Adapter => ({
    agent: 'codex',
    supportsTurnDelivery: true,
    async list() {
      if (countList) listCallsAfterRestart += 1;
      return [
        {
          nativeId,
          title: 'Steer Restart Session',
          cwd: workDir,
          updatedAt: iso(T + 13_000),
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup(id) {
      if (id !== nativeId) throw new Error('not_found');
      return {
        nativeId,
        title: 'Steer Restart Session',
        cwd: workDir,
        updatedAt: iso(T + 13_000),
        activity: { state: 'idle' },
      };
    },
    async read(id) {
      if (id !== nativeId) throw new Error('not_found');
      const messages: Message[] = [
        {
          id: 'turn-925/step-925',
          turnId: 'turn-925',
          sourceMessageId: 'step-925',
          role: 'user',
          text: '独立仓库方案',
          at: iso(T - 12_250),
        },
      ];
      if (lastRequestId) {
        messages.push(
          {
            id: 'turn-928/step-928',
            turnId: 'turn-928',
            // Before restart, adapter in-memory overlay echoes requestId; after restart, degrades to synthetic step tag.
            sourceMessageId: overlayWiped ? 'step-928' : lastRequestId,
            role: 'user',
            text: '怎么方便用就怎么来',
            at: iso(T - 250),
          },
          {
            id: 'turn-928/step-931',
            turnId: 'turn-928',
            sourceMessageId: 'step-931',
            role: 'assistant',
            phase: 'final_answer',
            text: '明白，已按零折腾方案设计。',
            at: iso(T + 12_750),
          },
        );
      }
      return {
        session: {
          nativeId,
          title: 'Steer Restart Session',
          cwd: workDir,
          updatedAt: iso(T + 13_000),
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' },
        messages,
        turns: [
          {
            id: 'turn-925',
            status: 'completed',
            startedAt: iso(T - 12_250),
            completedAt: iso(T + 2_750),
          },
          {
            id: 'turn-928',
            status: 'completed',
            startedAt: iso(T - 250),
            completedAt: iso(T + 12_750),
          },
        ],
      };
    },
    async send(id, _text, _images, _settings, context) {
      lastRequestId = context?.requestId ?? randomUUID();
      // External runtime returns receipt without turnId or nativeGroupId.
      return { nativeId: id, clientMessageId: lastRequestId };
    },
  });

  let journal = new SendJournal(stateDir);
  let service = new PierService([{ adapter: buildAdapter(false), source: 'ext' }], () => true, {
    inputBindings: journal.inputBindings,
  });
  let server = buildServer({ service, journal });
  t.after(async () => {
    await server.close();
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const sessionId = `${runtimeSourcePrefix('codex', 'ext')}.${nativeId}`;
  const reqId = randomUUID();

  // 1. Send message (receipt omits nativeGroupId/turnId -> staged binding starts non-proven).
  const sendRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${journal.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requestId: reqId,
      text: '怎么方便用就怎么来',
      delivery: { mode: 'steer', turnId: 'turn-925' },
    }),
  });
  assert.equal(sendRes.status, 200);
  const preReadBinding = journal.inputBindings.getByOperation(reqId);
  assert.equal(preReadBinding?.nativeGroupId, undefined);

  // 2. First read while adapter overlay still echoes sourceMessageId === reqId persists causal binding.
  const detailBeforeRestart = await service.read(sessionId);
  const msgBefore = detailBeforeRestart.messages.find((m) => m.id === 'turn-928/step-928');
  assert.equal(msgBefore?.operationId, reqId);
  assert.equal(msgBefore?.sourceMessageId, reqId);
  const persisted = journal.inputBindings.getByOperation(reqId);
  assert.equal(persisted?.state, 'bound');
  assert.equal(persisted?.proofKind, 'native-echo');
  assert.equal(persisted?.nativeGroupId, 'turn-928/step-928');
  assert.deepEqual(persisted?.nativeInputIds, ['turn-928/step-928']);

  // 3. Cold restart: wipe adapter in-memory overlay so sourceMessageId degrades to 'step-928'.
  //    Fresh PierService point lookup by public ID restores exact operationId/sourceMessageId with 0 list() calls!
  await server.close();
  overlayWiped = true;
  journal = new SendJournal(stateDir);
  service = new PierService([{ adapter: buildAdapter(true), source: 'ext' }], () => true, {
    inputBindings: journal.inputBindings,
  });

  const detailAfterRestart = await service.read(sessionId);
  assert.equal(listCallsAfterRestart, 0, 'Cold restart point lookup must not call list()');
  const msgAfter = detailAfterRestart.messages.find((m) => m.id === 'turn-928/step-928');
  assert.equal(msgAfter?.operationId, reqId);
  assert.equal(msgAfter?.sourceMessageId, reqId);
  assert.equal(msgAfter?.nativeGroupId, 'turn-928/step-928');

  // Pure helper guard: multi-turn ambiguous echo is never confirmed, and already-proven bindings emit 0 writes.
  assert.equal(
    collectObservedNativeBindings(detailAfterRestart.messages, [persisted!]).length,
    0,
    'Steady-state proven bindings must produce zero redundant DB confirmations',
  );
  const projected = projectInputBindingsOntoMessages(
    [
      {
        id: 'turn-928/step-928',
        turnId: 'turn-928',
        sourceMessageId: 'step-928',
        role: 'user',
        text: '怎么方便用就怎么来',
      },
    ],
    [persisted!],
  );
  assert.equal(projected[0]?.sourceMessageId, reqId);
  assert.equal(projected[0]?.operationId, reqId);
});

test('Web settlement & reconciliation: no fabricated receiptTurnId, envelope stripping, replied-turn settlement, and negative guards', () => {
  // Mock minimal localStorage for settleDraft verification.
  const store = new Map<string, string>();
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
  try {
    const sid = 'codex.settle-turn-test';
    const reqNoTurn = 'req-steer-no-receipt-turn';
    writeComposerDraft(sid, {
      text: '怎么方便用就怎么来',
      requestId: reqNoTurn,
      requestDelivery: { mode: 'steer', turnId: 'turn-925' },
    });
    settleDraft(
      sid,
      reqNoTurn,
      { nativeId: 's1', clientMessageId: reqNoTurn },
      T,
      undefined,
      'zh',
      T + 185,
    );
    const savedNoTurn = loadDraft(sentDraftId(sid, reqNoTurn));
    assert.equal(savedNoTurn.deliveryMode, 'steer');
    assert.equal(savedNoTurn.receiptClientId, reqNoTurn);
    assert.equal(
      savedNoTurn.receiptTurnId,
      undefined,
      'Must not fabricate receiptTurnId from client requestDelivery.turnId when server receipt omits turnId',
    );

    const reqWithTurn = 'req-steer-with-receipt-turn';
    writeComposerDraft(sid, {
      text: 'in-turn steer',
      requestId: reqWithTurn,
      requestDelivery: { mode: 'steer', turnId: 'turn-1' },
    });
    settleDraft(
      sid,
      reqWithTurn,
      { nativeId: 's1', turnId: 'turn-1', clientMessageId: reqWithTurn },
      T,
      undefined,
      'zh',
      T + 100,
    );
    const savedWithTurn = loadDraft(sentDraftId(sid, reqWithTurn));
    assert.equal(savedWithTurn.receiptTurnId, 'turn-1');
  } finally {
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  }

  // Generic <pier-*> envelope stripping & automated-message classification.
  assert.equal(
    stripStructuredPromptEnvelopes(
      '怎么方便用就怎么来\n\n<pier-context-updates>\nrevision=16 | mode=pointer\n</pier-context-updates>',
    ),
    '怎么方便用就怎么来',
  );
  assert.equal(
    stripStructuredPromptEnvelopes(
      '<pier-context-updates>\nrevision=16\n</pier-context-updates>\n\n怎么方便用就怎么来\n\n<pier-mentions>\n- @Alpha | id=s1\n</pier-mentions>',
    ),
    '怎么方便用就怎么来',
  );
  assert.equal(
    isAutomatedOrForwardedUserMessage(
      '<pier-context-updates>\nrevision=16 | count=1\n</pier-context-updates>',
    ),
    true,
  );
  assert.equal(
    isAutomatedOrForwardedUserMessage(
      '怎么方便用就怎么来\n\n<pier-context-updates>\nrevision=16\n</pier-context-updates>',
    ),
    false,
  );

  // Exact real-world incident replay: legacy stored steer draft with receiptTurnId='turn-925' + acceptedAt,
  // while runtime opened new turn 'turn-928' with synthetic sourceMessageId='step-928' and assistant replied.
  const sessionId = 'codex.incident-replay';
  const reqId = '013d8c6a-be07-441b-899c-2c7a42dcf16f';
  const transcriptMessages: Message[] = [
    {
      id: 'turn-925/step-925',
      turnId: 'turn-925',
      sourceMessageId: 'step-925',
      role: 'user',
      text: '独立仓库方案',
      at: iso(T - 12_250),
    },
    {
      id: 'turn-928/step-928',
      turnId: 'turn-928',
      sourceMessageId: 'step-928',
      role: 'user',
      text: '怎么方便用就怎么来\n\n<pier-context-updates>\nrevision=16\n</pier-context-updates>',
      at: iso(T - 250),
    },
    {
      id: 'turn-928/step-931',
      turnId: 'turn-928',
      sourceMessageId: 'step-931',
      role: 'assistant',
      phase: 'final_answer',
      text: '明白，已按零折腾方案设计。',
      at: iso(T + 12_750),
    },
  ];
  const makeDetail = (
    activityState: 'idle' | 'running',
    extraMessages: Message[] = [],
  ): Detail => ({
    session: {
      id: sessionId,
      nativeId: 'incident-replay',
      agent: 'codex',
      title: 'Incident Replay',
      cwd: '/tmp',
      updatedAt: iso(T + 13_000),
      activity: { state: activityState },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [...transcriptMessages, ...extraMessages],
    turns: [
      {
        id: 'turn-925',
        status: 'completed',
        startedAt: iso(T - 12_250),
        completedAt: iso(T + 2_750),
      },
      {
        id: 'turn-928',
        status: 'completed',
        startedAt: iso(T - 250),
        completedAt: iso(T + 12_750),
      },
      ...(activityState === 'running'
        ? [{ id: 'turn-932', status: 'running' as const, startedAt: iso(T + 1_170_000) }]
        : []),
    ],
  });
  const legacySteerEntry: SubmissionInputEntry = {
    outgoing: { requestId: reqId, text: '怎么方便用就怎么来' },
    status: 'success',
    at: T,
    acceptedAt: T + 185,
    clientId: reqId,
    receiptTurnId: 'turn-925',
    deliveryMode: 'steer',
    stored: true,
    hasLiveMutation: false,
  };

  // Both 15s after send AND 19min after send (and even while later turn-932 is running) settle cleanly!
  for (const [label, nowMs, state] of [
    ['15s idle', T + 15_000, 'idle'] as const,
    ['19min idle', T + 1_150_000, 'idle'] as const,
    ['19min with later turn-932 running', T + 1_180_000, 'running'] as const,
  ]) {
    const result = projectSubmissions({
      sessionId,
      scopeEpoch: 1,
      detail: makeDetail(state),
      detailUpdatedAt: nowMs,
      sends: new Map([[reqId, legacySteerEntry]]),
      localImages: new Map(),
      decodedKeys: new Set(),
      baselines: new Map(),
      monotonicStages: new Map(),
      canCompose: true,
      now: nowMs,
      resolvePreviewUrl: () => '',
      onNativeImageReady: () => {},
      onCancelPending: () => {},
      onRestoreCopy: () => {},
      onRemoveCopy: () => {},
    });
    assert.deepEqual(result.settledRequestIds, [reqId], `${label}: must settle`);
    assert.equal(result.copies.length, 0, `${label}: zero unlinked-copies`);
    assert.equal(result.unconfirmed.length, 0, `${label}: zero unconfirmed`);
    assert.equal(result.pending.length, 0, `${label}: zero pending`);
  }

  // Negative guard 1: earlier turn before receiptTurnId must NOT match.
  const earlierTurnEval = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-earlier-guard',
      text: '重复短句',
      imageCount: 0,
      status: 'success',
      at: T,
      acceptedAt: T + 100,
      clientId: 'req-earlier-guard',
      receiptTurnId: 'turn-925',
      deliveryMode: 'steer',
      stored: true,
    },
    messages: [
      { id: 'm-920', turnId: 'turn-920', role: 'user', text: '重复短句', at: iso(T - 2_000) },
      { id: 'm-925', turnId: 'turn-925', role: 'user', text: '其他内容', at: iso(T - 1_000) },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    activeTurnIds: new Set(),
    sessionActivityState: 'idle',
    now: T + 30_000,
  });
  assert.equal(
    earlierTurnEval.autoSettled,
    false,
    'Must never match a turn earlier than receiptTurnId',
  );

  // Negative guard 2: target steer turn still running must wait and NOT claim another turn.
  const activeTargetGuard = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-active-guard',
      text: '怎么方便用就怎么来',
      imageCount: 0,
      status: 'success',
      at: T,
      acceptedAt: T + 100,
      clientId: 'req-active-guard',
      receiptTurnId: 'turn-925',
      deliveryMode: 'steer',
      stored: true,
    },
    messages: transcriptMessages,
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    activeTurnIds: new Set(['turn-925']),
    sessionActivityState: 'running',
    now: T + 20_000,
  });
  assert.equal(activeTargetGuard.autoSettled, false);
  assert.equal(activeTargetGuard.phase, 'awaiting-record');

  // Negative guard 3: back-to-back duplicate text sends where only ONE landed must settle at most ONE.
  const baseline = captureSubmissionBaseline(sessionId, 'req-dup-b', [transcriptMessages[0]!], T);
  try {
    const dupResult = projectSubmissions({
      sessionId,
      scopeEpoch: 1,
      detail: makeDetail('idle'),
      detailUpdatedAt: T + 30_000,
      sends: new Map([
        [
          'req-dup-a',
          {
            ...legacySteerEntry,
            outgoing: { requestId: 'req-dup-a', text: '怎么方便用就怎么来' },
            clientId: 'req-dup-a',
          },
        ],
        [
          'req-dup-b',
          {
            ...legacySteerEntry,
            outgoing: { requestId: 'req-dup-b', text: '怎么方便用就怎么来' },
            clientId: 'req-dup-b',
            hasLiveMutation: true,
          },
        ],
      ]),
      localImages: new Map(),
      decodedKeys: new Set(),
      baselines: new Map([['req-dup-b', baseline]]),
      monotonicStages: new Map(),
      canCompose: true,
      now: T + 30_000,
      resolvePreviewUrl: () => '',
      onNativeImageReady: () => {},
      onCancelPending: () => {},
      onRestoreCopy: () => {},
      onRemoveCopy: () => {},
    });
    assert.deepEqual(
      dupResult.settledRequestIds,
      ['req-dup-a'],
      'Only one send may claim the single landed message',
    );
    assert.equal(
      dupResult.copies.length,
      1,
      'Second unlanded duplicate send remains safely recoverable',
    );
  } finally {
    releaseSubmissionBaseline(sessionId, 'req-dup-b');
  }

  // Cold-restored non-steer stored draft WITH acceptedAt (>2min old) auto-settles via newer_user_turn/history_window_passed.
  const coldWithAcceptedAt = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: {
      ...makeDetail('idle'),
      messages: [
        {
          id: 'm-much-later',
          turnId: 'turn-999',
          role: 'user',
          text: '完全不同的后续话题',
          at: iso(T + TEXT_MATCH_AFTER_MS + 60_000),
        },
      ],
    },
    detailUpdatedAt: T + TEXT_MATCH_AFTER_MS + 90_000,
    sends: new Map([
      [
        'req-cold-accepted',
        {
          outgoing: { requestId: 'req-cold-accepted', text: '旧会话消息' },
          status: 'success',
          at: T,
          acceptedAt: T + 120,
          clientId: 'req-cold-accepted',
          stored: true,
          hasLiveMutation: false,
        },
      ],
    ]),
    localImages: new Map(),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: new Map(),
    canCompose: true,
    now: T + TEXT_MATCH_AFTER_MS + 90_000,
    resolvePreviewUrl: () => '',
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.deepEqual(coldWithAcceptedAt.settledRequestIds, ['req-cold-accepted']);
  assert.equal(coldWithAcceptedAt.copies.length, 0);
});

test(
  'Playwright E2E (light/dark x 1440/768/390): replied steer settles with zero stale copy & floating message action toolbar never overlaps unlinked-copies or unconfirmed cards',
  { timeout: 120_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-reconcile-toolbar-e2e-'));
    const nativeId = 'e2e-overlap-session';
    const baseAt = Date.now() - 20 * 60_000;
    const messages: Message[] = [
      {
        id: 'turn-925/step-925',
        turnId: 'turn-925',
        sourceMessageId: 'step-925',
        role: 'user',
        text: '独立仓库方案',
        at: iso(baseAt - 12_000),
      },
      {
        id: 'turn-928/step-928',
        turnId: 'turn-928',
        sourceMessageId: 'step-928',
        role: 'user',
        text: '怎么方便用就怎么来\n\n<pier-context-updates>\nrevision=16\n</pier-context-updates>',
        at: iso(baseAt - 200),
      },
      {
        id: 'turn-928/step-931',
        turnId: 'turn-928',
        sourceMessageId: 'step-931',
        role: 'assistant',
        phase: 'final_answer',
        text:
          '明白，已记入共享记忆：按独立仓库、克隆即用零折腾来设计。\n\n' +
          '当前继续按阶段顺推，有里程碑收口我第一时间汇报。',
        at: iso(baseAt + 13_000),
      },
    ];
    let publish!: (change: NativeChange) => void;
    const sessionObj = (): NativeSession => ({
      nativeId,
      title: '对账与悬浮栏布局验收',
      cwd: state,
      updatedAt: iso(baseAt + 13_000),
      activity: { state: 'idle' },
    });

    const adapter: Adapter = {
      agent: 'codex',
      supportsTurnDelivery: true,
      async observe(notify) {
        publish = notify;
        return () => {};
      },
      async list() {
        return [sessionObj()];
      },
      async lookup(id) {
        if (id !== nativeId) throw new Error('not_found');
        return sessionObj();
      },
      async read(id) {
        if (id !== nativeId) throw new Error('not_found');
        return {
          session: sessionObj(),
          access: { mode: 'reply' },
          messages: messages.slice(),
          turns: [
            {
              id: 'turn-925',
              status: 'completed',
              startedAt: iso(baseAt - 12_000),
              completedAt: iso(baseAt + 3_000),
            },
            {
              id: 'turn-928',
              status: 'completed',
              startedAt: iso(baseAt - 200),
              completedAt: iso(baseAt + 13_000),
            },
          ],
        };
      },
      async send(id, text, _images, _settings, context) {
        const reqId = context?.requestId ?? randomUUID();
        messages.push({
          id: `unproven-${messages.length + 1}`,
          turnId: 'turn-930',
          role: 'user',
          text,
          at: iso(Date.now()),
        });
        publish({ nativeId: id, scope: 'messages' });
        return { nativeId: id, clientMessageId: reqId };
      },
    };

    const journal = new SendJournal(state);
    const service = new PierService([{ adapter, source: 'e2e' }], () => true, {
      inputBindings: journal.inputBindings,
    });
    const server = buildServer({ service, journal, webRoot });
    t.after(async () => {
      await server.close();
      await rm(state, { recursive: true, force: true });
    });

    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const sessionId = (await service.list()).sessions[0]!.id;
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Seed pre-upgrade stored steer draft matching the exact incident BEFORE first page load.
    await page.addInitScript(
      ({ token, sid, sentAt }) => {
        sessionStorage.setItem('ai-pier.token', token);
        if (!sessionStorage.getItem('__pier_seeded_replied')) {
          sessionStorage.setItem('__pier_seeded_replied', '1');
          localStorage.setItem(
            `ai-pier.draft.sent:${sid}:req-replied-steer`,
            JSON.stringify({
              requestId: 'req-replied-steer',
              text: '怎么方便用就怎么来',
              receiptClientId: 'req-replied-steer',
              receiptTurnId: 'turn-925',
              deliveryMode: 'steer',
              submittedAt: sentAt,
              acceptedAt: sentAt + 185,
            }),
          );
        }
      },
      { token: journal.token, sid: sessionId, sentAt: baseAt },
    );

    await page.goto(`${baseUrl}/?lang=zh#session=${encodeURIComponent(sessionId)}`);
    const transcript = page.getByTestId('transcript');
    const lastAssistant = transcript.locator('[data-message-id="turn-928/step-931"]');
    await lastAssistant.waitFor({ state: 'visible' });

    // Bug #1 assertion: replied steer draft settles automatically -> 0 unlinked-copies, 0 unconfirmed, 0 localStorage leftovers!
    await page.waitForFunction(
      (sid) =>
        Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`))
          .length === 0,
      sessionId,
    );
    assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);
    assert.equal(await transcript.getByTestId('submission-unconfirmed').count(), 0);
    assert.equal(await transcript.getByTestId('submission-preview').count(), 0);

    // Bug #2 assertion: inject a genuinely unlanded local copy so `unlinked-copies` renders directly below
    // the last assistant message, then verify strict geometric non-overlap in light/dark x 1440/768/390!
    await page.evaluate(
      ({ sid, sentAt }) => {
        localStorage.setItem(
          `ai-pier.draft.sent:${sid}:req-genuine-unlinked`,
          JSON.stringify({
            requestId: 'req-genuine-unlinked',
            text: '真正未落盘的本地暂存消息',
            receiptClientId: 'req-genuine-unlinked',
            receiptTurnId: 'turn-925',
            deliveryMode: 'steer',
            submittedAt: sentAt,
            acceptedAt: sentAt + 100,
          }),
        );
      },
      { sid: sessionId, sentAt: baseAt },
    );
    await page.reload();
    await lastAssistant.waitFor({ state: 'visible' });
    const unlinkedCard = transcript.getByTestId('unlinked-copies');
    await unlinkedCard.waitFor({ state: 'visible' });

    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => {
        localStorage.setItem('ai-pier.theme', value);
        document.documentElement.setAttribute('data-theme', value);
      }, theme);
      await page.reload();
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await lastAssistant.waitFor({ state: 'visible' });
      await unlinkedCard.waitFor({ state: 'visible' });

      // Expand the unlinked card (matches screenshot state with focus ring + expanded body).
      const toggleBtn = unlinkedCard.locator('.flow-sync-toggle');
      await toggleBtn.click();
      await unlinkedCard.getByText('真正未落盘的本地暂存消息').waitFor({ state: 'visible' });

      for (const vp of [
        { width: 1440, height: 900 },
        { width: 768, height: 900 },
      ]) {
        await page.setViewportSize(vp);
        const boxBefore = await lastAssistant.boundingBox();
        assert.ok(boxBefore, `${theme} ${vp.width}: assistant boundingBox before hover`);

        await lastAssistant.hover();
        const actionsPill = lastAssistant.locator('.flow-msg-actions-pill');
        await actionsPill.waitFor({ state: 'visible' });
        await page.waitForTimeout(160);

        const boxAfter = await lastAssistant.boundingBox();
        assert.ok(boxAfter, `${theme} ${vp.width}: assistant boundingBox after hover`);
        assert.ok(
          Math.abs(boxAfter.height - boxBefore.height) < 1,
          `${theme} ${vp.width}: hovering must not cause vertical layout shift`,
        );

        const pillBox = await actionsPill.boundingBox();
        const cardBox = await unlinkedCard.boundingBox();
        const toggleBox = await toggleBtn.boundingBox();
        assert.ok(pillBox && cardBox && toggleBox, `${theme} ${vp.width}: missing geometry boxes`);
        assert.ok(
          pillBox.y + pillBox.height <= cardBox.y - 4,
          `${theme} ${vp.width}: floating toolbar bottom (${(pillBox.y + pillBox.height).toFixed(1)}) overlaps unlinked card top (${cardBox.y.toFixed(1)})`,
        );
        assert.ok(
          pillBox.y + pillBox.height <= toggleBox.y - 4,
          `${theme} ${vp.width}: floating toolbar bottom (${(pillBox.y + pillBox.height).toFixed(1)}) overlaps toggle header top (${toggleBox.y.toFixed(1)})`,
        );
        assert.ok(
          pillBox.x >= 0 && pillBox.x + pillBox.width <= vp.width + 0.5,
          `${theme} ${vp.width}: floating toolbar overflows horizontally`,
        );
      }

      // Narrow mobile viewport (390x844): desktop bar hidden, mobile bar in-flow with zero overlap & zero horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      const mobileBar = lastAssistant.locator('.flow-msg-mobile-bar');
      await mobileBar.waitFor({ state: 'visible' });
      assert.equal(await lastAssistant.locator('.flow-msg-actions').isVisible(), false);
      const mobileBarBox = await mobileBar.boundingBox();
      const mobileCardBox = await unlinkedCard.boundingBox();
      assert.ok(mobileBarBox && mobileCardBox);
      assert.ok(
        mobileBarBox.y + mobileBarBox.height <= mobileCardBox.y,
        `${theme} 390px: mobile action bar overlaps unlinked card`,
      );
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${theme} 390px: horizontal overflow ${overflow}px`);
    }

    // Also verify zero overlap above `submission-unconfirmed` ("已接收，待确认关联") on desktop 1440px.
    await page.setViewportSize({ width: 1440, height: 900 });
    await unlinkedCard.getByTestId('unlinked-copy-remove').click();
    await unlinkedCard.waitFor({ state: 'detached' });
    await page.getByTestId('reply-input').fill('未证实实时新消息');
    await page.getByTestId('send').click();
    const unconfirmedBanner = transcript.getByTestId('submission-unconfirmed');
    await unconfirmedBanner.waitFor({ state: 'visible' });
    const latestUserBubble = transcript.locator('[data-role="user"]').last();
    await latestUserBubble.hover();
    const userActionsPill = latestUserBubble.locator('.flow-msg-actions-pill');
    await userActionsPill.waitFor({ state: 'visible' });
    await page.waitForTimeout(160);
    const userPillBox = await userActionsPill.boundingBox();
    const unconfirmedBox = await unconfirmedBanner.boundingBox();
    assert.ok(userPillBox && unconfirmedBox);
    assert.ok(
      userPillBox.y + userPillBox.height <= unconfirmedBox.y - 4,
      `floating user toolbar bottom (${(userPillBox.y + userPillBox.height).toFixed(1)}) overlaps unconfirmed status top (${unconfirmedBox.y.toFixed(1)})`,
    );

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);

test('R1 P1-13: Rule 2 missing local Blob settles without handoffPending hang, and Rule 4 bound entry sliding out of window converges', () => {
  const sessionId = 'codex.p1-13-reconcile';
  const makeBaseDetail = (messages: Message[], history?: { before?: string }): Detail => ({
    session: {
      id: sessionId,
      nativeId: 'p1-13-reconcile',
      agent: 'codex',
      title: 'P1-13 Reconcile',
      cwd: '/tmp',
      updatedAt: iso(T + 30_000),
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: true,
    messages,
    ...(history ? { history } : {}),
  });

  // 1. Rule 2: Committed native attachment landed, but local IndexedDB Blob is missing/unavailable.
  //    Must NOT leave handoffPending stuck true — must converge immediately to nativeReady.
  const reqMissingBlob = 'req-missing-blob';
  const missingBlobPhoto = {
    key: 'photo-missing',
    name: 'gone.png',
    mediaType: 'image/png',
    size: 128,
  };
  const linkedWithAttachmentMessages: Message[] = [
    {
      id: 'm-user-blob',
      turnId: 't-blob',
      operationId: reqMissingBlob,
      role: 'user',
      text: 'See attached image',
      at: iso(T),
    },
    {
      id: 'm-attach-blob',
      turnId: 't-blob',
      operationId: reqMissingBlob,
      role: 'user',
      text: 'gone.png',
      at: iso(T),
      presentation: {
        kind: 'attachment',
        imageSource: 'input',
        assetId: 'asset-blob-1',
        imageKey: 'asset-blob-1',
        mediaType: 'image/png',
      },
    },
  ];
  const missingBlobResult = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeBaseDetail(linkedWithAttachmentMessages),
    detailUpdatedAt: T + 1_000,
    sends: new Map([
      [
        reqMissingBlob,
        {
          outgoing: {
            requestId: reqMissingBlob,
            text: 'See attached image',
            images: [missingBlobPhoto],
          },
          status: 'success',
          at: T,
          acceptedAt: T + 50,
          stored: true,
        },
      ],
    ]),
    localImages: new Map(),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: new Map(),
    canCompose: true,
    now: T + 1_000,
    resolvePreviewUrl: () => 'blob:unused',
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.deepEqual(
    missingBlobResult.settledRequestIds,
    [reqMissingBlob],
    'Rule 2 must settle immediately when local Blob is missing instead of hanging handoffPending',
  );
  assert.equal(
    missingBlobResult.nextStages.get(submissionScopeKey(1, sessionId, reqMissingBlob)),
    'nativeReady',
  );
  assert.equal(missingBlobResult.imagePreviews.size, 0);
  assert.equal(missingBlobResult.pending.length, 0);

  // Positive contrast: when local Blob IS present and not yet decoded, handoffPending keeps it in `bound` with preview.
  const presentBlobResult = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeBaseDetail(linkedWithAttachmentMessages),
    detailUpdatedAt: T + 1_000,
    sends: new Map([
      [
        reqMissingBlob,
        {
          outgoing: {
            requestId: reqMissingBlob,
            text: 'See attached image',
            images: [missingBlobPhoto],
          },
          status: 'success',
          at: T,
          acceptedAt: T + 50,
          stored: true,
        },
      ],
    ]),
    localImages: new Map([
      [missingBlobPhoto.key, { name: 'gone.png', mediaType: 'image/png', data: 'AQID' }],
    ]),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: new Map(),
    canCompose: true,
    now: T + 1_000,
    resolvePreviewUrl: () => 'blob:local-preview',
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.deepEqual(presentBlobResult.settledRequestIds, []);
  assert.equal(
    presentBlobResult.nextStages.get(submissionScopeKey(1, sessionId, reqMissingBlob)),
    'bound',
  );
  assert.equal(presentBlobResult.imagePreviews.get('asset-blob-1')?.src, 'blob:local-preview');

  // 2. Rule 4: Already-bound submission sliding out of the current history window must converge to nativeReady,
  //    while genuinely stale out-of-order snapshots (empty or older messages) remain safely `bound`.
  const reqBoundSlide = 'req-bound-slide';
  const boundScopeKey = submissionScopeKey(1, sessionId, reqBoundSlide);
  const stages = new Map<string, SubmissionLifecycleStage>([[boundScopeKey, 'bound']]);
  const boundEntry: SubmissionInputEntry = {
    outgoing: { requestId: reqBoundSlide, text: 'Long session earlier prompt' },
    status: 'success',
    at: T,
    acceptedAt: T + 100,
    stored: true,
  };

  // 2a. Stale snapshot with older messages (earliestMessageAt <= boundAnchorAt) stays `bound` without duplicate preview.
  const staleOlderResult = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeBaseDetail([
      { id: 'm-old', turnId: 't-old', role: 'user', text: 'earlier turn', at: iso(T - 10_000) },
    ]),
    detailUpdatedAt: T + 200,
    sends: new Map([[reqBoundSlide, boundEntry]]),
    localImages: new Map(),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: stages,
    canCompose: true,
    now: T + 200,
    resolvePreviewUrl: () => '',
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.deepEqual(staleOlderResult.settledRequestIds, []);
  assert.equal(staleOlderResult.nextStages.get(boundScopeKey), 'bound');
  assert.equal(staleOlderResult.pending.length, 0);

  // 2b. While HTTP ACK is still `pending`, even a newer truncated window waits for `success` before settling.
  const pendingSlideResult = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeBaseDetail(
      [{ id: 'm-newer', turnId: 't-20', role: 'user', text: 'much newer', at: iso(T + 2_000) }],
      { before: 'cursor-19' },
    ),
    detailUpdatedAt: T + 2_100,
    sends: new Map([[reqBoundSlide, { ...boundEntry, status: 'pending' }]]),
    localImages: new Map(),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: stages,
    canCompose: true,
    now: T + 2_100,
    resolvePreviewUrl: () => '',
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.deepEqual(pendingSlideResult.settledRequestIds, []);
  assert.equal(pendingSlideResult.nextStages.get(boundScopeKey), 'bound');

  // 2c. Truncated history window (`detail.history.before`) advanced past `boundAnchorAt` -> converges to `nativeReady`.
  const truncatedSlideResult = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeBaseDetail(
      [{ id: 'm-win-0', turnId: 't-25', role: 'user', text: 'window start', at: iso(T + 600) }],
      { before: 'cursor-24' },
    ),
    detailUpdatedAt: T + 1_000,
    sends: new Map([[reqBoundSlide, boundEntry]]),
    localImages: new Map(),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: stages,
    canCompose: true,
    now: T + 1_000,
    resolvePreviewUrl: () => '',
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.deepEqual(truncatedSlideResult.settledRequestIds, [reqBoundSlide]);
  assert.equal(truncatedSlideResult.nextStages.get(boundScopeKey), 'nativeReady');
  assert.equal(truncatedSlideResult.pending.length, 0);
  assert.equal(truncatedSlideResult.copies.length, 0);

  // 2d. Compacted window without `history.before` whose earliest message is strictly past grace -> also converges.
  const compactedSlideResult = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeBaseDetail([
      {
        id: 'm-compacted',
        turnId: 't-40',
        role: 'user',
        text: 'post compact',
        at: iso(T + 10_000),
      },
    ]),
    detailUpdatedAt: T + 10_500,
    sends: new Map([[reqBoundSlide, boundEntry]]),
    localImages: new Map(),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: stages,
    canCompose: true,
    now: T + 10_500,
    resolvePreviewUrl: () => '',
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.deepEqual(compactedSlideResult.settledRequestIds, [reqBoundSlide]);
  assert.equal(compactedSlideResult.nextStages.get(boundScopeKey), 'nativeReady');
});
