// Dimension B: Playwright real Web UI verification across all 13 official plugins
// (light/dark themes, desktop 1440x900 & mobile 390x844, zero console/page/5xx errors,
// zero horizontal overflow, real non-blank plugin DOM verification).
import assert from 'node:assert/strict';
import type { Browser, Page } from 'playwright';
import { openMobileSessionList } from '../../tests/helpers/mobile-nav.ts';
import type { OfficialPluginId } from './all-plugins-probes.ts';
import { assertNoHorizontalOverflow, attachPageGuards } from './journey-fixture.ts';

export const ALL_OFFICIAL_PLUGIN_UI_IDS: readonly OfficialPluginId[] = [
  'matters',
  'terminal',
  'preview',
  'usage',
  'files',
  'git',
  'screen',
  'cron',
  'notify',
  'sync',
  'succession',
  'world',
  'eval',
  'briefing',
  'captain',
  'standby',
] as const;

export interface AllPluginsUiContext {
  readonly browser: Browser;
  readonly baseUrl: string;
  readonly token: string;
  readonly leadSessionId: string;
  readonly matterTitle: string;
}

async function openWorkspaceViewDesktop(
  page: Page,
  pluginId: string,
  viewTabId: string,
): Promise<void> {
  const directTab = page.locator(
    `button[data-plugin="${pluginId}"][data-workspace-view-tab="${viewTabId}"]`,
  );
  if ((await directTab.count()) > 0 && (await directTab.first().isVisible())) {
    await directTab.first().click();
    return;
  }
  const moreTrigger = page.getByTestId('nav-more-views-trigger');
  await directTab.or(moreTrigger).first().waitFor({ state: 'visible', timeout: 15_000 });
  if ((await directTab.count()) > 0 && (await directTab.first().isVisible())) {
    await directTab.first().click();
    return;
  }
  await moreTrigger.click();
  const menuItem = page.locator(
    `[data-testid="nav-more-views-menu"] button[data-plugin="${pluginId}"][data-workspace-view-tab="${viewTabId}"]`,
  );
  await directTab.or(menuItem).first().waitFor({ state: 'visible', timeout: 15_000 });
  if ((await menuItem.count()) > 0 && (await menuItem.first().isVisible())) {
    await menuItem.first().click();
    return;
  }
  await directTab.first().click();
}

async function openSidePanePluginDesktop(page: Page, pluginId: string): Promise<void> {
  const direct = page.locator(`[data-testid="plugin-sidepane-trigger"][data-plugin="${pluginId}"]`);
  if ((await direct.count()) > 0 && (await direct.first().isVisible())) {
    await direct.first().click();
    return;
  }
  const toolsTrigger = page.getByTestId('plugin-sidepane-tools-trigger');
  await toolsTrigger.waitFor({ state: 'visible', timeout: 10_000 });
  await toolsTrigger.click();
  const menuItem = page.locator(
    `[data-testid="plugin-sidepane-tools-menu"] [data-testid="plugin-sidepane-trigger"][data-plugin="${pluginId}"]`,
  );
  await menuItem.waitFor({ state: 'visible', timeout: 10_000 });
  await menuItem.click();
}

async function assertContainerHasRenderedContent(
  page: Page,
  selector: string,
  label: string,
): Promise<void> {
  await page.waitForFunction(
    (sel: string) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const text = (el.textContent || '').trim();
      const hasVisual = el.querySelector('canvas, svg, input, button, textarea') !== null;
      return text.length > 0 || hasVisual;
    },
    selector,
    { timeout: 15_000 },
  );
  const text = await page
    .locator(selector)
    .first()
    .innerText()
    .catch(() => '');
  assert.doesNotMatch(
    text,
    /Plugin render failed|Uncaught|Something went wrong/i,
    `[${label}] plugin container rendered an error placeholder: ${text.slice(0, 200)}`,
  );
}

