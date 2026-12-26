import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type {
  Activity,
  Adapter,
  Detail,
  Message,
  NativeChange,
  NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  deriveComposerPlaceholder,
  deriveComposerQueueState,
  deriveComposerSendButtonMeta,
} from '../apps/web/src/composer-send-state.ts';
import { isActiveTurnInput, resolveCurrentDelivery } from '../apps/web/src/reply-submission.ts';

test('composer queue helpers support steer+queue, interrupt+queue, and queue-only single source of truth', () => {
  const baseDetail: Detail = {
    acceptsImages: false,
    queueable: true,
    messages: [],
    access: { mode: 'read-only', reason: '会话正在使用中', reasonCode: 'session_in_use' },
    session: {
      id: 'claude.src.s1',
      nativeId: 's1',
      agent: 'claude',
      title: 'Claude Task',
      cwd: '/tmp/work',
      updatedAt: '2026-12-24T12:00:00.000Z',
      activity: { state: 'running' },
    },
  };

  // Mode C: session_in_use queue-only (cannot steer or interrupt)
  const busyOccupied = deriveComposerQueueState({
    detail: baseDetail,
    pendingFork: false,
    preferredMode: 'steer',
  });
  assert.equal(busyOccupied.canSteer, false);
  assert.equal(busyOccupied.canInterruptSend, false);
  assert.equal(busyOccupied.canDirectInsert, false);
  assert.equal(busyOccupied.canSwitchDelivery, false);
  assert.equal(busyOccupied.canDaemonQueue, true);
  assert.equal(busyOccupied.canQueue, true);
  assert.equal(busyOccupied.effectiveDeliveryMode, 'queue');
  assert.equal(busyOccupied.queue, true);
  assert.equal(busyOccupied.occupiedBlocked, false);
  assert.equal(busyOccupied.readOnly, false);

  assert.deepEqual(
    resolveCurrentDelivery({ canDaemonQueue: true, activityState: 'running', preferQueue: true }),
    { mode: 'queue' },
  );
  assert.equal(
    isActiveTurnInput({ canDaemonQueue: true, activityState: 'running', preferQueue: true }),
    false,
    'daemon-queued message runs as next turn and may carry next-turn settings',
  );
  assert.equal(
    deriveComposerSendButtonMeta({
      pendingFork: false,
      effectiveDeliveryMode: 'queue',
      queue: true,
      isEn: false,
    }).label,
    '加入排队',
  );
  assert.equal(
    deriveComposerSendButtonMeta({
      pendingFork: false,
      effectiveDeliveryMode: 'steer',
      queue: false,
      isEn: false,
    }).label,
    '直接插入',
  );
  assert.equal(
    deriveComposerSendButtonMeta({
      pendingFork: false,
      effectiveDeliveryMode: 'interrupt',
      queue: false,
      isEn: false,
    }).label,
    '打断并发送',
  );
  assert.match(
    deriveComposerPlaceholder({
      voiceActive: false,
      awaitingDelivery: false,
      busy: false,
      occupied: false,
      effectiveDeliveryMode: 'interrupt',
      queue: false,
      canSteer: false,
      running: true,
      mentionSupported: false,
      isEn: false,
    }),
    /打断当前轮次/,
  );

  // Mode A: steerable + daemon queueable runtime (Claude/Agy/Codex) supports BOTH steer & queue!
  const steerableDetail: Detail = {
    ...baseDetail,
    access: { mode: 'reply' },
    steerableTurnId: 'turn-live',
    interruptibleTurnId: 'turn-live',
  };
  const steerPreferred = deriveComposerQueueState({
    detail: steerableDetail,
    pendingFork: false,
    preferredMode: 'steer',
  });
  assert.equal(steerPreferred.canSteer, true);
  assert.equal(steerPreferred.canDaemonQueue, true);
  assert.equal(steerPreferred.canQueue, true);
  assert.equal(steerPreferred.canDirectInsert, true);
  assert.equal(steerPreferred.directInsertKind, 'steer');
  assert.equal(steerPreferred.canSwitchDelivery, true);
  assert.equal(steerPreferred.effectiveDeliveryMode, 'steer');
  assert.equal(steerPreferred.queue, false);

  const queuePreferred = deriveComposerQueueState({
    detail: steerableDetail,
    pendingFork: false,
    preferredMode: 'queue',
  });
  assert.equal(queuePreferred.canSteer, true);
  assert.equal(queuePreferred.canDaemonQueue, true);
  assert.equal(queuePreferred.canQueue, true);
  assert.equal(queuePreferred.effectiveDeliveryMode, 'queue');
  assert.equal(queuePreferred.queue, true);

  // Steer-only runtime when daemon queue is disabled
  const steerWithoutQueue = deriveComposerQueueState({
    detail: { ...steerableDetail, queueable: false },
    pendingFork: false,
    preferredMode: 'queue',
  });
  assert.equal(steerWithoutQueue.canSteer, true);
  assert.equal(steerWithoutQueue.canQueue, false);
  assert.equal(steerWithoutQueue.effectiveDeliveryMode, 'steer');

  // Mode B: non-steer interruptible + queueable runtime defaults safely to queue, arms interrupt explicitly
  const interruptibleDetail: Detail = {
    ...baseDetail,
    access: { mode: 'reply' },
    interruptibleTurnId: 'turn-long',
  };
  const interruptDefault = deriveComposerQueueState({
    detail: interruptibleDetail,
    pendingFork: false,
    preferredMode: 'steer',
    preferInterruptSend: false,
  });
  assert.equal(interruptDefault.canSteer, false);
  assert.equal(interruptDefault.canInterruptSend, true);
  assert.equal(interruptDefault.canDirectInsert, true);
  assert.equal(interruptDefault.directInsertKind, 'interrupt');
  assert.equal(interruptDefault.canSwitchDelivery, true);
  assert.equal(interruptDefault.effectiveDeliveryMode, 'queue');
  assert.equal(interruptDefault.queue, true);

  const interruptArmed = deriveComposerQueueState({
    detail: interruptibleDetail,
    pendingFork: false,
    preferredMode: 'steer',
    preferInterruptSend: true,
  });
  assert.equal(interruptArmed.effectiveDeliveryMode, 'interrupt');
  assert.equal(interruptArmed.interruptSend, true);
  assert.equal(interruptArmed.queue, false);

  // Pending approval blocks interrupt send
  const waitingApproval = deriveComposerQueueState({
    detail: {
      ...interruptibleDetail,
      session: { ...interruptibleDetail.session, activity: { state: 'waiting-approval' } },
    },
    pendingFork: false,
    preferredMode: 'steer',
    preferInterruptSend: true,
  });
  assert.equal(waitingApproval.canInterruptSend, false);
  assert.equal(waitingApproval.effectiveDeliveryMode, 'queue');
});

