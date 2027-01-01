import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

// Screenshots are QA evidence under the gitignored dist tree; override with
// MOBILE_TABBAR_QA_DIR when collecting them from an isolated run (e.g. Docker).
const QA_DIR = process.env.MOBILE_TABBAR_QA_DIR || resolve('dist/mobile-tabbar-qa');

const sessions: NativeSession[] = [
  {
    nativeId: 'wp2-acceptance',
    title: 'WP2 验收会话',
    cwd: join(tmpdir(), 'wp2-acceptance'),
    updatedAt: new Date().toISOString(),
    activity: { state: 'running' },
  },
];

const messages: Message[] = [
  { id: 'm1', role: 'user', text: '你好' },
  { id: 'm2', role: 'assistant', text: '你好，我在。' },
];

let dir: string;
let base: string;
let token: string;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;

before(async () => {
  await mkdir(QA_DIR, { recursive: true });
  dir = await mkdtemp(join(tmpdir(), 'pier-wp2-tabbar-'));
  const entryFile = join(dir, 'wp2-views.js');
  // The number of primary views is controlled by the page URL query so the
  // same fixture exercises the 0/1/2/3/4 primary-view matrix.
  await writeFile(
    entryFile,
    `
    export function register(host) {
      const n = Number(new URLSearchParams(location.search).get('n') || '0');
      const views = Array.from({ length: Math.max(0, Math.min(4, n)) }, (_, i) => ({
        id: 'wp2-v' + (i + 1),
        title: '视图' + (i + 1),
        order: 10 + i,
        icon: 'layers',
        mount() {},
      }));
      const dispose = views.map(view => host.registerWorkspaceView(view));
      return () => dispose.forEach(remove => remove());
    }
  `,
  );
  const lookup = async (id: string) => {
    const record = sessions.find((session) => session.nativeId === id);
    assert.ok(record);
    return record;
  };
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return sessions;
    },
    lookup,
    async read(id) {
      return { session: await lookup(id), messages, access: { mode: 'reply' } };
    },
    async create() {
      assert.fail('Unexpected create');
    },
    async send() {
      assert.fail('Unexpected send');
    },
  };
  const service = new PierService([{ adapter, source: 'wp2' }], () => true);
  const journal = new SendJournal(dir);
  token = journal.token;
  server = buildServer({
    service,
    journal,
    webRoot: resolve('apps/web/dist'),
    plugins: [{ id: 'wp2-views', name: 'WP2 Views', protocolVersion: 1, web: { entryFile } }],
  });
  const listen = await server.listen({ host: '127.0.0.1', port: 0 });
  base = listen;
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
});

after(async () => {
  await browser?.close();
  await server?.close();
  await rm(dir, { recursive: true, force: true });
});

async function newPhonePage(width: number, theme: 'light' | 'dark', height = 844): Promise<Page> {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width, height },
    hasTouch: true,
  });
  await context.addInitScript((mode: string) => {
    localStorage.setItem('ai-pier.theme', mode);
  }, theme);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return page;
}

async function openMatrixPage(page: Page, primaryCount: number): Promise<void> {
  await page.goto(`${base}/?n=${primaryCount}#token=${encodeURIComponent(token)}`);
  await page.getByTestId('mobile-tabbar').waitFor();
  const expectedCells = 3 + Math.min(primaryCount, 2);
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('[data-testid="mobile-tabbar"] .mobile-tab').length === expected,
    expectedCells,
  );
  await page.evaluate(() => document.fonts.ready);
}

function overflowPx(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - doc.clientWidth);
  });
}

