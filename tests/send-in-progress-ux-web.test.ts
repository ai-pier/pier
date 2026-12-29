import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import {
  PierError,
  type Adapter,
  type Detail,
  type Message,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  DELIVERY_UNKNOWN_CODE,
  buildCancelledInProgressFailedSend,
  buildFailedSendRecord,
  isDeliveryUnknownError,
  shouldKeepRequestIdOnFailure,
} from '../apps/web/src/composer-failed-send.ts';
import { deriveComposerRecovery } from '../apps/web/src/composer-recovery.ts';
import { deriveComposerQueueState } from '../apps/web/src/composer-send-state.ts';
import {
  parseDraftRecord,
  parseFailedSend,
  parsePendingReconciles,
  upsertPendingReconcile,
  type Draft,
  type PendingReconcileRecord,
} from '../apps/web/src/draft-schema.ts';
import { resolveForcedQueueDelivery } from '../apps/web/src/reply-submission.ts';
import {
  SEND_IN_PROGRESS_CODE,
  formatSendInProgressSummary,
  isSameOperationInFlightRecord,
  isSameOperationInProgressError,
} from '../apps/web/src/send-in-progress-details.ts';
import { buildRestoredComposerDraft } from '../apps/web/src/submission-reconcile.ts';

test('frontend unit: sameOperation delivery_unknown, recovery state machine, non-destructive cancel, and dual-queue escape', () => {
  // 1. Same-operation in-flight returns backward-compatible 409 delivery_unknown + activeOperation { sameOperation: true, inFlight: true }
  const sameOpErr = new PierClientError(
    DELIVERY_UNKNOWN_CODE,
    '这条消息正在等待引擎接收，请勿重复发送',
    409,
    'req-same-1',
    {
      activeOperation: {
        operationId: 'req-same-1',
        sameOperation: true,
        inFlight: true,
        kind: 'message',
        deliveryMode: 'steer',
        startedAt: '2026-12-28T14:43:00.000Z',
        elapsedMs: 42_000,
      },
    },
  );
  assert.equal(isSameOperationInProgressError(sameOpErr), true);
  assert.equal(isDeliveryUnknownError(sameOpErr), true);
  assert.equal(shouldKeepRequestIdOnFailure(sameOpErr), true);

  const sameRecord = buildFailedSendRecord(sameOpErr, 'zh', 'req-same-1');
  assert.equal(sameRecord.code, DELIVERY_UNKNOWN_CODE);
  assert.equal(isSameOperationInFlightRecord(sameRecord), true);
  assert.equal(sameRecord.sendInProgress?.activeOperation.deliveryMode, 'steer');
  const reparsed = parseFailedSend(JSON.parse(JSON.stringify(sameRecord)));
  assert.equal(isSameOperationInFlightRecord(reparsed), true);
  assert.equal(reparsed?.sendInProgress?.activeOperation.operationId, 'req-same-1');

  const zhSameSummary = formatSendInProgressSummary(sameRecord.sendInProgress, false);
  assert.match(zhSameSummary, /这条消息正在等待引擎接收/);
  assert.match(zhSameSummary, /42 秒/);
  const enSameSummary = formatSendInProgressSummary(sameRecord.sendInProgress, true);
  assert.match(enSameSummary, /waiting for the engine to accept it/i);
  assert.match(enSameSummary, /42s/);

  // 2. Other-operation contention returns 409 send_in_progress -> releases requestId for retry / queue escape
  const otherOpErr = new PierClientError(
    SEND_IN_PROGRESS_CODE,
    '这段会话正在处理另一次操作',
    409,
    'req-new-2',
    {
      activeOperation: {
        operationId: 'req-old-1',
        sameOperation: false,
        inFlight: true,
        kind: 'message',
        deliveryMode: 'steer',
        elapsedMs: 18_000,
      },
    },
  );
  assert.equal(isSameOperationInProgressError(otherOpErr), false);
  assert.equal(shouldKeepRequestIdOnFailure(otherOpErr), false);
  const otherRecord = buildFailedSendRecord(otherOpErr, 'zh', 'req-new-2');
  const zhOtherSummary = formatSendInProgressSummary(otherRecord.sendInProgress, false);
  assert.match(zhOtherSummary, /上一条消息正在等待引擎接收/);
  assert.match(zhOtherSummary, /18 秒/);

  // 3. P1-6: Unified deriveComposerRecovery() locks send while `submitted`, flips immediately on `unknown`
  const whileSubmitted = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: true,
    localUnknown: true,
    sameOperationInFlight: true,
    recordedState: 'submitted',
    recoveryIsError: false,
    recoveryIsFetching: false,
    stale: false,
  });
  assert.equal(whileSubmitted.locked, true);
  assert.equal(whileSubmitted.inFlightActive, true);
  assert.equal(whileSubmitted.needsVerification, false);

  const afterUnknown = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: true,
    sameOperationInFlight: true,
    recordedState: 'unknown',
    recoveryIsError: false,
    recoveryIsFetching: false,
    stale: false,
  });
  assert.equal(afterUnknown.locked, true);
  assert.equal(afterUnknown.inFlightActive, false);
  assert.equal(afterUnknown.needsVerification, true);
  assert.equal(afterUnknown.canConfirmUndelivered, true);

  // 4. P1-2 & P1-E1: Cancelling in-flight send when composer already has a newer unrelated draft NEVER merges or binds requestId,
  //    and consecutive cancellations preserve earlier unacknowledged unknown records by requestId.
  const currentWithNewDraft: Draft = {
    text: 'new unrelated draft',
    pendingReconciles: [{ requestId: 'req-earlier-unknown', at: 1000, state: 'unknown' }],
  };
  const afterCancel = buildRestoredComposerDraft(
    currentWithNewDraft,
    { requestId: 'req-cancelled-orig', text: 'review-original' },
    { preserveRequestId: true },
  );
  assert.equal(afterCancel.text, 'new unrelated draft');
  assert.equal(afterCancel.requestId, undefined);
  assert.deepEqual(
    afterCancel.pendingReconciles?.map((item) => item.requestId),
    ['req-earlier-unknown', 'req-cancelled-orig'],
  );

  // 4b. R4 regression: NEVER silently evict earlier unacknowledged unknown records on the 21st+ cancellation
  let many: PendingReconcileRecord[] = Array.from({ length: 20 }, (_, idx) => ({
    requestId: `req-u-${String(idx + 1).padStart(2, '0')}`,
    at: 1000 + idx,
    state: 'unknown',
  }));
  many = upsertPendingReconcile(many, { requestId: 'req-21', at: 2000, state: 'submitted' });
  assert.equal(many.length, 21);
  assert.equal(many[0]?.requestId, 'req-u-01');
  const reparsedMany = parsePendingReconciles(JSON.parse(JSON.stringify(many)));
  assert.equal(reparsedMany?.length, 21);
  assert.equal(reparsedMany?.[0]?.requestId, 'req-u-01');
  const reparsedDraft = parseDraftRecord(
    JSON.stringify({ text: 'keep me', pendingReconciles: many }),
  );
  assert.equal(reparsedDraft?.pendingReconciles?.length, 21);
  assert.equal(reparsedDraft?.pendingReconciles?.[0]?.requestId, 'req-u-01');

  const cancelled = buildCancelledInProgressFailedSend(
    { kind: 'message', recordedAt: new Date(Date.now() - 12_000).toISOString() },
    'zh',
    'req-cancelled-1',
  );
  assert.equal(cancelled.code, DELIVERY_UNKNOWN_CODE);
  assert.equal(cancelled.fromCancelledPending, true);
  assert.equal(isSameOperationInFlightRecord(cancelled), true);
  assert.match(cancelled.message, /原消息已在服务端等待引擎接收/);

  // 5. P1-7: Dual-queue capability (`queueable: true` + `queueableTurnId`) exposes `canDaemonQueueEscape: true`
  //    and resolves forced queue delivery to `{ mode: 'queue' }` WITHOUT `turnId`.
  const dualQueueDetail = {
    session: {
      id: 's1',
      nativeId: 'n1',
      agent: 'codex',
      title: 't',
      cwd: '/tmp',
      updatedAt: new Date().toISOString(),
      activity: { state: 'running' },
    },
    messages: [],
    access: { mode: 'reply' },
    steerableTurnId: 'turn-1',
    queueableTurnId: 'turn-1',
    queueable: true,
  } as unknown as Detail;
  const dualState = deriveComposerQueueState({
    detail: dualQueueDetail,
    pendingFork: false,
    preferredMode: 'steer',
  });
  assert.equal(dualState.canDaemonQueueEscape, true);
  assert.deepEqual(
    resolveForcedQueueDelivery({ canDaemonQueueEscape: dualState.canDaemonQueueEscape }),
    { mode: 'queue' },
  );

  // Native-queue-only (`queueable: false`, `queueableTurnId: 'turn-1'`) MUST NOT promise lock-bypass queue escape
  const nativeOnlyState = deriveComposerQueueState({
    detail: { ...dualQueueDetail, queueable: false },
    pendingFork: false,
    preferredMode: 'steer',
  });
  assert.equal(nativeOnlyState.canDaemonQueueEscape, false);
});

