import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import {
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
import { openMobileSessionList } from './helpers/mobile-nav.ts';

function buildPagedHistory(totalTurns: number) {
  const turns: TurnSummary[] = [];
  const messages: Message[] = [];
  const baseMs = Date.parse('2026-12-20T08:00:00Z');
  for (let i = 0; i < totalTurns; i += 1) {
    const turnId = `turn-${i}`;
    const userAt = new Date(baseMs + i * 120_000).toISOString();
    const asstAt = new Date(baseMs + i * 120_000 + 30_000).toISOString();
    turns.push({
      id: turnId,
      status: 'completed',
      startedAt: userAt,
      completedAt: asstAt,
    });
    if (i === 0) {
      messages.push(
        {
          id: 'm-old-user',
          turnId,
          role: 'user',
          text: '2026年快结束了，希望给我一封信',
          at: userAt,
        },
        {
          id: 'm-old-assistant',
          turnId,
          role: 'assistant',
          text: '亲爱的朋友，这封岁末回信写给未来的你，愿新的一年万事顺遂。',
          at: asstAt,
        },
      );
    } else {
      messages.push(
        {
          id: `m-u-${i}`,
          turnId,
          role: 'user',
          text: `日常整理记录第 ${i} 条`,
          at: userAt,
        },
        {
          id: `m-a-${i}`,
          turnId,
          role: 'assistant',
          text: `已归档第 ${i} 条工作笔记。`,
          at: asstAt,
        },
      );
    }
  }
  return { turns, messages };
}

async function setupFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-content-search-web-'));
  const totalTurns = historyLimits.recentTurns + 8;
  const longHistory = buildPagedHistory(totalTurns);
  const nowIso = '2026-12-26T10:00:00Z';

  const alphaMeta: NativeSession = {
    nativeId: 'alpha-letter',
    title: '日常整理工作台',
    cwd: join(dir, 'notes'),
    updatedAt: nowIso,
    activity: { state: 'idle' },
  };
  const betaMeta: NativeSession = {
    nativeId: 'beta-release',
    title: '版本复盘记录',
    cwd: join(dir, 'release'),
    updatedAt: '2026-12-26T09:50:00Z',
    activity: { state: 'idle' },
  };
  const betaMessages: Message[] = [
    {
      id: 'beta-u1',
      turnId: 'beta-t0',
      role: 'user',
      text: '请核对下周发版检查项',
      at: '2026-12-26T09:49:00Z',
    },
    {
      id: 'beta-a1',
      turnId: 'beta-t0',
      role: 'assistant',
      text: '发布清单已核对完成，准备进入灰度阶段并开启监控观察。',
      at: '2026-12-26T09:50:00Z',
    },
  ];
  const betaTurns: TurnSummary[] = [
    {
      id: 'beta-t0',
      status: 'completed',
      startedAt: '2026-12-26T09:49:00Z',
      completedAt: '2026-12-26T09:50:00Z',
    },
  ];

  let historyLoads = 0;

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [alphaMeta, betaMeta];
    },
    async lookup(nativeId) {
      if (nativeId === alphaMeta.nativeId) return alphaMeta;
      if (nativeId === betaMeta.nativeId) return betaMeta;
      throw new Error(`Unknown session ${nativeId}`);
    },
    async read(nativeId, options) {
      if (nativeId === betaMeta.nativeId) {
        return {
          session: betaMeta,
          access: { mode: 'reply' },
          turns: betaTurns,
          messages: betaMessages,
        };
      }
      const limit = options?.recentTurns;
      if (limit && limit < longHistory.turns.length) {
        const startTurn = longHistory.turns.length - limit;
        const sliceTurns = longHistory.turns.slice(startTurn);
        const turnSet = new Set(sliceTurns.map((turn) => turn.id));
        return {
          session: alphaMeta,
          access: { mode: 'reply' },
          turns: sliceTurns,
          messages: longHistory.messages.filter((m) => m.turnId && turnSet.has(m.turnId)),
          history: { before: String(startTurn) },
        };
      }
      return {
        session: alphaMeta,
        access: { mode: 'reply' },
        turns: longHistory.turns,
        messages: longHistory.messages,
      };
    },
    async readHistory(nativeId, req) {
      assert.equal(nativeId, alphaMeta.nativeId);
      historyLoads += 1;
      const beforeIdx = Number(req.before);
      const startIdx = Math.max(0, beforeIdx - req.turns);
      const sliceTurns = longHistory.turns.slice(startIdx, beforeIdx);
      const turnSet = new Set(sliceTurns.map((turn) => turn.id));
      return {
        source: { nativeId: alphaMeta.nativeId, cwd: alphaMeta.cwd },
        turns: sliceTurns,
        messages: longHistory.messages.filter((m) => m.turnId && turnSet.has(m.turnId)),
        ...(startIdx > 0 && { history: { before: String(startIdx) } }),
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const service = new PierService([{ adapter, source: 'search-web' }], () => true);
  const journal = new SendJournal(dir);
  const server = buildServer({
    journal,
    service,
    webRoot: resolve('apps/web/dist'),
    searchBackfillDelayMs: 0,
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl, token: journal.token });
  const catalog = (await client.list()).sessions;
  const alpha = catalog.find((s) => s.nativeId === alphaMeta.nativeId)!;
  const beta = catalog.find((s) => s.nativeId === betaMeta.nativeId)!;
  assert.ok(alpha && beta);

  // Wait until background backfill finishes indexing both sessions (empty query checks status without deferring backfill)
  for (let i = 0; i < 60; i += 1) {
    const probe = await client.find('', { scope: 'content' });
    if ((probe.contentIndex?.indexedSessions ?? 0) >= 2 && !probe.contentIndex?.indexing) {
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  return {
    baseUrl,
    token: journal.token,
    alphaId: alpha.id,
    betaId: beta.id,
    getHistoryLoads: () => historyLoads,
  };
}

async function assertNoSidebarOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>('.pier-session-sidebar');
    if (!sidebar) return ['missing-sidebar'];
    const targets: Array<[string, HTMLElement | null]> = [
      ['document', document.documentElement],
      ['sidebar', sidebar],
      ['side-scroll', sidebar.querySelector<HTMLElement>('.side-scroll')],
      [
        'content-matches',
        sidebar.querySelector<HTMLElement>('[data-testid="sidebar-content-matches"]'),
      ],
    ];
    return targets
      .filter(([, el]) => el && el.scrollWidth > el.clientWidth + 1)
      .map(([name, el]) => `${name}:${el!.scrollWidth}>${el!.clientWidth}`);
  });
  assert.deepEqual(overflow, [], `${label}: horizontal overflow detected`);
}

