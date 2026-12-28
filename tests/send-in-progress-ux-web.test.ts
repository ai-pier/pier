import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { type Adapter, type Message, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  buildCancelledInProgressFailedSend,
  buildFailedSendRecord,
  isDeliveryUnknownError,
  shouldKeepRequestIdOnFailure,
} from '../apps/web/src/composer-failed-send.ts';
import { parseFailedSend } from '../apps/web/src/draft-schema.ts';
import {
  SEND_IN_PROGRESS_CODE,
  formatSendInProgressSummary,
  isSameOperationInProgressError,
} from '../apps/web/src/send-in-progress-details.ts';

test('frontend failure classification: sameOperation 409 send_in_progress retains requestId while other-operation 409 releases it', () => {
  const sameOpErr = new PierClientError(
    SEND_IN_PROGRESS_CODE,
    '这条消息正在等待引擎接收，请勿重复发送',
    409,
    'req-same-1',
    {
      activeOperation: {
        operationId: 'req-same-1',
        sameOperation: true,
        kind: 'message',
        deliveryMode: 'steer',
        startedAt: '2026-12-28T14:43:00.000Z',
        elapsedMs: 42_000,
      },
    },
  );
  assert.equal(isSameOperationInProgressError(sameOpErr), true);
  assert.equal(isDeliveryUnknownError(sameOpErr), false);
  assert.equal(shouldKeepRequestIdOnFailure(sameOpErr), true);

  const sameRecord = buildFailedSendRecord(sameOpErr, 'zh', 'req-same-1');
  assert.equal(sameRecord.code, SEND_IN_PROGRESS_CODE);
  assert.equal(sameRecord.sendInProgress?.activeOperation.sameOperation, true);
  assert.equal(sameRecord.sendInProgress?.activeOperation.deliveryMode, 'steer');
  const reparsed = parseFailedSend(JSON.parse(JSON.stringify(sameRecord)));
  assert.equal(reparsed?.sendInProgress?.activeOperation.sameOperation, true);
  assert.equal(reparsed?.sendInProgress?.activeOperation.operationId, 'req-same-1');

  const zhSameSummary = formatSendInProgressSummary(sameRecord.sendInProgress, false);
  assert.match(zhSameSummary, /这条消息正在等待引擎接收/);
  assert.match(zhSameSummary, /42 秒/);
  const enSameSummary = formatSendInProgressSummary(sameRecord.sendInProgress, true);
  assert.match(enSameSummary, /waiting for the engine to accept it/i);
  assert.match(enSameSummary, /42s/);

  const otherOpErr = new PierClientError(
    SEND_IN_PROGRESS_CODE,
    '这段会话正在处理另一次操作',
    409,
    'req-new-2',
    {
      activeOperation: {
        operationId: 'req-old-1',
        sameOperation: false,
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

  const cancelled = buildCancelledInProgressFailedSend(
    { kind: 'message', recordedAt: new Date(Date.now() - 12_000).toISOString() },
    'zh',
    'req-cancelled-1',
  );
  assert.equal(cancelled.fromCancelledPending, true);
  assert.equal(cancelled.sendInProgress?.activeOperation.sameOperation, true);
  assert.match(cancelled.message, /原消息已在服务端等待引擎接收/);
});

test(
  'Chromium E2E: cancelled long steer reconciles automatically without double-send, other-op 409 offers 1-click queue escape, and 390px light/dark renders without overflow',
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
        };
      },
      async send(id, text, _images, _settings, context) {
        deliveredTexts.push(text);
        if (holdNextSend) {
          holdNextSend = false;
          await new Promise<void>((resolveSend) => {
            releaseHeldSend = resolveSend;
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
    await replyInput.waitFor();

    // ---- Scenario 1: Cancel an in-flight steer that is still `submitted` on the server ----
    holdNextSend = true;
    await replyInput.fill('oge 长耗时插入消息');
    await page.getByTestId('send').click();

    // Wait for pending preview and click Cancel while server holds the steer send
    const cancelBtn = page.getByTestId('submission-cancel');
    await cancelBtn.waitFor();
    await cancelBtn.click();

    // Composer should reconcile `/api/operations/:id` -> `submitted`, show gentle info banner
    // WITHOUT a blind retry button, and keep draft locked against double-send.
    const banner = page.getByTestId('failed-send-banner');
    await banner.waitFor();
    await page.getByTestId('failed-send-reason').waitFor();
    const bannerText = await page.getByTestId('failed-send-reason').textContent();
    assert.match(bannerText ?? '', /等待引擎接收/);
    assert.equal(await page.getByTestId('failed-send-retry').count(), 0);
    await page.getByTestId('failed-send-refresh-status').waitFor();

    // Release the held server send -> polling reconciles `completed` and clears draft + banner automatically!
    assert.ok(releaseHeldSend, 'server must have received the first steer send');
    releaseHeldSend();
    await banner.waitFor({ state: 'hidden' });
    assert.equal((await replyInput.textContent())?.trim() ?? '', '');
    assert.deepEqual(deliveredTexts, ['oge 长耗时插入消息']);

    // ---- Scenario 2: Another operation holds the lock -> 409 send_in_progress -> 1-click "改为排队发送" ----
    holdNextSend = true;
    const backgroundReqId = randomUUID();
    const backgroundSteer = apiClient.send(publicId, '外部在途 steer', backgroundReqId, {
      delivery: { mode: 'steer', turnId: 'turn-running-1' },
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 60));

    await replyInput.fill('需要排队脱困的消息');
    await page.getByTestId('send').click();

    // Hits 409 send_in_progress (sameOperation: false) -> shows "改为排队发送" + "稍后重试"
    await banner.waitFor();
    const otherBannerText = await page.getByTestId('failed-send-reason').textContent();
    assert.match(otherBannerText ?? '', /上一条消息正在等待引擎接收/);
    const queueBtn = page.getByTestId('failed-send-queue');
    await queueBtn.waitFor();
    await page.getByTestId('failed-send-retry').waitFor();

    // ---- Scenario 3: 390px narrow mobile layout in light & dark themes (zero horizontal overflow) ----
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

    // Click "改为排队发送" -> bypasses journal lock -> 200 OK queued, draft & banner cleared!
    await queueBtn.click();
    await banner.waitFor({ state: 'hidden' });
    assert.equal((await replyInput.textContent())?.trim() ?? '', '');

    // Verify queued item exists in daemon queue
    const detailAfterQueue = await apiClient.read(publicId);
    assert.ok(
      (detailAfterQueue.queuedMessages ?? []).some((item) =>
        item.text.includes('需要排队脱困的消息'),
      ),
      'queued message must appear in authoritative daemon queue',
    );

    // Clean up background held steer
    releaseHeldSend?.();
    await backgroundSteer;
    assert.deepEqual(pageErrors, []);
  },
);
