import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, devices, type CDPSession, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PULL_MAX_PX,
  PULL_THRESHOLD_PX,
  classifyPullGesture,
  computePullDistance,
  hasServerVersionChanged,
  normalizeServerVersion,
  shouldTriggerPullRefresh,
} from '../apps/web/src/mobile/pull-refresh-logic.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { waitForMobileLayer } from './helpers/mobile-nav.ts';

const phone = { width: 390, height: 844 };

// ============================================================================
// Pure pull-to-refresh logic unit tests
// ============================================================================

test('pull damping curve is bounded, monotonic, and never amplifies raw finger movement', () => {
  assert.equal(computePullDistance(0), 0);
  assert.equal(computePullDistance(-40), 0);
  assert.equal(computePullDistance(Number.NaN), 0);
  assert.equal(computePullDistance(Number.POSITIVE_INFINITY), 0);

  let prev = 0;
  for (const raw of [10, 25, 50, 90, 120, 180, 300, 1000]) {
    const next = computePullDistance(raw);
    assert.ok(next > prev, `expected monotonic increase at raw=${raw}`);
    assert.ok(next <= raw, `damping must resist raw movement at raw=${raw} (got ${next})`);
    assert.ok(next <= PULL_MAX_PX, `damping must stay <= ${PULL_MAX_PX} (got ${next})`);
    prev = next;
  }
  assert.ok(computePullDistance(40) < PULL_THRESHOLD_PX, 'short pull stays below threshold');
  assert.ok(computePullDistance(140) >= PULL_THRESHOLD_PX, 'intentional pull crosses threshold');
});

test('pull trigger threshold and gesture classification guard against false triggers', () => {
  assert.equal(shouldTriggerPullRefresh(PULL_THRESHOLD_PX - 0.1), false);
  assert.equal(shouldTriggerPullRefresh(PULL_THRESHOLD_PX), true);
  assert.equal(shouldTriggerPullRefresh(PULL_MAX_PX), true);
  assert.equal(shouldTriggerPullRefresh(Number.NaN), false);

  // Horizontal or diagonal-horizontal swipes must never hijack into pull-to-refresh.
  assert.equal(classifyPullGesture(40, 10, 0), 'ignore');
  assert.equal(classifyPullGesture(-35, 18, 0), 'ignore');
  assert.equal(classifyPullGesture(20, 20, 0), 'ignore');

  // Upward list scroll must be ignored.
  assert.equal(classifyPullGesture(0, -24, 0), 'ignore');

  // Non-top scroll position (scrollTop > 0) must be ignored.
  assert.equal(classifyPullGesture(0, 60, 1), 'ignore');
  assert.equal(classifyPullGesture(0, 120, 48), 'ignore');
  assert.equal(classifyPullGesture(0, 120, Number.NaN), 'ignore');

  // Micro jitter within deadzone remains pending.
  assert.equal(classifyPullGesture(2, 3, 0), 'pending');

  // Intentional downward drag at scrollTop <= 0 engages pull-to-refresh.
  assert.equal(classifyPullGesture(3, 18, 0), 'pull');
  assert.equal(classifyPullGesture(0, 24, -2), 'pull');
});

test('server version change detection triggers reload only when versions genuinely differ', () => {
  assert.equal(normalizeServerVersion('  0.16.6  '), '0.16.6');
  assert.equal(normalizeServerVersion('   '), undefined);
  assert.equal(normalizeServerVersion(undefined), undefined);

  assert.equal(hasServerVersionChanged(undefined, '0.16.6'), false);
  assert.equal(hasServerVersionChanged('0.16.6', undefined), false);
  assert.equal(hasServerVersionChanged('0.16.6', '0.16.6'), false);
  assert.equal(hasServerVersionChanged(' 0.16.6 ', '0.16.6'), false);
  assert.equal(hasServerVersionChanged('0.16.6', '0.16.7'), true);
});

// ============================================================================
// Real Chromium 390x844 Mobile E2E tests
// ============================================================================

