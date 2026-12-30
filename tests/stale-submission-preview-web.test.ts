import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import {
  formatPeerMessageEnvelope,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  buildRestoredComposerDraft,
  canCancelPendingSubmission,
  evaluateAttachmentsOnlySync,
  evaluateUnlinkedSubmission,
  formatSubmissionTimestamp,
  HISTORY_WINDOW_PASSED_MS,
  isAutomatedOrForwardedUserMessage,
  NEWER_USER_TURN_GRACE_MS,
  SYNC_ACTION_GRACE_MS,
  SYNC_UNLINKED_GRACE_MS,
  TEXT_MATCH_AFTER_MS,
  TEXT_MATCH_BEFORE_MS,
} from '../apps/web/src/submission-reconcile.ts';
import { editorValue } from './fixtures/editor.ts';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
  'base64',
);

test('evaluateUnlinkedSubmission: deterministic auto-reconcile (a) compacted/paged window, (b) newer user turn, (c) restart same-text match', () => {
  const T = Date.UTC(2026, 5, 1, 12, 0, 0);
  const iso = (ms: number) => new Date(ms).toISOString();

  // (a) History window moved strictly past submittedAt + 60s
  const passed = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-a',
      text: 'old prompt',
      imageCount: 0,
      status: 'success',
      at: T,
      clientId: 'req-a',
      stored: true,
    },
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        text: 'compacted summary',
        at: iso(T + HISTORY_WINDOW_PASSED_MS + 1),
      },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 120_000,
  });
  assert.equal(passed.autoSettled, true);
  assert.equal(passed.reason, 'history_window_passed');

  // Boundary: earliest message exactly at submittedAt + 60s does NOT trigger (a)
  const boundaryA = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-a-boundary',
      text: 'old prompt',
      imageCount: 0,
      status: 'success',
      at: T,
      clientId: 'req-a-boundary',
      stored: true,
    },
    messages: [
      { id: 'm1', role: 'assistant', text: 'reply', at: iso(T + HISTORY_WINDOW_PASSED_MS) },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 120_000,
  });
  assert.equal(boundaryA.autoSettled, false);
  assert.equal(boundaryA.unlinked, true);

  // (b) Newer user turn strictly after submittedAt + 5s
  const newerTurn = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-b',
      text: 'first prompt',
      imageCount: 0,
      status: 'success',
      at: T,
      clientId: 'req-b',
      stored: true,
    },
    messages: [
      { id: 'm0', role: 'user', text: 'earlier', at: iso(T - 60_000) },
      { id: 'm1', role: 'user', text: 'follow up', at: iso(T + NEWER_USER_TURN_GRACE_MS + 1) },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 10_000,
  });
  assert.equal(newerTurn.autoSettled, true);
  assert.equal(newerTurn.reason, 'newer_user_turn');

  // (b-guards) Automated callbacks (<pier-matter-events>), peer messages (<pier-peer-message>),
  // provisional overlays, sibling local requests, and active running turns MUST NEVER evict an
  // unlinked user send via newer_user_turn.
  assert.equal(
    isAutomatedOrForwardedUserMessage('<pier-matter-events>\n[update] done\n</pier-matter-events>'),
    true,
  );
  assert.equal(
    isAutomatedOrForwardedUserMessage(
      formatPeerMessageEnvelope('来自主控的补充', {
        fromSessionId: 'codex.1.lead',
        fromTitle: '主控',
        replyMode: 'send-back',
      }),
    ),
    true,
  );
  assert.equal(isAutomatedOrForwardedUserMessage('普通人类直发消息'), false);

  const guardedByAutomatedAndProvisional = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-first',
      text: '第一句人类追问',
      imageCount: 0,
      status: 'success',
      at: T,
      clientId: 'req-first',
      stored: true,
    },
    messages: [
      { id: 'm-old', role: 'user', text: 'earlier', at: iso(T - 60_000) },
      {
        id: 'm-prov',
        role: 'user',
        text: '第一句人类追问',
        provisional: true,
        at: iso(T + 1_000),
      },
      {
        id: 'm-matter-cb',
        role: 'user',
        text: '<pier-matter-events>\n[completed] 子任务已完成\n</pier-matter-events>',
        at: iso(T + NEWER_USER_TURN_GRACE_MS + 2_000),
      },
      {
        id: 'm-peer',
        role: 'user',
        text: '<pier-peer-message from_session="codex.1.lead" reply_mode="caller-waits">\n来自主控的补充\n</pier-peer-message>\n\n来自主控的补充',
        at: iso(T + NEWER_USER_TURN_GRACE_MS + 3_000),
      },
      {
        id: 'm-sibling',
        role: 'user',
        sourceMessageId: 'req-second',
        text: '第二句连发追问',
        at: iso(T + NEWER_USER_TURN_GRACE_MS + 4_000),
      },
    ],
    otherLocalRequestIds: new Set(['req-second']),
    claimedMessageIds: new Set(),
    sessionActivityState: 'idle',
    now: T + 10_000,
  });
  assert.equal(
    guardedByAutomatedAndProvisional.autoSettled,
    false,
    'automated callbacks, peer envelopes, provisional overlays, and sibling sends must not evict req-first',
  );

  // While session is running, even a committed newer human user message must NOT trigger rule (b)
  const runningNoEvict = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-run-1',
      text: '运行中第一条',
      imageCount: 0,
      status: 'success',
      at: T,
      clientId: 'req-run-1',
      stored: true,
    },
    messages: [
      {
        id: 'm-run-2',
        role: 'user',
        text: '运行中第二条',
        at: iso(T + NEWER_USER_TURN_GRACE_MS + 3_000),
      },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    sessionActivityState: 'running',
    now: T + 10_000,
  });
  assert.equal(
    runningNoEvict.autoSettled,
    false,
    'active running session must not evict via rule (b)',
  );

  // Image-bearing send: do not let its own text landing without attachments trigger (b) or (c)
  const imagePendingAttachments = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-img',
      text: 'check screenshot',
      imageCount: 1,
      status: 'success',
      at: T,
      clientId: 'req-img',
      stored: true,
    },
    messages: [
      { id: 'm0', role: 'user', text: 'earlier', at: iso(T - 60_000) },
      {
        id: 'm1',
        role: 'user',
        sourceMessageId: 'native-step-4',
        turnId: 't1',
        text: 'check screenshot',
        at: iso(T + 8_000),
      },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 9_000,
  });
  assert.equal(imagePendingAttachments.autoSettled, false);
  assert.equal(imagePendingAttachments.canManage, true);
  assert.equal(imagePendingAttachments.unlinked, false);

  // Image-bearing send: a newer user turn must NOT drop the local image preview before attachments land
  const imageWithNewerTextTurn = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-img-newer',
      text: 'check screenshot',
      imageCount: 1,
      status: 'success',
      at: T,
      clientId: 'req-img-newer',
      stored: true,
    },
    messages: [
      { id: 'm0', role: 'user', text: 'earlier', at: iso(T - 60_000) },
      {
        id: 'm2',
        role: 'user',
        text: 'different follow-up while image still syncing',
        at: iso(T + 10_000),
      },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 10_000,
  });
  assert.equal(imageWithNewerTextTurn.autoSettled, false);
  assert.equal(imageWithNewerTextTurn.unlinked, false);
  assert.equal(imageWithNewerTextTurn.canManage, true);

  // At 15s, the image-bearing send safely falls under the bounded timeout instead of hanging
  const imageTimedOut = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-img-newer',
      text: 'check screenshot',
      imageCount: 1,
      status: 'success',
      at: T,
      clientId: 'req-img-newer',
      stored: true,
    },
    messages: [
      { id: 'm0', role: 'user', text: 'earlier', at: iso(T - 60_000) },
      {
        id: 'm2',
        role: 'user',
        text: 'different follow-up while image still syncing',
        at: iso(T + 10_000),
      },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + SYNC_UNLINKED_GRACE_MS,
  });
  assert.equal(imageTimedOut.autoSettled, false);
  assert.equal(imageTimedOut.unlinked, true);
  assert.equal(imageTimedOut.canManage, true);

  // Rule (a) still auto-settles an image-bearing send when the entire history window compacted past +60s
  const imageCompacted = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-img-compacted',
      text: 'old photo',
      imageCount: 2,
      status: 'success',
      at: T,
      clientId: 'req-img-compacted',
      stored: true,
    },
    messages: [
      {
        id: 'm-compact',
        role: 'assistant',
        text: 'later summary',
        at: iso(T + HISTORY_WINDOW_PASSED_MS + 1),
      },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 120_000,
  });
  assert.equal(imageCompacted.autoSettled, true);
  assert.equal(imageCompacted.reason, 'history_window_passed');

  // Once the native image attachment lands alongside that prompt, (c) reconciles it
  const imageLanded = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-img',
      text: 'check screenshot',
      imageCount: 1,
      status: 'success',
      at: T,
      clientId: 'req-img',
      stored: true,
    },
    messages: [
      { id: 'm0', role: 'user', text: 'earlier', at: iso(T - 60_000) },
      {
        id: 'm1',
        role: 'user',
        sourceMessageId: 'native-step-4',
        turnId: 't1',
        text: 'check screenshot',
        at: iso(T + 8_000),
      },
      {
        id: 'm1-img',
        role: 'user',
        sourceMessageId: 'native-step-4',
        turnId: 't1',
        text: 'shot.png',
        at: iso(T + 8_000),
        presentation: {
          kind: 'attachment',
          imageSource: 'input',
          imageKey: 'a'.repeat(64),
          name: 'shot.png',
        },
      },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 9_000,
  });
  assert.equal(imageLanded.autoSettled, true);
  assert.equal(imageLanded.reason, 'text_window_matched');
  assert.equal(imageLanded.matchedMessageId, 'm1');

  // (c) Restart lost-mapping same-text within [-5s, +120s] ignores messages bound to another local requestId
  const blockedByOtherLocal = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-c1',
      text: 'same text\r\nline 2',
      imageCount: 0,
      status: 'success',
      at: T,
      clientId: 'req-c1',
      stored: true,
    },
    messages: [
      {
        id: 'm-other',
        role: 'user',
        sourceMessageId: 'req-c2',
        text: 'same text\nline 2',
        at: iso(T + 1_000),
      },
    ],
    otherLocalRequestIds: new Set(['req-c2']),
    claimedMessageIds: new Set(),
    now: T + 2_000,
  });
  assert.equal(blockedByOtherLocal.autoSettled, false);

  const matchedTextWindow = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-c1',
      text: '  same text\r\nline 2  ',
      imageCount: 0,
      status: 'success',
      at: T,
      clientId: 'req-c1',
      stored: true,
    },
    messages: [
      {
        id: 'm-native',
        role: 'user',
        sourceMessageId: 'native-step-9',
        text: 'same text\nline 2',
        at: iso(T - TEXT_MATCH_BEFORE_MS),
      },
    ],
    otherLocalRequestIds: new Set(['req-c2']),
    claimedMessageIds: new Set(),
    now: T + 2_000,
  });
  assert.equal(matchedTextWindow.autoSettled, true);
  assert.equal(matchedTextWindow.reason, 'text_window_matched');
  assert.equal(matchedTextWindow.matchedMessageId, 'm-native');

  // Outside +120s window does not trigger (c) (use assistant message so (b) doesn't apply)
  const outsideWindow = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-c3',
      text: 'hello',
      imageCount: 0,
      status: 'success',
      at: T,
      clientId: 'req-c3',
      stored: true,
    },
    messages: [{ id: 'm-old', role: 'user', text: 'hello', at: iso(T - TEXT_MATCH_BEFORE_MS - 1) }],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + TEXT_MATCH_AFTER_MS,
  });
  assert.equal(outsideWindow.autoSettled, false);
  assert.equal(outsideWindow.unlinked, true);
});