async function verifyAll13OnDesktop(
  ctx: AllPluginsUiContext,
  theme: 'light' | 'dark',
): Promise<OfficialPluginId[]> {
  const verified: OfficialPluginId[] = [];
  const browserCtx = await ctx.browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
  });
  await browserCtx.addInitScript((mode: string) => {
    window.localStorage.setItem('ai-pier.theme', mode);
  }, theme);
  const page = await browserCtx.newPage();
  page.setDefaultTimeout(15_000);
  const guard = attachPageGuards(page);

  try {
    await page.goto(
      `${ctx.baseUrl}/#token=${encodeURIComponent(ctx.token)}&session=${encodeURIComponent(ctx.leadSessionId)}`,
      { waitUntil: 'domcontentloaded' },
    );
    await page.waitForFunction(
      (expected: string) => document.documentElement.dataset.theme === expected,
      theme,
      { timeout: 15_000 },
    );

    // 1. matters: sidebar tree renders the created matter title
    await page.waitForSelector('aside.sidebar [data-plugin="matters"]', { timeout: 15_000 });
    await page.waitForFunction(
      (expectedTitle: string) =>
        document
          .querySelector('aside.sidebar [data-plugin="matters"]')
          ?.textContent?.includes(expectedTitle) ?? false,
      ctx.matterTitle,
      { timeout: 15_000 },
    );
    await assertNoHorizontalOverflow(page, `desktop-${theme}-matters`);
    verified.push('matters');

    // Ensure lead session transcript is mounted before opening right sidePane plugins
    await page
      .getByTestId('transcript')
      .getByText('Release verification lead session is ready.')
      .waitFor({ timeout: 15_000 });

    // 2..6. Right sidePane plugins: files, git, terminal, preview, screen
    for (const pluginId of ['files', 'git', 'terminal', 'preview', 'screen'] as const) {
      await openSidePanePluginDesktop(page, pluginId);
      const panelSelector = `[data-testid="pier-side-pane"] [data-plugin="${pluginId}"]`;
      await page.waitForSelector(panelSelector, { timeout: 15_000 });
      await assertContainerHasRenderedContent(page, panelSelector, `desktop-${theme}-${pluginId}`);
      await assertNoHorizontalOverflow(page, `desktop-${theme}-${pluginId}`);
      verified.push(pluginId);
    }

    // Close side pane cleanly before switching workspace views
    const closeSidePane = page.getByTestId('side-pane-close');
    if (await closeSidePane.isVisible().catch(() => false)) {
      await closeSidePane.click();
    }

    // 7..11. Full-screen workspace views: briefing (overview), world, eval (model-eval), cron (automations), usage (dashboard)
    const workspaceViews = [
      { pluginId: 'briefing', viewTabId: 'briefing' },
      { pluginId: 'captain', viewTabId: 'captain' },
      { pluginId: 'world', viewTabId: 'world' },
      { pluginId: 'eval', viewTabId: 'model-eval' },
      { pluginId: 'cron', viewTabId: 'automations' },
      { pluginId: 'usage', viewTabId: 'dashboard' },
    ] as const;
    for (const item of workspaceViews) {
      await openWorkspaceViewDesktop(page, item.pluginId, item.viewTabId);
      const viewSelector = `.pier-plugin-workspace-view[data-plugin="${item.pluginId}"][data-workspace-view="${item.viewTabId}"]`;
      await page.waitForSelector(viewSelector, { timeout: 15_000 });
      await assertContainerHasRenderedContent(
        page,
        viewSelector,
        `desktop-${theme}-${item.pluginId}`,
      );
      await assertNoHorizontalOverflow(page, `desktop-${theme}-${item.pluginId}`);
      verified.push(item.pluginId);
    }

    // Settings plugin panels in Plugins view: notify, sync, succession, standby
    const pluginsTab = page.locator(
      'nav button[role="tab"][aria-label="Plugins"], nav button[role="tab"][aria-label="插件管理"]',
    );
    await pluginsTab.first().waitFor({ state: 'visible', timeout: 15_000 });
    await pluginsTab.first().click();

    for (const pluginId of ['notify', 'sync', 'succession', 'standby'] as const) {
      const row = page.getByTestId(`plugin-${pluginId}`);
      await row.waitFor({ state: 'visible', timeout: 15_000 });
      const configureBtn = row.locator('button').filter({ hasText: /^(Configure|配置)$/i });
      await configureBtn.first().click();

      const slotSelector = `[data-plugin="${pluginId}"][data-pier-slot="settings.plugin"]`;
      await page.waitForSelector(slotSelector, { timeout: 15_000 });
      await assertContainerHasRenderedContent(page, slotSelector, `desktop-${theme}-${pluginId}`);
      await assertNoHorizontalOverflow(page, `desktop-${theme}-${pluginId}`);
      verified.push(pluginId);

      const backBtn = page.locator(
        'button[aria-label="Back to plugins"], button[aria-label="返回插件列表"]',
      );
      await backBtn.first().waitFor({ state: 'visible', timeout: 10_000 });
      await backBtn.first().click();
    }

    guard.assertClean(`desktop-${theme}-all-13-plugins`);
  } finally {
    await browserCtx.close();
  }

  return verified;
}