test('WP2 tab bar cell matrix: 0/1/2/3/4 primary views yield 3/4/5/5/5 cells with native Quick Config and no search tab', async () => {
  const page = await newPhonePage(390, 'light');
  try {
    for (const n of [0, 1, 2, 3, 4]) {
      await openMatrixPage(page, n);
      assert.equal(
        await page.getByTestId('mobile-tab-search').count(),
        0,
        `n=${n} must not render bottom search tab`,
      );
      const cells = page.getByTestId('mobile-tabbar').locator('.mobile-tab');
      const expected = 3 + Math.min(n, 2);
      assert.equal(await cells.count(), expected, `n=${n} cell count`);
      const labels = await cells.locator('.mobile-tab-label').allInnerTexts();
      assert.equal(labels[0], '会话', `n=${n} first cell`);
      assert.equal(labels.at(-2), '常用', `n=${n} quick-config cell`);
      assert.equal(labels.at(-1), '更多', `n=${n} more cell`);
      if (n >= 1) assert.equal(labels[1], '视图1', `n=${n} first primary`);
      if (n >= 2) assert.equal(labels[2], '视图2', `n=${n} second primary`);

      const boxes = await cells.evaluateAll((els) =>
        els.map((el) => {
          const rect = el.getBoundingClientRect();
          return { width: rect.width, height: rect.height, text: el.textContent?.trim() ?? '' };
        }),
      );
      for (const [index, box] of boxes.entries()) {
        assert.ok(box.width >= 44, `n=${n} cell ${index} width ${box.width}`);
        assert.ok(box.height >= 49, `n=${n} cell ${index} height ${box.height}`);
        assert.ok(box.text.length > 0, `n=${n} cell ${index} has visible text`);
      }
      assert.equal(await overflowPx(page), 0, `n=${n} doc overflow`);

      if (n === 4) {
        await page.getByTestId('mobile-tab-more').click();
        await page.getByTestId('mobile-more-page').waitFor();
        const overflowView = page.locator(
          '[data-testid="mobile-more-page"] [data-workspace-view-tab="wp2-v4"]',
        );
        await overflowView.waitFor();
        assert.equal(await overflowView.innerText().then((t) => t.includes('视图4')), true);
        await page.screenshot({ path: join(QA_DIR, 'wp2-390-light-n4-more.png') });
      }
    }
  } finally {
    await page.context().close();
  }
});

test('WP2 acceptance: 390/360 light/dark have zero overflow and render the bar and More', async () => {
  for (const width of [390, 360]) {
    for (const theme of ['light', 'dark'] as const) {
      const page = await newPhonePage(width, theme);
      try {
        await openMatrixPage(page, 3);
        assert.equal(await overflowPx(page), 0, `${width}/${theme} list overflow`);
        await page.screenshot({ path: join(QA_DIR, `wp2-${width}-${theme}-list.png`) });

        await page.getByTestId('mobile-tab-more').click();
        await page.getByTestId('mobile-more-page').waitFor();
        assert.equal(await overflowPx(page), 0, `${width}/${theme} more overflow`);
        await page.screenshot({ path: join(QA_DIR, `wp2-${width}-${theme}-more.png`) });

        // Safe-area inset keeps the bar and FAB clear of the home indicator.
        if (width === 390 && theme === 'dark') {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Emulation.setSafeAreaInsetsOverride', {
            insets: { bottom: 34 },
          });
          await page.getByTestId('mobile-tab-console').click();
          await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
          const geometry = await page.evaluate(() => {
            const bar = document.querySelector<HTMLElement>('[data-testid="mobile-tabbar"]')!;
            const fab = document.querySelector<HTMLElement>('[data-testid="mobile-new-chat-fab"]')!;
            const barRect = bar.getBoundingClientRect();
            const fabRect = fab.getBoundingClientRect();
            return {
              barHeight: barRect.height,
              fabBottom: fabRect.bottom,
              barTop: barRect.top,
              innerHeight: window.innerHeight,
            };
          });
          assert.ok(geometry.barHeight >= 80, `safe-area bar height ${geometry.barHeight}`);
          assert.ok(geometry.fabBottom <= geometry.barTop + 1, 'FAB must sit above the tab bar');
          assert.equal(await overflowPx(page), 0, 'safe-area overflow');
          await page.screenshot({ path: join(QA_DIR, 'wp2-390-dark-safe-area.png') });
        }
      } finally {
        await page.context().close();
      }
    }
  }
});

