import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import {
  PierError,
  sessionTitleLimits,
  type Adapter,
  type Detail,
  type Message,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersNextPlugin } from '../plugins/matters-next/src/index.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

type Turn = NonNullable<Detail['turns']>[number];

function createWebFixture(projectDir: string) {
  let seq = 1;
  const sessions = new Map<
    string,
    { session: NativeSession; messages: Message[]; turns: Turn[] }
  >();

  function addSession(title: string) {
    const nativeId = randomUUID();
    const now = new Date(Date.now() + seq++ * 1000).toISOString();
    const entry = {
      session: {
        nativeId,
        title,
        cwd: projectDir,
        updatedAt: now,
        activity: { state: 'idle' as const },
      },
      messages: [
        { id: `u-${seq}`, turnId: `t-${seq}`, role: 'user' as const, text: title, at: now },
        {
          id: `a-${seq}`,
          turnId: `t-${seq}`,
          role: 'assistant' as const,
          text: '已收到，随时可以继续。',
          at: now,
        },
      ],
      turns: [{ id: `t-${seq}`, status: 'completed' as const }],
    };
    sessions.set(nativeId, entry);
    return entry;
  }

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()].map((r) => r.session);
    },
    async lookup(nativeId) {
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在', 404);
      return rec.session;
    },
    async read(nativeId) {
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        session: rec.session,
        messages: [...rec.messages],
        turns: [...rec.turns],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId) {
      return { nativeId, turnId: `turn-${seq++}` };
    },
  };

  return { adapter, addSession };
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `${contextLabel}: expected scrollWidth (${metrics.scrollWidth}) <= innerWidth (${metrics.innerWidth})`,
  );
}

async function assertDialogWithinViewport(page: Page, contextLabel: string) {
  const box = await page.getByTestId('session-rename-dialog').boundingBox();
  const vp = page.viewportSize()!;
  assert.ok(box, `${contextLabel}: dialog boundingBox missing`);
  assert.ok(box.x >= -1, `${contextLabel}: dialog overflows left (${box.x})`);
  assert.ok(
    box.x + box.width <= vp.width + 1,
    `${contextLabel}: dialog overflows right (${box.x + box.width} > ${vp.width})`,
  );
  assert.ok(
    box.y + box.height <= vp.height + 1,
    `${contextLabel}: dialog overflows bottom (${box.y + box.height} > ${vp.height})`,
  );
}