async function startFixture(
  t: TestContext,
  options: { initialCount?: number; serverVersion?: string } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-ptr-'));
  const count = options.initialCount ?? 6;
  const now = Date.now();
  const sessions: NativeSession[] = Array.from({ length: count }, (_, i) => ({
    nativeId: `sess-${String(i + 1).padStart(3, '0')}`,
    title: `移动端会话条目 ${String(i + 1).padStart(3, '0')}`,
    activity: { state: i === 0 ? 'running' : 'idle' },
    cwd: join(dir, 'workspace'),
    updatedAt: new Date(now - i * 60_000).toISOString(),
  }));
  const messages: Message[] = Array.from({ length: 24 }, (_, i) => ({
    id: `m-${i}`,
    role: i % 2 ? 'assistant' : 'user',
    text: i % 2 ? `助手回复第 ${i} 条，用于验证详情页滚动。` : `用户提问第 ${i} 条`,
    at: new Date(now - (24 - i) * 1000).toISOString(),
  }));

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [...sessions];
    },
    async lookup(id) {
      const found = sessions.find((s) => s.nativeId === id);
      assert.ok(found, `missing session ${id}`);
      return found;
    },
    async read(id) {
      const found = sessions.find((s) => s.nativeId === id);
      assert.ok(found, `missing session ${id}`);
      return { session: found, messages, access: { mode: 'reply' } };
    },
    async send() {
      assert.fail('Unexpected send');
    },
  };

  const service = new PierService([{ adapter, source: 'mobile-ptr' }], () => true);
  const journal = new SendJournal(dir);
  const server = buildServer({
    service,
    journal,
    webRoot: resolve('apps/web/dist'),
    version: options.serverVersion ?? '0.16.6',
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    browser,
    base,
    home: base + '/#token=' + encodeURIComponent(journal.token),
    sessions,
    addSession(nativeId: string, title: string) {
      sessions.unshift({
        nativeId,
        title,
        activity: { state: 'idle' },
        cwd: join(dir, 'workspace'),
        updatedAt: new Date(Date.now() + 10_000).toISOString(),
      });
    },
  };
}

async function openPhonePage(
  browser: Awaited<ReturnType<typeof chromium.launch>>,
  theme: 'light' | 'dark',
) {
  const page = await browser.newPage({
    ...devices['Pixel 7'],
    viewport: phone,
    deviceScaleFactor: 1,
    locale: 'zh-CN',
  });
  page.setDefaultTimeout(10_000);
  await page.addInitScript((selectedTheme) => {
    localStorage.setItem('ai-pier.theme', selectedTheme);
  }, theme);
  const cdp = await page.context().newCDPSession(page);
  return { page, cdp };
}