test('WP2 FAB is a 56px thumb-zone action and the bar hides on compose/detail', async () => {
  const page = await newPhonePage(390, 'light');
  try {
    await openMatrixPage(page, 1);
    const fab = page.getByTestId('mobile-new-chat-fab');
    await fab.waitFor();
    assert.equal(
      await page.getByTestId('sidebar-new-chat').isVisible(),
      false,
      'duplicate top sidebar new-chat button is hidden on mobile list',
    );
    // Under coarse touch pointer (real phone), search input and filter button stay equal height and square.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'pointer', value: 'coarse' },
        { name: 'hover', value: 'none' },
      ],
    });
    const searchBox = await page.locator('.pier-session-sidebar .search input').boundingBox();
    const filterBox = await page.getByTestId('sidebar-filter-toggle').boundingBox();
    const triggerBox = await page.getByTestId('command-palette-trigger').boundingBox();
    assert.ok(
      searchBox && filterBox && triggerBox,
      'search input, trigger, and filter button boxes exist',
    );
    assert.ok(
      Math.abs(searchBox!.height - filterBox!.height) <= 1,
      `touch search input (${searchBox!.height}) and filter button (${filterBox!.height}) must match height`,
    );
    assert.ok(
      Math.abs(filterBox!.width - filterBox!.height) <= 1,
      `touch filter button must stay square (${filterBox!.width}x${filterBox!.height})`,
    );
    assert.ok(
      filterBox!.height >= 44,
      `touch filter button preserves 44px target (${filterBox!.height})`,
    );
    assert.ok(
      triggerBox!.x >= searchBox!.x &&
        triggerBox!.x + triggerBox!.width <= searchBox!.x + searchBox!.width + 1 &&
        triggerBox!.height <= searchBox!.height,
      'inline command trigger fits cleanly inside the search input without expanding its height',
    );
    assert.equal(await overflowPx(page), 0, 'coarse-touch search row has zero overflow');
    const fabBox = await fab.boundingBox();
    assert.ok(fabBox, 'FAB box');
    assert.equal(Math.round(fabBox!.height), 56, 'FAB height is 56px');
    assert.ok(fabBox!.x + fabBox!.width <= 390 - 12, 'FAB keeps the right margin');
    assert.ok(fabBox!.y > 844 * 0.55, 'FAB lives in the lower thumb zone');

    const bar = page.getByTestId('mobile-tabbar');
    const barBox = await bar.boundingBox();
    assert.ok(barBox);
    assert.ok(fabBox!.y + fabBox!.height <= barBox!.y + 1, 'FAB floats above the tab bar');
    await page.screenshot({ path: join(QA_DIR, 'wp2-fab-list.png') });

    await fab.click();
    await page.getByTestId('home-composer').waitFor();
    assert.equal(await bar.count(), 0, 'tab bar hidden on compose');
    assert.equal(await fab.count(), 0, 'FAB hidden on compose');
    await page.screenshot({ path: join(QA_DIR, 'wp2-compose.png') });

    await openMobileSessionList(page);
    await page.getByTestId('session-row').first().click();
    await page.getByTestId('reply-input').waitFor();
    assert.equal(await page.getByTestId('mobile-tabbar').count(), 0, 'tab bar hidden on detail');
    assert.equal(await page.getByTestId('mobile-new-chat-fab').count(), 0, 'FAB hidden on detail');
    assert.equal(await overflowPx(page), 0, 'detail overflow');
    await page.screenshot({ path: join(QA_DIR, 'wp2-detail.png') });
  } finally {
    await page.context().close();
  }
});

test('WP2 every PC global is reachable from More within two taps', async () => {
  const cases: Array<{ name: string; action: (page: Page) => Promise<void> }> = [
    {
      name: 'devices',
      action: async (page) => {
        await page.getByRole('button', { name: /设备/ }).first().click();
        await page.getByRole('dialog', { name: /设备|Devices/ }).waitFor();
      },
    },
    {
      name: 'providers',
      action: async (page) => {
        await page.getByTestId('nav-providers-btn').click();
        await page.getByTestId('providers-dialog').waitFor();
      },
    },
    {
      name: 'plugins',
      action: async (page) => {
        await page.getByRole('button', { name: /插件管理/ }).click();
        await page.getByRole('main', { name: '插件管理' }).waitFor();
      },
    },
    {
      name: 'settings',
      action: async (page) => {
        await page.getByRole('button', { name: '设置', exact: true }).click();
        await page.getByRole('main', { name: '设置' }).waitFor();
      },
    },
    {
      name: 'theme',
      action: async (page) => {
        await page.getByRole('button', { name: '切换到深色模式' }).click();
        await page.locator('html[data-theme="dark"]').waitFor();
      },
    },
  ];
  for (const item of cases) {
    const page = await newPhonePage(390, 'light');
    try {
      await openMatrixPage(page, 2);
      // Tap 1: open More. Tap 2: activate the global row.
      await page.getByTestId('mobile-tab-more').click();
      await page.getByTestId('mobile-more-page').waitFor();
      await item.action(page);
      assert.equal(await overflowPx(page), 0, `${item.name} overflow`);
      await page.screenshot({ path: join(QA_DIR, `wp2-more-${item.name}.png`) });
    } finally {
      await page.context().close();
    }
  }
});
