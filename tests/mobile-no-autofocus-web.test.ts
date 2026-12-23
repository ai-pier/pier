import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createCronPlugin } from '../plugins/cron/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createNotifyPlugin } from '../plugins/notify/src/index.ts';
import { createSyncPlugin } from '../plugins/sync/src/index.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

async function getActiveElementInfo(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return {
      tagName: el?.tagName ?? '',
      testId: el?.getAttribute('data-testid') ?? '',
      isContentEditable: Boolean(el?.isContentEditable),
    };
  });
}

async function assertNoTextInputFocused(page: Page, contextLabel: string) {
  // Wait one animation frame so rAF-scheduled focus effects have a chance to fire.
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );
  const active = await getActiveElementInfo(page);
  assert.notEqual(
    active.tagName,
    'INPUT',
    `[${contextLabel}] mobile touch viewport must NOT auto-focus <input> (got testId=${active.testId})`,
  );
  assert.notEqual(
    active.tagName,
    'TEXTAREA',
    `[${contextLabel}] mobile touch viewport must NOT auto-focus <textarea> (got testId=${active.testId})`,
  );
  assert.equal(
    active.isContentEditable,
    false,
    `[${contextLabel}] mobile touch viewport must NOT auto-focus contentEditable`,
  );
}

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-mobile-no-autofocus-'));
  const projectCwd = join(root, 'work', 'ai-pier-demo');
  await mkdir(projectCwd, { recursive: true });

  const now = new Date(Date.UTC(2026, 11, 22, 2, 0, 0)).toISOString();
  const sessions = new Map<string, NativeSession>([
    [
      'lead-1',
      {
        nativeId: 'lead-1',
        title: '移动端交互主控',
        cwd: projectCwd,
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ],
    [
      'member-2',
      {
        nativeId: 'member-2',
        title: 'Proxy 联调执行者',
        cwd: projectCwd,
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ],
  ]);

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const rec = sessions.get(id);
      if (!rec) throw new Error('not_found');
      return rec;
    },
    async read(id) {
      const rec = sessions.get(id);
      if (!rec) throw new Error('not_found');
      return {
        session: rec,
        messages: [{ id: 'm1', role: 'user', text: rec.title }],
        canConfigureReply: true,
        access: { mode: 'reply' },
      };
    },
    async create(cwd, text, _images, _settings, options) {
      const nativeId = options?.requestId ?? randomUUID();
      sessions.set(nativeId, {
        nativeId,
        title: text,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    async send(id) {
      return { nativeId: id };
    },
  };

  const hub = await createPierHub({
    stateDir: join(root, 'state'),
    name: 'Local Dev Hub',
    bindings: [{ source: 'codex-fixture', adapter: codexAdapter, label: 'Codex' }],
    plugins: [createMattersPlugin(), createCronPlugin(), createNotifyPlugin(), createSyncPlugin()],
    webRoot: resolve('apps/web/dist'),
  });
  t.after(async () => {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });

  const base = await hub.listen();
  const client = new PierClient({ baseUrl: base, token: hub.masterToken });
  const matters = new MattersClient(client);
  const catalog = await client.list();
  const leadSession = catalog.sessions.find((s) => s.title === '移动端交互主控');
  const memberSession = catalog.sessions.find((s) => s.title === 'Proxy 联调执行者');
  assert.ok(leadSession && memberSession);

  const primaryMatter = await matters.createMatter({
    title: 'AI Pier',
    summary: '多端协同与移动体验专项',
  });
  await matters.assignSessionMatter(primaryMatter.id, {
    sessionId: leadSession.id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(primaryMatter.id, {
    sessionId: memberSession.id,
    role: 'member',
    contextMode: 'collaborate',
  });

  await matters.createMatter({
    title: '日常需求与问题跟进',
    summary: '日常需求跟进与问题闭环',
  });
  await matters.createMatter({
    title: '模型路由与额度观测',
    summary: '统一模型调度与配额监控',
  });
  await matters.createMatter({
    title: '消息通知插件',
    summary: '规则路由、审批收件箱与后台转发',
  });

  return { base, token: hub.masterToken, primaryMatter, leadSession };
}

test(
  'mobile touch viewport never auto-focuses text inputs on matter picker, handover modal, or command palette; desktop fine-pointer preserves auto-focus',
  { timeout: 120_000 },
  async (t) => {
    const fixture = await createFixture(t);
    const browser = await chromium.launch({ headless: true });
    t.after(async () => {
      await browser.close();
    });

    const saveEvidence = process.env.SAVE_EVIDENCE === '1';
    if (saveEvidence) {
      await mkdir(resolve('evidence'), { recursive: true });
    }

    // 1. Mobile touch viewports (light & dark): 390x844, hasTouch: true, isMobile: true
    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.addInitScript((mode) => {
        window.localStorage.setItem('ai-pier.theme', mode);
      }, theme);

      await page.goto(`${fixture.base}/#token=${encodeURIComponent(fixture.token)}`);
      await page.locator(`html[data-theme="${theme}"]`).waitFor({ timeout: 10_000 });
      await openMobileSessionList(page);

      // 1a. Matter picker bottom sheet must NOT focus search input on mobile tap
      const pickerBtn = page.getByTestId('matter-picker-btn');
      await pickerBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await pickerBtn.click();
      const popover = page.getByTestId('matter-picker-popover');
      await popover.waitFor({ state: 'visible' });
      await assertNoTextInputFocused(page, `mobile-${theme}-matter-picker`);

      // Verify matter list items are clearly visible and zero horizontal overflow
      const layoutMetrics = await page.evaluate(() => {
        const sheet = document.querySelector<HTMLElement>('[data-testid="matter-picker-popover"]');
        const items = [
          ...document.querySelectorAll<HTMLElement>('[data-testid="matter-picker-item"]'),
        ];
        const sheetRect = sheet?.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          sheetHeight: sheetRect?.height ?? 0,
          visibleItems: items.filter((el) => {
            const r = el.getBoundingClientRect();
            return r.height > 0 && r.bottom <= window.innerHeight + 2;
          }).length,
        };
      });
      assert.ok(
        layoutMetrics.docOverflow <= 1,
        `[mobile-${theme}] unexpected horizontal overflow: ${layoutMetrics.docOverflow}px`,
      );
      assert.ok(
        layoutMetrics.visibleItems >= 3,
        `[mobile-${theme}] expected at least 3 visible matter items, got ${layoutMetrics.visibleItems}`,
      );

      if (saveEvidence) {
        await page.screenshot({
          path: resolve('evidence', `mobile-${theme}-matter-picker.png`),
        });
      }

      // Select primary matter and open handover modal -> must NOT focus search input
      await page
        .locator(`[data-testid="matter-picker-item"][data-matter-id="${fixture.primaryMatter.id}"]`)
        .click();
      await popover.waitFor({ state: 'detached' });

      await page.locator('[data-testid="matter-focus-head"] .matter-focus-title').click();
      await page.getByTestId('matter-drawer').waitFor({ state: 'visible' });
      await page.getByTestId('matter-handover-open').click();
      await page.getByTestId('matter-handover-modal').waitFor({ state: 'visible' });
      await assertNoTextInputFocused(page, `mobile-${theme}-handover-modal`);

      // Close handover modal & drawer
      await page.keyboard.press('Escape');
      await page.getByTestId('matter-handover-modal').waitFor({ state: 'detached' });
      await page
        .getByTestId('matter-drawer')
        .locator('button[aria-label="关闭事项面板"], button[aria-label="Close matter drawer"]')
        .first()
        .click();
      await page.getByTestId('matter-drawer').waitFor({ state: 'detached' });

      // 1b. SessionRenameDialog must NOT auto-focus or select input on mobile touch tap
      const mobileLeadRow = page.locator(
        `.session-item:has([data-session-id="${fixture.leadSession.id}"])`,
      );
      await mobileLeadRow.waitFor({ state: 'visible' });
      await mobileLeadRow.getByTestId('session-menu-btn').click();
      await page.getByTestId('session-context-menu').waitFor({ state: 'visible' });
      await page.getByTestId('session-menu-item-rename').click();
      await page.getByTestId('session-rename-dialog').waitFor({ state: 'visible' });
      await assertNoTextInputFocused(page, `mobile-${theme}-session-rename-dialog`);
      await page.keyboard.press('Escape');
      await page.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });

      // 1c. Command palette must NOT focus search input when opened via the top search box trigger
      assert.equal(await page.getByTestId('mobile-tab-search').count(), 0);
      const mobilePaletteTrigger = page.getByTestId('command-palette-trigger');
      await mobilePaletteTrigger.waitFor({ state: 'visible' });
      await mobilePaletteTrigger.click();
      await page.locator('[data-testid="command-palette-dialog"][open]').waitFor();
      await assertNoTextInputFocused(page, `mobile-${theme}-command-palette`);
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="command-palette-dialog"][open]').waitFor({
        state: 'detached',
      });

      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // 2. Desktop fine-pointer viewport: 1280x800, hasTouch: false -> preserves keyboard-first autofocus
    {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        hasTouch: false,
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`${fixture.base}/#token=${encodeURIComponent(fixture.token)}`);
      const pickerBtn = page.getByTestId('matter-picker-btn');
      await pickerBtn.waitFor({ state: 'visible', timeout: 10_000 });

      // 2a. Desktop click on matter picker focuses search input
      await pickerBtn.click();
      await page.getByTestId('matter-picker-popover').waitFor({ state: 'visible' });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute('data-testid') === 'matter-picker-search',
      );

      // Escape closes, then Control+j shortcut reopens and focuses search input
      await page.keyboard.press('Escape');
      await page.getByTestId('matter-picker-popover').waitFor({ state: 'detached' });
      await page.keyboard.press('Control+j');
      await page.getByTestId('matter-picker-popover').waitFor({ state: 'visible' });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute('data-testid') === 'matter-picker-search',
      );

      // Select primary matter -> open handover modal -> desktop focuses handover search input
      await page
        .locator(`[data-testid="matter-picker-item"][data-matter-id="${fixture.primaryMatter.id}"]`)
        .click();
      await page.locator('[data-testid="matter-focus-head"] .matter-focus-title').click();
      await page.getByTestId('matter-drawer').waitFor({ state: 'visible' });
      await page.getByTestId('matter-handover-open').click();
      await page.getByTestId('matter-handover-modal').waitFor({ state: 'visible' });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute('data-testid') === 'matter-handover-search',
      );
      await page.keyboard.press('Escape');
      await page.getByTestId('matter-handover-modal').waitFor({ state: 'detached' });
      await page
        .getByTestId('matter-drawer')
        .locator('button[aria-label="关闭事项面板"], button[aria-label="Close matter drawer"]')
        .first()
        .click();
      await page.getByTestId('matter-drawer').waitFor({ state: 'detached' });

      // 2b. Desktop SessionRenameDialog preserves auto-focus & select-all
      const desktopLeadRow = page.locator(
        `.session-item:has([data-session-id="${fixture.leadSession.id}"])`,
      );
      await desktopLeadRow.hover();
      await desktopLeadRow.getByTestId('session-menu-btn').click();
      await page.getByTestId('session-context-menu').waitFor({ state: 'visible' });
      await page.getByTestId('session-menu-item-rename').click();
      await page.getByTestId('session-rename-dialog').waitFor({ state: 'visible' });
      const renameSelected = await page.evaluate(() => {
        const el = document.querySelector<HTMLInputElement>('[data-testid="session-rename-input"]');
        return (
          document.activeElement === el &&
          el !== null &&
          el.selectionStart === 0 &&
          el.selectionEnd === el.value.length
        );
      });
      assert.equal(renameSelected, true, 'Desktop rename dialog must auto-focus and select all');
      await page.keyboard.press('Escape');
      await page.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });

      // 2c. Desktop command palette click focuses search input
      await page.getByTestId('command-palette-trigger').click();
      await page.locator('[data-testid="command-palette-dialog"][open]').waitFor();
      await page.waitForFunction(
        () => document.activeElement?.getAttribute('data-testid') === 'command-palette-search',
      );

      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);