async function touchDrag(
  cdp: CDPSession,
  startX: number,
  startY: number,
  deltaX: number,
  deltaY: number,
  options: { steps?: number; holdBeforeEnd?: () => Promise<void> } = {},
) {
  const steps = options.steps ?? 10;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y: startY, id: 1 }],
  });
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: Math.round(startX + deltaX * t), y: Math.round(startY + deltaY * t), id: 1 },
      ],
    });
  }
  if (options.holdBeforeEnd) {
    await options.holdBeforeEnd();
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

async function assertZeroHorizontalOverflow(page: Page, context: string) {
  const overflow = await page
    .locator('html, .app-frame, .pier-session-sidebar, .side-scroll:visible, .mobile-ptr')
    .evaluateAll((els) =>
      els
        .filter((el) => el.scrollWidth > el.clientWidth)
        .map((el) => [el.className || el.tagName, el.scrollWidth, el.clientWidth]),
    );
  assert.deepEqual(overflow, [], `unexpected horizontal overflow in ${context}`);
}

for (const theme of ['light', 'dark'] as const) {
  test(
    `mobile pull-to-refresh fetches /api/sessions, updates UI, retracts, and respects guards (${theme})`,
    { timeout: 45_000 },
    async (t) => {
      const fx = await startFixture(t, { initialCount: 6, serverVersion: '0.16.6' });
      const { page, cdp } = await openPhonePage(fx.browser, theme);
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));

      let sessionsFetchCount = 0;
      page.on('request', (req) => {
        if (req.method() === 'GET' && new URL(req.url()).pathname === '/api/sessions') {
          sessionsFetchCount += 1;
        }
      });

      const sseOpened = page
        .waitForResponse(
          (res) => new URL(res.url()).pathname === '/api/events' && res.status() === 200,
          { timeout: 5000 },
        )
        .catch(() => null);
      await page.goto(fx.home);
      await waitForMobileLayer(page, 'list');
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await page.getByTestId('session-row').first().waitFor();
      // Wait for initial SSE ready resync to settle before snapshotting /api/sessions count.
      await sseOpened;
      await page.waitForTimeout(200);
      await assertZeroHorizontalOverflow(page, `${theme}:initial`);

      const scrollBox = await page.locator('.side-scroll').boundingBox();
      assert.ok(scrollBox, 'side-scroll must be visible');
      const startX = Math.round(scrollBox.x + scrollBox.width / 2);
      const startY = Math.round(scrollBox.y + 40);

      // 1. Horizontal swipe must NOT activate pull-to-refresh or refetch /api/sessions.
      const countBeforeHorizontal = sessionsFetchCount;
      await touchDrag(cdp, startX, startY, 110, 12, {
        holdBeforeEnd: async () => {
          const phase = await page
            .getByTestId('mobile-pull-refresh')
            .getAttribute('data-ptr-phase');
          assert.equal(phase, 'idle');
        },
      });
      assert.equal(sessionsFetchCount, countBeforeHorizontal);

      // 2. Short pull below threshold shows pulling hint and snaps back without refetching.
      const countBeforeShortPull = sessionsFetchCount;
      await touchDrag(cdp, startX, startY, 0, 36, {
        holdBeforeEnd: async () => {
          const ptr = page.getByTestId('mobile-pull-refresh');
          assert.equal(await ptr.getAttribute('data-ptr-phase'), 'pulling');
          assert.match((await ptr.textContent()) ?? '', /下拉刷新/);
        },
      });
      await page
        .locator('[data-testid="mobile-pull-refresh"][data-ptr-phase="idle"]')
        .waitFor({ state: 'attached' });
      assert.equal(sessionsFetchCount, countBeforeShortPull);

      // 3. Intentional pull beyond threshold triggers /api/sessions refetch, updates UI, and retracts.
      fx.addSession('sess-fresh', '下拉刷新同步的新会话');
      const countBeforeRefresh = sessionsFetchCount;
      let sawReady = false;
      await touchDrag(cdp, startX, startY, 0, 170, {
        holdBeforeEnd: async () => {
          const ptr = page.getByTestId('mobile-pull-refresh');
          const phase = await ptr.getAttribute('data-ptr-phase');
          const box = await ptr.boundingBox();
          sawReady = phase === 'ready';
          assert.equal(phase, 'ready');
          assert.match((await ptr.textContent()) ?? '', /松手刷新/);
          assert.ok(
            box && box.height >= PULL_THRESHOLD_PX && box.height <= PULL_MAX_PX + 1,
            `unexpected ready height: ${JSON.stringify(box)}`,
          );
          await assertZeroHorizontalOverflow(page, `${theme}:ready`);
        },
      });
      assert.equal(sawReady, true);

      await page
        .locator('.side-scroll')
        .getByText('下拉刷新同步的新会话', { exact: true })
        .waitFor();
      assert.ok(
        sessionsFetchCount > countBeforeRefresh,
        `expected /api/sessions count to increment (${countBeforeRefresh} -> ${sessionsFetchCount})`,
      );
      await page
        .locator('[data-testid="mobile-pull-refresh"][data-ptr-phase="idle"]')
        .waitFor({ state: 'attached' });
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="mobile-pull-refresh"]');
        return el !== null && el.getBoundingClientRect().height === 0;
      });
      await assertZeroHorizontalOverflow(page, `${theme}:settled`);

      // 4. Open row menu overlay must suppress pull-to-refresh.
      const countBeforeOverlay = sessionsFetchCount;
      await page.getByTestId('session-menu-btn').first().click();
      await page.locator('[role="menu"]').first().waitFor();
      await touchDrag(cdp, startX, startY, 0, 170, {
        holdBeforeEnd: async () => {
          const phase = await page
            .getByTestId('mobile-pull-refresh')
            .getAttribute('data-ptr-phase');
          assert.equal(phase, 'idle');
        },
      });
      assert.equal(sessionsFetchCount, countBeforeOverlay);
      await page.keyboard.press('Escape');
      await page.locator('[role="menu"]').waitFor({ state: 'detached' });

      // 5. Soft keyboard / focused search input must suppress pull-to-refresh.
      const searchInput = page.locator('.side-tools input[type="search"]');
      await searchInput.focus();
      await page.evaluate(() => document.body.toggleAttribute('data-pier-vv', true));
      const countBeforeKeyboard = sessionsFetchCount;
      await touchDrag(cdp, startX, startY, 0, 170, {
        holdBeforeEnd: async () => {
          const phase = await page
            .getByTestId('mobile-pull-refresh')
            .getAttribute('data-ptr-phase');
          assert.equal(phase, 'idle');
        },
      });
      assert.equal(sessionsFetchCount, countBeforeKeyboard);
      await page.evaluate(() => document.body.removeAttribute('data-pier-vv'));
      await searchInput.blur();

      // 5. Detail page pull must NOT trigger list pull-to-refresh.
      await page.getByTestId('session-row').first().click();
      await waitForMobileLayer(page, 'detail');
      await page.getByTestId('transcript').waitFor();
      const transcriptBox = await page.getByTestId('transcript').boundingBox();
      assert.ok(transcriptBox);
      const countBeforeDetailPull = sessionsFetchCount;
      await touchDrag(
        cdp,
        Math.round(transcriptBox.x + transcriptBox.width / 2),
        Math.round(transcriptBox.y + 40),
        0,
        180,
      );
      await page.waitForTimeout(250);
      assert.equal(
        await page.getByTestId('mobile-pull-refresh').getAttribute('data-ptr-phase'),
        'idle',
      );
      assert.equal(sessionsFetchCount, countBeforeDetailPull);
      assert.deepEqual(errors, []);
    },
  );
}