test(
  'Web UI supports renaming matter & standalone sessions via ... and right-click, syncs live across tabs, resets to default, and has zero overflow across desktop 1440px & mobile 390px in light/dark themes',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-rename-web-'));
    const projectDir = join(state, 'demo-project');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    const fake = createWebFixture(projectDir);
    const matterLead = fake.addSession('CoDev 原始主控标题');
    const standalone = fake.addSession('独立会话原始标题');

    const service = new PierService(
      [{ adapter: fake.adapter, source: 'rename-web-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const matterSessionId = listed.find((s) => s.nativeId === matterLead.session.nativeId)!.id;
    const standaloneSessionId = listed.find((s) => s.nativeId === standalone.session.nativeId)!.id;

    const journal = new SendJournal(state);
    const devices = new DevicesStore(state, 'rename-web-hub');
    const hub = new DeviceHub(devices);
    const plugin = createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') });
    const server = buildServer({
      journal,
      service,
      hub,
      plugins: [plugin],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(async () => {
      await server.close();
      devices.close();
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const auth = { authorization: 'Bearer ' + journal.token };

    // Create a matter and bind matterSessionId as coordinator; leave standaloneSessionId standalone!
    const createdMatter = (
      await server.inject({
        method: 'POST',
        url: '/api/matters-next/matters',
        headers: auth,
        payload: { title: 'CoDev日常处理' },
      })
    ).json() as { id: string };
    await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(matterSessionId)}/assign`,
      headers: auth,
      payload: { matterId: createdMatter.id, role: 'coordinator', contextMode: 'collaborate' },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const attachErrorListeners = (p: Page) => {
      p.on('pageerror', (err) => pageErrors.push(err.message));
      p.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
    };

    // --- 1. Desktop 1440px Light Theme ---
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    page.setDefaultTimeout(10_000);
    attachErrorListeners(page);

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const matterRow = page.locator(`.session-item:has([data-session-id="${matterSessionId}"])`);
    const standaloneRow = page.locator(
      `.session-item:has([data-session-id="${standaloneSessionId}"])`,
    );
    await matterRow.waitFor();
    await standaloneRow.waitFor();

    // Open matter session so ThreadHeader displays it.
    await matterRow.locator('[data-testid="session-row"]').click();
    await page.getByTestId('thread-title').getByText('CoDev 原始主控标题').waitFor();

    // Open a second tab on the same session to verify real-time SSE multi-tab sync.
    const page2 = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    page2.setDefaultTimeout(10_000);
    attachErrorListeners(page2);
    await page2.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(matterSessionId)}`,
    );
    await page2.getByTestId('thread-title').getByText('CoDev 原始主控标题').waitFor();

    // Open matter session `...` menu -> verify Rename is FIRST item followed by separator before plugin items.
    await matterRow.hover();
    await matterRow.getByTestId('session-menu-btn').click();
    const menu = page.getByTestId('session-context-menu');
    await menu.waitFor();
    const firstItemTestId = await menu
      .locator('[role="menuitem"]')
      .first()
      .getAttribute('data-testid');
    assert.equal(firstItemTestId, 'session-menu-item-rename');
    assert.ok((await menu.locator('[role="separator"]').count()) >= 1);
    await assertNoHorizontalOverflow(page, 'desktop-light-matter-menu');

    // Click Rename -> verify input autofocus & selection, test Escape, reopen, then Enter submit.
    await page.getByTestId('session-menu-item-rename').click();
    await page.getByTestId('session-rename-dialog').waitFor();
    await assertDialogWithinViewport(page, 'desktop-light-dialog');
    const isSelected = await page.evaluate(() => {
      const el = document.querySelector<HTMLInputElement>('[data-testid="session-rename-input"]');
      return (
        document.activeElement === el &&
        el !== null &&
        el.selectionStart === 0 &&
        el.selectionEnd === el.value.length
      );
    });
    assert.equal(isSelected, true, 'Rename input should auto-focus and select all');
    assert.equal(await page.getByTestId('session-rename-reset').isDisabled(), true);

    await page.keyboard.press('Escape');
    await page.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });

    // Reopen and rename via Enter.
    await matterRow.hover();
    await matterRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-rename').click();
    await page.getByTestId('session-rename-input').fill('CoDev 核心协调主控');
    await page.keyboard.press('Enter');
    await page.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });

    // Verify immediate update in Sidebar & ThreadHeader on Tab 1 AND live SSE sync on Tab 2!
    await matterRow.getByText('CoDev 核心协调主控').waitFor();
    await page.getByTestId('thread-title').getByText('CoDev 核心协调主控').waitFor();
    await page2
      .locator(`.session-item:has([data-session-id="${matterSessionId}"])`)
      .getByText('CoDev 核心协调主控')
      .waitFor();
    await page2.getByTestId('thread-title').getByText('CoDev 核心协调主控').waitFor();
    await page2.close();

    // --- 2. Standalone session: `...` button + right-click context menu + over-limit guard + save ---
    await standaloneRow.locator('[data-testid="session-row"]').click();
    await page.getByTestId('thread-title').getByText('独立会话原始标题').waitFor();

    // Verify `...` button is present on standalone session!
    assert.equal(await standaloneRow.getByTestId('session-menu-btn').count(), 1);

    // Open via right-click (contextmenu) on standalone row.
    await standaloneRow.locator('[data-testid="session-row"]').click({ button: 'right' });
    await page.getByTestId('session-context-menu').waitFor();
    await page.getByTestId('session-menu-item-rename').click();
    await page.getByTestId('session-rename-dialog').waitFor();

    // Verify over-limit validation (>160 chars) disables save and shows counter warning.
    await page
      .getByTestId('session-rename-input')
      .fill('超'.repeat(sessionTitleLimits.maxChars + 5));
    assert.equal(await page.getByTestId('session-rename-save').isDisabled(), true);

    await page.getByTestId('session-rename-input').fill('独立调研会话 · 已重命名');
    assert.equal(await page.getByTestId('session-rename-save').isDisabled(), false);
    await page.getByTestId('session-rename-save').click();
    await page.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });

    await standaloneRow.getByText('独立调研会话 · 已重命名').waitFor();
    await page.getByTestId('thread-title').getByText('独立调研会话 · 已重命名').waitFor();

    // --- 3. Reload persistence ---
    await page.reload();
    await matterRow.getByText('CoDev 核心协调主控').waitFor();
    await standaloneRow.getByText('独立调研会话 · 已重命名').waitFor();
    await page.getByTestId('thread-title').getByText('独立调研会话 · 已重命名').waitFor();

    // --- 4. Desktop 1440px Dark Theme + Reset to default ---
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await standaloneRow.hover();
    await standaloneRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-rename').click();
    await page.getByTestId('session-rename-dialog').waitFor();
    await assertNoHorizontalOverflow(page, 'desktop-dark-dialog');
    await assertDialogWithinViewport(page, 'desktop-dark-dialog');
    assert.equal(await page.getByTestId('session-rename-reset').isDisabled(), false);
    await page.getByTestId('session-rename-reset').click();
    await page.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });

    await standaloneRow.getByText('独立会话原始标题').waitFor();
    await page.getByTestId('thread-title').getByText('独立会话原始标题').waitFor();

    // Also verify clearing input & saving empty restores default on matter session.
    await matterRow.locator('[data-testid="session-row"]').click({ button: 'right' });
    await page.getByTestId('session-menu-item-rename').click();
    await page.getByTestId('session-rename-input').fill('   ');
    await page.getByTestId('session-rename-save').click();
    await page.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });
    await matterRow.getByText('CoDev 原始主控标题').waitFor();

    // Reload to verify resets persisted.
    await page.reload();
    await matterRow.getByText('CoDev 原始主控标题').waitFor();
    await standaloneRow.getByText('独立会话原始标题').waitFor();
    await page.close();

    // --- 5. Mobile 390px Light & Dark themes ---
    const mobile = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    mobile.setDefaultTimeout(10_000);
    attachErrorListeners(mobile);

    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await openMobileSessionList(mobile);
    const mobileStandalone = mobile.locator(
      `.session-item:has([data-session-id="${standaloneSessionId}"])`,
    );
    await mobileStandalone.waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile-light-sidebar');

    // Tap `...` on standalone session on 390px mobile (Light).
    await mobileStandalone.getByTestId('session-menu-btn').click();
    await mobile.getByTestId('session-context-menu').waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile-light-menu');
    await mobile.getByTestId('session-menu-item-rename').click();
    await mobile.getByTestId('session-rename-dialog').waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile-light-dialog');
    await assertDialogWithinViewport(mobile, 'mobile-light-dialog');

    // Switch to Dark theme on 390px mobile and verify zero overflow & submit rename.
    await mobile.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertNoHorizontalOverflow(mobile, 'mobile-dark-dialog');
    await assertDialogWithinViewport(mobile, 'mobile-dark-dialog');

    await mobile.getByTestId('session-rename-input').fill('移动端重命名验证');
    await mobile.getByTestId('session-rename-save').click();
    await mobile.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });
    await mobileStandalone.getByText('移动端重命名验证').waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile-dark-after-rename');

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    await mobile.close();
  },
);