test(
  'Sidebar and Cmd+K content search highlight snippets, jump to historical messages, and stay clean in light, dark, and 390px mobile views',
  { timeout: 60_000 },
  async (t) => {
    const fx = await setupFixture(t);
    const browser = await chromium.launch();
    t.after(async () => {
      await browser.close();
    });

    // 1. Desktop Light + Dark matrix
    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.addInitScript((mode: string) => {
        window.localStorage.setItem('ai-pier.theme', mode);
        window.localStorage.setItem('ai-pier.locale', 'zh');
      }, theme);

      const searchRequests: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes('/api/sessions/search')) {
          searchRequests.push(new URL(req.url()).searchParams.get('query') ?? '');
        }
      });

      await page.goto(`${fx.baseUrl}/#token=${encodeURIComponent(fx.token)}`);
      const searchInput = page.locator('.pier-session-sidebar input[type="search"]');
      await searchInput.waitFor({ state: 'visible' });

      // Single ASCII char must NOT trigger a remote content search request
      await searchInput.fill('a');
      await page.waitForTimeout(340);
      assert.equal(searchRequests.length, 0, 'single ASCII char should not fire content search');

      // Search phrase absent from session titles -> content match appears, no empty-state error
      await searchInput.fill('2026年');
      const contentSection = page.getByTestId('sidebar-content-matches');
      await contentSection.waitFor({ state: 'visible' });
      const userMatch = contentSection.locator(
        `[data-testid="sidebar-content-match"][data-match-message-id="m-old-user"]`,
      );
      await userMatch.waitFor({ state: 'visible' });
      const markText = await userMatch.locator('mark.pier-search-mark').first().textContent();
      assert.equal(markText, '2026年');
      assert.equal(await page.locator('.pier-session-sidebar .empty-state').count(), 0);
      await assertNoSidebarOverflow(page, `desktop-${theme}`);

      // Backspace/re-type to cached query should resolve from LRU cache without duplicate network call
      const requestsAfterFirstHit = searchRequests.length;
      await searchInput.fill('2026年快');
      await page.waitForTimeout(340);
      const requestsAfterRefine = searchRequests.length;
      assert.ok(requestsAfterRefine > requestsAfterFirstHit);
      await searchInput.fill('2026年');
      await userMatch.waitFor({ state: 'visible' });
      await page.waitForTimeout(340);
      assert.equal(
        searchRequests.length,
        requestsAfterRefine,
        'cached query should return instantly without duplicate network request',
      );

      // Click historical match older than recentTurns -> auto-loads history & highlights message
      await userMatch.click();
      const targetMessage = page.locator('.transcript [data-message-id="m-old-user"]');
      await targetMessage.waitFor({ state: 'visible', timeout: 10_000 });
      assert.ok(fx.getHistoryLoads() >= 1, 'must auto-load earlier history pages to reach old hit');
      const highlighted = await targetMessage.getAttribute('data-search-jump-highlight');
      assert.equal(highlighted, 'true', `expected jump highlight pulse in ${theme} mode`);

      // Cmd/Ctrl+K CommandPalette content search + keyboard Enter jump to Session B
      await page.keyboard.press('Control+k');
      const paletteInput = page.getByTestId('command-palette-search');
      await paletteInput.waitFor({ state: 'visible' });
      await paletteInput.fill('灰度阶段');
      const paletteMatches = page.getByTestId('command-palette-content-matches');
      await paletteMatches.waitFor({ state: 'visible' });
      const paletteHit = paletteMatches.locator(
        '[data-testid="command-palette-content-match"][data-match-message-id="beta-a1"]',
      );
      await paletteHit.waitFor({ state: 'visible' });
      assert.equal(
        await paletteHit.locator('mark.pier-search-mark').first().textContent(),
        '灰度阶段',
      );
      await paletteInput.press('Enter');
      const betaTarget = page.locator('.transcript [data-message-id="beta-a1"]');
      await betaTarget.waitFor({ state: 'visible', timeout: 10_000 });
      assert.equal(await betaTarget.getAttribute('data-search-jump-highlight'), 'true');

      if (theme === 'light') {
        // P1-3: Switching A (jumped) -> B -> A via normal sidebar row click must NOT replay stale jump/highlight
        await searchInput.fill('');
        const alphaRow = page.locator('.pier-session-sidebar .session-item', {
          hasText: '日常整理工作台',
        });
        await alphaRow.first().click();
        await page.locator('.transcript').waitFor({ state: 'visible' });
        await page.waitForTimeout(300);
        assert.equal(
          await page.locator('.transcript [data-search-jump-highlight="true"]').count(),
          0,
          'switching back to session A normally must not replay stale jump highlight',
        );

        // P2-4: CommandPalette shrinking result set must clamp active index cleanly on ArrowDown/ArrowUp
        await page.keyboard.press('Control+k');
        await paletteInput.waitFor({ state: 'visible' });
        await paletteInput.press('ArrowDown');
        await paletteInput.press('ArrowDown');
        await paletteInput.fill('灰度阶段');
        await paletteHit.waitFor({ state: 'visible' });
        await paletteInput.press('ArrowDown');
        assert.equal(
          await page
            .locator('[data-testid="command-palette-dialog"] [role="option"][aria-selected="true"]')
            .count(),
          1,
          'clamped ArrowDown after list shrink must keep a valid highlighted option',
        );
        await page.locator('[data-testid="command-palette-dialog"] header button').click();
        await page.getByTestId('command-palette-dialog').waitFor({ state: 'hidden' });

        // P2-3: Responses with contentIndex.indexing=true must NOT be locked into LRU cache
        let indexingProbeCalls = 0;
        await page.route('**/api/sessions/search*', async (route) => {
          const url = new URL(route.request().url());
          if (url.searchParams.get('query') === '灰度阶段') {
            indexingProbeCalls += 1;
            if (indexingProbeCalls === 1) {
              await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                  sessions: [],
                  issues: [],
                  totalMatches: 0,
                  omittedMatches: 0,
                  contentMatches: [],
                  contentIndex: { indexedSessions: 1, totalSessions: 2, indexing: true },
                }),
              });
              return;
            }
          }
          await route.continue();
        });
        await searchInput.fill('灰度阶段');
        await page.getByTestId('sidebar-content-indexing').waitFor({ state: 'visible' });
        assert.equal(indexingProbeCalls, 1);
        await searchInput.fill('');
        await searchInput.fill('灰度阶段');
        await page
          .locator('[data-testid="sidebar-content-match"][data-match-message-id="beta-a1"]')
          .waitFor({ state: 'visible' });
        assert.equal(
          indexingProbeCalls,
          2,
          'indexing:true response must not be cached in LRU; retry must refetch fresh results',
        );
        await page.unroute('**/api/sessions/search*');
      }

      await context.close();
    }

    // 2. Mobile 390px narrow screen (dark theme)
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobileCtx.newPage();
    await mobilePage.addInitScript(() => {
      window.localStorage.setItem('ai-pier.theme', 'dark');
      window.localStorage.setItem('ai-pier.locale', 'zh');
    });
    await mobilePage.goto(`${fx.baseUrl}/#token=${encodeURIComponent(fx.token)}`);
    await openMobileSessionList(mobilePage);

    const mobileSearch = mobilePage.locator('.pier-session-sidebar input[type="search"]');
    await mobileSearch.waitFor({ state: 'visible' });
    await mobileSearch.fill('一封信');
    const mobileMatches = mobilePage.getByTestId('sidebar-content-matches');
    await mobileMatches.waitFor({ state: 'visible' });
    await assertNoSidebarOverflow(mobilePage, 'mobile-390-dark');

    await mobileMatches
      .locator('[data-testid="sidebar-content-match"][data-match-message-id="m-old-user"]')
      .click();
    await mobilePage.locator('.transcript [data-message-id="m-old-user"]').waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    await mobileCtx.close();
  },
);