test('evaluateUnlinkedSubmission & evaluateAttachmentsOnlySync: bounded grace deadlines and legacy stored draft without submittedAt', () => {
  const T = Date.UTC(2026, 5, 1, 12, 0, 0);
  const candidate = {
    requestId: 'req-1',
    text: 'waiting',
    imageCount: 0,
    status: 'success' as const,
    at: T,
    clientId: 'req-1',
    stored: true,
  };

  // Before 5s: syncing, next deadline at +5s
  const early = evaluateUnlinkedSubmission({
    candidate,
    messages: [],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 2_000,
  });
  assert.equal(early.unlinked, false);
  assert.equal(early.canManage, false);
  assert.equal(early.nextDeadline, T + SYNC_ACTION_GRACE_MS);

  // Between 5s and 15s: still syncing, controls visible, next deadline at +15s
  const mid = evaluateUnlinkedSubmission({
    candidate,
    messages: [],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + SYNC_ACTION_GRACE_MS,
  });
  assert.equal(mid.unlinked, false);
  assert.equal(mid.canManage, true);
  assert.equal(mid.nextDeadline, T + SYNC_UNLINKED_GRACE_MS);

  // At 15s: transitions to unlinked, no more timers needed
  const expired = evaluateUnlinkedSubmission({
    candidate,
    messages: [],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + SYNC_UNLINKED_GRACE_MS,
  });
  assert.equal(expired.unlinked, true);
  assert.equal(expired.canManage, true);
  assert.equal(expired.nextDeadline, undefined);

  // Legacy stored entry missing submittedAt: immediately unlinked even when clientId === requestId
  const legacy = evaluateUnlinkedSubmission({
    candidate: { ...candidate, at: undefined },
    messages: [],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    now: T + 1_000,
  });
  assert.equal(legacy.unlinked, true);
  assert.equal(legacy.canManage, true);
  assert.equal(legacy.nextDeadline, undefined);

  // Attachments-only partial sync also gets bounded timeout
  const partialMid = evaluateAttachmentsOnlySync({
    status: 'success',
    at: T,
    stored: true,
    now: T + SYNC_ACTION_GRACE_MS,
  });
  assert.equal(partialMid.unlinked, false);
  assert.equal(partialMid.canManage, true);
  assert.equal(partialMid.nextDeadline, T + SYNC_UNLINKED_GRACE_MS);

  const partialExpired = evaluateAttachmentsOnlySync({
    status: 'success',
    at: T,
    stored: true,
    now: T + SYNC_UNLINKED_GRACE_MS,
  });
  assert.equal(partialExpired.unlinked, true);
  assert.equal(partialExpired.canManage, true);
  assert.equal(partialExpired.nextDeadline, undefined);
});