test(
  'web e2e: running non-steer session queues messages with sender/order/stripped-preview, cancels cleanly, auto-drains on idle, and has zero dark-mode white bars across 1280px & 390px',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-queue-web-'));
    const workerNative = 'claude-running-1';
    const leadNative = 'codex-lead-1';
    let workerActivity: Activity = { state: 'running', since: '2026-12-24T12:00:00.000Z' };
    let notifyWorker: ((change: NativeChange) => void) | undefined;
    const workerMessages: Message[] = [
      { id: 'm0', role: 'user', text: '正在跑长任务', at: '2026-12-24T12:00:00.000Z' },
    ];
    const deliveredTexts: string[] = [];

    const claudeAdapter: Adapter = {
      agent: 'claude',
      async observe(listener) {
        notifyWorker = listener;
        return () => {
          notifyWorker = undefined;
        };
      },
      async list(): Promise<NativeSession[]> {
        return [
          {
            nativeId: workerNative,
            title: '运行中的 Claude 会话',
            cwd: dir,
            updatedAt: '2026-12-24T12:00:00.000Z',
            activity: workerActivity,
          },
        ];
      },
      async lookup(): Promise<NativeSession> {
        return {
          nativeId: workerNative,
          title: '运行中的 Claude 会话',
          cwd: dir,
          updatedAt: '2026-12-24T12:00:00.000Z',
          activity: workerActivity,
        };
      },
      async read() {
        return {
          session: {
            nativeId: workerNative,
            title: '运行中的 Claude 会话',
            cwd: dir,
            updatedAt: '2026-12-24T12:00:00.000Z',
            activity: workerActivity,
          },
          messages: workerMessages.slice(),
          access:
            workerActivity.state === 'running'
              ? {
                  mode: 'read-only' as const,
                  reason: '执行中',
                  reasonCode: 'session_in_use' as const,
                }
              : { mode: 'reply' as const },
        };
      },
      async send(id, text, _images, _settings, context) {
        deliveredTexts.push(text);
        workerMessages.push({
          id: `msg-${deliveredTexts.length}`,
          sourceMessageId: context?.requestId,
          role: 'user',
          text,
          at: new Date().toISOString(),
        });
        notifyWorker?.({ nativeId: workerNative, scope: 'messages' });
        return {
          nativeId: id,
          turnId: `turn-${deliveredTexts.length}`,
          clientMessageId: context?.requestId,
        };
      },
    };

    const codexAdapter: Adapter = {
      agent: 'codex',
      async list(): Promise<NativeSession[]> {
        return [
          {
            nativeId: leadNative,
            title: '联调主控会话',
            cwd: dir,
            updatedAt: '2026-12-24T11:59:00.000Z',
            activity: { state: 'idle' },
          },
        ];
      },
      async lookup(): Promise<NativeSession> {
        return {
          nativeId: leadNative,
          title: '联调主控会话',
          cwd: dir,
          updatedAt: '2026-12-24T11:59:00.000Z',
          activity: { state: 'idle' },
        };
      },
      async read() {
        return {
          session: {
            nativeId: leadNative,
            title: '联调主控会话',
            cwd: dir,
            updatedAt: '2026-12-24T11:59:00.000Z',
            activity: { state: 'idle' },
          },
          messages: [],
          access: { mode: 'reply' as const },
        };
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const journal = new SendJournal(join(dir, 'state'));
    const service = new PierService(
      [
        { adapter: claudeAdapter, source: 'claude-web' },
        { adapter: codexAdapter, source: 'codex-web' },
      ],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    t.after(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl, token: journal.token });
    const sessions = (await client.list()).sessions;
    const workerId = sessions.find((s) => s.nativeId === workerNative)!.id;
    const leadId = sessions.find((s) => s.nativeId === leadNative)!.id;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${baseUrl}/#token=${journal.token}`);
    await page.getByTestId('session-row').filter({ hasText: '运行中的 Claude 会话' }).click();
    await page.getByTestId('transcript').getByText('正在跑长任务').waitFor();

    // 1. Composer stays editable while running with session_in_use and shows borderless queue-only hint
    const input = page.getByTestId('reply-input');
    await input.waitFor();
    const deliveryHint = page.getByTestId('composer-delivery-pill');
    await deliveryHint.getByText('仅排队').waitFor();
    assert.equal(await deliveryHint.getAttribute('data-delivery-kind'), 'queue-only');
    assert.equal(
      await deliveryHint.evaluate((el) => getComputedStyle(el).borderTopWidth),
      '0px',
      'queue-only hint must not look like a bordered pill button',
    );
    await input.fill('用户第一条排队追问');
    await page.getByTestId('send').click();

    // Queue bar appears with count 1 and zero 409 error alerts
    const queueBar = page.getByTestId('reply-queue');
    await queueBar.getByText('已排队 1 条 · 等待发送').waitFor();
    assert.equal(await page.locator('.composer [role="alert"]').count(), 0);

    // 2. Peer session enqueues a second message with peer envelope + mention
    const peerReceipt = await client.send(workerId, '请汇总接口耗时指标', randomUUID(), {
      actor: 'agent',
      fromSessionId: leadId,
      replyMode: 'send-back',
      mentions: [{ sessionId: leadId, mode: 'reference' }],
    });
    assert.equal(peerReceipt.queued, true);

    await queueBar.getByText('已排队 2 条 · 等待发送').waitFor();
    await queueBar.locator('summary').click();

    const items = queueBar.getByTestId('queue-item');
    assert.equal(await items.count(), 2);

    // Verify item #1 (user)
    await items.nth(0).getByText('#1').waitFor();
    await items.nth(0).getByTestId('queue-sender-badge').getByText('你').waitFor();
    await items.nth(0).getByTestId('queue-item-time').waitFor();
    assert.equal(
      await items.nth(0).getByTestId('queue-item-preview').innerText(),
      '用户第一条排队追问',
    );

    // Verify item #2 (agent with clickable sender link, stripped envelope preview, mention chip)
    await items.nth(1).getByText('#2').waitFor();
    await items.nth(1).getByTestId('queue-sender-link').getByText('联调主控会话').waitFor();
    await items.nth(1).getByTestId('queue-item-mentions').getByText('@1').waitFor();
    const preview2 = await items.nth(1).getByTestId('queue-item-preview').innerText();
    assert.equal(preview2, '请汇总接口耗时指标');
    assert.doesNotMatch(preview2, /<pier-peer-message|<pier-mentions/);

    // 3. Light & dark × Desktop (1280px) & Mobile (390px) layout + zero dark-mode white bars
    for (const [theme, width, height] of [
      ['light', 1280, 860],
      ['dark', 1280, 860],
      ['light', 390, 844],
      ['dark', 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate((mode) => {
        localStorage.setItem('ai-pier.theme', mode);
        document.documentElement.setAttribute('data-theme', mode);
      }, theme);
      await page.locator(`html[data-theme="${theme}"]`).waitFor();

      const audit = await queueBar.evaluate((el) => {
        const parseRgb = (bg: string): [number, number, number, number] | null => {
          const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(bg);
          if (!m) return null;
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
        };
        const nodes = [
          el,
          ...el.querySelectorAll<HTMLElement>(
            '.session-queue-item, .session-queue-sender, .session-queue-cancel',
          ),
        ];
        const brightBackgrounds: string[] = [];
        for (const node of nodes) {
          const bg = getComputedStyle(node).backgroundColor;
          const rgb = parseRgb(bg);
          if (rgb && rgb[3] > 0.5 && rgb[0] > 220 && rgb[1] > 220 && rgb[2] > 220) {
            brightBackgrounds.push(`${node.className}:${bg}`);
          }
        }
        const rect = el.getBoundingClientRect();
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          right: rect.right,
          innerWidth: window.innerWidth,
          brightBackgrounds,
        };
      });
      assert.ok(
        audit.scrollWidth <= audit.clientWidth + 1 && audit.right <= audit.innerWidth + 1,
        `${theme} ${width}px queue bar overflows: ${JSON.stringify(audit)}`,
      );
      if (theme === 'dark') {
        assert.deepEqual(
          audit.brightBackgrounds,
          [],
          `Dark mode (${width}px) must have zero white bars: ${JSON.stringify(audit.brightBackgrounds)}`,
        );
      }
    }

    // 4. Cancel item #1 from UI -> queue shrinks to 1 item
    await page.setViewportSize({ width: 1280, height: 860 });
    await items.nth(0).getByTestId('queue-item-cancel').click();
    await queueBar.getByText('已排队 1 条 · 等待发送').waitFor();
    assert.equal(await queueBar.getByTestId('queue-item').count(), 1);
    assert.equal(
      await queueBar.getByTestId('queue-item').nth(0).getByTestId('queue-item-preview').innerText(),
      '请汇总接口耗时指标',
    );

    // 5. Transition session to idle -> drainer dispatches remaining message automatically and clears queue UI
    workerActivity = { state: 'idle' };
    notifyWorker?.({ nativeId: workerNative, scope: 'session' });

    await queueBar.waitFor({ state: 'detached' });
    await page.getByTestId('transcript').getByText('请汇总接口耗时指标').waitFor();
    assert.equal(deliveredTexts.length, 1);
    assert.match(deliveredTexts[0]!, /请汇总接口耗时指标/);
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'web e2e: send-now button sends head without toggling collapsed bar, prioritizes #2 with interrupt, and passes light/dark 390px layout checks',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-queue-sendnow-web-'));
    const nativeId = 'codex-sendnow-1';
    let activity: Activity = { state: 'running', since: '2026-12-25T10:00:00.000Z' };
    let steerableTurnId: string | undefined = 'turn-steer-1';
    let interruptibleTurnId: string | undefined = 'turn-steer-1';
    let notifyWorker: ((change: NativeChange) => void) | undefined;
    const messages: Message[] = [
      { id: 'm0', role: 'user', text: '正在执行长任务', at: '2026-12-25T10:00:00.000Z' },
    ];
    const sentRecords: Array<{ text: string; deliveryMode?: string }> = [];
    const interruptedTurns: string[] = [];

    const adapter: Adapter = {
      agent: 'codex',
      supportsTurnDelivery: true,
      async observe(listener) {
        notifyWorker = listener;
        return () => {
          notifyWorker = undefined;
        };
      },
      async list(): Promise<NativeSession[]> {
        return [
          {
            nativeId,
            title: '立即发送测试会话',
            cwd: dir,
            updatedAt: '2026-12-25T10:00:00.000Z',
            activity,
          },
        ];
      },
      async lookup(): Promise<NativeSession> {
        return {
          nativeId,
          title: '立即发送测试会话',
          cwd: dir,
          updatedAt: '2026-12-25T10:00:00.000Z',
          activity,
        };
      },
      async read() {
        return {
          session: {
            nativeId,
            title: '立即发送测试会话',
            cwd: dir,
            updatedAt: '2026-12-25T10:00:00.000Z',
            activity,
          },
          messages: messages.slice(),
          access: { mode: 'reply' as const },
          steerableTurnId,
          interruptibleTurnId,
        };
      },
      async interrupt(_id, turnId) {
        interruptedTurns.push(turnId);
        activity = { state: 'idle' };
        steerableTurnId = undefined;
        interruptibleTurnId = undefined;
        notifyWorker?.({ nativeId, scope: 'session' });
      },
      async send(id, text, _images, _settings, context) {
        sentRecords.push({ text, deliveryMode: context?.delivery?.mode });
        messages.push({
          id: `msg-${sentRecords.length}`,
          sourceMessageId: context?.requestId,
          role: 'user',
          text,
          at: new Date().toISOString(),
        });
        notifyWorker?.({ nativeId, scope: 'messages' });
        return {
          nativeId: id,
          turnId: `turn-out-${sentRecords.length}`,
          clientMessageId: context?.requestId,
        };
      },
    };

    const journal = new SendJournal(join(dir, 'state'));
    const service = new PierService([{ adapter, source: 'codex-sendnow' }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    t.after(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl, token: journal.token });
    const sessionId = (await client.list()).sessions[0]!.id;

    // Enqueue 3 messages while running
    await client.send(sessionId, '排队消息一', randomUUID(), { delivery: { mode: 'queue' } });
    await client.send(sessionId, '排队消息二', randomUUID(), { delivery: { mode: 'queue' } });
    await client.send(sessionId, '排队消息三', randomUUID(), { delivery: { mode: 'queue' } });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${baseUrl}/#token=${journal.token}`);
    await page.getByTestId('session-row').filter({ hasText: '立即发送测试会话' }).click();
    await page.getByTestId('transcript').getByText('正在执行长任务').waitFor();

    const queueBar = page.getByTestId('reply-queue');
    await queueBar.getByText('已排队 3 条 · 等待发送').waitFor();

    // 1. Collapsed state: click head "直接插入" -> steers #1 without expanding <details>!
    const headBtn = queueBar.getByTestId('queue-head-send-now');
    await headBtn.waitFor();
    assert.equal(await headBtn.innerText(), '直接插入');
    assert.equal(await headBtn.getAttribute('title'), '插话立即发送');
    await headBtn.click();

    await queueBar.getByText('已排队 2 条 · 等待发送').waitFor();
    assert.equal(
      await queueBar.evaluate((el) => el.hasAttribute('open')),
      false,
      'clicking collapsed head Send Now must NOT toggle <details> open',
    );
    assert.deepEqual(sentRecords[0], { text: '排队消息一', deliveryMode: 'steer' });

    // 2. Switch to non-steer interruptible running state, expand list, and verify light/dark + 390px layout
    steerableTurnId = undefined;
    interruptibleTurnId = 'turn-interrupt-2';
    notifyWorker?.({ nativeId, scope: 'session' });
    await queueBar.locator('summary').click();

    const items = queueBar.getByTestId('queue-item');
    assert.equal(await items.count(), 2);
    await items.nth(1).getByTestId('queue-item-send-now').waitFor();

    for (const [theme, width, height] of [
      ['light', 390, 844],
      ['dark', 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate((mode) => {
        localStorage.setItem('ai-pier.theme', mode);
        document.documentElement.setAttribute('data-theme', mode);
      }, theme);
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      const audit = await queueBar.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          right: rect.right,
          innerWidth: window.innerWidth,
        };
      });
      assert.ok(
        audit.scrollWidth <= audit.clientWidth + 1 && audit.right <= audit.innerWidth + 1,
        `${theme} ${width}px send-now queue bar overflows: ${JSON.stringify(audit)}`,
      );
    }

    // 3. Click "打断插入" on #2 ("排队消息三") -> interrupts turn-interrupt-2, prioritizes #2, and dispatches #2 before #1!
    await page.setViewportSize({ width: 1280, height: 860 });
    const sendNowBtn2 = items.nth(1).getByTestId('queue-item-send-now');
    await sendNowBtn2.filter({ hasText: '打断插入' }).waitFor({ timeout: 5_000 });
    assert.equal(await sendNowBtn2.innerText(), '打断插入');
    await sendNowBtn2.click();

    await queueBar.waitFor({ state: 'detached' });
    assert.deepEqual(interruptedTurns, ['turn-interrupt-2']);
    assert.equal(sentRecords.length, 3);
    assert.equal(sentRecords[1]!.text, '排队消息三');
    assert.equal(sentRecords[2]!.text, '排队消息二');
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'web e2e: composer dual-mode switcher covers steer/queue toggle (bypassing existing queue), single-shot interrupt-send with auto-reset, queue-only plain hint, and light/dark + 390px zero-overflow layout',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-composer-toggle-web-'));
    const nativeId = 'claude-toggle-1';
    let activity: Activity = { state: 'running', since: '2026-12-26T10:00:00.000Z' };
    let steerableTurnId: string | undefined = 'turn-steer-live';
    let interruptibleTurnId: string | undefined = 'turn-steer-live';
    let occupied = false;
    let notifyWorker: ((change: NativeChange) => void) | undefined;
    const messages: Message[] = [
      { id: 'm0', role: 'user', text: '长任务执行中', at: '2026-12-26T10:00:00.000Z' },
    ];
    const sentRecords: Array<{ text: string; deliveryMode?: string; turnId?: string }> = [];
    const interruptedTurns: string[] = [];

    const adapter: Adapter = {
      agent: 'claude',
      supportsTurnDelivery: true,
      async observe(listener) {
        notifyWorker = listener;
        return () => {
          notifyWorker = undefined;
        };
      },
      async list(): Promise<NativeSession[]> {
        return [
          {
            nativeId,
            title: '双模切换测试会话',
            cwd: dir,
            updatedAt: '2026-12-26T10:00:00.000Z',
            activity,
          },
        ];
      },
      async lookup(): Promise<NativeSession> {
        return {
          nativeId,
          title: '双模切换测试会话',
          cwd: dir,
          updatedAt: '2026-12-26T10:00:00.000Z',
          activity,
        };
      },
      async read() {
        return {
          session: {
            nativeId,
            title: '双模切换测试会话',
            cwd: dir,
            updatedAt: '2026-12-26T10:00:00.000Z',
            activity,
          },
          messages: messages.slice(),
          access: occupied
            ? {
                mode: 'read-only' as const,
                reason: '执行中',
                reasonCode: 'session_in_use' as const,
              }
            : { mode: 'reply' as const },
          steerableTurnId,
          interruptibleTurnId,
        };
      },
      async interrupt(_id, turnId) {
        interruptedTurns.push(turnId);
        activity = { state: 'idle' };
        steerableTurnId = undefined;
        interruptibleTurnId = undefined;
        notifyWorker?.({ nativeId, scope: 'session' });
      },
      async send(id, text, _images, _settings, context) {
        sentRecords.push({
          text,
          deliveryMode: context?.delivery?.mode,
          turnId: context?.delivery?.turnId,
        });
        messages.push({
          id: `msg-${sentRecords.length}`,
          sourceMessageId: context?.requestId,
          role: 'user',
          text,
          at: new Date().toISOString(),
        });
        notifyWorker?.({ nativeId, scope: 'messages' });
        return {
          nativeId: id,
          turnId: `turn-out-${sentRecords.length}`,
          clientMessageId: context?.requestId,
        };
      },
    };

    const journal = new SendJournal(join(dir, 'state'));
    const service = new PierService([{ adapter, source: 'claude-toggle' }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    t.after(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl, token: journal.token });
    const sessionId = (await client.list()).sessions[0]!.id;

    // Pre-enqueue 1 message so we verify direct steer bypasses existing queue!
    await client.send(sessionId, '已存在的队列消息', randomUUID(), {
      delivery: { mode: 'queue' },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${baseUrl}/#token=${journal.token}`);
    await page.getByTestId('session-row').filter({ hasText: '双模切换测试会话' }).click();
    await page.getByTestId('transcript').getByText('长任务执行中').waitFor();

    const input = page.getByTestId('reply-input');
    const sendBtn = page.getByTestId('send');
    const pill = page.getByTestId('composer-delivery-pill');
    const directBtn = page.getByTestId('composer-delivery-direct');
    const queueBtn = page.getByTestId('composer-delivery-queue');
    const queueBar = page.getByTestId('reply-queue');

    // 1. Mode A (Steer + Queue): defaults to 直接插入 and sends delivery.mode="steer" even with queue non-empty!
    await pill.waitFor();
    assert.equal(await pill.getAttribute('data-delivery-kind'), 'steer-queue');
    assert.equal(await directBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await queueBtn.getAttribute('aria-pressed'), 'false');

    await input.fill('绕过队列的直接插入消息');
    assert.equal(await sendBtn.getAttribute('aria-label'), '直接插入');
    await sendBtn.click();
    await page.getByTestId('transcript').getByText('绕过队列的直接插入消息').waitFor();
    assert.deepEqual(sentRecords[0], {
      text: '绕过队列的直接插入消息',
      deliveryMode: 'steer',
      turnId: 'turn-steer-live',
    });
    await queueBar.getByText('已排队 1 条 · 等待发送').waitFor();

    // 2. Click 排队 -> sends delivery.mode="queue" into queue bar, then click queue bar 直接插入 to steer it!
    await queueBtn.click();
    assert.equal(await queueBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await directBtn.getAttribute('aria-pressed'), 'false');

    await input.fill('用户切排队后的消息');
    assert.equal(await sendBtn.getAttribute('aria-label'), '加入排队');
    await sendBtn.click();
    await queueBar.getByText('已排队 2 条 · 等待发送').waitFor();

    const headSendNow = queueBar.getByTestId('queue-head-send-now');
    assert.equal(await headSendNow.innerText(), '直接插入');
    await headSendNow.click();
    await queueBar.getByText('已排队 1 条 · 等待发送').waitFor();
    assert.deepEqual(sentRecords[1], {
      text: '已存在的队列消息',
      deliveryMode: 'steer',
      turnId: 'turn-steer-live',
    });

    // Light & dark × Desktop (1280px) & Mobile (390px) zero-overflow + zero dark-mode white bars audit on .compose-actions
    for (const [theme, width, height] of [
      ['light', 1280, 860],
      ['dark', 1280, 860],
      ['light', 390, 844],
      ['dark', 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate((mode) => {
        localStorage.setItem('ai-pier.theme', mode);
        document.documentElement.setAttribute('data-theme', mode);
      }, theme);
      await page.locator(`html[data-theme="${theme}"]`).waitFor();

      const audit = await page.locator('.compose-actions').evaluate((el) => {
        const parseRgb = (bg: string): [number, number, number, number] | null => {
          const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(bg);
          if (!m) return null;
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
        };
        const nodes = [
          el,
          ...el.querySelectorAll<HTMLElement>('.session-delivery-switch, .session-delivery-seg'),
        ];
        const brightBackgrounds: string[] = [];
        for (const node of nodes) {
          const bg = getComputedStyle(node).backgroundColor;
          const rgb = parseRgb(bg);
          if (rgb && rgb[3] > 0.5 && rgb[0] > 220 && rgb[1] > 220 && rgb[2] > 220) {
            brightBackgrounds.push(`${node.className}:${bg}`);
          }
        }
        const rect = el.getBoundingClientRect();
        const segRects = [...el.querySelectorAll<HTMLElement>('.session-delivery-seg')].map(
          (seg) => ({
            text: seg.textContent?.trim(),
            height: seg.getBoundingClientRect().height,
            right: seg.getBoundingClientRect().right,
          }),
        );
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          right: rect.right,
          innerWidth: window.innerWidth,
          brightBackgrounds,
          segRects,
        };
      });
      assert.ok(
        audit.scrollWidth <= audit.clientWidth + 1 && audit.right <= audit.innerWidth + 1,
        `${theme} ${width}px .compose-actions overflows: ${JSON.stringify(audit)}`,
      );
      for (const seg of audit.segRects) {
        assert.ok(
          seg.height <= 30 && seg.right <= audit.innerWidth + 1,
          `${theme} ${width}px delivery segment wrapped or clipped: ${JSON.stringify(seg)}`,
        );
      }
      if (theme === 'dark') {
        assert.deepEqual(
          audit.brightBackgrounds,
          [],
          `Dark mode (${width}px) delivery switch must have zero white bars: ${JSON.stringify(audit.brightBackgrounds)}`,
        );
      }
    }

    // 3. Mode B (Interrupt + Queue): defaults to 排队, clicking 打断插入 arms single-shot interrupt-send & auto-resets!
    await page.setViewportSize({ width: 1280, height: 860 });
    steerableTurnId = undefined;
    interruptibleTurnId = 'turn-interrupt-only';
    notifyWorker?.({ nativeId, scope: 'session' });

    const interruptBtn = page.getByTestId('composer-delivery-interrupt');
    await interruptBtn.waitFor();
    assert.equal(await pill.getAttribute('data-delivery-kind'), 'interrupt-queue');
    assert.equal(await queueBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await interruptBtn.getAttribute('aria-pressed'), 'false');

    await interruptBtn.click();
    assert.equal(await interruptBtn.getAttribute('aria-pressed'), 'true');

    await input.fill('打断当前轮立即发送的消息');
    assert.equal(await sendBtn.getAttribute('aria-label'), '打断并发送');
    await sendBtn.click();

    await page.getByTestId('transcript').getByText('打断当前轮立即发送的消息').waitFor();
    assert.deepEqual(interruptedTurns, ['turn-interrupt-only']);
    await queueBar.waitFor({ state: 'detached' });
    assert.equal(sentRecords[2]!.text, '打断当前轮立即发送的消息');
    assert.equal(sentRecords[3]!.text, '用户切排队后的消息');

    // Start another non-steer interruptible turn -> verify interruptSendArmed auto-reset back to 排队!
    activity = { state: 'running', since: '2026-12-26T10:02:00.000Z' };
    steerableTurnId = undefined;
    interruptibleTurnId = 'turn-interrupt-next';
    notifyWorker?.({ nativeId, scope: 'session' });
    await interruptBtn.waitFor();
    assert.equal(await queueBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await interruptBtn.getAttribute('aria-pressed'), 'false');

    // 4. Mode C (session_in_use queue-only): plain borderless status hint, not a fake button
    occupied = true;
    interruptibleTurnId = undefined;
    notifyWorker?.({ nativeId, scope: 'session' });
    await pill.getByText('仅排队').waitFor();
    assert.equal(await pill.getAttribute('data-delivery-kind'), 'queue-only');
    assert.equal(await page.getByTestId('composer-delivery-direct').count(), 0);
    assert.equal(await page.getByTestId('composer-delivery-interrupt').count(), 0);
    assert.equal(await pill.evaluate((el) => getComputedStyle(el).borderTopWidth), '0px');
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'E30: collapsed queue quick send-now error stays immediately visible across 390x844 and 1440x900 light/dark with zero overflow',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-queue-e30-'));
    const work = await mkdtemp(join(tmpdir(), 'pier-queue-e30-work-'));
    const nativeId = 'session-e30';
    let steerableTurnId: string | undefined = 'turn-T1';
    let interruptibleTurnId: string | undefined = 'turn-T1';

    const adapter: Adapter = {
      agent: 'claude',
      supportsTurnDelivery: true,
      list: async (): Promise<NativeSession[]> => [
        {
          nativeId,
          title: 'Collapsed Queue Error Test',
          cwd: work,
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'running', since: '2026-12-27T00:00:00.000Z' },
        },
      ],
      lookup: async (): Promise<NativeSession> => ({
        nativeId,
        title: 'Collapsed Queue Error Test',
        cwd: work,
        updatedAt: '2026-12-27T00:00:00.000Z',
        activity: { state: 'running', since: '2026-12-27T00:00:00.000Z' },
      }),
      read: async (): Promise<Detail> => ({
        session: {
          id: `claude.local.${nativeId}`,
          nativeId,
          agent: 'claude',
          title: 'Collapsed Queue Error Test',
          cwd: work,
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'running', since: '2026-12-27T00:00:00.000Z' },
        },
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [],
        ...(steerableTurnId ? { steerableTurnId } : {}),
        ...(interruptibleTurnId ? { interruptibleTurnId } : {}),
      }),
      send: async () => ({ nativeId, turnId: 'turn-unexpected' }),
    };

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ source: 'claude-e30', label: 'local', adapter }],
      () => true,
    );
    const webRoot = fileURLToPath(new URL('../apps/web/dist', import.meta.url));
    const app = buildServer({ service, journal, webRoot });
    t.after(async () => {
      await app.close();
      journal.close();
      await rm(dir, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    });

    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl, token: journal.token });
    const sessionId = (await client.list()).sessions[0]!.id;
    await client.send(sessionId, '等待立即发送的排队消息', randomUUID(), {
      queueIfBusy: true,
    });

    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${baseUrl}/#token=${journal.token}`);
    await page.getByTestId('session-row').filter({ hasText: 'Collapsed Queue Error Test' }).click();
    const queueBar = page.getByTestId('reply-queue');
    await queueBar.waitFor();
    // Ensure <details> is collapsed (default state)
    assert.equal(await queueBar.evaluate((el) => (el as HTMLDetailsElement).open), false);

    // Flip server live turn from steerable T1 to interrupt-only T2 WITHOUT refreshing UI first,
    // so clicking the collapsed summary's quick "直接插入" sends stale steer(T1) -> 409 conflict!
    steerableTurnId = undefined;
    interruptibleTurnId = 'turn-T2';

    await page.getByTestId('queue-head-send-now').click();

    const errorBanner = page.getByTestId('queue-cancel-error');
    await errorBanner.waitFor({ state: 'visible' });
    assert.equal(
      await queueBar.evaluate((el) => (el as HTMLDetailsElement).open),
      false,
      'queue <details> remains collapsed while error banner is immediately visible outside it',
    );

    const viewports = [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ] as const;
    const themes = ['light', 'dark'] as const;

    for (const theme of themes) {
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
      }, theme);
      for (const vp of viewports) {
        await page.setViewportSize(vp);
        const metrics = await errorBanner.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return {
            visible: rect.width > 0 && rect.height > 0,
            right: rect.right,
            left: rect.left,
            innerWidth: window.innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
          };
        });
        assert.equal(
          metrics.visible,
          true,
          `${theme} ${vp.width}x${vp.height} error must be visible`,
        );
        assert.ok(
          metrics.right <= metrics.innerWidth + 1 && metrics.scrollWidth <= metrics.clientWidth + 1,
          `${theme} ${vp.width}x${vp.height} must have zero horizontal overflow: ${JSON.stringify(metrics)}`,
        );
      }
    }

    // Dismiss button clears error cleanly
    await errorBanner.locator('button').click();
    await errorBanner.waitFor({ state: 'detached' });
    assert.deepEqual(pageErrors, []);
  },
);