async function verifyMobileViewportSweep(
  ctx: AllPluginsUiContext,
  theme: 'light' | 'dark',
): Promise<void> {
  const browserCtx = await ctx.browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: 'en-US',
  });
  await browserCtx.addInitScript((mode: string) => {
    window.localStorage.setItem('ai-pier.theme', mode);
  }, theme);
  const page = await browserCtx.newPage();
  page.setDefaultTimeout(15_000);
  const guard = attachPageGuards(page);

  try {
    await page.goto(`${ctx.baseUrl}/#token=${encodeURIComponent(ctx.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(
      (expected: string) => document.documentElement.dataset.theme === expected,
      theme,
      { timeout: 15_000 },
    );

    // 1. Mobile session list with matters sidebar tree
    await openMobileSessionList(page);
    await page.waitForFunction(
      (expectedTitle: string) =>
        document
          .querySelector('aside.sidebar [data-plugin="matters"]')
          ?.textContent?.includes(expectedTitle) ?? false,
      ctx.matterTitle,
      { timeout: 15_000 },
    );
    await assertNoHorizontalOverflow(page, `mobile-${theme}-matters`);

    // 2. Mobile TabBar / More page -> Overview (briefing), World, Automations (cron), Usage (dashboard)
    // Wait for briefing's async /status poll to activate its primary TabBar entry.
    await page
      .locator('button[data-plugin="briefing"][data-workspace-view-tab="briefing"]')
      .first()
      .waitFor({ state: 'visible', timeout: 15_000 });

    const openMobileView = async (pluginId: string, viewTabId: string) => {
      const directTab = page.locator(
        `[data-testid="mobile-tabbar"] button[data-plugin="${pluginId}"][data-workspace-view-tab="${viewTabId}"]`,
      );
      if ((await directTab.count()) > 0 && (await directTab.first().isVisible())) {
        await directTab.first().click();
        return;
      }
      await page.getByTestId('mobile-tab-more').click();
      const moreRow = page.locator(
        `[data-testid="mobile-more-page"] button[data-plugin="${pluginId}"][data-workspace-view-tab="${viewTabId}"]`,
      );
      // Oversized plugins (e.g. world > 1.5 MB) load asynchronously in deferredWave and may
      // mount into either the primary mobile tab bar or the More overflow list once registered.
      await directTab.or(moreRow).first().waitFor({ state: 'visible', timeout: 15_000 });
      if ((await moreRow.count()) > 0 && (await moreRow.first().isVisible())) {
        await moreRow.first().click();
        return;
      }
      await directTab.first().click();
    };

    for (const item of [
      { pluginId: 'briefing', viewTabId: 'briefing' },
      { pluginId: 'captain', viewTabId: 'captain' },
      { pluginId: 'world', viewTabId: 'world' },
      { pluginId: 'eval', viewTabId: 'model-eval' },
      { pluginId: 'cron', viewTabId: 'automations' },
      { pluginId: 'usage', viewTabId: 'dashboard' },
    ] as const) {
      await openMobileView(item.pluginId, item.viewTabId);
      const viewSelector = `.pier-plugin-workspace-view[data-plugin="${item.pluginId}"][data-workspace-view="${item.viewTabId}"]`;
      await page.waitForSelector(viewSelector, { timeout: 15_000 });
      await assertContainerHasRenderedContent(
        page,
        viewSelector,
        `mobile-${theme}-${item.pluginId}`,
      );
      await assertNoHorizontalOverflow(page, `mobile-${theme}-${item.pluginId}`);
    }

    // 3. Mobile Plugins settings panel (notify/sync/succession)
    await page.getByTestId('mobile-tab-more').click();
    const pluginsRow = page
      .locator('[data-testid="mobile-more-page"] button')
      .filter({ hasText: /Plugin management|插件管理/i });
    await pluginsRow.first().waitFor({ state: 'visible', timeout: 10_000 });
    await pluginsRow.first().click();

    for (const pluginId of ['notify', 'sync', 'succession', 'standby'] as const) {
      const row = page.getByTestId(`plugin-${pluginId}`);
      await row.waitFor({ state: 'visible', timeout: 15_000 });
      await row
        .locator('button')
        .filter({ hasText: /^(Configure|配置)$/i })
        .first()
        .click();
      const slotSelector = `[data-plugin="${pluginId}"][data-pier-slot="settings.plugin"]`;
      await page.waitForSelector(slotSelector, { timeout: 15_000 });
      await assertContainerHasRenderedContent(page, slotSelector, `mobile-${theme}-${pluginId}`);
      await assertNoHorizontalOverflow(page, `mobile-${theme}-${pluginId}`);
      await page
        .locator('button[aria-label="Back to plugins"], button[aria-label="返回插件列表"]')
        .first()
        .click();
    }

    guard.assertClean(`mobile-${theme}-sweep`);
  } finally {
    await browserCtx.close();
  }
}

export async function runAllPluginsWebUiMatrix(
  ctx: AllPluginsUiContext,
): Promise<OfficialPluginId[]> {
  const lightVerified = await verifyAll13OnDesktop(ctx, 'light');
  const darkVerified = await verifyAll13OnDesktop(ctx, 'dark');
  assert.deepEqual(
    [...darkVerified].sort(),
    [...lightVerified].sort(),
    'desktop dark mode must verify the exact same 13 plugins as light mode',
  );

  await verifyMobileViewportSweep(ctx, 'light');
  await verifyMobileViewportSweep(ctx, 'dark');

  return lightVerified;
}
