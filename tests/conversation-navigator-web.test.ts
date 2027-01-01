import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import {
  formatPeerMessageEnvelope,
  historyLimits,
  type Adapter,
  type Message,
  type NativeSession,
  type TurnSummary,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

const SCREENSHOT_DIR = process.env.PIER_NAV_SCREENSHOT_DIR || '';

function buildNavigatorFixtureTurns() {
  const totalTurns = 34;
  const turns: TurnSummary[] = [];
  const messagesByTurn = new Map<string, Message[]>();
  const baseMs = Date.parse('2027-01-01T08:00:00Z');
  let humanCount = 0;
  let syntheticCount = 0;

  for (let i = 1; i <= totalTurns; i += 1) {
    const turnId = `nav-turn-${i}`;
    const userAt = new Date(baseMs + i * 120_000).toISOString();
    const asstAt = new Date(baseMs + i * 120_000 + 35_000).toISOString();
    turns.push({ id: turnId, status: 'completed', startedAt: userAt, completedAt: asstAt });

    const msgs: Message[] = [];
    if (i === 7 || i === 15 || i === 23) {
      syntheticCount += 1;
      msgs.push({
        id: `nav-sys-${i}`,
        turnId,
        role: 'user',
        at: userAt,
        text: `<pier-worker-events>\n- title=后台巡检 #${i} | status=completed | digest="已汇报第 ${i} 轮状态"\n</pier-worker-events>`,
      });
    } else if (i === 28) {
      syntheticCount += 1;
      msgs.push({
        id: `nav-sys-${i}`,
        turnId,
        role: 'user',
        at: userAt,
        text: formatPeerMessageEnvelope('自动同步跨会话状态摘要', {
          fromSessionId: 'codex.0123456789abcdef01234567.peer',
          fromTitle: '协作者会话',
          replyMode: 'none',
        }),
      });
    } else {
      humanCount += 1;
      const text =
        i === 2
          ? '核心目标：优化跨分页历史定位与 390px 零遮挡导航体验'
          : i === totalTurns
            ? '最新确认：请验证移动端默认落在「我的提问」且桌面端支持 16px 时间轴'
            : `第 ${i} 轮架构与界面打磨讨论：核对性能指标、亮暗色对比度与滚动锚定。`;
      msgs.push({
        id: `nav-u-${i}`,
        turnId,
        role: 'user',
        at: userAt,
        text,
      });
      if (i === 2 || i === totalTurns - 1 || i === totalTurns) {
        msgs.push({
          id: `nav-img-${i}`,
          turnId,
          role: 'user',
          at: userAt,
          text: `capture-${i}.png`,
          presentation: {
            kind: 'attachment',
            imageKey: `11111111111111111111111111111111111111111111111111111111111111${String(i).padStart(2, '0')}`,
            name: `capture-${i}.png`,
          },
        });
      }
    }

    msgs.push({
      id: `nav-a-${i}`,
      turnId,
      role: 'assistant',
      phase: 'final_answer',
      at: asstAt,
      text: `已完成第 ${i} 轮分析与验证，相关改动均保持零横向溢出和低内存占用。`,
    });
    messagesByTurn.set(turnId, msgs);
  }

  return { totalTurns, turns, messagesByTurn, humanCount, syntheticCount };
}

async function saveShot(page: Page, filename: string) {
  if (!SCREENSHOT_DIR) return;
  if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SCREENSHOT_DIR, filename) });
}

