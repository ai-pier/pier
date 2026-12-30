import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { editorRawValue } from './fixtures/editor.ts';
import { openMobileSessionList, openSessionMenu } from './helpers/mobile-nav.ts';
import { pickPierSelectOption } from './helpers/pier-select.ts';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  createMattersPlugin,
  GlobalMemoryClient,
  MattersClient,
} from '../plugins/matters/src/index.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

function createMockAdapter(cwd: string) {
  const sessions = new Map<string, NativeSession>();
  const sent: Array<{ nativeId: string; text: string }> = [];
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      return {
        session: s,
        messages: [{ id: 'm1', turnId: 't1', role: 'user', text: s.title, at: s.updatedAt }],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId, text) {
      await this.lookup(nativeId);
      sent.push({ nativeId, text });
      return { nativeId, turnId: `turn-${randomUUID().slice(0, 6)}` };
    },
  };
  return {
    adapter,
    sent,
    addSession(nativeId: string, title: string) {
      sessions.set(nativeId, {
        nativeId,
        title,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
    },
  };
}

async function assertContainerLayout(
  page: Page,
  containerTestId: string,
  label: string,
  options: { requireTouchTarget?: boolean } = {},
) {
  const metrics = await page.evaluate(
    ({ testId }) => {
      const container = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      const bar = container?.querySelector<HTMLElement>('[data-testid="memory-budget-bar"]');
      const trigger = container?.querySelector<HTMLElement>(
        '[data-testid="memory-compact-trigger"]',
      );
      const containerRect = container?.getBoundingClientRect();
      const barRect = bar?.getBoundingClientRect();
      const triggerRect = trigger?.getBoundingClientRect();
      return {
        hasContainer: Boolean(container),
        hasBar: Boolean(bar),
        hasTrigger: Boolean(trigger),
        nativeSelects: document.querySelectorAll('select').length,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        containerOverflow: container ? container.scrollWidth - container.clientWidth : -1,
        containerRightOverflow: containerRect ? containerRect.right - window.innerWidth : -1,
        barOverflow: bar ? bar.scrollWidth - bar.clientWidth : -1,
        barRightOverflow: barRect && containerRect ? barRect.right - containerRect.right : -1,
        triggerOverflow: trigger ? trigger.scrollWidth - trigger.clientWidth : -1,
        triggerHeight: triggerRect ? triggerRect.height : 0,
      };
    },
    { testId: containerTestId },
  );

  assert.equal(metrics.hasContainer, true, `${label}: container ${containerTestId} missing`);
  assert.equal(metrics.hasBar, true, `${label}: memory-budget-bar missing`);
  assert.equal(metrics.hasTrigger, true, `${label}: memory-compact-trigger missing`);
  assert.equal(metrics.nativeSelects, 0, `${label}: zero native <select> allowed`);
  assert.ok(metrics.docOverflow <= 1, `${label}: doc overflow ${metrics.docOverflow}px`);
  assert.ok(
    metrics.containerOverflow <= 1,
    `${label}: container overflow ${metrics.containerOverflow}px`,
  );
  assert.ok(
    metrics.containerRightOverflow <= 1,
    `${label}: container clipped right ${metrics.containerRightOverflow}px`,
  );
  assert.ok(metrics.barOverflow <= 1, `${label}: budget bar overflow ${metrics.barOverflow}px`);
  assert.ok(
    metrics.barRightOverflow <= 1,
    `${label}: budget bar bleeds right ${metrics.barRightOverflow}px`,
  );
  assert.ok(
    metrics.triggerOverflow <= 1,
    `${label}: trigger button text clipped ${metrics.triggerOverflow}px`,
  );
  if (options.requireTouchTarget) {
    assert.ok(
      metrics.triggerHeight >= 44 - 0.5,
      `${label}: mobile trigger height ${metrics.triggerHeight}px must be >= 44px`,
    );
  }
}

async function waitForReplyDraft(page: Page, expectedSubstring: string) {
  const sideInput = page.getByTestId('side-pane-panel').getByTestId('reply-input');
  const mainInput = page.getByRole('main').getByTestId('reply-input');
  const deadline = Date.now() + 10_000;
  let last = '';
  while (Date.now() < deadline) {
    const activeInput = (await sideInput.isVisible().catch(() => false)) ? sideInput : mainInput;
    if (await activeInput.isVisible().catch(() => false)) {
      last = await editorRawValue(activeInput);
      if (last.includes(expectedSubstring)) return last;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`Timed out waiting for draft to include "${expectedSubstring}", got: ${last}`);
}

test('Web E2E: matter & global memory soft budget bars, coordinator compaction draft prefill (no auto-send), multi/zero coordinator guards, light/dark & 390px/1440px', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-mem-budget-web-'));
  const mock = createMockAdapter(stateDir);
  mock.addSession('coord-alpha', 'Alpha Lead');
  mock.addSession('member-alpha', 'Alpha Worker');
  mock.addSession('coord-beta-1', 'Beta Lead 1');
  mock.addSession('coord-beta-2', 'Beta Lead 2');
  mock.addSession('member-solo', 'Solo Worker');

  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [createMattersPlugin({ coalesceMs: 30 })],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const globalMemory = new GlobalMemoryClient(api);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  const idOf = (nativeId: string) => listed.find((s) => s.nativeId === nativeId)!.id;
  const coordAlphaId = idOf('coord-alpha');
  const memberAlphaId = idOf('member-alpha');
  const coordBeta1Id = idOf('coord-beta-1');
  const coordBeta2Id = idOf('coord-beta-2');
  const memberSoloId = idOf('member-solo');

  // 1. Matter with 1 coordinator + inherited + own > 8,000 chars -> high
  const parentMatter = await matters.createMatter({ title: 'Platform Parent' });
  await matters.upsertMatterMemory(parentMatter.id, {
    key: 'parent-rules',
    title: '上级架构红线',
    content: 'A'.repeat(4200),
  });
  const singleCoordMatter = await matters.createMatter({
    title: 'Alpha Delivery',
    parentId: parentMatter.id,
  });
  await matters.upsertMatterMemory(singleCoordMatter.id, {
    key: 'alpha-spec',
    title: 'Alpha 详细方案',
    content: 'B'.repeat(4200),
  });
  await matters.assignSessionMatter(singleCoordMatter.id, {
    sessionId: coordAlphaId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(singleCoordMatter.id, {
    sessionId: memberAlphaId,
    role: 'member',
    contextMode: 'collaborate',
  });

  // 2. Matter with 2 coordinators + 12 entries -> warn
  const multiCoordMatter = await matters.createMatter({ title: 'Beta Multi-Lead' });
  for (let i = 1; i <= 12; i += 1) {
    await matters.upsertMatterMemory(multiCoordMatter.id, {
      key: `beta-note-${i}`,
      title: `Beta Note ${i}`,
      content: `Concise decision #${i}`,
    });
  }
  await matters.assignSessionMatter(multiCoordMatter.id, {
    sessionId: coordBeta1Id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(multiCoordMatter.id, {
    sessionId: coordBeta2Id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // 3. Matter with 0 coordinators + 1 entry -> ok
  const noCoordMatter = await matters.createMatter({ title: 'Solo Matter' });
  await matters.upsertMatterMemory(noCoordMatter.id, {
    key: 'solo-note',
    title: 'Solo Note',
    content: 'Small local context',
  });
  await matters.assignSessionMatter(noCoordMatter.id, {
    sessionId: memberSoloId,
    role: 'member',
    contextMode: 'organize',
  });

  // 4. Global memory > 6,000 chars -> high
  for (let i = 1; i <= 12; i += 1) {
    await globalMemory.upsert(`global-conv-${i}`, {
      title: `全局约定 ${i}`,
      content: 'G'.repeat(540),
    });
  }

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const nativeDialogs: string[] = [];

  // ---- Part A: Desktop 1440x900 Light & Dark ----
  const desktopContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await desktopContext.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
      consoleErrors.push(`[desktop] ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => pageErrors.push(`[desktop] ${err.message}`));
  page.on('dialog', (dialog) => {
    nativeDialogs.push(`[desktop] ${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss();
  });
  await page.addInitScript(() => {
    window.localStorage.setItem('ai-pier.theme', 'light');
  });

  await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
  await page.waitForSelector('[data-testid="matter-scope-bar"]');

  async function openMatterMemoryTab(matterId: string, sessionId: string) {
    await page.getByTestId('matter-picker-btn').click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${matterId}"]`).click();
    await page.locator(`[data-session-id="${sessionId}"]`).first().click();
    await page.getByTestId('thread-matter-badge').first().click();
    const drawer = page.getByTestId('matter-drawer');
    await drawer.waitFor({ state: 'visible', timeout: 10_000 });
    await drawer.getByRole('tab', { name: /共享记忆/ }).click();
    await drawer.getByTestId('memory-budget-bar').waitFor({ state: 'visible', timeout: 10_000 });
    return drawer;
  }

  // A1. Single-coordinator high-budget matter: verify soft warning, unrestricted write, theme layout, and 1-click draft prefill (no auto-send)
  let drawer = await openMatterMemoryTab(singleCoordMatter.id, memberAlphaId);
  const alphaBar = drawer.getByTestId('memory-budget-bar');
  assert.equal(await alphaBar.getAttribute('data-budget-level'), 'high');
  assert.equal(await alphaBar.getAttribute('data-budget-scope'), 'matter');
  await drawer.getByTestId('memory-budget-hint').waitFor({ state: 'visible' });
  await assertContainerLayout(page, 'matter-drawer', 'matter-1440-light');

  // Verify dark theme at 1440px too
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await assertContainerLayout(page, 'matter-drawer', 'matter-1440-dark');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

  // Soft budget NEVER blocks adding another memory entry
  await drawer.locator('input[placeholder^="标题"]').fill('超水位仍可写入');
  await drawer.locator('textarea[placeholder*="Markdown"]').fill('验证软上限不会阻断保存。');
  await drawer.getByRole('button', { name: '保存记忆' }).click();
  await drawer.getByText('超水位仍可写入').waitFor({ state: 'visible', timeout: 10_000 });

  const sentBeforeSingle = mock.sent.length;
  await drawer.getByTestId('memory-compact-trigger').click();
  await drawer.waitFor({ state: 'detached', timeout: 10_000 });
  const singleDraft = await waitForReplyDraft(page, singleCoordMatter.title);
  assert.match(singleDraft, /matter_memory_upsert/);
  assert.match(singleDraft, new RegExp(singleCoordMatter.id));
  assert.equal(
    mock.sent.length,
    sentBeforeSingle,
    'single-coordinator compact must prefill draft and NEVER auto-send',
  );
  await page.getByTestId('side-pane-close').click();
  await page.getByTestId('pier-side-pane').waitFor({ state: 'detached' });

  // A2. Multi-coordinator warn-budget matter: shows friendly chooser + PierSelect -> prefills chosen 2nd coordinator without auto-sending
  drawer = await openMatterMemoryTab(multiCoordMatter.id, coordBeta1Id);
  assert.equal(
    await drawer.getByTestId('memory-budget-bar').getAttribute('data-budget-level'),
    'warn',
  );
  await drawer.getByTestId('memory-budget-hint').waitFor({ state: 'visible' });
  await drawer.getByTestId('memory-compact-trigger').click();
  await drawer.getByTestId('memory-compact-chooser').waitFor({ state: 'visible', timeout: 5_000 });
  assert.equal(
    await page.locator('select').count(),
    0,
    'multi-coordinator chooser uses PierSelect',
  );
  await pickPierSelectOption(
    page,
    drawer.getByTestId('memory-compact-target-select'),
    coordBeta2Id,
  );
  const sentBeforeMulti = mock.sent.length;
  await drawer.getByTestId('memory-compact-confirm').click();
  await drawer.waitFor({ state: 'detached', timeout: 10_000 });
  const multiDraft = await waitForReplyDraft(page, multiCoordMatter.title);
  assert.match(multiDraft, /matter_context/);
  assert.equal(
    mock.sent.length,
    sentBeforeMulti,
    'multi-coordinator compact must prefill draft and NEVER auto-send',
  );
  await page.getByTestId('side-pane-close').click();
  await page.getByTestId('pier-side-pane').waitFor({ state: 'detached' });

  // A3. Zero-coordinator ok-budget matter: shows friendly notice + one-click copy fallback
  drawer = await openMatterMemoryTab(noCoordMatter.id, memberSoloId);
  assert.equal(
    await drawer.getByTestId('memory-budget-bar').getAttribute('data-budget-level'),
    'ok',
  );
  await drawer.getByTestId('memory-compact-trigger').click();
  await drawer
    .getByTestId('memory-compact-empty-notice')
    .waitFor({ state: 'visible', timeout: 5_000 });
  await drawer.getByTestId('memory-compact-copy').click();
  await drawer
    .getByTestId('memory-compact-copy-status')
    .waitFor({ state: 'visible', timeout: 5_000 });
  await drawer.getByRole('button', { name: /关闭事项面板|Close matter drawer/ }).click();
  await drawer.waitFor({ state: 'detached', timeout: 5_000 });

  // A4. GlobalMemoryModal high-budget: unrestricted write, PierSelect target switch, closes modal + prefills draft without auto-sending
  await page.getByTestId('sidebar-global-memory-btn').click();
  const gmModal = page.getByTestId('matter-global-memory-modal');
  await gmModal.waitFor({ state: 'visible', timeout: 10_000 });
  const gmBar = gmModal.getByTestId('memory-budget-bar');
  await gmBar.waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await gmBar.getAttribute('data-budget-level'), 'high');
  assert.equal(await gmBar.getAttribute('data-budget-scope'), 'global');
  await gmModal.getByTestId('memory-budget-hint').waitFor({ state: 'visible' });
  await assertContainerLayout(page, 'matter-global-memory-modal', 'global-1440-light');

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await assertContainerLayout(page, 'matter-global-memory-modal', 'global-1440-dark');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

  // Soft budget NEVER blocks adding a 13th global rule
  await gmModal.getByTestId('matter-global-memory-add').click();
  await gmModal.getByTestId('global-memory-input-key').fill('extra-rule-13');
  await gmModal.getByTestId('global-memory-input-title').fill('第 13 条全局规则');
  await gmModal.getByTestId('global-memory-input-content').fill('超软上限依然可以正常写入。');
  await gmModal.getByTestId('global-memory-submit').click();
  await gmModal.getByTestId('global-memory-card-extra-rule-13').waitFor({ timeout: 10_000 });

  // Choose coordBeta1 via PierSelect and trigger one-click compact -> closes modal, switches & prefills draft
  await pickPierSelectOption(
    page,
    gmModal.getByTestId('memory-compact-target-select'),
    coordBeta1Id,
  );
  const sentBeforeGlobal = mock.sent.length;
  await gmModal.getByTestId('memory-compact-trigger').click();
  await gmModal.waitFor({ state: 'detached', timeout: 10_000 });
  const globalDraft = await waitForReplyDraft(page, 'matter_global_memory_list');
  assert.match(globalDraft, /全局公共记忆/);
  assert.equal(
    mock.sent.length,
    sentBeforeGlobal,
    'global memory compact must prefill draft and NEVER auto-send',
  );

  await desktopContext.close();

  // ---- Part B: Mobile 390x844 Light & Dark ----
  for (const theme of ['light', 'dark'] as const) {
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: theme,
    });
    const mPage = await mobileContext.newPage();
    mPage.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[mobile-${theme}] ${msg.text()}`);
      }
    });
    mPage.on('pageerror', (err) => pageErrors.push(`[mobile-${theme}] ${err.message}`));
    mPage.on('dialog', (dialog) => {
      nativeDialogs.push(`[mobile-${theme}] ${dialog.type()}: ${dialog.message()}`);
      void dialog.dismiss();
    });
    await mPage.addInitScript((mode) => {
      window.localStorage.setItem('ai-pier.theme', mode);
    }, theme);

    await mPage.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
    await mPage.locator(`html[data-theme="${theme}"]`).waitFor({ timeout: 10_000 });
    await openMobileSessionList(mPage);

    // Mobile MatterDrawer Memory Tab check
    await mPage.getByTestId('matter-picker-btn').click();
    await mPage
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${singleCoordMatter.id}"]`)
      .click();
    await mPage.locator(`[data-session-id="${coordAlphaId}"]`).first().click();
    await openSessionMenu(mPage);
    await mPage.getByTestId('thread-matter-badge').first().click();
    const mDrawer = mPage.getByTestId('matter-drawer');
    await mDrawer.waitFor({ state: 'visible', timeout: 10_000 });
    await mDrawer.getByRole('tab', { name: /共享记忆/ }).click();
    await mDrawer.getByTestId('memory-budget-bar').waitFor({ state: 'visible', timeout: 10_000 });
    await assertContainerLayout(mPage, 'matter-drawer', `matter-390-${theme}`, {
      requireTouchTarget: true,
    });
    await mDrawer.getByRole('button', { name: /关闭事项面板|Close matter drawer/ }).click();
    await mDrawer.waitFor({ state: 'detached', timeout: 5_000 });

    // Mobile GlobalMemoryModal check + one-click prefill
    await openMobileSessionList(mPage);
    await mPage.getByTestId('sidebar-global-memory-btn').click();
    const mGlobal = mPage.getByTestId('matter-global-memory-modal');
    await mGlobal.waitFor({ state: 'visible', timeout: 10_000 });
    await mGlobal.getByTestId('memory-budget-bar').waitFor({ state: 'visible', timeout: 10_000 });
    await assertContainerLayout(mPage, 'matter-global-memory-modal', `global-390-${theme}`, {
      requireTouchTarget: true,
    });

    const sentBeforeMobile = mock.sent.length;
    await mGlobal.getByTestId('memory-compact-trigger').click();
    await mGlobal.waitFor({ state: 'detached', timeout: 10_000 });
    await waitForReplyDraft(mPage, 'matter_global_memory_list');
    assert.equal(mock.sent.length, sentBeforeMobile, `mobile-${theme}: must not auto-send`);

    await mobileContext.close();
  }

  assert.deepEqual(nativeDialogs, []);
  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});

test('Web E2E: GlobalMemoryModal with zero online sessions shows friendly notice and copy-prompt fallback', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-gm-empty-web-'));
  const mock = createMockAdapter(stateDir);
  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [createMattersPlugin({ coalesceMs: 30 })],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const globalMemory = new GlobalMemoryClient(api);
  await matters.createMatter({ title: 'Empty Workspace Matter' });
  await globalMemory.upsert('solo-global', {
    title: '唯一全局规则',
    content: '无会话时提供复制整理指令兜底。',
  });

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
  await page.getByTestId('sidebar-global-memory-btn').click();
  const modal = page.getByTestId('matter-global-memory-modal');
  await modal.waitFor({ state: 'visible', timeout: 10_000 });
  await modal.getByTestId('memory-compact-trigger').click();
  await modal
    .getByTestId('memory-compact-empty-notice')
    .waitFor({ state: 'visible', timeout: 5_000 });
  await modal.getByTestId('memory-compact-copy').click();
  await modal
    .getByTestId('memory-compact-copy-status')
    .waitFor({ state: 'visible', timeout: 5_000 });

  assert.deepEqual(pageErrors, []);
  await context.close();
});