test('buildRestoredComposerDraft: safely merges text, mentions, and images without clobbering user input', () => {
  // Empty composer draft
  const intoEmpty = buildRestoredComposerDraft(
    { text: '' },
    {
      requestId: 'r1',
      text: 'restored message',
      mentions: [{ sessionId: 's2', title: 'Peer', agent: 'codex' }],
    },
  );
  assert.equal(intoEmpty.text, 'restored message');
  assert.equal(intoEmpty.mentions?.length, 1);

  // Non-empty composer draft: preserves existing text and appends restored text cleanly
  const intoExisting = buildRestoredComposerDraft(
    {
      text: 'currently typing',
      mentions: [{ sessionId: 's2', title: 'Peer', agent: 'codex' }],
    },
    {
      requestId: 'r1',
      text: 'restored message',
      mentions: [
        { sessionId: 's2', title: 'Peer', agent: 'codex' },
        { sessionId: 's3', title: 'Other', agent: 'claude' },
      ],
    },
  );
  assert.equal(intoExisting.text, 'currently typing\n\nrestored message');
  assert.deepEqual(
    intoExisting.mentions?.map((m) => m.sessionId),
    ['s2', 's3'],
  );

  // Cancelling a pending send unlocks requestId in place without duplicating text
  const cancelledPending = buildRestoredComposerDraft(
    {
      text: 'in flight text',
      requestId: 'r-pending',
      requestSettings: { model: 'm1' },
      failedSend: { message: 'old', at: 1, requestId: 'r-pending' },
    },
    {
      requestId: 'r-pending',
      text: 'in flight text',
    },
  );
  assert.equal(cancelledPending.text, 'in flight text');
  assert.equal(cancelledPending.requestId, undefined);
  assert.equal(cancelledPending.requestSettings, undefined);
  assert.equal(cancelledPending.failedSend, undefined);
});