test(
  'Codex-style conversation navigator works end-to-end across mobile 390px and desktop 1280px in light and dark themes',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-navigator-e2e-'));
    const fixture = buildNavigatorFixtureTurns();
    const longId = 'nav-long-session';
    const secondId = 'nav-second-session';
    const thirdId = 'nav-third-session';

    const sessions: NativeSession[] = [
      {
        nativeId: longId,
        title: 'AI Pier 核心导航重构',
        cwd: join(dir, 'agent-dialogue-github'),
        updatedAt: '2027-01-01T10:15:00Z',
        activity: { state: 'idle' },
      },
      {
        nativeId: secondId,
        title: '性能优化与监控告警',
        cwd: join(dir, 'perf-workbench'),
        updatedAt: '2027-01-01T10:10:00Z',
        activity: { state: 'running' },
      },
      {
        nativeId: thirdId,
        title: '发布前灰度验收清单',
        cwd: join(dir, 'release-ops'),
        updatedAt: '2027-01-01T09:50:00Z',
        activity: { state: 'idle' },
      },
    ];

    function sliceLongWindow(endExclusive: number, count: number) {
      const start = Math.max(0, endExclusive - count);
      const turns = fixture.turns.slice(start, endExclusive);
      const messages = turns.flatMap((turn) => fixture.messagesByTurn.get(turn.id) ?? []);
      return {
        turns,
        messages,
        history: start > 0 ? { before: `page:${start}` } : undefined,
      };
    }

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return sessions;
      },
      async lookup(id) {
        return sessions.find((s) => s.nativeId === id) ?? sessions[0]!;
      },
      async read(id, options) {
        if (id === longId) {
          const count = options?.recentTurns ?? historyLimits.recentTurns;
          return {
            session: sessions[0]!,
            access: { mode: 'reply' },
            ...sliceLongWindow(fixture.turns.length, count),
          };
        }
        const meta = sessions.find((s) => s.nativeId === id) ?? sessions[1]!;
        return {
          session: meta,
          access: { mode: 'reply' },
          turns: [
            {
              id: `${id}-t1`,
              status: 'completed',
              startedAt: meta.updatedAt,
              completedAt: meta.updatedAt,
            },
          ],
          messages: [
            {
              id: `${id}-u1`,
              turnId: `${id}-t1`,
              role: 'user',
              at: meta.updatedAt,
              text: `切换到「${meta.title}」后的首条提问`,
            },
            {
              id: `${id}-a1`,
              turnId: `${id}-t1`,
              role: 'assistant',
              phase: 'final_answer',
              at: meta.updatedAt,
              text: `这是「${meta.title}」的响应内容。`,
            },
          ],
        };
      },
      async readHistory(id, options) {
        assert.equal(id, longId);
        const m = /^page:(\d+)$/.exec(options.before);
        assert.ok(m, `unexpected cursor ${options.before}`);
        return {
          source: { nativeId: longId, cwd: sessions[0]!.cwd },
          ...sliceLongWindow(Number(m[1]), options.turns),
        };
      },
      async send() {
        throw new Error('not used');
      },
    };

    const journal = new SendJournal(dir);
    const service = new PierService([{ adapter, source: 'nav-src' }], () => true);
    const server = buildServer({ service, journal, webRoot: resolve('apps/web/dist') });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({ headless: true });

    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl, token: journal.token });
    const listed = await client.list();
    const longPublicId = listed.sessions.find((s) => s.nativeId === longId)!.id;
    const secondPublicId = listed.sessions.find((s) => s.nativeId === secondId)!.id;
    const sessionUrl = `${baseUrl}/#${new URLSearchParams({ token: journal.token, session: longPublicId })}`;

    for (const theme of ['dark', 'light'] as const) {
      // ==================== MOBILE 390x844 ====================
      const mobileContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        colorScheme: theme,
      });
      const mobilePage = await mobileContext.newPage();
      const mobileErrors: string[] = [];
      mobilePage.on('pageerror', (err) => mobileErrors.push(err.message));

      const aroundTurnRequests: string[] = [];
      mobilePage.on('request', (req) => {
        if (req.url().includes('/history') && req.url().includes('aroundTurn=')) {
          aroundTurnRequests.push(req.url());
        }
      });

      await mobilePage.addInitScript((mode) => {
        localStorage.setItem('ai-pier.theme', mode);
      }, theme);
      await mobilePage.goto(sessionUrl);
      await mobilePage.locator(`html[data-theme="${theme}"]`).waitFor();
      await mobilePage.getByTestId('transcript').waitFor();

      // Verify full human prompt count (30, NOT head page's 4) appears in unified topbar trigger.
      const navTrigger = mobilePage.getByTestId('conversation-nav-trigger');
      await navTrigger.waitFor({ state: 'visible' });
      await mobilePage.waitForFunction(
        (expected) =>
          document.querySelector('[data-testid="conversation-nav-count"]')?.textContent?.trim() ===
          String(expected),
        fixture.humanCount,
      );

      // Scroll mid-way and verify OutlineFab is completely gone (zero obstruction).
      await mobilePage.getByTestId('transcript').evaluate((el) => {
        el.scrollTop = Math.floor(el.scrollHeight / 2);
      });
      await mobilePage.waitForTimeout(120);
      assert.equal(await mobilePage.getByTestId('outline-fab').count(), 0);
      const mobileOverflow = await mobilePage.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(mobileOverflow <= 1, `mobile base overflow ${mobileOverflow}`);
      await saveShot(mobilePage, `nav-mobile-390-base-${theme}.png`);

      // Open mobile bottom sheet: default tab MUST be "My Prompts" (我的提问).
      await navTrigger.click();
      await mobilePage.getByTestId('conversation-navigator-sheet').waitFor({ state: 'visible' });
      await mobilePage.waitForTimeout(260);
      assert.equal(
        await mobilePage.getByTestId('navigator-tab-prompts').getAttribute('aria-selected'),
        'true',
      );
      assert.equal(
        await mobilePage.getByTestId('navigator-tab-sessions').getAttribute('aria-selected'),
        'false',
      );

      // Default "human only" filter hides 4 synthetic prompts => 30 cards; toggling reveals all 34.
      const promptCards = mobilePage.locator('[data-testid="navigator-prompt-list"] button');
      assert.equal(await promptCards.count(), fixture.humanCount);
      await saveShot(mobilePage, `nav-mobile-390-prompts-${theme}.png`);

      await mobilePage.getByTestId('navigator-human-only-toggle').click();
      assert.equal(await promptCards.count(), fixture.totalTurns);
      await mobilePage.getByTestId('navigator-human-only-toggle').click();
      assert.equal(await promptCards.count(), fixture.humanCount);

      // Search for early prompt #2 (not loaded in current head page) and click to cross-page jump.
      await mobilePage.getByTestId('navigator-prompt-search').fill('零遮挡导航体验');
      assert.equal(await promptCards.count(), 1);
      await promptCards.first().click();

      await mobilePage.locator('[data-message-id="nav-u-2"]').waitFor({ state: 'visible' });
      assert.ok(
        aroundTurnRequests.some((url) => url.includes('aroundTurn=nav-turn-2')),
        `expected aroundTurn=nav-turn-2 request, got ${JSON.stringify(aroundTurnRequests)}`,
      );
      // Bounded DOM check: we must NOT pull all 34 turns into DOM.
      const mountedUserBubbles = await mobilePage.locator('.flow-user-bubble').count();
      assert.ok(
        mountedUserBubbles <= 10,
        `expected bounded aroundTurn window, got ${mountedUserBubbles} user bubbles`,
      );
      assert.equal(
        await mobilePage
          .locator('[data-message-id="nav-u-2"]')
          .getAttribute('data-search-jump-highlight'),
        'true',
      );
      await saveShot(mobilePage, `nav-mobile-390-jumped-${theme}.png`);

      // Jump back to latest restores the latest prompt (#34).
      await mobilePage.locator('.jump-latest').click();
      await mobilePage
        .locator(`[data-message-id="nav-u-${fixture.totalTurns}"]`)
        .waitFor({ state: 'visible' });

      // Re-open sheet, switch to "Recent Sessions" tab, and jump directly to the second session.
      await navTrigger.click();
      await mobilePage.getByTestId('navigator-tab-sessions').click();
      await mobilePage.getByTestId('navigator-recent-sessions').waitFor({ state: 'visible' });
      await mobilePage.waitForTimeout(260);
      await saveShot(mobilePage, `nav-mobile-390-sessions-${theme}.png`);

      await mobilePage.locator(`.cnav-session-card[data-session-id="${secondPublicId}"]`).click();
      await mobilePage.locator(`[data-message-id="${secondId}-u1"]`).waitFor({ state: 'visible' });

      assert.deepEqual(mobileErrors, []);
      await mobileContext.close();

      // ==================== DESKTOP 1280x840 ====================
      const desktopContext = await browser.newContext({
        viewport: { width: 1280, height: 840 },
        colorScheme: theme,
      });
      const desktopPage = await desktopContext.newPage();
      const desktopErrors: string[] = [];
      desktopPage.on('pageerror', (err) => desktopErrors.push(err.message));

      const desktopAroundRequests: string[] = [];
      desktopPage.on('request', (req) => {
        if (req.url().includes('/history') && req.url().includes('aroundTurn=')) {
          desktopAroundRequests.push(req.url());
        }
      });

      await desktopPage.addInitScript((mode) => {
        localStorage.setItem('ai-pier.theme', mode);
      }, theme);
      await desktopPage.goto(sessionUrl);
      await desktopPage.locator(`html[data-theme="${theme}"]`).waitFor();
      await desktopPage.getByTestId('transcript').waitFor();

      await desktopPage.waitForFunction(
        (expected) =>
          document.querySelector('[data-testid="conversation-nav-count"]')?.textContent?.trim() ===
          String(expected),
        fixture.humanCount,
      );

      // Verify right-edge 16px timeline rail renders, shows hover preview, and does not overflow.
      const rail = desktopPage.getByTestId('prompt-timeline-rail');
      await rail.waitFor({ state: 'visible' });
      const railBox = await rail.boundingBox();
      assert.ok(
        railBox && railBox.width <= 18,
        `expected <=16px rail, got ${JSON.stringify(railBox)}`,
      );

      const firstTick = rail.locator('.cnav-rail-tick').nth(1);
      await firstTick.hover();
      const tooltip = desktopPage.getByTestId('prompt-timeline-tooltip');
      await tooltip.waitFor({ state: 'visible' });
      assert.match((await tooltip.textContent()) ?? '', /#2/);

      // Toggle desktop prompt drawer via Ctrl+J shortcut.
      await desktopPage.keyboard.press('Control+j');
      const drawer = desktopPage.getByTestId('conversation-navigator-drawer');
      await drawer.waitFor({ state: 'visible' });

      // Filter chips: mine vs all vs images.
      const desktopCards = drawer.locator('[data-testid="navigator-prompt-list"] button');
      assert.equal(await desktopCards.count(), fixture.humanCount);
      await drawer.getByTestId('navigator-filter-all').click();
      assert.equal(await desktopCards.count(), fixture.totalTurns);
      await drawer.getByTestId('navigator-filter-images').click();
      assert.equal(await desktopCards.count(), 3);
      await drawer.getByTestId('navigator-filter-human').click();
      assert.equal(await desktopCards.count(), fixture.humanCount);

      // Click early prompt #2 from the desktop drawer => cross-page aroundTurn jump + highlight.
      await drawer.getByTestId('navigator-prompt-search').fill('#2');
      await desktopCards.first().click();
      await desktopPage.locator('[data-message-id="nav-u-2"]').waitFor({ state: 'visible' });
      assert.ok(
        desktopAroundRequests.some((url) => url.includes('aroundTurn=nav-turn-2')),
        `expected desktop aroundTurn=nav-turn-2, got ${JSON.stringify(desktopAroundRequests)}`,
      );
      assert.equal(
        await desktopPage
          .locator('[data-message-id="nav-u-2"]')
          .getAttribute('data-search-jump-highlight'),
        'true',
      );
      const desktopOverflow = await desktopPage.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(desktopOverflow <= 1, `desktop overflow ${desktopOverflow}`);
      await saveShot(desktopPage, `nav-desktop-1280-drawer-${theme}.png`);

      // Press Ctrl+J again closes drawer cleanly.
      await desktopPage.keyboard.press('Control+j');
      await drawer.waitFor({ state: 'hidden' });

      assert.deepEqual(desktopErrors, []);
      await desktopContext.close();
    }
  },
);
