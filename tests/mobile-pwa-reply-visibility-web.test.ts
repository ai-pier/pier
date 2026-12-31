import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import type {
  Activity,
  Adapter,
  Detail,
  Message,
  NativeChange,
  NativeSession,
  TurnSummary,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { projectSubmissions, type SubmissionInputEntry } from '../apps/web/src/submission/index.ts';

const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));
const iso = (ms: number) => new Date(ms).toISOString();

async function listSentDraftKeys(page: Page, sessionId: string): Promise<string[]> {
  return page.evaluate((sid) => {
    const rawMarker = `sent:${sid}:`;
    const encMarker = `sent:${encodeURIComponent(sid)}:`;
    return Object.keys(localStorage).filter(
      (k) => k.startsWith('ai-pier.draft.') && (k.includes(rawMarker) || k.includes(encMarker)),
    );
  }, sessionId);
}

async function waitForZeroSentDrafts(page: Page, sessionId: string): Promise<void> {
  await page.waitForFunction((sid) => {
    const rawMarker = `sent:${sid}:`;
    const encMarker = `sent:${encodeURIComponent(sid)}:`;
    return (
      Object.keys(localStorage).filter(
        (k) => k.startsWith('ai-pier.draft.') && (k.includes(rawMarker) || k.includes(encMarker)),
      ).length === 0
    );
  }, sessionId);
}

async function assertElementInViewport(page: Page, selector: string, label: string): Promise<void> {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box, `${label}: expected boundingBox`);
  const vp = page.viewportSize();
  assert.ok(vp, `${label}: expected viewportSize`);
  assert.ok(
    box.y + box.height > 0 && box.y < vp.height,
    `${label}: expected visible inside 0..${vp.height}, got y=${box.y.toFixed(1)}, h=${box.height.toFixed(1)}`,
  );
}

