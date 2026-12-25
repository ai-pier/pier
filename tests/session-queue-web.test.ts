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
  deriveComposerQueueState,
  deriveComposerSendButtonMeta,
} from '../apps/web/src/composer-send-state.ts';
import { isActiveTurnInput, resolveCurrentDelivery } from '../apps/web/src/reply-submission.ts';

test('composer queue helpers enable daemon queueing for busy non-steer runtimes without breaking steer runtimes', () => {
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

  const busyClaude = deriveComposerQueueState({
    detail: baseDetail,
    pendingFork: false,
    preferredMode: 'steer',
  });
  assert.equal(busyClaude.canDaemonQueue, true);
  assert.equal(busyClaude.canQueue, true);
  assert.equal(busyClaude.queue, true);
  assert.equal(busyClaude.occupiedBlocked, false);
  assert.equal(busyClaude.readOnly, false);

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
    deriveComposerSendButtonMeta({ pendingFork: false, queue: true, isEn: false }).label,
    '加入排队',
  );

  // Runtime with steerableTurnId retains steer unless native queueableTurnId + queue preference
  const steerableDetail: Detail = {
    ...baseDetail,
    access: { mode: 'reply' },
    steerableTurnId: 'turn-live',
  };
  const steerOnly = deriveComposerQueueState({
    detail: steerableDetail,
    pendingFork: false,
    preferredMode: 'queue',
  });
  assert.equal(steerOnly.canSteer, true);
  assert.equal(steerOnly.canDaemonQueue, false);
  assert.equal(steerOnly.queue, false);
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

    // 1. Composer stays editable while running with session_in_use and shows queue indicator
    const input = page.getByTestId('reply-input');
    await input.waitFor();
    await page.getByTestId('composer-delivery-pill').getByText('加入排队').waitFor();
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

    // 1. Collapsed state: click head "立即发送" -> steers #1 without expanding <details>!
    const headBtn = queueBar.getByTestId('queue-head-send-now');
    await headBtn.waitFor();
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

    // 3. Click "立即发送" on #2 ("排队消息三") -> interrupts turn-interrupt-2, prioritizes #2, and dispatches #2 before #1!
    await page.setViewportSize({ width: 1280, height: 860 });
    await items.nth(1).getByTestId('queue-item-send-now').click();

    await queueBar.waitFor({ state: 'detached' });
    assert.deepEqual(interruptedTurns, ['turn-interrupt-2']);
    assert.equal(sentRecords.length, 3);
    assert.equal(sentRecords[1]!.text, '排队消息三');
    assert.equal(sentRecords[2]!.text, '排队消息二');
    assert.deepEqual(pageErrors, []);
  },
);
