import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { extractPromptCandidates, PierError } from '../packages/core/src/index.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { openSessionMenu } from './helpers/mobile-nav.ts';

test(
  'Web Transcript and Vue preview auto-load earlier history on upward scroll with zero-jump anchoring, circuit-breaker retry, session isolation, and short-viewport fallback',
  { timeout: 60_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-auto-earlier-'));
    const journal = new SendJournal(state);

    function makeTurnMessages(prefix: string, from: number, to: number) {
      const messages: Message[] = [];
      const turns: { id: string; status: 'completed' }[] = [];
      for (let i = from; i <= to; i++) {
        const turnId = `${prefix}-t${i}`;
        turns.push({ id: turnId, status: 'completed' });
        messages.push(
          {
            id: `${prefix}-u${i}`,
            turnId,
            role: 'user',
            text: `${prefix} 问题 #${i}：用于验证向上滚动自动加载更早历史消息与锚定稳定性的长文本段落。`,
          },
          {
            id: `${prefix}-a${i}`,
            turnId,
            role: 'assistant',
            phase: 'final_answer',
            text: `${prefix} 回复 #${i}：这段详细说明包含多行内容，确保单页对话高度远超视口。\n\n- 校验项 ${i}.1：首屏停在底部且不误触发\n- 校验项 ${i}.2：上滚接近顶部无感拉取上一页\n- 校验项 ${i}.3：插入旧消息前后视口位置零跳动`,
          },
        );
      }
      return { messages, turns };
    }

    const longAId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const longBId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const shortId = 'cccccccc-3333-4333-8333-333333333333';
    const sessionA: NativeSession = {
      nativeId: longAId,
      title: '长历史会话 A',
      cwd: '/tmp/auto-earlier',
      updatedAt: '2026-12-16T10:03:00Z',
    };
    const sessionB: NativeSession = {
      nativeId: longBId,
      title: '长历史会话 B',
      cwd: '/tmp/auto-earlier',
      updatedAt: '2026-12-16T10:02:00Z',
    };
    const sessionShort: NativeSession = {
      nativeId: shortId,
      title: '极短首屏会话 C',
      cwd: '/tmp/auto-earlier',
      updatedAt: '2026-12-16T10:01:00Z',
    };

    const pageA3 = makeTurnMessages('A', 21, 30);
    const pageA2 = makeTurnMessages('A', 11, 20);
    const pageA1 = makeTurnMessages('A', 1, 10);
    const pageB2 = makeTurnMessages('B', 11, 20);
    const pageB1 = makeTurnMessages('B', 1, 10);
    const pageShortLatest = makeTurnMessages('C', 2, 2);
    const pageShortEarlier = makeTurnMessages('C', 1, 1);

    const historyCalls: { nativeId: string; before: string }[] = [];
    let failNextHistoryFor: { nativeId: string; before: string } | null = null;
    let historyDelayMs = 0;

    const allSessions = [sessionA, sessionB, sessionShort];
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return allSessions;
      },
      async lookup(id) {
        return allSessions.find((s) => s.nativeId === id) ?? sessionA;
      },
      async read(id) {
        if (id === longAId) {
          return {
            session: sessionA,
            access: { mode: 'reply' },
            messages: pageA3.messages,
            turns: pageA3.turns,
            history: { before: 'a-page-2' },
          };
        }
        if (id === longBId) {
          return {
            session: sessionB,
            access: { mode: 'reply' },
            messages: pageB2.messages,
            turns: pageB2.turns,
            history: { before: 'b-page-1' },
          };
        }
        return {
          session: sessionShort,
          access: { mode: 'reply' },
          messages: pageShortLatest.messages,
          turns: pageShortLatest.turns,
          history: { before: 'c-page-1' },
        };
      },
      async readPrompts(id) {
        const source = id === longAId ? sessionA : id === longBId ? sessionB : sessionShort;
        const allMessages =
          id === longAId
            ? [...pageA1.messages, ...pageA2.messages, ...pageA3.messages]
            : id === longBId
              ? [...pageB1.messages, ...pageB2.messages]
              : [...pageShortEarlier.messages, ...pageShortLatest.messages];
        return {
          source,
          prompts: extractPromptCandidates(allMessages).map((item, idx) => ({
            ...item,
            seq: idx + 1,
          })),
        };
      },
      async readHistory(id, options) {
        historyCalls.push({ nativeId: id, before: options.before });
        if (historyDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, historyDelayMs));
        }
        if (
          failNextHistoryFor &&
          failNextHistoryFor.nativeId === id &&
          failNextHistoryFor.before === options.before
        ) {
          failNextHistoryFor = null;
          throw new PierError('history_read_failed', '历史分页读取失败，请重试', 502);
        }
        if (id === longAId && options.before === 'a-page-2') {
          return {
            source: sessionA,
            messages: pageA2.messages,
            turns: pageA2.turns,
            history: { before: 'a-page-1' },
          };
        }
        if (id === longAId && options.before === 'a-page-1') {
          return {
            source: sessionA,
            messages: pageA1.messages,
            turns: pageA1.turns,
            history: {},
          };
        }
        if (id === longBId && options.before === 'b-page-1') {
          return {
            source: sessionB,
            messages: pageB1.messages,
            turns: pageB1.turns,
            history: {},
          };
        }
        return {
          source: sessionShort,
          messages: pageShortEarlier.messages,
          turns: pageShortEarlier.turns,
          history: {},
        };
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const service = new PierService([{ adapter, source: 'S' }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const address = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
      page.setDefaultTimeout(10_000);
      const scriptErrors: string[] = [];
      page.on('pageerror', (err) => scriptErrors.push(err.message));

      await page.goto(address + '/#token=' + encodeURIComponent(journal.token));
      await page.getByTestId('session-row').filter({ hasText: '长历史会话 A' }).click();
      const transcript = page.getByTestId('transcript');
      await transcript.getByText('A 回复 #30', { exact: false }).waitFor();
      await page.waitForTimeout(250);

      // 1) Initial load lands at bottom with ZERO false loadEarlier calls.
      const initialMetrics = await transcript.evaluate((el) => ({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        distFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
      }));
      assert.ok(initialMetrics.scrollHeight > initialMetrics.clientHeight + 400);
      assert.ok(
        initialMetrics.distFromBottom < 32,
        `expected initial viewport at bottom, got distFromBottom=${initialMetrics.distFromBottom}`,
      );
      assert.equal(historyCalls.length, 0, 'initial load must not trigger readHistory');

      // 2) Scroll up to <= 240px WITHOUT clicking any button -> auto-loads Page 2 with zero jump.
      await transcript.evaluate((el) => {
        el.scrollTop = 420;
      });
      await page.waitForTimeout(100);
      assert.equal(historyCalls.length, 0, 'scrolling above threshold (>240px) must not trigger');

      // Record first visible message rect just before crossing the 240px threshold.
      historyDelayMs = 80;
      const beforePage2 = await transcript.evaluate((el) => {
        el.scrollTop = 180;
        const edge = el.getBoundingClientRect().top;
        for (const node of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const rect = node.getBoundingClientRect();
          if (rect.height && rect.bottom > edge && rect.top >= edge) {
            return { id: node.dataset.messageId!, offset: rect.top - edge };
          }
        }
        return null;
      });
      assert.ok(beforePage2, 'expected an anchor message near top before loading page 2');

      await transcript.getByText('A 问题 #11', { exact: false }).waitFor();
      // Wait for settle frame and verify NO runaway chain-loading into page 1.
      await page.waitForTimeout(200);
      assert.deepEqual(historyCalls, [{ nativeId: longAId, before: 'a-page-2' }]);

      const afterPage2Offset = await transcript.evaluate((el, id) => {
        const edge = el.getBoundingClientRect().top;
        const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        return node ? node.getBoundingClientRect().top - edge : null;
      }, beforePage2.id);
      assert.ok(afterPage2Offset !== null, 'anchor message must remain rendered');
      assert.ok(
        Math.abs(afterPage2Offset - beforePage2.offset) <= 2,
        `expected zero-jump anchor restoration on page 2, before=${beforePage2.offset}, after=${afterPage2Offset}`,
      );

      // 3) Simulate failure on page 1 -> circuit-breaker pauses auto-load and renders Retry button.
      failNextHistoryFor = { nativeId: longAId, before: 'a-page-1' };
      historyDelayMs = 40;
      await transcript.evaluate((el) => {
        el.scrollTop = 140;
      });
      await page.getByTestId('transcript-history-retry').waitFor();
      await page.getByRole('alert').filter({ hasText: '历史分页读取失败，请重试' }).waitFor();
      assert.equal(historyCalls.length, 2);

      // Scrolling near top while paused must NOT auto-retry in a loop.
      await transcript.evaluate((el) => {
        el.scrollTop = 200;
      });
      await transcript.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.waitForTimeout(200);
      assert.equal(historyCalls.length, 2, 'circuit breaker must prevent retry loop near top');

      // Click Retry (visible at top of viewport) -> recovers and loads Page 1 cleanly to start of history with zero jump.
      const beforePage1 = await transcript.evaluate((el) => {
        const edge = el.getBoundingClientRect().top;
        for (const node of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const rect = node.getBoundingClientRect();
          if (rect.height && rect.bottom > edge && rect.top >= edge) {
            return { id: node.dataset.messageId!, offset: rect.top - edge };
          }
        }
        return null;
      });
      assert.ok(beforePage1);

      await page.getByTestId('transcript-history-retry').click();
      await transcript.getByText('A 问题 #1：', { exact: false }).waitFor();
      await page.getByTestId('transcript-history').waitFor({ state: 'detached' });
      assert.equal(historyCalls.length, 3);

      const afterPage1Offset = await transcript.evaluate((el, id) => {
        const edge = el.getBoundingClientRect().top;
        const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        return node ? node.getBoundingClientRect().top - edge : null;
      }, beforePage1.id);
      assert.ok(afterPage1Offset !== null);
      assert.ok(
        Math.abs(afterPage1Offset - beforePage1.offset) <= 2,
        `expected zero-jump anchor on retry recovery, before=${beforePage1.offset}, after=${afterPage1Offset}`,
      );

      // 4) Scroll A to very top (scrollTop = 0), then switch to Session B -> B MUST open at bottom with 0 false triggers.
      await transcript.evaluate((el) => {
        el.scrollTop = 0;
      });
      const callsBeforeSwitch = historyCalls.length;
      await page.getByTestId('session-row').filter({ hasText: '长历史会话 B' }).click();
      await transcript.getByText('B 回复 #20', { exact: false }).waitFor();
      await page.waitForTimeout(250);
      assert.equal(
        historyCalls.length,
        callsBeforeSwitch,
        'switching from top-scrolled Session A to Session B must not trigger Session B readHistory',
      );
      const bDistFromBottom = await transcript.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      );
      assert.ok(bDistFromBottom < 32, 'Session B must start anchored at bottom');

      // Verify scroll-away & scroll-back error recovery on Session B.
      failNextHistoryFor = { nativeId: longBId, before: 'b-page-1' };
      historyDelayMs = 30;
      await transcript.evaluate((el) => {
        el.scrollTop = 120;
      });
      await page.getByTestId('transcript-history-retry').waitFor();
      assert.equal(historyCalls.length, callsBeforeSwitch + 1);
      // Scroll away past 240px to re-arm, then scroll back up into <= 240px -> recovers automatically.
      await transcript.evaluate((el) => {
        el.scrollTop = 500;
      });
      await page.waitForTimeout(80);
      await transcript.evaluate((el) => {
        el.scrollTop = 100;
      });
      await transcript.getByText('B 问题 #1：', { exact: false }).waitFor();
      assert.equal(historyCalls.length, callsBeforeSwitch + 2);

      // 5) Short non-scrollable viewport fallback: 0 auto-loads on open, lightweight clickable button works.
      const callsBeforeShort = historyCalls.length;
      await page.getByTestId('session-row').filter({ hasText: '极短首屏会话 C' }).click();
      await transcript.getByText('C 回复 #2', { exact: false }).waitFor();
      await page.waitForTimeout(200);
      assert.equal(
        historyCalls.length,
        callsBeforeShort,
        'short non-scrollable session must not auto-trigger readHistory',
      );
      const fallbackTrigger = page.getByTestId('transcript-history-trigger');
      await fallbackTrigger.waitFor();
      assert.equal(
        await page.getByTestId('transcript-history').getAttribute('data-state'),
        'manual',
      );
      assert.equal(await fallbackTrigger.innerText(), '查看更早的消息');
      await fallbackTrigger.click();
      await transcript.getByText('C 问题 #1：', { exact: false }).waitFor();
      assert.equal(historyCalls.length, callsBeforeShort + 1);

      // 6) Verify Vue preview (/vue/) also auto-loads on upward scroll with zero jump & retry.
      const callsBeforeVue = historyCalls.length;
      await page.getByTestId('session-row').filter({ hasText: '长历史会话 A' }).click();
      await transcript.getByText('A 回复 #30', { exact: false }).waitFor();
      await openSessionMenu(page);
      await page.getByRole('link', { name: '用 Vue 版查看' }).click();
      const vueBody = page.getByTestId('vue-preview-transcript');
      await vueBody.getByText('A 回复 #30', { exact: false }).waitFor();
      await page.waitForTimeout(250);
      assert.equal(
        historyCalls.length,
        callsBeforeVue,
        'Vue preview must not trigger readHistory on initial bottom load',
      );
      const vueBefore = await vueBody.evaluate((el) => {
        el.scrollTop = 160;
        const edge = el.getBoundingClientRect().top;
        for (const node of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const rect = node.getBoundingClientRect();
          if (rect.height && rect.bottom > edge && rect.top >= edge) {
            return { id: node.dataset.messageId!, offset: rect.top - edge };
          }
        }
        return null;
      });
      assert.ok(vueBefore);
      await vueBody.getByText('A 问题 #11', { exact: false }).waitFor();
      await page.waitForTimeout(150);
      assert.equal(historyCalls.length, callsBeforeVue + 1);
      const vueAfterOffset = await vueBody.evaluate((el, id) => {
        const edge = el.getBoundingClientRect().top;
        const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        return node ? node.getBoundingClientRect().top - edge : null;
      }, vueBefore.id);
      assert.ok(vueAfterOffset !== null);
      assert.ok(
        Math.abs(vueAfterOffset - vueBefore.offset) <= 2,
        `expected zero-jump anchor in Vue preview, before=${vueBefore.offset}, after=${vueAfterOffset}`,
      );

      assert.deepEqual(scriptErrors, []);
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);