test(
  'Mobile PWA 390px E2E (light & dark): watchdog coexistence retires ghost pending & stale copies, preserves undelivered drafts, handles consecutive same-text prompts, and recovers after reload/reconnect',
  { timeout: 120_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-mobile-pwa-reply-'));
    const nativeId = 'mobile-pwa-watchdog-session';
    // Keep all seeded turns within < 120s of Date.now() so settlement is proven via Rule 2b
    // (findSettledRepliedUserMessageMatch) rather than cold-restart legacy fallback (> 120s).
    const baseAt = Date.now() - 75_000;
    const batch27At = baseAt - 20_000;
    const batch29At = baseAt - 15_000;
    const batch30At = baseAt - 10_000;
    const batchReplyAt = baseAt - 5_000;
    const peerAt = baseAt;
    const peerPendingAt = baseAt + 200;
    const askAt = baseAt + 30_000;
    const askPendingAt = askAt + 900;
    const askReplyAt = askAt + 14_000;
    const wakeAt = askAt + 25_000;
    const wakeReplyAt = wakeAt + 12_000;
    const batch27RequestId = 'efcaa010-d49a-49a7-bc60-e7531cdf3a13';
    const firstAskRequestId = 'ace331ec-d49a-49a7-bc60-e7531cdf3a13';

    const watchdogWaiting: NonNullable<Activity['waiting']> = [
      {
        kind: 'task',
        count: 1,
        label: 'Watchdog tick: monitor background verification shards',
        since: iso(askAt - 60_000),
        id: `${nativeId}/task-watchdog`,
      },
    ];

    let activity: Activity = {
      state: 'running',
      since: iso(peerPendingAt),
      waiting: watchdogWaiting,
    };
    let steerableTurnId: string | undefined = 'pending-74bef5f6';
    let messages: Message[] = [
      // Boundary 3: consecutive user-only turns drained together sharing turn-23930's reply.
      {
        id: 'turn-23927/step-23927',
        turnId: 'turn-23927',
        sourceMessageId: 'step-23927',
        role: 'user',
        text: '有进展了吗',
        at: iso(batch27At),
      },
      {
        id: 'turn-23929/step-23929',
        turnId: 'turn-23929',
        sourceMessageId: 'step-23929',
        role: 'user',
        text: '顺便同步状态',
        at: iso(batch29At),
      },
      {
        id: 'turn-23930/step-23930',
        turnId: 'turn-23930',
        sourceMessageId: 'step-23930',
        role: 'user',
        text: '一起汇总下',
        at: iso(batch30At),
      },
      {
        id: 'turn-23930/step-23948',
        turnId: 'turn-23930',
        role: 'assistant',
        phase: 'final_answer',
        text: '已合并答复前面全部排队输入。',
        at: iso(batchReplyAt),
      },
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
        text: '已并入故障记录并持续跟进。',
        at: iso(peerAt + 18_000),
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
        text: '已经完全恢复正常执行了！后台回归验证正在稳步推进。',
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
        text: '最新巡检结论：全部验证分片运行正常。',
        at: iso(wakeReplyAt),
      },
      // Reproduces the exact :4477 ghost trailing provisional turns pushing real replies off-screen.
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
        sourceMessageId: firstAskRequestId,
        role: 'user',
        text: '目前你恢复执行了吗',
        at: iso(askPendingAt),
        provisional: true,
      },
    ];
    let turns: TurnSummary[] = [
      { id: 'turn-23927', status: 'completed', startedAt: iso(batch27At) },
      { id: 'turn-23929', status: 'completed', startedAt: iso(batch29At) },
      {
        id: 'turn-23930',
        status: 'completed',
        startedAt: iso(batch30At),
        completedAt: iso(batchReplyAt),
      },
      {
        id: 'turn-23949',
        status: 'completed',
        startedAt: iso(peerAt),
        completedAt: iso(peerAt + 18_000),
      },
      {
        id: 'turn-23959',
        status: 'completed',
        startedAt: iso(askAt),
        completedAt: iso(askReplyAt),
      },
      {
        id: 'turn-23963',
        status: 'completed',
        startedAt: iso(wakeAt),
        completedAt: iso(wakeReplyAt),
      },
      { id: 'pending-1788b66f', status: 'running', startedAt: iso(peerPendingAt) },
      { id: 'pending-74bef5f6', status: 'running', startedAt: iso(askPendingAt) },
    ];

    let sendCount = 0;
    let holdSecondSameTextAsPending = false;
    let heldSecondRequest: { reqId: string; text: string; sentAt: number } | undefined;
    let publish!: (change: NativeChange) => void;

    const sessionObj = (): NativeSession => ({
      nativeId,
      title: '移动 PWA 验收主控',
      cwd: state,
      updatedAt: iso(Date.now()),
      activity,
    });

    const adapter: Adapter = {
      agent: 'agy-app',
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
          turns: turns.slice(),
          ...(steerableTurnId ? { steerableTurnId } : {}),
        };
      },
      async send(id, text, _images, _settings, context) {
        const reqId = context?.requestId ?? randomUUID();
        const now = Date.now();
        sendCount += 1;

        if (holdSecondSameTextAsPending && text.trim() === '继续推进') {
          // Hold the second consecutive identical prompt as provisional only (not yet committed).
          heldSecondRequest = { reqId, text, sentAt: now };
          const pendingTurnId = `pending-dup-${sendCount}`;
          messages.push({
            id: `${pendingTurnId}/user`,
            turnId: pendingTurnId,
            sourceMessageId: reqId,
            role: 'user',
            text,
            at: iso(now),
            provisional: true,
          });
          turns.push({ id: pendingTurnId, status: 'running', startedAt: iso(now) });
          activity = { state: 'running', since: iso(now), waiting: watchdogWaiting };
          steerableTurnId = pendingTurnId;
          publish({ nativeId: id, scope: 'messages' });
          return { nativeId: id, clientMessageId: reqId };
        }

        // Simulate a non-proving runtime with active watchdog: commits user + final_answer
        // WITHOUT echoing sourceMessageId, while keeping turn.status='running' and watchdog running.
        const turnId = `turn-live-${sendCount}`;
        const replyText =
          text.trim() === '继续推进'
            ? `同文回复 #${sendCount}：第一问已独立完成。`
            : `后台任务并存回复 #${sendCount}：已收到「${text.trim()}」并完整作答。`;
        messages.push(
          {
            id: `${turnId}/user`,
            turnId,
            role: 'user',
            text,
            at: iso(now - 50),
          },
          {
            id: `${turnId}/reply`,
            turnId,
            role: 'assistant',
            phase: 'final_answer',
            text: replyText,
            at: iso(now),
          },
        );
        turns.push({
          id: turnId,
          status: text.trim() === '继续推进' ? 'completed' : 'running',
          startedAt: iso(now - 50),
          ...(text.trim() === '继续推进' ? { completedAt: iso(now) } : {}),
        });
        activity =
          text.trim() === '继续推进'
            ? { state: 'idle' }
            : { state: 'running', since: iso(now), waiting: watchdogWaiting };
        steerableTurnId = text.trim() === '继续推进' ? undefined : turnId;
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

    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      locale: 'zh-CN',
    });
    page.setDefaultTimeout(12_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Seed auth token, the replied steer drafts matching both the Boundary 3 batch turn (`有进展了吗`)
    // and `目前你恢复执行了吗`, plus an active unsent composer draft to prove unsent drafts are never clobbered.
    await page.addInitScript(
      ({ token, sid, batchReqId, batchSentAt, reqId, sentAt }) => {
        sessionStorage.setItem('ai-pier.token', token);
        if (!sessionStorage.getItem('__pier_mobile_seeded')) {
          sessionStorage.setItem('__pier_mobile_seeded', '1');
          localStorage.setItem(
            `ai-pier.draft.sent:${sid}:${batchReqId}`,
            JSON.stringify({
              requestId: batchReqId,
              text: '有进展了吗',
              receiptClientId: batchReqId,
              deliveryMode: 'steer',
              submittedAt: batchSentAt,
              acceptedAt: batchSentAt + 200,
            }),
          );
          localStorage.setItem(
            `ai-pier.draft.sent:${sid}:${reqId}`,
            JSON.stringify({
              requestId: reqId,
              text: '目前你恢复执行了吗',
              receiptClientId: reqId,
              deliveryMode: 'steer',
              submittedAt: sentAt,
              acceptedAt: sentAt + 200,
            }),
          );
          localStorage.setItem(
            `ai-pier.draft.${sid}`,
            JSON.stringify({ text: '真实未发草稿保留测试' }),
          );
        }
      },
      {
        token: journal.token,
        sid: sessionId,
        batchReqId: batch27RequestId,
        batchSentAt: batch27At,
        reqId: firstAskRequestId,
        sentAt: askAt,
      },
    );

    // 1. 390px Light & Dark verification of the exact 22:26 incident + watchdog coexistence.
    await page.goto(`${baseUrl}/?lang=zh#session=${encodeURIComponent(sessionId)}`);
    const transcript = page.getByTestId('transcript');
    await transcript.locator('[data-message-id="turn-23959/step-23962"]').waitFor({
      state: 'visible',
    });
    await transcript.locator('[data-message-id="turn-23963/step-23969"]').waitFor({
      state: 'visible',
    });

    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => {
        localStorage.setItem('ai-pier.theme', value);
        document.documentElement.setAttribute('data-theme', value);
      }, theme);
      await page.reload();
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await transcript.locator('[data-message-id="turn-23963/step-23969"]').waitFor({
        state: 'visible',
      });

      // Wait for confirmed sentDraft to auto-settle -> zero stale local copy banner.
      await waitForZeroSentDrafts(page, sessionId);
      assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);
      assert.equal(await transcript.getByTestId('submission-unconfirmed').count(), 0);

      // Ghost pending bubbles must not exist and `目前你恢复执行了吗` appears exactly once.
      assert.equal(
        await transcript.locator('[data-message-id="pending-74bef5f6/user"]').count(),
        0,
      );
      assert.equal(
        await transcript.locator('[data-message-id="pending-1788b66f/user"]').count(),
        0,
      );
      assert.equal(await transcript.getByText('目前你恢复执行了吗').count(), 1);

      // Exact chronological DOM order: 22:23 ask -> 22:23:21 full reply -> 22:26:12 latest reply.
      const orderOk = await transcript.evaluate((root) => {
        const ids = [...root.querySelectorAll('[data-message-id]')].map((el) =>
          el.getAttribute('data-message-id'),
        );
        const iAsk = ids.indexOf('turn-23959/step-23959');
        const iReply = ids.indexOf('turn-23959/step-23962');
        const iWakeReply = ids.indexOf('turn-23963/step-23969');
        return iAsk >= 0 && iReply > iAsk && iWakeReply > iReply;
      });
      assert.equal(orderOk, true, `${theme}: replies must follow prompt in chronological order`);

      // Latest replies must actually be inside the 390px mobile viewport (not pushed off-screen!).
      await assertElementInViewport(
        page,
        '[data-testid="transcript"] [data-message-id="turn-23963/step-23969"]',
        `${theme} 390px latest reply`,
      );
      await assertElementInViewport(
        page,
        '[data-testid="transcript"] [data-message-id="turn-23959/step-23962"]',
        `${theme} 390px 22:23:21 reply`,
      );

      // Watchdog waiting line remains visible while false `本轮用时` disappears!
      assert.equal(await page.getByText('本轮用时').count(), 0);
      assert.ok(
        (await page.getByText(/Watchdog tick/).count()) >= 1,
        `${theme} 390px: watchdog waiting status must remain visible`,
      );

      // Genuine editable composer draft must NEVER be wiped by stale-copy reconciliation.
      const composerDraftText = (await page.getByTestId('reply-input').textContent())?.trim() ?? '';
      assert.equal(composerDraftText, '真实未发草稿保留测试');

      // Zero horizontal overflow on 390px mobile viewport.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${theme} 390px horizontal overflow: ${overflow}px`);
    }

    // 1b. Verify a genuinely unlanded local sentDraft (never matched in transcript) is NEVER deleted.
    await page.evaluate(
      ({ sid, sentAt }) => {
        localStorage.setItem(
          `ai-pier.draft.sent:${sid}:req-true-undelivered`,
          JSON.stringify({
            requestId: 'req-true-undelivered',
            text: '真正未送达待发消息',
            receiptClientId: 'req-true-undelivered',
            deliveryMode: 'steer',
            submittedAt: sentAt,
            acceptedAt: sentAt + 100,
          }),
        );
      },
      { sid: sessionId, sentAt: askAt - 30_000 },
    );
    await page.reload();
    const unlinkedBanner = transcript.getByTestId('unlinked-copies');
    await unlinkedBanner.waitFor({ state: 'visible' });
    // Clear it manually so subsequent live-send scenarios start clean.
    await unlinkedBanner.locator('.flow-sync-toggle').click();
    await unlinkedBanner.getByTestId('unlinked-copy-remove').click();
    await unlinkedBanner.waitFor({ state: 'detached' });

    // 2. Live send during active Watchdog coexistence (final_answer lands while turn/activity stays running).
    //    Set server into active watchdog+running state first and wait for the UI to enter steer mode.
    messages = messages.filter((m) => !m.provisional);
    turns = turns.filter((t) => !t.id.startsWith('pending-'));
    activity = { state: 'running', since: iso(Date.now() - 5_000), waiting: watchdogWaiting };
    steerableTurnId = 'turn-23963';
    publish({ nativeId, scope: 'messages' });

    const directToggle = page.getByTestId('composer-delivery-direct');
    await directToggle.waitFor({ state: 'visible' });
    if ((await directToggle.getAttribute('aria-pressed')) !== 'true') {
      await directToggle.click();
    }

    const replyInput = page.getByTestId('reply-input');
    await replyInput.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await replyInput.fill('后台并存期间的新提问');
    await page.getByTestId('send').click();

    await transcript.locator('[data-message-id="turn-live-1/reply"]').waitFor({ state: 'visible' });
    await assertElementInViewport(
      page,
      '[data-testid="transcript"] [data-message-id="turn-live-1/reply"]',
      '390px watchdog live reply',
    );
    await waitForZeroSentDrafts(page, sessionId);
    assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);
    assert.equal(
      await transcript
        .locator('[data-role="user"]')
        .filter({ hasText: '后台并存期间的新提问' })
        .count(),
      1,
    );

    // 3. Consecutive identical prompts ("同文连续两问"):
    //    Prompt #1 commits and replies; prompt #2 (exact same text) stays pending across a full reload
    //    and MUST NOT be falsely merged/dropped by prompt #1's reply; then commits with reply #2.
    await directToggle.waitFor({ state: 'visible' });
    if ((await directToggle.getAttribute('aria-pressed')) !== 'true') {
      await directToggle.click();
    }
    await replyInput.fill('继续推进');
    await page.getByTestId('send').click();
    await transcript.locator('[data-message-id="turn-live-2/reply"]').waitFor({ state: 'visible' });
    await waitForZeroSentDrafts(page, sessionId);

    // Wait until browser reflects idle state from Prompt #1 so Prompt #2 sends directly (not queued).
    await directToggle.waitFor({ state: 'detached' });

    holdSecondSameTextAsPending = true;
    await replyInput.fill('继续推进');
    await page.getByTestId('send').click();
    await transcript.locator('[data-message-id="pending-dup-3/user"]').waitFor({
      state: 'visible',
    });
    // Wait for send HTTP ACK + settleDraft to persist the local sent copy before reloading.
    await page.waitForFunction((sid) => {
      const rawMarker = `sent:${sid}:`;
      const encMarker = `sent:${encodeURIComponent(sid)}:`;
      return (
        Object.keys(localStorage).filter(
          (k) => k.startsWith('ai-pier.draft.') && (k.includes(rawMarker) || k.includes(encMarker)),
        ).length === 1
      );
    }, sessionId);
    assert.equal(
      await transcript.locator('[data-role="user"]').filter({ hasText: '继续推进' }).count(),
      2,
    );

    // Full page reload while prompt #2 is still provisional (clears in-memory submission baseline!).
    await page.reload();
    await transcript.locator('[data-message-id="pending-dup-3/user"]').waitFor({
      state: 'visible',
    });
    assert.equal(
      await transcript.locator('[data-role="user"]').filter({ hasText: '继续推进' }).count(),
      2,
      'Second identical prompt must survive reload without merging into first turn',
    );
    assert.equal(
      (await listSentDraftKeys(page, sessionId)).length,
      1,
      'Unreplied second identical prompt keeps its local copy until its own reply lands',
    );

    // Now commit prompt #2 and its own reply (without echoing sourceMessageId, leaving pending-dup-3 stale).
    assert.ok(heldSecondRequest);
    const secondCommitAt = heldSecondRequest.sentAt + 200;
    messages.push(
      {
        id: 'turn-live-3/user',
        turnId: 'turn-live-3',
        role: 'user',
        text: '继续推进',
        at: iso(secondCommitAt),
      },
      {
        id: 'turn-live-3/reply',
        turnId: 'turn-live-3',
        role: 'assistant',
        phase: 'final_answer',
        text: '同文回复 #3：第二问已独立完成。',
        at: iso(secondCommitAt + 1_200),
      },
    );
    turns.push({
      id: 'turn-live-3',
      status: 'completed',
      startedAt: iso(secondCommitAt),
      completedAt: iso(secondCommitAt + 1_200),
    });
    publish({ nativeId, scope: 'messages' });

    await transcript.locator('[data-message-id="turn-live-3/reply"]').waitFor({ state: 'visible' });
    assert.equal(await transcript.locator('[data-message-id="pending-dup-3/user"]').count(), 0);
    assert.equal(
      await transcript.locator('[data-role="user"]').filter({ hasText: '继续推进' }).count(),
      2,
    );
    await waitForZeroSentDrafts(page, sessionId);
    assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);

    // 4. Disconnect / reconnect recovery: simulate network drop & SSE reconnect while a new reply lands.
    let blockEvents = true;
    await page.route('**/api/events**', async (route) => {
      if (blockEvents) {
        await route.abort('internetdisconnected');
        return;
      }
      await route.continue();
    });

    // Drop browser offline, push a new turn on backend, then come back online and restore SSE.
    await page.context().setOffline(true);
    const reconnectAt = Date.now();
    messages = messages.filter((m) => !m.provisional);
    turns = turns.filter((t) => !t.id.startsWith('pending-'));
    messages.push(
      {
        id: 'turn-reconnect/user',
        turnId: 'turn-reconnect',
        role: 'user',
        text: '断网重连后检查',
        at: iso(reconnectAt),
      },
      {
        id: 'turn-reconnect/reply',
        turnId: 'turn-reconnect',
        role: 'assistant',
        phase: 'final_answer',
        text: '重连恢复后最新完整回复可见。',
        at: iso(reconnectAt + 600),
      },
    );
    turns.push({
      id: 'turn-reconnect',
      status: 'completed',
      startedAt: iso(reconnectAt),
      completedAt: iso(reconnectAt + 600),
    });
    activity = { state: 'idle', waiting: watchdogWaiting };
    steerableTurnId = undefined;

    blockEvents = false;
    await page.context().setOffline(false);
    publish({ nativeId, scope: 'messages' });

    await transcript.locator('[data-message-id="turn-reconnect/reply"]').waitFor({
      state: 'visible',
      timeout: 15_000,
    });
    await assertElementInViewport(
      page,
      '[data-testid="transcript"] [data-message-id="turn-reconnect/reply"]',
      '390px reconnect recovery reply',
    );
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);

