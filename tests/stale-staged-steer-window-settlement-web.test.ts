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
  Message,
  NativeChange,
  NativeSession,
  TurnSummary,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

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

async function waitForSentDraftCount(page: Page, sessionId: string, expected: number) {
  await page.waitForFunction(
    ({ sid, count }) => {
      const rawMarker = `sent:${sid}:`;
      const encMarker = `sent:${encodeURIComponent(sid)}:`;
      return (
        Object.keys(localStorage).filter(
          (k) => k.startsWith('ai-pier.draft.') && (k.includes(rawMarker) || k.includes(encMarker)),
        ).length === count
      );
    },
    { sid: sessionId, count: expected },
  );
}

test(
  'Mobile 390px Chromium E2E (light & dark): legacy rolled-out steer drafts auto-clear on hasEarlier=true tail window while fresh active steer and in-window dropped steer stay protected',
  { timeout: 120_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-stale-steer-window-e2e-'));
    const nativeId = 'stale-steer-tail-window-session';
    const now = Date.now();
    const min = 60_000;
    const hour = 60 * min;

    const t2159 = now - (3 * hour + 9 * min);
    const t2223 = now - (2 * hour + 45 * min);
    const t0030 = now - 38 * min;
    const t0042 = now - 26 * min;
    const t0050 = now - 18 * min;
    const t0055 = now - 13 * min;
    const t0102 = now - 6 * min;
    const t0107 = now - 1 * min;

    const turns: TurnSummary[] = [
      {
        id: 'turn-23927',
        status: 'completed',
        startedAt: iso(t2159),
        completedAt: iso(t2159 + 30_000),
      },
      {
        id: 'turn-23959',
        status: 'completed',
        startedAt: iso(t2223),
        completedAt: iso(t2223 + 21_000),
      },
      {
        id: 'turn-24010',
        status: 'completed',
        startedAt: iso(t0030),
        completedAt: iso(t0030 + 40_000),
      },
      {
        id: 'turn-24020',
        status: 'completed',
        startedAt: iso(t0042),
        completedAt: iso(t0042 + 40_000),
      },
      {
        id: 'turn-24030',
        status: 'completed',
        startedAt: iso(t0050),
        completedAt: iso(t0050 + 40_000),
      },
      {
        id: 'turn-24040',
        status: 'completed',
        startedAt: iso(t0055),
        completedAt: iso(t0055 + 40_000),
      },
      {
        id: 'turn-24050',
        status: 'completed',
        startedAt: iso(t0102),
        completedAt: iso(t0102 + 40_000),
      },
      { id: 'turn-24060', status: 'running', startedAt: iso(t0107) },
    ];

    const messages: Message[] = [
      {
        id: 'turn-23927/u',
        turnId: 'turn-23927',
        role: 'user',
        text: '有进展了吗',
        at: iso(t2159),
      },
      {
        id: 'turn-23927/a',
        turnId: 'turn-23927',
        role: 'assistant',
        phase: 'final_answer',
        text: '21:59 已有明确进展，正在推进收口。',
        at: iso(t2159 + 30_000),
      },
      {
        id: 'turn-23959/u',
        turnId: 'turn-23959',
        role: 'user',
        text: '目前你恢复执行了吗',
        at: iso(t2223),
      },
      {
        id: 'turn-23959/a',
        turnId: 'turn-23959',
        role: 'assistant',
        phase: 'final_answer',
        text: '22:23 已恢复正常执行。',
        at: iso(t2223 + 21_000),
      },
      {
        id: 'turn-24010/u',
        turnId: 'turn-24010',
        role: 'user',
        text: '继续巡检批次 1',
        at: iso(t0030),
      },
      {
        id: 'turn-24010/a',
        turnId: 'turn-24010',
        role: 'assistant',
        phase: 'final_answer',
        text: '批次 1 检查通过。',
        at: iso(t0030 + 40_000),
      },
      {
        id: 'turn-24020/u',
        turnId: 'turn-24020',
        role: 'user',
        text: '继续巡检批次 2',
        at: iso(t0042),
      },
      {
        id: 'turn-24020/a',
        turnId: 'turn-24020',
        role: 'assistant',
        phase: 'final_answer',
        text: '批次 2 检查通过。',
        at: iso(t0042 + 40_000),
      },
      {
        id: 'turn-24030/u',
        turnId: 'turn-24030',
        role: 'user',
        text: '<pier-matter-events>\n[completed] sub-task 1 finished\n</pier-matter-events>',
        at: iso(t0050),
      },
      {
        id: 'turn-24030/a',
        turnId: 'turn-24030',
        role: 'assistant',
        phase: 'final_answer',
        text: '00:50 已回收第 1 路验证结果。',
        at: iso(t0050 + 40_000),
      },
      {
        id: 'turn-24040/u',
        turnId: 'turn-24040',
        role: 'system',
        presentation: { kind: 'notice', title: '后台任务唤醒' },
        text: '后台任务唤醒',
        at: iso(t0055),
      },
      {
        id: 'turn-24040/a',
        turnId: 'turn-24040',
        role: 'assistant',
        phase: 'final_answer',
        text: '00:55 已汇总第 2 路验证结果。',
        at: iso(t0055 + 40_000),
      },
      {
        id: 'turn-24050/u',
        turnId: 'turn-24050',
        role: 'user',
        text: '<pier-peer-message replyMode="none">\n验证回报\n</pier-peer-message>\n\n两路回归均已启动。',
        at: iso(t0102),
      },
      {
        id: 'turn-24050/a',
        turnId: 'turn-24050',
        role: 'assistant',
        phase: 'final_answer',
        text: '01:02 正在等待后台回归收敛。',
        at: iso(t0102 + 40_000),
      },
      {
        id: 'turn-24060/step',
        turnId: 'turn-24060',
        role: 'assistant',
        presentation: { kind: 'tool', name: 'Collect verification results', status: 'running' },
        text: '',
        at: iso(t0107 + 15_000),
      },
    ];

    let activity: Activity = {
      state: 'running',
      since: iso(t0107),
      waiting: [{ kind: 'task', count: 2, label: '等待后台任务', since: iso(t0107) }],
    };
    let steerableTurnId: string | undefined = 'turn-24060';
    let publish!: (change: NativeChange) => void;

    const sessionObj = (): NativeSession => ({
      nativeId,
      title: '主控会话尾窗回归',
      cwd: state,
      updatedAt: iso(Date.now()),
      activity,
    });

    const slicePage = (endExclusive: number, count: number) => {
      const start = Math.max(0, endExclusive - count);
      const selectedTurns = turns.slice(start, endExclusive);
      const ids = new Set(selectedTurns.map((turn) => turn.id));
      return {
        turns: selectedTurns,
        messages: messages.filter((m) => m.turnId && ids.has(m.turnId)),
        history: start > 0 ? { before: selectedTurns[0]!.id } : {},
      };
    };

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
      async read(id, options) {
        if (id !== nativeId) throw new Error('not_found');
        const limit = options?.recentTurns ?? turns.length;
        const page = slicePage(turns.length, limit);
        return {
          session: sessionObj(),
          access: { mode: 'reply' },
          ...page,
          ...(steerableTurnId ? { steerableTurnId } : {}),
        };
      },
      async readHistory(id, request) {
        if (id !== nativeId) throw new Error('not_found');
        const idx = turns.findIndex((turn) => turn.id === request.before);
        const endExclusive = idx >= 0 ? idx : 0;
        const page = slicePage(endExclusive, request.turns);
        return {
          source: { nativeId, cwd: state },
          ...page,
        };
      },
      async send(id, _text, _images, _settings, context) {
        const reqId = context?.requestId ?? randomUUID();
        // Return receipt bound to active running turn without immediately committing to history
        // so the fresh steer enters awaiting-record and can be verified before & after reload.
        return {
          nativeId: id,
          turnId: steerableTurnId,
          clientMessageId: reqId,
        };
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

    const req2159 = '11111111-2159-4159-8159-111111111111';
    const req2223 = '22222222-2223-4223-8223-222222222222';

    await page.addInitScript(
      ({ token, sid, r1, t1, r2, t2 }) => {
        sessionStorage.setItem('ai-pier.token', token);
        if (!sessionStorage.getItem('__pier_window_rollout_seeded')) {
          sessionStorage.setItem('__pier_window_rollout_seeded', '1');
          localStorage.setItem(
            `ai-pier.draft.sent:${sid}:${r1}`,
            JSON.stringify({
              requestId: r1,
              text: '有进展了吗',
              receiptClientId: r1,
              receiptTurnId: 'turn-23926',
              deliveryMode: 'steer',
              submittedAt: t1,
              acceptedAt: t1 + 200,
            }),
          );
          localStorage.setItem(
            `ai-pier.draft.sent:${sid}:${r2}`,
            JSON.stringify({
              requestId: r2,
              text: '目前你恢复执行了吗',
              receiptClientId: r2,
              deliveryMode: 'steer',
              submittedAt: t2,
              acceptedAt: t2 + 180,
            }),
          );
          localStorage.setItem(
            `ai-pier.draft.${sid}`,
            JSON.stringify({ text: '真实未发草稿保留' }),
          );
        }
      },
      { token: journal.token, sid: sessionId, r1: req2159, t1: t2159, r2: req2223, t2: t2223 },
    );

    await page.goto(`${baseUrl}/?lang=zh#session=${encodeURIComponent(sessionId)}`);
    const transcript = page.getByTestId('transcript');
    await transcript.locator('[data-message-id="turn-24050/a"]').waitFor({ state: 'visible' });

    // 1. Both legacy 2h+ old steer drafts auto-settle cleanly on recentTurns=4 (hasEarlier=true)
    //    in BOTH light and dark themes at 390px, while preserving the editable composer draft!
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => {
        localStorage.setItem('ai-pier.theme', value);
        document.documentElement.setAttribute('data-theme', value);
      }, theme);
      await page.reload();
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await transcript.locator('[data-message-id="turn-24050/a"]').waitFor({ state: 'visible' });

      await waitForSentDraftCount(page, sessionId, 0);
      assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);
      assert.equal(await transcript.getByTestId('submission-preview').count(), 0);
      assert.equal(await transcript.getByTestId('submission-unconfirmed').count(), 0);
      assert.equal(
        (await page.getByTestId('reply-input').textContent())?.trim(),
        '真实未发草稿保留',
      );

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${theme} 390px horizontal overflow: ${overflow}px`);
    }

    // 2. Send a FRESH in-flight steer into currently running turn-24060 while hasEarlier=true:
    //    Must NEVER be falsely evicted, both live and after a full reload in light & dark modes!
    const directToggle = page.getByTestId('composer-delivery-direct');
    await directToggle.waitFor({ state: 'visible' });
    if ((await directToggle.getAttribute('aria-pressed')) !== 'true') {
      await directToggle.click();
    }
    const replyInput = page.getByTestId('reply-input');
    await replyInput.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await replyInput.fill('当前轮次新鲜补充引导');
    await page.getByTestId('send').click();

    await transcript.getByTestId('submission-phase-awaiting-record').waitFor({ state: 'visible' });
    await waitForSentDraftCount(page, sessionId, 1);
    assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);

    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => {
        localStorage.setItem('ai-pier.theme', value);
        document.documentElement.setAttribute('data-theme', value);
      }, theme);
      await page.reload();
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await transcript.getByTestId('submission-phase-awaiting-record').waitFor({
        state: 'visible',
      });
      assert.equal((await listSentDraftKeys(page, sessionId)).length, 1);
      assert.equal(await transcript.getByTestId('unlinked-copies').count(), 0);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${theme} 390px fresh steer horizontal overflow: ${overflow}px`);
    }

    // 3. Complete turn-24060 WITHOUT committing the fresh steer (genuinely dropped inside the
    //    current tail window): must surface cleanly in unlinked-copies for user recovery!
    turns[turns.length - 1] = {
      id: 'turn-24060',
      status: 'completed',
      startedAt: iso(t0107),
      completedAt: iso(Date.now()),
    };
    messages[messages.length - 1] = {
      id: 'turn-24060/a',
      turnId: 'turn-24060',
      role: 'assistant',
      phase: 'final_answer',
      text: '01:08 后台验证已收口完成。',
      at: iso(Date.now()),
    };
    activity = { state: 'idle' };
    steerableTurnId = undefined;
    publish({ nativeId, scope: 'messages' });

    const unlinkedCard = transcript.getByTestId('unlinked-copies');
    await unlinkedCard.waitFor({ state: 'visible' });
    await unlinkedCard.locator('.flow-sync-toggle').click();
    await unlinkedCard.getByText('当前轮次新鲜补充引导').waitFor({ state: 'visible' });
    assert.equal((await listSentDraftKeys(page, sessionId)).length, 1);

    // 4. Load all earlier history until hasEarlier becomes false (`page.history` has no `before`):
    //    verify an unlanded historical steer in the now-unpaginated full transcript stays visible
    //    and is NOT falsely evicted by stale `head.history.before`.
    const loadEarlierBtn = page.getByRole('button', { name: /加载更早|Load earlier/i });
    while (await loadEarlierBtn.count()) {
      await loadEarlierBtn.first().click();
      await page.waitForTimeout(200);
    }
    await transcript.locator('[data-message-id="turn-23927/u"]').waitFor({ state: 'visible' });
    await page.evaluate(
      ({ sid, ancientAt }) => {
        localStorage.setItem(
          `ai-pier.draft.sent:${sid}:req-unlanded-full-history`,
          JSON.stringify({
            requestId: 'req-unlanded-full-history',
            text: '全量历史加载后仍保留的未落盘消息',
            receiptClientId: 'req-unlanded-full-history',
            receiptTurnId: 'turn-before-start',
            deliveryMode: 'steer',
            submittedAt: ancientAt,
            acceptedAt: ancientAt + 100,
          }),
        );
      },
      { sid: sessionId, ancientAt: t2159 - 10 * min },
    );
    // Trigger re-render via storage event while keeping full loaded page in memory.
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage')));
    await unlinkedCard.getByText('全量历史加载后仍保留的未落盘消息').waitFor({ state: 'visible' });
    assert.equal(
      (await listSentDraftKeys(page, sessionId)).length,
      2,
      'Once full history is loaded (page.history.before cleared), unlanded steer must stay preserved',
    );
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);