test(
  'detail menu rename entry opens the shared dialog and a 320-character title stays clamped on desktop and mobile',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-rename-detail-menu-'));
    const projectDir = join(state, 'demo-project');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    const longTitle = '长'.repeat(320);
    const fake = createWebFixture(projectDir);
    const longSession = fake.addSession(longTitle);
    const service = new PierService(
      [{ adapter: fake.adapter, source: 'rename-detail-menu-fixture' }],
      () => true,
    );
    const sessionId = (await service.list()).sessions.find(
      (s) => s.nativeId === longSession.session.nativeId,
    )!.id;

    const journal = new SendJournal(state);
    const devices = new DevicesStore(state, 'rename-detail-menu-hub');
    const hub = new DeviceHub(devices);
    const server = buildServer({ journal, service, hub, webRoot: resolve('apps/web/dist') });
    t.after(async () => {
      await server.close();
      devices.close();
      journal.close();
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const notFoundUrls: string[] = [];
    const attachErrorListeners = (page: Page) => {
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('response', (response) => {
        if (response.status() === 404) notFoundUrls.push(response.url());
      });
    };

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    page.setDefaultTimeout(10_000);
    attachErrorListeners(page);
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const row = page.locator(`.session-item:has([data-session-id="${sessionId}"])`);
    await row.waitFor();
    await row.locator('[data-testid="session-row"]').click();
    await page.getByTestId('thread-title').waitFor();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      longTitle,
    );

    const headerMetrics = await page.locator('[data-testid="thread-title"] span').evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        whiteSpace: style.whiteSpace,
        textOverflow: style.textOverflow,
      };
    });
    assert.ok(headerMetrics.scrollWidth > headerMetrics.clientWidth + 1);
    assert.equal(headerMetrics.whiteSpace, 'nowrap');
    assert.equal(headerMetrics.textOverflow, 'ellipsis');

    await page.getByTestId('session-more-menu').click();
    const surface = page.getByTestId('thread-surface');
    await surface.waitFor();
    const renameEntry = page.getByTestId('session-menu-rename');
    await renameEntry.waitFor();
    assert.equal(await renameEntry.textContent(), '重命名会话');

    const menuTitle = page.locator('.session-menu-title');
    assert.equal(await menuTitle.getAttribute('title'), longTitle);
    const menuMetrics = await menuTitle.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        lineClamp: style.getPropertyValue('-webkit-line-clamp'),
        overflow: style.overflow,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    });
    assert.equal(menuMetrics.lineClamp, '3');
    assert.equal(menuMetrics.overflow, 'hidden');
    assert.ok(menuMetrics.scrollHeight > menuMetrics.clientHeight + 1);

    const desktopRenameBox = await renameEntry.boundingBox();
    assert.ok(desktopRenameBox);
    assert.ok(desktopRenameBox!.height >= 36);
    assert.ok(desktopRenameBox!.y + desktopRenameBox!.height <= 900);
    await assertNoHorizontalOverflow(page, 'desktop-long-title-menu');

    await renameEntry.click();
    await surface.waitFor({ state: 'detached' });
    const dialog = page.getByTestId('session-rename-dialog');
    await dialog.waitFor();
    assert.equal(await page.getByTestId('session-rename-input').inputValue(), longTitle);
    await assertDialogWithinViewport(page, 'desktop-long-title-dialog');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.close();

    const mobile = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    mobile.setDefaultTimeout(10_000);
    attachErrorListeners(mobile);
    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await openMobileSessionList(mobile);
    const mobileRow = mobile.locator(`.session-item:has([data-session-id="${sessionId}"])`);
    await mobileRow.waitFor();
    await mobileRow.locator('[data-testid="session-row"]').click();
    await mobile.getByTestId('thread-title').waitFor();
    await mobile.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      longTitle,
    );

    await mobile.getByTestId('session-more-menu').click();
    const sheet = mobile.getByTestId('thread-surface');
    await sheet.waitFor();
    const mobileRename = mobile.getByTestId('session-menu-rename');
    await mobileRename.waitFor();
    const mobileBox = await mobileRename.boundingBox();
    assert.ok(mobileBox);
    assert.ok(mobileBox!.height >= 44, `mobile rename target height ${mobileBox!.height}`);
    assert.ok(
      mobileBox!.y + mobileBox!.height <= 844,
      'rename entry must remain in the first screen',
    );

    const mobileTitle = mobile.locator('.session-menu-title');
    assert.equal(await mobileTitle.getAttribute('title'), longTitle);
    const mobileClamp = await mobileTitle.evaluate((el) => ({
      lineClamp: getComputedStyle(el).getPropertyValue('-webkit-line-clamp'),
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    assert.equal(mobileClamp.lineClamp, '3');
    assert.ok(mobileClamp.scrollHeight > mobileClamp.clientHeight + 1);
    await assertNoHorizontalOverflow(mobile, 'mobile-long-title-menu-light');

    await mobile.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
    await assertNoHorizontalOverflow(mobile, 'mobile-long-title-menu-dark');
    const contrast = await mobileRename.evaluate((el) => {
      const text = getComputedStyle(el).color;
      const sheet =
        el.closest('.thread-sheet') ?? el.closest('[role="dialog"]') ?? el.parentElement;
      const background = sheet ? getComputedStyle(sheet).backgroundColor : 'rgb(255,255,255)';
      return { text, background };
    });
    assert.notEqual(contrast.text, contrast.background);

    await mobileRename.click();
    await sheet.waitFor({ state: 'hidden' });
    await mobile.getByTestId('session-rename-dialog').waitFor();
    await mobile.getByTestId('session-rename-input').fill('移动端详情菜单标题');
    await mobile.getByTestId('session-rename-save').click();
    await mobile.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });
    await mobile.getByTestId('thread-title').getByText('移动端详情菜单标题').waitFor();
    assert.equal(journal.allSessionTitles().get(sessionId), '移动端详情菜单标题');

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(notFoundUrls, [], `Unexpected 404 responses: ${notFoundUrls.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    await mobile.close();
  },
);

test('showcase demo mode hides the detail-menu rename entry', { timeout: 30_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'pier-rename-demo-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const fake = createWebFixture(join(state, 'project'));
  fake.addSession('Demo session');
  const service = new PierService(
    [{ adapter: fake.adapter, source: 'rename-demo-fixture' }],
    () => true,
  );
  const journal = new SendJournal(state);
  const devices = new DevicesStore(state, 'rename-demo-hub');
  const hub = new DeviceHub(devices);
  const server = buildServer({ journal, service, hub, webRoot: resolve('apps/web/dist') });
  t.after(async () => {
    await server.close();
    devices.close();
    journal.close();
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${base}/examples/?scenario=context`);
  await page.getByTestId('session-more-menu').waitFor();
  await page.getByTestId('session-more-menu').click();
  await page.getByTestId('thread-surface').waitFor();
  assert.equal(await page.getByTestId('session-menu-rename').count(), 0);
  assert.equal(await page.getByTestId('session-rename-dialog').count(), 0);
  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  await page.close();
});