test('Web Boundary 3: consecutive user-only turns sharing a trailing batch reply settle cleanly while failing closed on running commentary, failed turns, and system wakeups', () => {
  const sid = 'agy-app.e2e.boundary3';
  const base = Date.UTC(2026, 11, 31, 13, 59, 33, 0);
  const t27 = base;
  const t28 = base + 582_000;
  const t29 = t28 + 13_000;
  const t30 = base + 982_000;
  const replyAt = t30 + 159_000;

  const req27 = 'efcaa010-1111-4111-8111-111111111111';
  const req29 = 'efcaa010-2222-4222-8222-222222222222';
  const sends = new Map<string, SubmissionInputEntry>([
    [
      req27,
      {
        outgoing: { requestId: req27, text: '有进展了吗' },
        status: 'success',
        at: t27,
        acceptedAt: t27 + 200,
        clientId: req27,
        deliveryMode: 'steer',
        stored: false,
        hasLiveMutation: true,
      },
    ],
    [
      req29,
      {
        outgoing: { requestId: req29, text: '顺便看下日志' },
        status: 'success',
        at: t29,
        acceptedAt: t29 + 180,
        clientId: req29,
        deliveryMode: 'steer',
        stored: false,
        hasLiveMutation: true,
      },
    ],
  ]);

  const makeDetail = (
    messages: Message[],
    turns: TurnSummary[],
    activity: Activity = {
      state: 'running',
      since: iso(t30),
      waiting: [{ kind: 'task', count: 1, label: 'Watchdog tick', since: iso(t27) }],
    },
  ): Detail => ({
    session: {
      id: sid,
      nativeId: 'boundary3',
      agent: 'agy-app',
      title: 'Boundary 3',
      cwd: '/tmp/workspace',
      updatedAt: iso(replyAt),
      activity,
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages,
    turns,
  });

  const project = (detail: Detail, sendMap = sends, now = replyAt + 5_000) =>
    projectSubmissions({
      sessionId: sid,
      scopeEpoch: 1,
      detail,
      detailUpdatedAt: now,
      sends: sendMap,
      localImages: new Map(),
      decodedKeys: new Set(),
      baselines: new Map(),
      monotonicStages: new Map(),
      canCompose: true,
      now,
      resolvePreviewUrl: () => '',
      onNativeImageReady: () => {},
      onCancelPending: () => {},
      onRestoreCopy: () => {},
      onRemoveCopy: () => {},
    });

  const batchUsers: Message[] = [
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
      text: '<pier-peer-message replyMode="none">\n跨会话通知\n</pier-peer-message>\n\n分片汇报',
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
      text: '汇总一下',
      at: iso(t30),
    },
  ];

  // 1. Fail-closed while trailing turn-23930 is still running with ONLY commentary (no final_answer yet),
  //    even though turn-23927/28/29 have turn.status = 'completed'.
  const commentaryOnly = project(
    makeDetail(
      [
        ...batchUsers,
        {
          id: 'turn-23930/step-23931',
          turnId: 'turn-23930',
          role: 'assistant',
          phase: 'commentary',
          text: '正在汇总前面几条消息...',
          at: iso(t30 + 5_000),
        },
      ],
      [
        { id: 'turn-23927', status: 'completed', startedAt: iso(t27) },
        { id: 'turn-23928', status: 'completed', startedAt: iso(t28) },
        { id: 'turn-23929', status: 'completed', startedAt: iso(t29) },
        { id: 'turn-23930', status: 'running', startedAt: iso(t30) },
      ],
    ),
  );
  assert.deepEqual(commentaryOnly.settledRequestIds, []);

  // 2. Positive: once turn-23930 emits final_answer, BOTH turn-23927 and turn-23929 strong-steer drafts
  //    settle cleanly even while Watchdog keeps session.activity.state === 'running'.
  const settledBatch = project(
    makeDetail(
      [
        ...batchUsers,
        {
          id: 'turn-23930/step-23948',
          turnId: 'turn-23930',
          role: 'assistant',
          phase: 'final_answer',
          text: '已完整回复全部四条排队消息。',
          at: iso(replyAt),
        },
      ],
      [
        { id: 'turn-23927', status: 'completed', startedAt: iso(t27) },
        { id: 'turn-23928', status: 'completed', startedAt: iso(t28) },
        { id: 'turn-23929', status: 'completed', startedAt: iso(t29) },
        { id: 'turn-23930', status: 'running', startedAt: iso(t30) },
      ],
    ),
  );
  assert.deepEqual(settledBatch.settledRequestIds, [req27, req29]);
  assert.equal(settledBatch.unconfirmed.length, 0);
  assert.equal(settledBatch.copies.length, 0);
  assert.equal(settledBatch.pending.length, 0);

  // 3. Fail-closed when turn-23927 itself failed/interrupted -> must NOT cross into turn-23930.
  const failedFirstTurn = project(
    makeDetail(
      [
        ...batchUsers,
        {
          id: 'turn-23930/step-23948',
          turnId: 'turn-23930',
          role: 'assistant',
          phase: 'final_answer',
          text: '已回复后续轮次。',
          at: iso(replyAt),
        },
      ],
      [
        { id: 'turn-23927', status: 'failed', startedAt: iso(t27) },
        { id: 'turn-23928', status: 'completed', startedAt: iso(t28) },
        { id: 'turn-23929', status: 'completed', startedAt: iso(t29) },
        {
          id: 'turn-23930',
          status: 'completed',
          startedAt: iso(t30),
          completedAt: iso(replyAt),
        },
      ],
      { state: 'idle' },
    ),
  );
  assert.deepEqual(
    failedFirstTurn.settledRequestIds,
    [req29],
    'Failed turn-23927 must not cross to turn-23930 while healthy turn-23929 still settles',
  );

  // 4. Fail-closed when a systemWakeup notice intervenes between user-only turn and later reply.
  const reqWake = 'efcaa010-3333-4333-8333-333333333333';
  const wakeBlocked = project(
    makeDetail(
      [
        { id: 'turn-10/u', turnId: 'turn-10', role: 'user', text: '先记一下', at: iso(t30) },
        {
          id: 'turn-11/wake',
          turnId: 'turn-11',
          role: 'system',
          presentation: { kind: 'notice', title: '后台任务唤醒' },
          text: '后台任务唤醒',
          at: iso(t30 + 2_000),
        },
        {
          id: 'turn-11/a',
          turnId: 'turn-11',
          role: 'assistant',
          phase: 'final_answer',
          text: '后台任务回报',
          at: iso(t30 + 5_000),
        },
      ],
      [
        { id: 'turn-10', status: 'completed', startedAt: iso(t30) },
        {
          id: 'turn-11',
          status: 'completed',
          startedAt: iso(t30 + 2_000),
          completedAt: iso(t30 + 5_000),
        },
      ],
      { state: 'idle' },
    ),
    new Map([
      [
        reqWake,
        {
          outgoing: { requestId: reqWake, text: '先记一下' },
          status: 'success',
          at: t30,
          acceptedAt: t30 + 100,
          clientId: reqWake,
          deliveryMode: 'steer',
          stored: false,
          hasLiveMutation: true,
        },
      ],
    ]),
    t30 + 6_000,
  );
  assert.deepEqual(wakeBlocked.settledRequestIds, []);
  assert.equal(wakeBlocked.unconfirmed.length, 1);

  // 5. Same-text batch protection: two identical prompts in a batch settle 1-to-1 once replied,
  //    while a 3rd identical prompt sent AFTER the reply stays unsettled!
  const dup1 = 'dddddddd-1111-4111-8111-111111111111';
  const dup2 = 'dddddddd-2222-4222-8222-222222222222';
  const dup3 = 'dddddddd-3333-4333-8333-333333333333';
  const sameTextBatch = project(
    makeDetail(
      [
        { id: 'turn-50/u', turnId: 'turn-50', role: 'user', text: '继续', at: iso(t30) },
        { id: 'turn-51/u', turnId: 'turn-51', role: 'user', text: '继续', at: iso(t30 + 1_000) },
        {
          id: 'turn-51/a',
          turnId: 'turn-51',
          role: 'assistant',
          phase: 'final_answer',
          text: '已合并继续推进',
          at: iso(t30 + 3_000),
        },
      ],
      [
        { id: 'turn-50', status: 'completed', startedAt: iso(t30) },
        {
          id: 'turn-51',
          status: 'completed',
          startedAt: iso(t30 + 1_000),
          completedAt: iso(t30 + 3_000),
        },
      ],
      { state: 'idle' },
    ),
    new Map([
      [
        dup1,
        {
          outgoing: { requestId: dup1, text: '继续' },
          status: 'success',
          at: t30,
          acceptedAt: t30 + 50,
          clientId: dup1,
          deliveryMode: 'steer',
          stored: false,
          hasLiveMutation: true,
        },
      ],
      [
        dup2,
        {
          outgoing: { requestId: dup2, text: '继续' },
          status: 'success',
          at: t30 + 1_000,
          acceptedAt: t30 + 1_050,
          clientId: dup2,
          deliveryMode: 'steer',
          stored: false,
          hasLiveMutation: true,
        },
      ],
      [
        dup3,
        {
          outgoing: { requestId: dup3, text: '继续' },
          status: 'success',
          at: t30 + 4_500,
          acceptedAt: t30 + 4_550,
          clientId: dup3,
          deliveryMode: 'steer',
          stored: false,
          hasLiveMutation: true,
        },
      ],
    ]),
    t30 + 5_000,
  );
  assert.deepEqual(sameTextBatch.settledRequestIds, [dup1, dup2]);
  assert.equal(sameTextBatch.settledRequestIds.includes(dup3), false);
});