test(
  'mobile pull-to-refresh reloads automatically when server version upgrades on /healthz',
  { timeout: 45_000 },
  async (t) => {
    const fx = await startFixture(t, { initialCount: 4, serverVersion: '0.16.6' });
    const { page, cdp } = await openPhonePage(fx.browser, 'light');

    let healthCalls = 0;
    await page.route('**/healthz', async (route) => {
      healthCalls += 1;
      const version = healthCalls === 1 ? '0.16.6' : '0.16.7';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, status: 'alive', version }),
      });
    });

    await page.goto(fx.home);
    await waitForMobileLayer(page, 'list');
    await page.getByTestId('session-row').first().waitFor();
    await page.waitForFunction(() => true);
    // Ensure startup /healthz baseline has been recorded.
    const deadline = Date.now() + 5000;
    while (healthCalls < 1 && Date.now() < deadline) {
      await page.waitForTimeout(40);
    }
    assert.ok(healthCalls >= 1, 'expected initial /healthz baseline probe');

    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__pierBeforeReload = true;
    });

    const scrollBox = await page.locator('.side-scroll').boundingBox();
    assert.ok(scrollBox);
    const reloadPromise = page.waitForEvent('load');
    await touchDrag(
      cdp,
      Math.round(scrollBox.x + scrollBox.width / 2),
      Math.round(scrollBox.y + 40),
      0,
      180,
    );
    await page.locator('[data-testid="mobile-pull-refresh"][data-ptr-phase="reloading"]').waitFor();
    await reloadPromise;
    await waitForMobileLayer(page, 'list');
    await page.getByTestId('session-row').first().waitFor();
    const stillOldWindow = await page.evaluate(
      () => (window as unknown as Record<string, unknown>).__pierBeforeReload === true,
    );
    assert.equal(stillOldWindow, false, 'expected window.location.reload() to load fresh page');
  },
);

test(
  'mobile long session list guards non-top pulls and auto-loads more at bottom in light & dark',
  { timeout: 45_000 },
  async (t) => {
    const fx = await startFixture(t, { initialCount: 135, serverVersion: '0.16.6' });
    for (const theme of ['light', 'dark'] as const) {
      const { page, cdp } = await openPhonePage(fx.browser, theme);
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));

      let sessionsFetchCount = 0;
      page.on('request', (req) => {
        if (req.method() === 'GET' && new URL(req.url()).pathname === '/api/sessions') {
          sessionsFetchCount += 1;
        }
      });

      await page.goto(fx.home);
      await waitForMobileLayer(page, 'list');
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await page.getByTestId('session-row').nth(99).waitFor();

      // Initially renders 100 rows without runaway auto-loading at scrollTop=0.
      assert.equal(await page.getByTestId('session-row').count(), 100);
      await page.getByTestId('sidebar-show-more').waitFor();
      await assertZeroHorizontalOverflow(page, `${theme}:long-initial`);

      // Pulling down while scrolled mid-list (scrollTop > 0) must NOT trigger pull-to-refresh.
      await page.locator('.side-scroll').evaluate((el) => {
        el.scrollTop = 360;
      });
      const scrollBox = await page.locator('.side-scroll').boundingBox();
      assert.ok(scrollBox);
      const countBeforeMidPull = sessionsFetchCount;
      await touchDrag(
        cdp,
        Math.round(scrollBox.x + scrollBox.width / 2),
        Math.round(scrollBox.y + 40),
        0,
        160,
        {
          holdBeforeEnd: async () => {
            const phase = await page
              .getByTestId('mobile-pull-refresh')
              .getAttribute('data-ptr-phase');
            assert.equal(phase, 'idle');
          },
        },
      );
      assert.equal(sessionsFetchCount, countBeforeMidPull);

      // Scrolling to the bottom automatically loads the next page without clicking the button.
      await page.locator('.side-scroll').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="session-row"]').length === 135,
      );
      await page.getByTestId('sidebar-show-more').waitFor({ state: 'detached' });
      await assertZeroHorizontalOverflow(page, `${theme}:long-loaded`);
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);