test('formatSubmissionTimestamp & canCancelPendingSubmission: defend against corrupt timestamps and settled-send cancel races', () => {
  const validMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  assert.equal(formatSubmissionTimestamp(validMs), '2026-06-01T12:00:00.000Z');
  assert.equal(formatSubmissionTimestamp(undefined), undefined);
  assert.equal(formatSubmissionTimestamp(Number.NaN), undefined);
  assert.equal(formatSubmissionTimestamp(Number.POSITIVE_INFINITY), undefined);
  assert.equal(formatSubmissionTimestamp(0), undefined);
  assert.equal(formatSubmissionTimestamp(-500), undefined);
  // Out-of-range Date value (> 8.64e15 ms) must return undefined instead of throwing RangeError
  assert.equal(formatSubmissionTimestamp(1e20), undefined);

  assert.equal(
    canCancelPendingSubmission({ hasInflightEntry: true, mutationStatus: 'pending' }),
    true,
  );
  assert.equal(
    canCancelPendingSubmission({ hasInflightEntry: false, mutationStatus: 'pending' }),
    true,
  );
  assert.equal(
    canCancelPendingSubmission({ hasInflightEntry: false, mutationStatus: 'success' }),
    false,
  );
  assert.equal(
    canCancelPendingSubmission({ hasInflightEntry: true, mutationStatus: 'success' }),
    false,
  );
  assert.equal(
    canCancelPendingSubmission({ hasInflightEntry: false, mutationStatus: 'error' }),
    false,
  );
  assert.equal(
    canCancelPendingSubmission({ hasInflightEntry: false, mutationStatus: undefined }),
    false,
  );
});