test(
  'Chromium E2E: cancelled long steer preserves new draft & locks main send, unknown transitions immediately to standard recovery, dual-queue 1-click escape bypasses lock, and 390px light/dark renders cleanly',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-sip-web-'));
    t.after(() => rm(state, { recursive: true, force: true }));

    const now = new Date().toISOString();
    const nativeId = '55555555-5555-4555-8555-555555555555';
    const messages: Message[] = [
      { id: 'm1', role: 'user', text: '正在执行长任务', at: now },
      { id: 'm2', role: 'assistant', text: '正在处理中…', at: now },
    ];
    const mainSession: NativeSession = {
      nativeId,
      title: '长耗时 Steer 与 409 脱困回归会话',
      cwd: state,
      updatedAt: now,
      activity: { state: 'running', since: now },
    };

    let releaseHeldSend: (() => void) | undefined;
    let rejectHeldSend: ((err: Error) => void) | undefined;
    let holdNextSend = false;
    const deliveredTexts: string[] = [];

    const adapter: Adapter = {
      agent: 'codex',
      supportsTurnDelivery: true,
      async list() {
        return [mainSession];
      },
      async lookup(id) {
        if (id !== nativeId) throw new Error('not found');
        return mainSession;
      },
      async read(id) {
        if (id !== nativeId) throw new Error('not found');
        return {
          session: mainSession,
          messages: [...messages],
          access: { mode: 'reply' },
          steerableTurnId: 'turn-running-1',
          // Exercise P1-7: BOTH native `queueableTurnId` AND daemon `queueable: true` are present!
          queueableTurnId: 'turn-running-1',
        };
      },
      async send(id, text, _images, _settings, context) {
        deliveredTexts.push(text);
        if (holdNextSend) {
          holdNextSend = false;
          await new Promise<void>((resolveSend, rejectSend) => {
            releaseHeldSend = resolveSend;
            rejectHeldSend = rejectSend;
          });
        }
        messages.push({
          id: 'msg-' + randomUUID().slice(0, 8),
          role: 'user',
          text,
          at: new Date().toISOString(),
          turnId: 'turn-running-1',
          ...(context?.requestId ? { sourceMessageId: context.requestId } : {}),
        });
        return {
          nativeId: id,
          turnId: 'turn-running-1',
          clientMessageId: context?.requestId,
        };
      },
    };

    const service = new PierService([{ adapter, source: 'sip-web-fixture' }], () => true);
    const listed = (await service.list()).sessions;
    const publicId = listed.find((s) => s.nativeId === nativeId)!.id;
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service,
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => {
      releaseHeldSend?.();
      return server.close();
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const apiClient = new PierClient({ baseUrl: base, token: journal.token });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(publicId)}`,
    );
    const replyInput = page.getByTestId('reply-input');
    const sendBtn = page.getByTestId('send');
    await replyInput.waitFor();

    // ---- Scenario 1 (P1-6): Cancel in-flight steer (empty composer) -> submitted locks main send -> completes & clears ----
    holdNextSend = true;
    await replyInput.fill('oge 长耗时插入消息');
    await sendBtn.click();

    const cancelBtn = page.getByTestId('submission-cancel');
    await cancelBtn.waitFor();
    await cancelBtn.click();

    const banner = page.getByTestId('failed-send-banner');
    await banner.waitFor();
    const bannerText = await page.getByTestId('failed-send-reason').textContent();
    assert.match(bannerText ?? '', /等待引擎接收/);
    assert.equal(await page.getByTestId('failed-send-retry').count(), 0);
    await page.getByTestId('failed-send-refresh-status').waitFor();
    // Main send button MUST stay disabled while server holds `submitted` (P1-6)
    assert.equal(
      await sendBtn.isDisabled(),
      true,
      'main send button must stay locked during submitted',
    );

    assert.ok(releaseHeldSend);
    releaseHeldSend();
    await banner.waitFor({ state: 'hidden' });
    assert.equal((await replyInput.textContent())?.trim() ?? '', '');
    assert.deepEqual(deliveredTexts, ['oge 长耗时插入消息']);

    // ---- Scenario 2 (P1-2): Cancel in-flight steer while user already typed a NEW draft -> ZERO loss or merge ----
    holdNextSend = true;
    await replyInput.fill('review-original');
    await sendBtn.click();
    await cancelBtn.waitFor();
    // Type unrelated new draft while first send is in-flight
    await replyInput.fill('new unrelated draft');
    await cancelBtn.click();
    await banner.waitFor();
    assert.equal((await replyInput.textContent())?.trim(), 'new unrelated draft');
    // Release original send -> independent reconciliation clears banner and NEVER touches 'new unrelated draft'!
    releaseHeldSend!();
    await banner.waitFor({ state: 'hidden' });
    assert.equal(
      (await replyInput.textContent())?.trim(),
      'new unrelated draft',
      'settling cancelled operation MUST NOT wipe user new draft',
    );
    await replyInput.fill('');

    // ---- Scenario 2b (P1-E1): Cancel A (-> unknown, left open) -> Send B -> type draft C -> Cancel B (B completes) -> reload -> A's unknown alert AND draft C survive ----
    holdNextSend = true;
    await replyInput.fill('cancelled-A-becomes-unknown');
    await sendBtn.click();
    await cancelBtn.waitFor();
    await replyInput.fill('message-B-will-succeed');
    await cancelBtn.click();
    await banner.waitFor();
    rejectHeldSend!(new PierError('delivery_unknown', 'A 断连未收到最终回执', 502));
    const independentUnknownAlerts = page.getByTestId('pending-reconcile-unknown-alert');
    await independentUnknownAlerts.first().waitFor();
    const unknownRequestIdA = await independentUnknownAlerts
      .first()
      .getAttribute('data-request-id');
    assert.ok(unknownRequestIdA, 'expected requestId on unknown alert for A');
    assert.equal(
      await banner.count(),
      0,
      'submitted banner must not coexist with unknown alert for A',
    );

    // Now send B (leaving A's unknown alert unacknowledged!), type draft C, cancel B, and let B complete
    holdNextSend = true;
    await sendBtn.click();
    await cancelBtn.waitFor();
    await replyInput.fill('draft-C-must-stay-intact');
    await cancelBtn.click();
    await banner.waitFor();
    releaseHeldSend!();
    await banner.waitFor({ state: 'hidden' });

    // Reload page -> A's unknown verification alert MUST still be present, AND draft C MUST be untouched!
    await page.reload();
    await independentUnknownAlerts.first().waitFor();
    assert.equal(
      await independentUnknownAlerts.first().getAttribute('data-request-id'),
      unknownRequestIdA,
      'earlier unacknowledged unknown alert A must survive consecutive cancel+completion of B across reload',
    );
    assert.equal(
      (await replyInput.textContent())?.trim(),
      'draft-C-must-stay-intact',
      'user draft C must survive reload alongside unknown alert A',
    );
    await page.getByTestId('pending-reconcile-dismiss').click();
    await independentUnknownAlerts.first().waitFor({ state: 'hidden' });
    assert.equal(
      (await replyInput.textContent())?.trim(),
      'draft-C-must-stay-intact',
      'dismissing unknown alert A MUST preserve user draft C',
    );
    await replyInput.fill('');

    // ---- Scenario 2c (P1-E2): Operation lookup returns `submitted` first, then 409 `delivery_unknown` -> strictly renders ONLY unknown alert (0 submitted banners), persists across reload ----
    let simulated409ReqId: string | undefined;
    let simulated409Hits = 0;
    const opRouteHandler = async (route: import('playwright').Route) => {
      const url = route.request().url();
      const match = url.match(/\/api\/operations\/([0-9a-f-]+)$/i);
      if (match) {
        const reqId = match[1]!;
        if (!simulated409ReqId) simulated409ReqId = reqId;
        if (reqId === simulated409ReqId) {
          simulated409Hits += 1;
          if (simulated409Hits === 1) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                requestId: reqId,
                sessionId: publicId,
                cwd: state,
                kind: 'message',
                recordedAt: new Date().toISOString(),
                state: 'submitted',
              }),
            });
            return;
          }
          await route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({
              error: {
                code: 'delivery_unknown',
                message: '远端节点失联，投递结果待核对',
              },
            }),
          });
          return;
        }
      }
      await route.continue();
    };
    await page.route('**/api/operations/*', opRouteHandler);
    try {
      holdNextSend = true;
      await replyInput.fill('cancelled-transitions-to-409-delivery-unknown');
      await sendBtn.click();
      await cancelBtn.waitFor();
      await replyInput.fill('draft-during-409-transition');
      await cancelBtn.click();
      // Poll #1 returns 200 submitted -> shows submitted banner; Poll #2 (1s later) returns 409 delivery_unknown
      await independentUnknownAlerts.first().waitFor({ timeout: 8000 });
      assert.equal(
        await banner.count(),
        0,
        'stale cached submitted banner MUST NOT coexist with 409 delivery_unknown alert',
      );
      assert.equal((await replyInput.textContent())?.trim(), 'draft-during-409-transition');
      await page.reload();
      await independentUnknownAlerts.first().waitFor();
      assert.equal(await banner.count(), 0);
      assert.equal((await replyInput.textContent())?.trim(), 'draft-during-409-transition');
      await page.getByTestId('pending-reconcile-dismiss').click();
      await independentUnknownAlerts.first().waitFor({ state: 'hidden' });
      assert.equal((await replyInput.textContent())?.trim(), 'draft-during-409-transition');
    } finally {
      await page.unroute('**/api/operations/*', opRouteHandler);
      releaseHeldSend?.();
      await replyInput.fill('');
    }

    // ---- Scenario 2d (R4 #1): 20 pre-existing unknown records + 21st cancel & settle -> ZERO silent eviction across reload ----
    const twentyUnknownIds = Array.from(
      { length: 20 },
      (_, idx) => `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    );
    await page.evaluate(
      ({ sessionId, ids }) => {
        const key = `ai-pier.draft.${sessionId}`;
        localStorage.setItem(
          key,
          JSON.stringify({
            text: 'draft-with-20-unknowns',
            pendingReconciles: ids.map((reqId, idx) => ({
              requestId: reqId,
              at: Date.now() - (20 - idx) * 1000,
              state: 'unknown',
              errorMessage: `历史未确认记录 #${idx + 1}`,
            })),
            updatedAt: Date.now(),
          }),
        );
      },
      { sessionId: publicId, ids: twentyUnknownIds },
    );
    await page.reload();
    const summaryBanner = page.getByTestId('pending-reconcile-unknown-summary');
    await summaryBanner.waitFor();
    assert.match((await summaryBanner.textContent()) ?? '', /共 20 条待核对记录/);

    // Send 21st message, type new draft, cancel 21st, let 21st complete, reload -> ALL 20 earlier unknowns (incl. #1) MUST survive!
    holdNextSend = true;
    await replyInput.fill('message-21-will-complete');
    await sendBtn.click();
    await cancelBtn.waitFor();
    await replyInput.fill('draft-after-21st-cancel');
    await cancelBtn.click();
    await banner.waitFor();
    releaseHeldSend!();
    await banner.waitFor({ state: 'hidden' });

    await page.reload();
    await summaryBanner.waitFor();
    assert.match((await summaryBanner.textContent()) ?? '', /共 20 条待核对记录/);
    await page.getByTestId('pending-reconcile-toggle').click();
    const expandedAlerts = page.getByTestId('pending-reconcile-unknown-alert');
    assert.equal(await expandedAlerts.count(), 20);
    assert.equal(
      await expandedAlerts.first().getAttribute('data-request-id'),
      twentyUnknownIds[0],
      'earliest unacknowledged unknown record #1 must NEVER be evicted on 21st cancel',
    );
    await page.getByTestId('pending-reconcile-dismiss-all').click();
    await summaryBanner.waitFor({ state: 'hidden' });
    assert.equal((await replyInput.textContent())?.trim(), 'draft-after-21st-cancel');
    await replyInput.fill('');

    // ---- Scenario 2e (R4 #2): 390x844 light & dark with 3 consecutive long (~280-char) unknown alerts -> input & send stay inside viewport and usable ----
    await page.setViewportSize({ width: 390, height: 844 });
    const longReason =
      '长错误详情：服务端在等待底层引擎确认插入消息期间发生上下文压缩与连接中断，请核对原会话最新对话记录确认该条消息是否已真实入库。'.repeat(
        5,
      );
    for (let i = 1; i <= 3; i += 1) {
      holdNextSend = true;
      await replyInput.fill(`long-unknown-msg-${i}`);
      await sendBtn.click();
      await cancelBtn.waitFor();
      await replyInput.fill(`draft-kept-on-mobile-${i}`);
      await cancelBtn.click();
      await banner.waitFor();
      rejectHeldSend!(new PierError('delivery_unknown', `[#${i}] ${longReason}`, 502));
      await banner.waitFor({ state: 'hidden' });
    }

    await summaryBanner.waitFor();
    assert.match((await summaryBanner.textContent()) ?? '', /共 3 条待核对记录/);

    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
      }, theme);
      // Verify both collapsed and expanded states keep reply-input & send button inside 390x844 viewport with zero horizontal overflow
      for (const mode of ['collapsed', 'expanded'] as const) {
        const toggle = page.getByTestId('pending-reconcile-toggle');
        const isExpanded = (await toggle.getAttribute('aria-expanded')) === 'true';
        if ((mode === 'expanded') !== isExpanded) {
          await toggle.click();
        }
        const inputBox = await replyInput.boundingBox();
        const sendBox = await sendBtn.boundingBox();
        assert.ok(inputBox, `390x844 ${theme}/${mode}: reply-input must have boundingBox`);
        assert.ok(sendBox, `390x844 ${theme}/${mode}: send button must have boundingBox`);
        assert.ok(
          inputBox.y >= 0 && inputBox.y + inputBox.height <= 844,
          `390x844 ${theme}/${mode}: reply-input must stay inside 844px viewport (bottom=${inputBox.y + inputBox.height})`,
        );
        assert.ok(
          sendBox.y >= 0 && sendBox.y + sendBox.height <= 844,
          `390x844 ${theme}/${mode}: send button must stay inside 844px viewport (bottom=${sendBox.y + sendBox.height})`,
        );
        const panelMetrics = await page
          .getByTestId('pending-reconcile-unknown-panel')
          .evaluate((el) => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            right: el.getBoundingClientRect().right,
            viewportWidth: window.innerWidth,
          }));
        assert.ok(
          panelMetrics.scrollWidth <= panelMetrics.clientWidth + 1 &&
            panelMetrics.right <= panelMetrics.viewportWidth + 1,
          `390x844 ${theme}/${mode}: unknown panel must not horizontally overflow`,
        );
        if (mode === 'expanded') {
          const scrollMetrics = await page
            .getByTestId('pending-reconcile-unknown-scroll')
            .evaluate((el) => ({
              height: el.getBoundingClientRect().height,
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
              overflowY: getComputedStyle(el).overflowY,
            }));
          assert.ok(
            scrollMetrics.height <= 210,
            `390x844 ${theme}: expanded scroll container height must be capped (got ${scrollMetrics.height}px)`,
          );
          assert.equal(scrollMetrics.overflowY, 'auto');
          assert.ok(scrollMetrics.scrollHeight > scrollMetrics.clientHeight);
          assert.equal(await page.getByTestId('pending-reconcile-unknown-alert').count(), 3);
        }
      }
    }

    // With 3 long unknown alerts still expanded on 390x844, user can directly type & send a new message!
    await replyInput.fill('mobile-new-send-with-3-unknowns');
    await sendBtn.click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="reply-input"]')?.textContent ?? '').trim() === '',
    );
    assert.ok(deliveredTexts.includes('mobile-new-send-with-3-unknowns'));
    await page.getByTestId('pending-reconcile-dismiss-all').click();
    await summaryBanner.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1280, height: 860 });

    // ---- Scenario 3 (P1-6): Submitted transitions to `unknown` -> immediately flips to standard recovery alert even after reload ----
    holdNextSend = true;
    await replyInput.fill('可能失联的消息');
    await sendBtn.click();
    await cancelBtn.waitFor();
    await cancelBtn.click();
    await banner.waitFor();
    // Fail the held send with delivery_unknown so journal transitions `submitted` -> `unknown`
    rejectHeldSend!(new PierError('delivery_unknown', '连接断开未获回执', 502));
    const recoveryAlert = page.getByTestId('recovery-alert');
    await recoveryAlert.waitFor();
    assert.equal(await banner.count(), 0, 'optimistic in-flight banner must disappear on unknown');
    // Reload page -> standard recovery alert remains (never reverts to optimistic in-flight banner)
    await page.reload();
    await recoveryAlert.waitFor();
    assert.equal(await banner.count(), 0);
    await page.getByRole('button', { name: '已核对未送达，重新编辑' }).click();
    await recoveryAlert.waitFor({ state: 'hidden' });
    await replyInput.fill('');

    // ---- Scenario 4 (P1-7): Dual-queue session (`queueable: true` + `queueableTurnId`) -> 409 -> 1-click "改为排队发送" sends `{ mode: 'queue' }` without turnId ----
    holdNextSend = true;
    const backgroundReqId = randomUUID();
    const backgroundSteer = apiClient.send(publicId, '外部在途 steer', backgroundReqId, {
      delivery: { mode: 'steer', turnId: 'turn-running-1' },
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 60));

    await replyInput.fill('双队列下需要排队脱困的消息');
    await sendBtn.click();

    await banner.waitFor();
    const otherBannerText = await page.getByTestId('failed-send-reason').textContent();
    assert.match(otherBannerText ?? '', /上一条消息正在等待引擎接收/);
    const queueBtn = page.getByTestId('failed-send-queue');
    await queueBtn.waitFor();
    await page.getByTestId('failed-send-retry').waitFor();

    // ---- Scenario 5: 390px narrow mobile layout in light & dark themes (zero horizontal overflow) ----
    await page.setViewportSize({ width: 390, height: 844 });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
      }, theme);
      const metrics = await banner.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const actions = Array.from(el.querySelectorAll('button')).map((btn) => {
          const r = btn.getBoundingClientRect();
          return {
            testId: btn.getAttribute('data-testid') ?? '',
            right: r.right,
            left: r.left,
            width: r.width,
            height: r.height,
          };
        });
        return {
          bannerRight: rect.right,
          bannerLeft: rect.left,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          viewportWidth: window.innerWidth,
          actions,
        };
      });
      assert.ok(
        metrics.scrollWidth <= metrics.clientWidth + 1,
        `390px ${theme} banner must not horizontally overflow (${metrics.scrollWidth} > ${metrics.clientWidth})`,
      );
      assert.ok(
        metrics.bannerRight <= metrics.viewportWidth + 1,
        `390px ${theme} banner right edge must fit inside viewport`,
      );
      for (const action of metrics.actions) {
        assert.ok(
          action.width > 0 && action.height >= 20,
          `390px ${theme} action button ${action.testId} visible`,
        );
        if (
          action.testId === 'failed-send-queue' ||
          action.testId === 'failed-send-retry' ||
          action.testId === 'failed-send-dismiss'
        ) {
          assert.ok(
            action.height >= 34,
            `390px ${theme} primary/secondary button ${action.testId} touch target (${action.height}px)`,
          );
        }
        assert.ok(
          action.right <= metrics.viewportWidth + 1,
          `390px ${theme} action button ${action.testId} must not clip past viewport`,
        );
      }
    }

    // Intercept POST /messages to verify 1-click "改为排队发送" sends `{ mode: 'queue' }` WITHOUT `turnId`!
    const queuedPayloads: Array<{ delivery?: { mode?: string; turnId?: string } }> = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/messages')) {
        try {
          queuedPayloads.push(JSON.parse(req.postData() ?? '{}'));
        } catch {
          // ignore non-JSON
        }
      }
    });

    await queueBtn.click();
    await banner.waitFor({ state: 'hidden' });
    assert.equal((await replyInput.textContent())?.trim() ?? '', '');
    assert.ok(
      queuedPayloads.some(
        (payload) => payload.delivery?.mode === 'queue' && payload.delivery.turnId === undefined,
      ),
      `1-click queue escape MUST send daemon-side { mode: 'queue' } without turnId, got: ${JSON.stringify(queuedPayloads)}`,
    );

    const detailAfterQueue = await apiClient.read(publicId);
    assert.ok(
      (detailAfterQueue.queuedMessages ?? []).some((item) =>
        item.text.includes('双队列下需要排队脱困的消息'),
      ),
      'queued message must appear in authoritative daemon queue',
    );

    releaseHeldSend?.();
    await backgroundSteer;
    assert.deepEqual(pageErrors, []);
  },
);