test(
  'Mobile PWA 390px golden timeline E2E: windowed recentTurns=4 with consecutive prompts, image-bearing pending, and Watchdog shows replies BEFORE pending TTL expiry and stays invariant after TTL removal',
  { timeout: 120_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-mobile-golden-2240-'));
    const nativeId = 'golden-timeline-2240';
    const baseAt = Date.now() - 80_000;
    const t49 = baseAt;
    const t59 = baseAt + 15_000;
    const t63 = baseAt + 30_000;
    const t70 = baseAt + 45_000; // image prompt
    const t89 = baseAt + 60_000;
    const askReqId = 'ace331ec-d49a-49a7-bc60-e7531cdf3a13';
    const imgReqId = '64575abe-d49a-49a7-bc60-e7531cdf3a13';

    const watchdogWaiting: NonNullable<Activity['waiting']> = [
      {
        kind: 'task',
        count: 1,
        label: 'Watchdog tick: monitor 22:26..22:40 shards',
        since: iso(t49),
        id: `${nativeId}/watchdog`,
      },
    ];

    const realTurns: TurnSummary[] = [
      {
        id: 'turn-23949',
        status: 'completed',
        startedAt: iso(t49),
        completedAt: iso(t49 + 5_000),
        previousRevision: 'rev-0',
      },
      {
        id: 'turn-23959',
        status: 'completed',
        startedAt: iso(t59),
        completedAt: iso(t59 + 8_000),
        previousRevision: 'rev-1',
      },
      {
        id: 'turn-23963',
        status: 'completed',
        startedAt: iso(t63),
        completedAt: iso(t63 + 8_000),
        previousRevision: 'rev-2',
      },
      {
        id: 'turn-23970',
        status: 'completed',
        startedAt: iso(t70),
        completedAt: iso(t70 + 9_000),
        previousRevision: 'rev-3',
      },
      {
        id: 'turn-23989',
        status: 'completed',
        startedAt: iso(t89),
        completedAt: iso(t89 + 6_000),
        previousRevision: 'rev-4',
      },
    ];

    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dcAAAAASUVORK5CYII=',
      'base64',
    );
    const nativeImgKey = 'a'.repeat(64);
    const pendingImgKey = 'b'.repeat(64);

    const realMessages: Message[] = [
      {
        id: 'turn-23949/step-23949',
        turnId: 'turn-23949',
        role: 'user',
        text: '22:19 跨会话诊断汇报',
        at: iso(t49),
      },
      {
        id: 'turn-23949/step-23952',
        turnId: 'turn-23949',
        role: 'assistant',
        phase: 'final_answer',
        text: '22:19 已并入故障记录。',
        at: iso(t49 + 5_000),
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
        text: '22:23:21 完整回复：已经完全恢复正常执行。',
        at: iso(t59 + 8_000),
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
        text: '22:26:12 完整回复：全部回归分片正常。',
        at: iso(t63 + 8_000),
      },
      {
        id: 'turn-23970/step-23970',
        turnId: 'turn-23970',
        role: 'user',
        text: '手机端看不到回复，附真机截图',
        at: iso(t70),
      },
      {
        id: 'turn-23970/step-23970/image-0',
        turnId: 'turn-23970',
        role: 'user',
        nativeType: 'userImage',
        text: 'pier-1798727343489-0-c36b90c2.png',
        at: iso(t70),
        presentation: {
          kind: 'attachment',
          name: 'pier-1798727343489-0-c36b90c2.png',
          mediaType: 'image/png',
          imageKey: nativeImgKey,
          imageSource: 'input',
        },
      },
      {
        id: 'turn-23970/step-23988',
        turnId: 'turn-23970',
        role: 'assistant',
        phase: 'final_answer',
        text: '22:31:03 带图提问完整回复：已定位并派修。',
        at: iso(t70 + 9_000),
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
        text: '22:33:30 最新巡检回复：持续推进中。',
        at: iso(t89 + 6_000),
      },
    ];

    // Phase 1: 3 runtime pending-* turns alive BEFORE 10m TTL expiry (eating 3/4 slots of recentTurns=4!).
    let pendingTurns: TurnSummary[] = [
      { id: 'pending-1788b66f', status: 'running', startedAt: iso(t49 + 300) },
      { id: 'pending-74bef5f6', status: 'running', startedAt: iso(t59 + 800) },
      { id: 'pending-64575abe', status: 'running', startedAt: iso(t70 + 700) },
    ];
    let pendingMessages: Message[] = [
      {
        id: 'pending-1788b66f/user',
        turnId: 'pending-1788b66f',
        sourceMessageId: '11111111-1111-4111-8111-111111111111',
        role: 'user',
        text: '22:19 跨会话诊断汇报',
        at: iso(t49 + 300),
        provisional: true,
      },
      {
        id: 'pending-74bef5f6/user',
        turnId: 'pending-74bef5f6',
        sourceMessageId: askReqId,
        role: 'user',
        text: '目前你恢复执行了吗',
        at: iso(t59 + 800),
        provisional: true,
      },
      {
        id: 'pending-64575abe/user',
        turnId: 'pending-64575abe',
        sourceMessageId: imgReqId,
        role: 'user',
        text: '手机端看不到回复，附真机截图',
        at: iso(t70 + 700),
        provisional: true,
      },
      {
        id: 'pending-64575abe/image-0',
        turnId: 'pending-64575abe',
        sourceMessageId: imgReqId,
        role: 'user',
        nativeType: 'userImage',
        text: 'mobile-shot.png',
        at: iso(t70 + 700),
        provisional: true,
        presentation: {
          kind: 'attachment',
          name: 'mobile-shot.png',
          mediaType: 'image/png',
          imageKey: pendingImgKey,
          imageSource: 'input',
        },
      },
    ];

    let publish!: (change: NativeChange) => void;
    const sessionObj = (): NativeSession => ({
      nativeId,
      title: '22:40 黄金时间线回归',
      cwd: state,
      updatedAt: iso(Date.now()),
      activity: {
        state: pendingTurns.length ? 'running' : 'idle',
        ...(pendingTurns.length ? { since: pendingTurns[0]!.startedAt } : {}),
        waiting: watchdogWaiting,
      },
    });

    const adapter: Adapter = {
      agent: 'agy-app',
      supportsTurnDelivery: true,
      supportsImageInput: true,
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
      async read(id, options) {
        if (id !== nativeId) throw new Error('not_found');
        const allTurns = [...realTurns, ...pendingTurns];
        const allMessages = [...realMessages, ...pendingMessages];
        const limit = options?.recentTurns;
        const startIdx = limit !== undefined ? Math.max(0, allTurns.length - limit) : 0;
        const selectedTurns = allTurns.slice(startIdx);
        const selectedIds = new Set(selectedTurns.map((turn) => turn.id));
        return {
          session: sessionObj(),
          access: { mode: 'reply' },
          messages: allMessages.filter((m) => m.turnId && selectedIds.has(m.turnId)),
          turns: selectedTurns,
          ...(pendingTurns.length ? { steerableTurnId: pendingTurns.at(-1)!.id } : {}),
          history: startIdx > 0 ? { before: `${nativeId}.${selectedTurns[0]!.id}` } : {},
        };
      },
      async readImage(id, key) {
        if (id !== nativeId || (key !== nativeImgKey && key !== pendingImgKey)) {
          throw new Error('not_found');
        }
        return tinyPng;
      },
      async send(id) {
        return { nativeId: id };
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

    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      locale: 'zh-CN',
    });
    page.setDefaultTimeout(12_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Seed phone local staged copy (distinct from runtime pending-*) + real unsent composer draft.
    await page.addInitScript(
      ({ token, sid, reqId, sentAt }) => {
        sessionStorage.setItem('ai-pier.token', token);
        if (!sessionStorage.getItem('__pier_golden_seeded')) {
          sessionStorage.setItem('__pier_golden_seeded', '1');
          localStorage.setItem(
            `ai-pier.draft.sent:${sid}:${reqId}`,
            JSON.stringify({
              requestId: reqId,
              text: '目前你恢复执行了吗',
              receiptClientId: reqId,
              deliveryMode: 'steer',
              submittedAt: sentAt,
              acceptedAt: sentAt + 200,
            }),
          );
          localStorage.setItem(
            `ai-pier.draft.${sid}`,
            JSON.stringify({ text: '真实草稿不被误清' }),
          );
        }
      },
      { token: journal.token, sid: sessionId, reqId: askReqId, sentAt: t59 },
    );

    await page.goto(`${baseUrl}/?lang=zh#session=${encodeURIComponent(sessionId)}`);
    const transcript = page.getByTestId('transcript');

    // 1. BEFORE pending-* TTL expiry: ALL real replies (22:23:21, 22:26:12, 22:31:03 image reply, 22:33:30)
    //    must ALREADY be present in DOM and latest replies visible inside the 390px viewport!
    await transcript.locator('[data-message-id="turn-23959/step-23962"]').waitFor({
      state: 'visible',
    });
    await transcript.locator('[data-message-id="turn-23970/step-23988"]').waitFor({
      state: 'visible',
    });
    await transcript.locator('[data-message-id="turn-23989/step-23995"]').waitFor({
      state: 'visible',
    });
    await assertElementInViewport(
      page,
      '[data-testid="transcript"] [data-message-id="turn-23989/step-23995"]',
      '390px latest reply BEFORE pending TTL expiry',
    );
    await assertElementInViewport(
      page,
      '[data-testid="transcript"] [data-message-id="turn-23970/step-23988"]',
      '390px image-turn reply BEFORE pending TTL expiry',
    );

    // Phone local staged copy auto-clears while unsent composer draft remains intact; zero ghost pending-*!
    await waitForZeroSentDrafts(page, sessionId);
    assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);
    assert.equal((await page.getByTestId('reply-input').textContent())?.trim(), '真实草稿不被误清');
    assert.equal(await transcript.locator('[data-message-id^="pending-"]').count(), 0);

    const readRenderedIds = () =>
      transcript.evaluate((root) =>
        [...root.querySelectorAll('[data-message-id]')].map(
          (el) => el.getAttribute('data-message-id') ?? '',
        ),
      );
    const idsBeforeTtl = await readRenderedIds();
    assert.ok(idsBeforeTtl.includes('turn-23959/step-23962'));
    assert.ok(idsBeforeTtl.includes('turn-23963/step-23969'));
    assert.ok(idsBeforeTtl.includes('turn-23970/step-23988'));
    assert.ok(idsBeforeTtl.includes('turn-23989/step-23995'));

    // 2. Simulate 22:33:13 (pending-74bef5f6) and 22:39:08 (pending-64575abe + image) 10m TTL removals:
    //    Zero jump, zero reordering, zero duplication, exact same reply IDs & order!
    pendingTurns = pendingTurns.filter((turn) => turn.id === 'pending-64575abe');
    pendingMessages = pendingMessages.filter((m) => m.turnId === 'pending-64575abe');
    publish({ nativeId, scope: 'messages' });
    await page.waitForTimeout(250);
    assert.deepEqual(await readRenderedIds(), idsBeforeTtl);

    pendingTurns = [];
    pendingMessages = [];
    publish({ nativeId, scope: 'messages' });
    await page.waitForTimeout(250);
    assert.deepEqual(await readRenderedIds(), idsBeforeTtl);

    // 3. Genuine unlanded older pending+image (NOT yet committed, NOT yet expired) while newer real
    //    replies exist on a windowed recentTurns=4 adapter: newer real replies stay visible at bottom
    //    BEFORE pending removal, and removing pending afterwards leaves real replies unchanged!
    const stuckAt = t63 + 1_000;
    pendingTurns = [{ id: 'pending-unlanded-img', status: 'running', startedAt: iso(stuckAt) }];
    pendingMessages = [
      {
        id: 'pending-unlanded-img/user',
        turnId: 'pending-unlanded-img',
        sourceMessageId: '99999999-9999-4999-8999-999999999999',
        role: 'user',
        text: '尚未落盘的旧带图追问',
        at: iso(stuckAt),
        provisional: true,
      },
      {
        id: 'pending-unlanded-img/image-0',
        turnId: 'pending-unlanded-img',
        sourceMessageId: '99999999-9999-4999-8999-999999999999',
        role: 'user',
        nativeType: 'userImage',
        text: 'stuck.png',
        at: iso(stuckAt),
        provisional: true,
        presentation: {
          kind: 'attachment',
          name: 'stuck.png',
          mediaType: 'image/png',
          imageKey: pendingImgKey,
          imageSource: 'input',
        },
      },
    ];
    publish({ nativeId, scope: 'messages' });
    await transcript.locator('[data-message-id="pending-unlanded-img/user"]').waitFor({
      state: 'visible',
    });

    // Real replies after stuckAt (turn-23970/step-23988 and turn-23989/step-23995) MUST stay AFTER
    // pending-unlanded-img and visible inside the 390px viewport!
    const idsWithUnlanded = await readRenderedIds();
    assert.ok(
      idsWithUnlanded.indexOf('pending-unlanded-img/user') <
        idsWithUnlanded.indexOf('turn-23970/step-23988'),
      'Older unlanded pending+image must sit chronologically ahead of newer committed replies',
    );
    assert.ok(
      idsWithUnlanded.indexOf('turn-23970/step-23988') <
        idsWithUnlanded.indexOf('turn-23989/step-23995'),
    );
    await assertElementInViewport(
      page,
      '[data-testid="transcript"] [data-message-id="turn-23989/step-23995"]',
      '390px latest reply visible even while unlanded pending+image exists',
    );

    // Once the unlanded pending is removed, real reply sequence returns cleanly with zero duplicates!
    pendingTurns = [];
    pendingMessages = [];
    publish({ nativeId, scope: 'messages' });
    await transcript.locator('[data-message-id="pending-unlanded-img/user"]').waitFor({
      state: 'detached',
    });
    assert.deepEqual(await readRenderedIds(), idsBeforeTtl);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);