test(
  'web e2e: stale clientId===requestId auto-reconciles, times out to unlinked with restore/clear, cancels pending send via AbortSignal, interrupts running turn, and fits 390px light/dark',
  { timeout: 90000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-stale-preview-'));
    const nativeId = 'stale-session';
    const baseTime = Date.now() - 3_600_000;
    const iso = (ms: number) => new Date(ms).toISOString();

    let sessionActivity: NativeSession['activity'] = { state: 'idle' };
    let interruptibleTurnId: string | undefined;
    const interruptedTurns: string[] = [];
    const messages: Message[] = [
      { id: 'm-init', role: 'user', text: '初始问题', at: iso(baseTime) },
      { id: 'm-init-reply', role: 'assistant', text: '收到。', at: iso(baseTime + 2_000) },
    ];

    let publish!: (change: NativeChange) => void;
    let holdNextSend = false;
    let releaseHeldSend: (() => void) | undefined;
    let sendStarted: (() => void) | undefined;

    const adapter: Adapter = {
      agent: 'codex',
      supportsImageInput: true,
      supportsTurnDelivery: true,
      async observe(notify) {
        publish = notify;
        return () => {};
      },
      async list() {
        return [
          {
            nativeId,
            title: '暂存可控性验证',
            cwd: state,
            updatedAt: iso(Date.now()),
            activity: sessionActivity,
          },
        ];
      },
      async lookup() {
        return {
          nativeId,
          title: '暂存可控性验证',
          cwd: state,
          updatedAt: iso(Date.now()),
          activity: sessionActivity,
        };
      },
      async read() {
        return {
          session: {
            nativeId,
            title: '暂存可控性验证',
            cwd: state,
            updatedAt: iso(Date.now()),
            activity: sessionActivity,
          },
          messages: messages.slice(),
          interruptibleTurnId,
          steerableTurnId: interruptibleTurnId,
          turns: interruptibleTurnId
            ? [{ id: interruptibleTurnId, status: 'running', startedAt: iso(Date.now() - 3_000) }]
            : [],
          access: { mode: 'reply' },
        };
      },
      async send(_id, text, _images, _settings, context) {
        if (holdNextSend) {
          sendStarted?.();
          await new Promise<void>((resolve) => {
            releaseHeldSend = resolve;
          });
          messages.push({
            id: 'm-held-delivered',
            sourceMessageId: context?.requestId ?? 'native-held-1',
            role: 'user',
            text,
            at: iso(Date.now()),
          });
          publish({ nativeId, scope: 'messages' });
        }
        return { nativeId, turnId: 'turn-live', clientMessageId: context?.requestId ?? text };
      },
      async interrupt(_id, turnId) {
        interruptedTurns.push(turnId);
      },
    };

    const journal = new SendJournal(state);
    const service = new PierService([{ adapter, source: 'sample' }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    t.after(async () => {
      releaseHeldSend?.();
      await server.close();
      await rm(state, { recursive: true, force: true });
    });

    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const {
      sessions: [listed],
    } = await service.list();
    assert.ok(listed);
    const sessionId = listed.id;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(url + '/#token=' + journal.token);
    await page.getByTestId('session-row').filter({ hasText: '暂存可控性验证' }).click();
    const transcript = page.getByTestId('transcript');
    await transcript.getByText('初始问题').waitFor();

    // -----------------------------------------------------------------------
    // 1) Auto-reconcile across restart/lost-mapping, newer user turn, and compaction
    // -----------------------------------------------------------------------
    const tLost = Date.now() - 300_000;
    const tOldTurn = Date.now() - 600_000;
    const tCompacted = Date.now() - 7_200_000;
    messages.push({
      id: 'm-lost-mapping',
      sourceMessageId: 'native-step-42',
      role: 'user',
      text: '重启丢映射的同文消息',
      at: iso(tLost + 2_000),
    });
    publish({ nativeId, scope: 'messages' });
    await transcript.getByText('重启丢映射的同文消息').waitFor();

    await page.evaluate(
      ({ sid, lostAt, oldAt, compactedAt }) => {
        const writeSent = (reqId: string, text: string, submittedAt: number) => {
          localStorage.setItem(
            `ai-pier.draft.sent:${sid}:${reqId}`,
            JSON.stringify({
              requestId: reqId,
              text,
              receiptClientId: reqId,
              submittedAt,
            }),
          );
        };
        writeSent('req-lost-map', '重启丢映射的同文消息', lostAt);
        writeSent('req-newer-turn', '两轮之前早已过去的旧消息', oldAt);
        writeSent('req-compacted', '两小时前已被压缩出窗口的旧消息', compactedAt);
      },
      { sid: sessionId, lostAt: tLost, oldAt: tOldTurn, compactedAt: tCompacted },
    );
    await page.reload();
    await transcript.getByText('重启丢映射的同文消息').waitFor();
    await page.waitForFunction(
      (sid) =>
        Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`))
          .length === 0,
      sessionId,
    );
    assert.equal(await transcript.getByTestId('submission-preview').count(), 0);
    assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);

    // -----------------------------------------------------------------------
    // 2) clientId === requestId: 5s action grace -> 15s unlinked, restore & clear, reload persistence
    // -----------------------------------------------------------------------
    await page.evaluate(
      ({ sid, legacyKey }) => {
        // Leave ~9.5s before the 15s unlinked deadline so reload + first render never races on slow CI.
        const pastActionGraceAt = Date.now() - 5_500;
        localStorage.setItem(
          `ai-pier.draft.sent:${sid}:req-grace-1`,
          JSON.stringify({
            requestId: 'req-grace-1',
            text: '需要放回输入框的暂存消息',
            receiptClientId: 'req-grace-1',
            submittedAt: pastActionGraceAt,
          }),
        );
        localStorage.setItem(
          `ai-pier.draft.sent:${sid}:${legacyKey}`,
          JSON.stringify({
            requestId: legacyKey,
            text: '历史遗留缺少时间戳的暂存',
            receiptClientId: legacyKey,
          }),
        );
      },
      { sid: sessionId, legacyKey: 'req-legacy-no-ts' },
    );
    await page.reload();
    await transcript.getByText('初始问题').waitFor();

    // Immediately after reload: req-legacy-no-ts is already unlinked (in unlinked-copies),
    // while req-grace-1 (~6.5s old) is still syncing WITH manual controls visible (>5s).
    const preview = transcript.getByTestId('submission-preview');
    await preview.getByText('已发送，同步中…').waitFor();
    await preview.getByTestId('submission-restore').waitFor();
    await preview.getByTestId('submission-remove').waitFor();

    // Wait for the real single setTimeout to cross 15s -> req-grace-1 transitions to unlinked!
    const copies = transcript.getByTestId('unlinked-copies');
    await copies.getByText('2 条已发消息暂存本地').waitFor({ timeout: 15_000 });
    assert.equal(await preview.count(), 0);

    // Put some in-progress text in the composer first so we verify non-destructive restore!
    const input = page.getByTestId('reply-input');
    await input.fill('正在写的草稿');
    await copies.locator('.flow-sync-toggle').click();
    const restoreRow = copies
      .locator('.flow-sync-copy')
      .filter({ hasText: '需要放回输入框的暂存消息' });
    await restoreRow.getByTestId('unlinked-copy-restore').click();
    assert.equal(await editorValue(input), '正在写的草稿\n\n需要放回输入框的暂存消息');
    await copies.getByText('1 条已发消息暂存本地').waitFor();

    // Clear the remaining legacy copy and verify neither resurrects after reload
    await copies.getByTestId('unlinked-copy-remove').click();
    await copies.waitFor({ state: 'detached' });
    await page.reload();
    await transcript.getByText('初始问题').waitFor();
    assert.equal(await copies.count(), 0);
    assert.equal(await preview.count(), 0);
    assert.equal(
      await page.evaluate(
        (sid) =>
          Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`))
            .length,
        sessionId,
      ),
      0,
    );
    // Clear restored draft for next scenario
    await input.fill('');

    // -----------------------------------------------------------------------
    // 3) Pending send: "取消发送" truly aborts AbortSignal, restores draft cleanly with zero alerts
    // -----------------------------------------------------------------------
    holdNextSend = true;
    const sendStartedPromise = new Promise<void>((resolve) => {
      sendStarted = resolve;
    });
    const abortedRequests: { url: string; errorText?: string }[] = [];
    page.on('requestfailed', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/messages')) {
        abortedRequests.push({ url: req.url(), errorText: req.failure()?.errorText });
      }
    });

    await input.fill('卡住的在途消息内容');
    await page.getByTestId('send').click();
    await sendStartedPromise;
    await preview.getByText('发送中…').waitFor();
    const cancelBtn = preview.getByTestId('submission-cancel');
    await cancelBtn.waitFor();
    assert.match((await cancelBtn.getAttribute('title')) ?? '', /不会撤回/);
    assert.equal(await input.isEnabled(), true);
    assert.equal(await page.getByTestId('send').isDisabled(), true);

    await cancelBtn.click();
    await preview.waitFor({ state: 'detached' });
    await page.waitForFunction(() => true);
    assert.equal(await input.isEnabled(), true);
    assert.equal(await editorValue(input), '卡住的在途消息内容');

    // Verify fetch was truly aborted via AbortSignal and zero red error alerts appeared;
    // while the server still holds the claimed send (`submitted`), the composer shows the
    // non-destructive info banner and prevents duplicate resend until the server finishes.
    await page.waitForTimeout(150);
    assert.ok(
      abortedRequests.some((r) => r.errorText?.includes('ERR_ABORTED')),
      `Expected aborted POST /messages request, got: ${JSON.stringify(abortedRequests)}`,
    );
    assert.equal(await page.getByTestId('send').isDisabled(), true);
    assert.equal(await page.locator('[data-testid="composer-error"]').count(), 0);
    assert.equal(await page.locator('.composer [role="alert"]').count(), 0);
    await page.locator('[data-testid="failed-send-banner"].failed-send-banner-info').waitFor();

    holdNextSend = false;
    releaseHeldSend?.();
    await transcript.getByText('卡住的在途消息内容').waitFor({ timeout: 5_000 });
    await page
      .locator('[data-testid="failed-send-banner"]')
      .waitFor({ state: 'detached', timeout: 5_000 });
    await page.waitForFunction(
      (sid) =>
        Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`))
          .length === 0,
      sessionId,
    );
    assert.equal(await preview.count(), 0);
    await input.fill('');

    // -----------------------------------------------------------------------
    // 4) Running session direct interrupt from SubmissionPreview + 390px light & dark layout check
    // -----------------------------------------------------------------------
    sessionActivity = { state: 'running', since: iso(Date.now() - 3_000) };
    interruptibleTurnId = 'turn-live';
    publish({ nativeId, scope: 'session' });

    // Send a message with an image so SubmissionPreview stays visible as a full bubble after 15s grace
    await input.fill('运行中附带图片的消息');
    await page.getByLabel('选择图片或文件').setInputFiles({
      name: 'shot.png',
      mimeType: 'image/png',
      buffer: ONE_PIXEL_PNG,
    });
    await page.locator('.composer').getByAltText('shot.png').waitFor();
    await page.getByTestId('send').click();
    await preview.getByText('已发送，同步中…').waitFor();

    // Backdate its stored sent draft timestamp by 16s: while the turn is still running,
    // it stays syncing (never falsely downgraded to unlinked at 15s) while exposing all
    // manual controls (interrupt + restore + remove) after the 5s action grace.
    await page.evaluate(
      ({ sid }) => {
        const key = Object.keys(localStorage).find((k) =>
          k.startsWith(`ai-pier.draft.sent:${sid}:`),
        );
        if (!key) throw new Error('Expected sent draft key');
        const parsed = JSON.parse(localStorage.getItem(key)!);
        parsed.submittedAt = Date.now() - 16_000;
        parsed.acceptedAt = Date.now() - 16_000;
        localStorage.setItem(key, JSON.stringify(parsed));
      },
      { sid: sessionId },
    );
    await page.reload();
    await preview.getByText('已发送，同步中…').waitFor();
    await preview.getByTestId('submission-interrupt').waitFor();
    await preview.getByTestId('submission-restore').waitFor();
    await preview.getByTestId('submission-remove').waitFor();

    // Check 390px mobile layout in both light & dark themes: no overflow, all action buttons visible & inside bounds
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => localStorage.setItem('ai-pier.theme', value), theme);
      await page.reload();
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      await preview.getByText('已发送，同步中…').waitFor();
      const layout = await preview.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const buttons = [...el.querySelectorAll('button')].map((btn) => {
          const r = btn.getBoundingClientRect();
          return {
            text: btn.textContent?.trim(),
            left: r.left,
            right: r.right,
            width: r.width,
            height: r.height,
          };
        });
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          left: rect.left,
          right: rect.right,
          innerWidth: window.innerWidth,
          buttons,
        };
      });
      assert.ok(
        layout.scrollWidth <= layout.clientWidth + 1,
        `${theme} 390px preview overflows horizontally: ${JSON.stringify(layout)}`,
      );
      assert.ok(
        layout.buttons.length >= 3,
        `Expected 3 action buttons, got ${JSON.stringify(layout.buttons)}`,
      );
      for (const btn of layout.buttons) {
        assert.ok(
          btn.width > 20 && btn.height >= 28 && btn.left >= 0 && btn.right <= 390.5,
          `${theme} 390px button out of bounds: ${JSON.stringify(btn)}`,
        );
      }
    }

    // Trigger interrupt right from SubmissionPreview and verify it syncs with RunningBar without duplicate calls
    await preview.getByTestId('submission-interrupt').click();
    await preview.getByTestId('submission-interrupt').getByText('已请求中断').waitFor();
    await page.locator('.run-interrupt').getByText('已请求中断').waitFor();
    assert.deepEqual(interruptedTurns, ['turn-live']);

    // Clear the remaining photo copy
    await preview.getByTestId('submission-remove').click();
    await preview.waitFor({ state: 'detached' });
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'web e2e: back-to-back running sends + provisional overlay eviction + <pier-matter-events> callback + delayed queue handoff never vanish',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-no-vanish-'));
    const nativeId = 'no-vanish-session';
    const iso = (ms: number) => new Date(ms).toISOString();
    const baseTime = Date.now() - 120_000;

    let sessionActivity: NativeSession['activity'] = {
      state: 'running',
      since: iso(Date.now() - 2_000),
    };
    let steerableTurnId: string | undefined = 'turn-steer-live';
    const committedMessages: Message[] = [
      { id: 'm-base-u', role: 'user', text: '开场任务', at: iso(baseTime) },
      { id: 'm-base-a', role: 'assistant', text: '开始执行中…', at: iso(baseTime + 1_000) },
    ];
    // Simulate a single-slot transient `provisional: true` overlay (e.g. agy-app 15s overlay)
    let provisionalSlot: Message | undefined;
    let publish!: (change: NativeChange) => void;
    const sentRecords: Array<{ text: string; requestId: string }> = [];

    const adapter: Adapter = {
      agent: 'codex',
      supportsTurnDelivery: true,
      async observe(notify) {
        publish = notify;
        return () => {};
      },
      async list() {
        return [
          {
            nativeId,
            title: '防消息蒸发验证',
            cwd: state,
            updatedAt: iso(Date.now()),
            activity: sessionActivity,
          },
        ];
      },
      async lookup() {
        return {
          nativeId,
          title: '防消息蒸发验证',
          cwd: state,
          updatedAt: iso(Date.now()),
          activity: sessionActivity,
        };
      },
      async read() {
        return {
          session: {
            nativeId,
            title: '防消息蒸发验证',
            cwd: state,
            updatedAt: iso(Date.now()),
            activity: sessionActivity,
          },
          messages: provisionalSlot
            ? [...committedMessages, provisionalSlot]
            : [...committedMessages],
          steerableTurnId,
          turns: [{ id: 'turn-steer-live', status: 'running', startedAt: iso(Date.now() - 2_000) }],
          access: { mode: 'reply' },
        };
      },
      async send(_id, text, _images, _settings, context) {
        const reqId = context?.requestId ?? `req-${sentRecords.length + 1}`;
        sentRecords.push({ text, requestId: reqId });
        // Place ONLY into single-slot provisional overlay (overwriting any previous provisional!)
        provisionalSlot = {
          id: `prov-${sentRecords.length}`,
          role: 'user',
          sourceMessageId: reqId,
          text,
          provisional: true,
          at: iso(Date.now()),
        };
        publish({ nativeId, scope: 'messages' });
        return { nativeId, turnId: 'turn-steer-live', clientMessageId: reqId };
      },
    };

    const journal = new SendJournal(state);
    const service = new PierService([{ adapter, source: 'no-vanish' }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    t.after(async () => {
      await server.close();
      await rm(state, { recursive: true, force: true });
    });

    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const [{ id: sessionId }] = (await service.list()).sessions;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${url}/#token=${journal.token}`);
    await page.getByTestId('session-row').filter({ hasText: '防消息蒸发验证' }).click();
    const transcript = page.getByTestId('transcript');
    await transcript.getByText('开场任务').waitFor();

    // 1. Send message #1 while running -> server shows provisional: true ONLY; durable local copy MUST survive!
    const input = page.getByTestId('reply-input');
    await input.fill('运行中连发第一条消息');
    await page.getByTestId('send').click();
    await transcript.getByText('运行中连发第一条消息').waitFor();
    assert.equal(
      await transcript.getByText('运行中连发第一条消息').count(),
      1,
      'provisional message should not render duplicate bubble alongside local copy',
    );
    const storedAfterFirst = await page.evaluate(
      (sid) =>
        Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`)).length,
      sessionId,
    );
    assert.equal(storedAfterFirst, 1, 'provisional: true MUST NOT destroy durable local sentDraft');

    // Backdate #1 submittedAt by 8s (past NEWER_USER_TURN_GRACE_MS = 5s) and inject a <pier-matter-events> callback!
    await page.evaluate((sid) => {
      for (const k of Object.keys(localStorage)) {
        if (!k.startsWith(`ai-pier.draft.sent:${sid}:`)) continue;
        const parsed = JSON.parse(localStorage.getItem(k)!);
        parsed.submittedAt = Date.now() - 8_000;
        localStorage.setItem(k, JSON.stringify(parsed));
      }
    }, sessionId);
    committedMessages.push({
      id: 'm-matter-cb-1',
      role: 'user',
      text: '<pier-matter-events>\n[completed] 子任务验证完成\n</pier-matter-events>',
      at: iso(Date.now()),
    });
    publish({ nativeId, scope: 'messages' });

    // 2. Send message #2 back-to-back -> overwrites single-slot provisionalSlot, knocking #1 out of server messages!
    await input.fill('运行中连发第二条消息');
    await page.getByTestId('send').click();
    await transcript.getByText('运行中连发第二条消息').waitFor();
    // Message #1 MUST remain visible via preserved local copy (NEVER vanish!)
    await transcript.getByText('运行中连发第一条消息').waitFor();
    assert.equal(await transcript.getByText('运行中连发第一条消息').count(), 1);
    assert.equal(await transcript.getByText('运行中连发第二条消息').count(), 1);

    // 3. Expire the provisional overlay completely (simulate 15s overlay expiry before commit) -> BOTH stay visible!
    provisionalSlot = undefined;
    publish({ nativeId, scope: 'messages' });
    await page.waitForTimeout(200);
    await transcript.getByText('运行中连发第一条消息').waitFor();
    await transcript.getByText('运行中连发第二条消息').waitFor();

    // 4. Commit both non-provisional messages -> durable local copies reconcile & clear cleanly!
    for (let i = 0; i < sentRecords.length; i += 1) {
      committedMessages.push({
        id: `m-commit-${i + 1}`,
        turnId: 'turn-steer-live',
        role: 'user',
        sourceMessageId: sentRecords[i]!.requestId,
        text: sentRecords[i]!.text,
        at: iso(Date.now() + i * 10),
      });
    }
    publish({ nativeId, scope: 'messages' });
    await page.waitForFunction(
      (sid) =>
        Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`))
          .length === 0,
      sessionId,
    );
    assert.equal(await transcript.getByText('运行中连发第一条消息').count(), 1);
    assert.equal(await transcript.getByText('运行中连发第二条消息').count(), 1);

    // 5. Delayed queue refetch handoff: switch to non-steer running mode, delay GET detail by 350ms,
    //    and verify queued message remains visible via local preview until SessionQueueBar takes over!
    steerableTurnId = undefined;
    publish({ nativeId, scope: 'session' });
    await page.getByTestId('composer-delivery-pill').getByText('仅排队').waitFor();

    let releaseDelayedDetail!: () => void;
    let holdDetail = true;
    const delayedDetailGate = new Promise<void>((resolve) => {
      releaseDelayedDetail = () => {
        holdDetail = false;
        resolve();
      };
    });
    await page.route(`**/api/sessions/${encodeURIComponent(sessionId)}*`, async (route) => {
      if (route.request().method() === 'GET' && holdDetail) {
        await delayedDetailGate;
      }
      await route.continue();
    });

    await input.fill('延迟刷新期间绝不消失的排队消息');
    await page.getByTestId('send').click();

    // Wait for HTTP 200 queued receipt settlement while GET detail is still held:
    // message MUST stay visible via local preview and retain sentDraft until SessionQueueBar catches up!
    await transcript.getByText('延迟刷新期间绝不消失的排队消息').waitFor();
    await transcript.getByText('已发送，同步中…').waitFor();
    assert.equal(await page.getByTestId('reply-queue').count(), 0);
    const storedQueued = await page.evaluate(
      (sid) =>
        Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`)).length,
      sessionId,
    );
    assert.equal(
      storedQueued,
      1,
      'queued send must retain local copy until SessionQueueBar catches up',
    );

    // Release delayed GET detail -> SessionQueueBar takes over seamlessly and local preview clears!
    releaseDelayedDetail();
    const queueBar = page.getByTestId('reply-queue');
    await queueBar.getByText('已排队 1 条 · 等待发送').waitFor();
    await page.waitForFunction(
      (sid) =>
        Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`))
          .length === 0,
      sessionId,
    );
    assert.equal(
      await transcript.getByText('延迟刷新期间绝不消失的排队消息').count(),
      0,
      'once SessionQueueBar owns the queued item, local transcript preview must cleanly hand off',
    );
    assert.deepEqual(pageErrors, []);
  },
);
