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
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { PostgresMattersStore } from '../plugins/matters/src/store-postgres.ts';
import { deleteMatterIfUnusedPostgres } from '../plugins/matters/src/store-undo-delete.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

type Turn = NonNullable<Detail['turns']>[number];

function createFixture(projectDir: string) {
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
          text: '收到，继续推进。',
          at: now,
        },
      ],
      turns: [{ id: `t-${seq}`, status: 'completed' as const }],
    };
    sessions.set(nativeId, entry);
    return entry.session;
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

async function waitFor(fn: () => Promise<boolean>, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`,
  );
}

test(
  'RowMenu mobile Bottom Sheet (390x667 & 390x844 light/dark), desktop popover, one-click quick promote + safe undo + advanced modal, and header co-lead toggle',
  { timeout: 120_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-quick-promote-sheet-'));
    const projectDir = join(state, 'demo-project');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    const fake = createFixture(projectDir);
    const existingLead = fake.addSession('Alpha Lead Session');
    const existingMember = fake.addSession('Alpha Member Session');
    const quickOne = fake.addSession('Quick Promote Undo Chat');
    const quickTwo = fake.addSession('Header Quick Promote Chat');
    const quickProtected = fake.addSession('Protected Memory Promote Chat');
    const quickRenameGuard = fake.addSession('Rename Guard Promote Chat');
    const soloMember = fake.addSession('Solo Member No Lead Chat');
    const modalTarget = fake.addSession('Advanced Modal Chat');

    const service = new PierService(
      [{ adapter: fake.adapter, source: projectDir, label: 'Codex' }],
      () => true,
    );
    const journal = new SendJournal(state);
    const devices = new DevicesStore(state, 'quick-promote-hub');
    const hub = new DeviceHub(devices);
    const server = buildServer({
      service,
      journal,
      hub,
      webRoot: resolve('apps/web/dist'),
      plugins: [createMattersPlugin({ coalesceMs: 40 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await server.close();
      devices.close();
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const allSessions = (await client.list()).sessions;
    const idOf = new Map(allSessions.map((s) => [s.nativeId, s.id]));
    const sid = (nativeId: string) => idOf.get(nativeId)!;

    // Seed 7 active matters so the RowMenu "Assign to Matter…" submenu shows the filter input (> 6 items).
    const alpha = await matters.createMatter({ title: 'Alpha Core Initiative' });
    const noLeadMatter = await matters.createMatter({ title: 'No Lead Yet Matter' });
    for (let i = 1; i <= 5; i += 1) {
      await matters.createMatter({ title: `Extra Matter ${i}` });
    }
    await matters.assignSessionMatter(alpha.id, {
      sessionId: sid(existingLead.nativeId),
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(alpha.id, {
      sessionId: sid(existingMember.nativeId),
      role: 'member',
      contextMode: 'organize',
    });
    await matters.assignSessionMatter(noLeadMatter.id, {
      sessionId: sid(soloMember.nativeId),
      role: 'member',
      contextMode: 'organize',
    });

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());

    // -------------------------------------------------------------------------
    // 1. Mobile Bottom Sheet checks across 390x667 & 390x844 in light & dark
    // -------------------------------------------------------------------------
    for (const vp of [
      { width: 390, height: 667 },
      { width: 390, height: 844 },
    ]) {
      for (const theme of ['light', 'dark'] as const) {
        const ctx = await browser.newContext({
          locale: 'zh-CN',
          viewport: vp,
          hasTouch: true,
          isMobile: true,
        });
        const page = await ctx.newPage();
        page.setDefaultTimeout(12_000);
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
        if (theme === 'dark') {
          await page.evaluate(() => {
            document.documentElement.dataset.theme = 'dark';
          });
        }
        await openMobileSessionList(page);
        await page.getByTestId('matter-scope-standalone').click();
        const standaloneRow = page.locator(
          `.session-item:has([data-session-id="${sid(quickOne.nativeId)}"])`,
        );
        await standaloneRow.waitFor({ state: 'visible' });

        await standaloneRow.getByTestId('session-menu-btn').click();
        const menu = page.getByTestId('session-context-menu');
        const backdrop = page.getByTestId('session-context-menu-backdrop');
        const cancelBtn = page.getByTestId('session-context-menu-cancel');
        await menu.waitFor({ state: 'visible' });
        await backdrop.waitFor({ state: 'visible' });
        await cancelBtn.waitFor({ state: 'visible' });
        await menu.evaluate(async (el) => {
          await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})));
        });

        assert.equal(await menu.getAttribute('data-presentation'), 'sheet');
        assert.equal(await menu.getAttribute('aria-modal'), 'true');
        const bodyOverflowOpen = await page.evaluate(() => document.body.style.overflow);
        assert.equal(bodyOverflowOpen, 'hidden', 'Bottom Sheet must lock body scroll while open');
        const label = `mobile-${vp.width}x${vp.height}-${theme}`;
        await assertNoHorizontalOverflow(page, label);

        const sheetMetrics = await menu.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const css = getComputedStyle(el);
          const items = [...el.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((btn) => ({
            id: btn.getAttribute('data-testid'),
            height: btn.getBoundingClientRect().height,
            emphasis: btn.getAttribute('data-emphasis'),
          }));
          const cancel = el.querySelector<HTMLElement>(
            '[data-testid="session-context-menu-cancel"]',
          );
          return {
            left: rect.left,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            topLeftRadius: css.borderTopLeftRadius,
            topRightRadius: css.borderTopRightRadius,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            items,
            cancelHeight: cancel ? cancel.getBoundingClientRect().height : 0,
          };
        });
        assert.ok(
          Math.abs(sheetMetrics.bottom - vp.height) <= 2,
          `${label}: sheet must flush to bottom (${sheetMetrics.bottom} vs ${vp.height})`,
        );
        assert.ok(
          Math.abs(sheetMetrics.width - vp.width) <= 2,
          `${label}: sheet must span viewport width (${sheetMetrics.width} vs ${vp.width})`,
        );
        assert.equal(sheetMetrics.topLeftRadius, '16px', `${label}: top-left radius`);
        assert.equal(sheetMetrics.topRightRadius, '16px', `${label}: top-right radius`);
        assert.ok(
          sheetMetrics.scrollWidth <= sheetMetrics.clientWidth + 1,
          `${label}: sheet inner horizontal overflow`,
        );
        for (const item of sheetMetrics.items) {
          assert.ok(
            item.height >= 43.5,
            `${label}: item ${item.id} height ${item.height}px < 44px`,
          );
        }
        assert.ok(
          sheetMetrics.cancelHeight >= 43.5,
          `${label}: cancel height ${sheetMetrics.cancelHeight}px < 44px`,
        );
        const quickItem = sheetMetrics.items.find(
          (i) => i.id === 'session-menu-item-quick-promote-matter',
        );
        assert.equal(quickItem?.emphasis, 'primary', `${label}: quick promote marked primary`);

        // Height-only resize (e.g. mobile address bar collapse) must NOT dismiss the sheet.
        await page.setViewportSize({ width: vp.width, height: vp.height - 60 });
        await page.waitForTimeout(80);
        assert.equal(
          await menu.isVisible(),
          true,
          `${label}: height-only resize must not close sheet`,
        );
        await page.setViewportSize(vp);

        // Submenu switch on mobile must NOT auto-focus the filter input (no soft keyboard pop).
        await page.getByTestId('session-menu-item-assign-matter').click();
        await page.getByTestId('session-context-menu-back').waitFor({ state: 'visible' });
        await page.getByTestId('session-context-menu-filter').waitFor({ state: 'visible' });
        await page.waitForTimeout(80);
        const focusedTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
        assert.notEqual(
          focusedTag,
          'INPUT',
          `${label}: submenu filter input must not auto-focus on mobile`,
        );
        await assertNoHorizontalOverflow(page, `${label}-submenu`);
        await page.getByTestId('session-context-menu-back').click();

        // Dismiss via Cancel button and verify body scroll lock is cleanly restored.
        await cancelBtn.click();
        await menu.waitFor({ state: 'detached' });
        const bodyOverflowClosed = await page.evaluate(() => document.body.style.overflow);
        assert.notEqual(
          bodyOverflowClosed,
          'hidden',
          'Closing Bottom Sheet must restore body scroll',
        );

        // Reopen and dismiss via backdrop tap (top edge above sheet).
        await standaloneRow.getByTestId('session-menu-btn').click();
        await menu.waitFor({ state: 'visible' });
        await backdrop.click({ position: { x: 20, y: 20 } });
        await menu.waitFor({ state: 'detached' });

        // Reopen and dismiss via Escape.
        await standaloneRow.getByTestId('session-menu-btn').click();
        await menu.waitFor({ state: 'visible' });
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached' });

        assert.deepEqual(pageErrors, [], `${label}: unexpected page errors`);
        await ctx.close();
      }
    }

    // -------------------------------------------------------------------------
    // 2. Desktop (1440x900): Popover RowMenu, Quick Promote + Undo, Open Matter,
    //    Safe Undo Guard, Advanced Modal, and Header Co-Lead Toggle
    // -------------------------------------------------------------------------
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    page.setDefaultTimeout(12_000);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.getByTestId('matter-scope-standalone').click();

    // 2a. Desktop RowMenu remains positioned popover (no backdrop, no cancel button).
    const quickOneRow = page.locator(
      `.session-item:has([data-session-id="${sid(quickOne.nativeId)}"])`,
    );
    await quickOneRow.waitFor();
    await quickOneRow.hover();
    await quickOneRow.getByTestId('session-menu-btn').click();
    const desktopMenu = page.getByTestId('session-context-menu');
    await desktopMenu.waitFor({ state: 'visible' });
    assert.equal(await desktopMenu.getAttribute('data-presentation'), 'popover');
    assert.equal(await page.getByTestId('session-context-menu-backdrop').count(), 0);
    assert.equal(await page.getByTestId('session-context-menu-cancel').count(), 0);
    const desktopBox = await desktopMenu.boundingBox();
    assert.ok(desktopBox && desktopBox.width <= 260, `Desktop popover width: ${desktopBox?.width}`);

    // 2b. One-click zero-form Quick Promote from sidebar RowMenu -> Toast -> Undo restores standalone & cleans empty matter.
    await page.getByTestId('session-menu-item-quick-promote-matter').click();
    assert.equal(await page.getByTestId('matter-promote-modal').count(), 0);
    const toast = page.getByTestId('matter-quick-promote-toast');
    await toast.waitFor({ state: 'visible' });
    assert.equal(await toast.getAttribute('role'), 'status');
    assert.match(
      (await page.getByTestId('matter-quick-promote-toast-msg').textContent()) ?? '',
      /已升格为事项主控「Quick Promote Undo Chat」/,
    );
    const promotedMatterId = (await toast.getAttribute('data-matter-id')) ?? '';
    assert.ok(promotedMatterId, 'toast must expose promoted matter id');

    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      const binding = ws.bindings.find((b) => b.sessionId === sid(quickOne.nativeId));
      return binding?.matterId === promotedMatterId && binding.role === 'coordinator';
    });

    // Click Undo -> empty matter deleted and session back to standalone.
    await page.getByTestId('matter-quick-promote-undo').click();
    await toast.waitFor({ state: 'detached' });
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      const stillBound = ws.bindings.some((b) => b.sessionId === sid(quickOne.nativeId));
      const matterExists = ws.matters.some((m) => m.id === promotedMatterId);
      return !stillBound && !matterExists;
    });

    // 2c. Quick Promote from Thread Header menu -> Toast "Open Matter" opens MatterDrawer and closes Toast.
    await page.getByTestId('matter-scope-standalone').click();
    await page.locator(`[data-session-id="${sid(quickTwo.nativeId)}"]`).click();
    await page.getByTestId('thread-matter-menu').click();
    await page.getByTestId('thread-quick-promote-matter').click();
    assert.equal(await page.getByTestId('matter-promote-modal').count(), 0);
    await toast.waitFor({ state: 'visible' });
    const headerMatterId = (await toast.getAttribute('data-matter-id')) ?? '';
    assert.ok(headerMatterId);

    await page.getByTestId('matter-quick-promote-open').click();
    await toast.waitFor({ state: 'detached' });
    const drawer = page.getByTestId('matter-drawer');
    await drawer.waitFor({ state: 'visible' });
    await drawer
      .locator('button[aria-label="关闭"], button[aria-label="关闭事项面板"]')
      .first()
      .click();
    await drawer.waitFor({ state: 'detached' });

    // 2d. Safe Undo Guard: if new shared memory is written after quick promote, Undo refuses to delete the matter and shows a clear alert.
    await page.getByTestId('matter-scope-standalone').click();
    await page.locator(`[data-session-id="${sid(quickProtected.nativeId)}"]`).click();
    await page.getByTestId('thread-matter-menu').click();
    await page.getByTestId('thread-quick-promote-matter').click();
    await toast.waitFor({ state: 'visible' });
    const protectedMatterId = (await toast.getAttribute('data-matter-id')) ?? '';
    assert.ok(protectedMatterId);

    await matters.upsertMatterMemory(protectedMatterId, {
      key: 'guard-note',
      title: 'Guard note',
      content: 'Important decision that must never be lost on undo',
    });
    await page.getByTestId('matter-quick-promote-undo').click();
    await toast.waitFor({ state: 'detached' });
    await page.getByTestId('matter-error-toast').waitFor({ state: 'visible' });
    assert.match(
      (await page.getByTestId('matter-error-toast-title').textContent()) ?? '',
      /无法自动撤销新建事项/,
    );
    // Verify data was preserved intact.
    const protectedSnap = await matters.getMatter(protectedMatterId);
    assert.equal(protectedSnap.memory.own.length, 1);
    assert.equal(protectedSnap.members.length, 1);
    await page.getByTestId('matter-error-toast-close').click();

    // 2d-2. Safe Undo Guard (P1-1): Quick promote -> open drawer via badge -> rename & save -> Undo -> 409 rejects and keeps renamed matter.
    await page.getByTestId('matter-scope-standalone').click();
    await page.locator(`[data-session-id="${sid(quickRenameGuard.nativeId)}"]`).click();
    await page.getByTestId('thread-matter-menu').click();
    await page.getByTestId('thread-quick-promote-matter').click();
    await toast.waitFor({ state: 'visible' });
    const renameGuardMatterId = (await toast.getAttribute('data-matter-id')) ?? '';
    assert.ok(renameGuardMatterId);

    // Open MatterDrawer via header badge (keeps quick-promote Toast alive), edit title and save.
    await page.getByTestId('thread-matter-badge').click();
    await drawer.waitFor({ state: 'visible' });
    await drawer.getByRole('button', { name: '编辑', exact: true }).click();
    const editTitleInput = drawer
      .locator('label.matter-field', { hasText: '标题' })
      .locator('input');
    await editTitleInput.fill('重命名后受保护事项');
    await drawer.getByRole('button', { name: '保存修改', exact: true }).click();
    await waitFor(async () => {
      const m = await matters.getMatter(renameGuardMatterId);
      return m.matter.title === '重命名后受保护事项';
    });
    await drawer
      .locator('button[aria-label="关闭"], button[aria-label="关闭事项面板"]')
      .first()
      .click();
    await drawer.waitFor({ state: 'detached' });

    // Click Toast Undo -> server 409 rejects atomically, renamed title & matter stay intact.
    await page.getByTestId('matter-quick-promote-undo').click();
    await toast.waitFor({ state: 'detached' });
    await page.getByTestId('matter-error-toast').waitFor({ state: 'visible' });
    assert.match(
      (await page.getByTestId('matter-error-toast-title').textContent()) ?? '',
      /无法自动撤销新建事项/,
    );
    const renamedSnap = await matters.getMatter(renameGuardMatterId);
    assert.equal(renamedSnap.matter.title, '重命名后受保护事项');
    assert.equal(renamedSnap.members.length, 1);
    await page.getByTestId('matter-error-toast-close').click();

    // 2e. Secondary menu items still open the full PromoteSessionModal (sidebar & thread header).
    await page.getByTestId('matter-scope-standalone').click();
    const modalRow = page.locator(
      `.session-item:has([data-session-id="${sid(modalTarget.nativeId)}"])`,
    );
    await modalRow.hover();
    await modalRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-start-matter-coordinator').click();
    await page.getByTestId('matter-promote-modal').waitFor({ state: 'visible' });
    assert.equal(
      await page.getByTestId('matter-promote-title').inputValue(),
      'Advanced Modal Chat',
    );
    await page.keyboard.press('Escape');
    await page.getByTestId('matter-promote-modal').waitFor({ state: 'detached' });

    await page.locator(`[data-session-id="${sid(modalTarget.nativeId)}"]`).click();
    await page.getByTestId('thread-matter-menu').click();
    await page.getByTestId('thread-start-matter-coordinator').click();
    await page.getByTestId('matter-promote-modal').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.getByTestId('matter-promote-modal').waitFor({ state: 'detached' });

    // 2f. Thread header Co-Lead toggle for an existing matter member (promote -> co-lead -> demote).
    await page.getByTestId('matter-picker-btn').click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${alpha.id}"]`).click();
    await page.locator(`[data-session-id="${sid(existingMember.nativeId)}"]`).click();
    await page.getByTestId('thread-matter-badge').waitFor({ state: 'visible' });
    assert.equal(
      await page.getByTestId('thread-matter-badge').locator('em').count(),
      0,
      'Member badge must not show Lead tag initially',
    );

    await page.getByTestId('thread-matter-menu').click();
    const roleToggle = page.getByTestId('thread-toggle-matter-role');
    await roleToggle.waitFor({ state: 'visible' });
    const promoteText = (await roleToggle.textContent()) ?? '';
    assert.match(promoteText, /设为并列主控/);
    assert.match(promoteText, /可与现有主控并行协同/);

    await roleToggle.click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return (
        ws.bindings.find((b) => b.sessionId === sid(existingMember.nativeId))?.role ===
        'coordinator'
      );
    });
    await page.getByTestId('thread-matter-badge').locator('em', { hasText: '主控' }).waitFor();

    // Demote back to member from header menu.
    await page.getByTestId('thread-matter-menu').click();
    await roleToggle.waitFor({ state: 'visible' });
    assert.match((await roleToggle.textContent()) ?? '', /取消主控/);
    await roleToggle.click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return (
        ws.bindings.find((b) => b.sessionId === sid(existingMember.nativeId))?.role === 'member'
      );
    });
    await waitFor(
      async () => (await page.getByTestId('thread-matter-badge').locator('em').count()) === 0,
    );

    // 2g. Header role toggle on a matter WITHOUT an existing lead shows "设为主控" and omits the co-lead subtitle (P2-2).
    await page.getByTestId('matter-picker-btn').click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${noLeadMatter.id}"]`)
      .click();
    await page.locator(`[data-session-id="${sid(soloMember.nativeId)}"]`).click();
    await page.getByTestId('thread-matter-menu').click();
    await roleToggle.waitFor({ state: 'visible' });
    const soloPromoteText = (await roleToggle.textContent()) ?? '';
    assert.match(soloPromoteText, /设为主控/);
    assert.doesNotMatch(soloPromoteText, /可与现有主控并行协同/);
    await page.getByTestId('thread-matter-menu').click();

    // Both 2d (memory guard) and 2d-2 (rename guard) intentionally trigger HTTP 409 Conflict on undo.
    const unexpectedConsoleErrors = consoleErrors.filter(
      (msg) => !msg.includes('status of 409 (Conflict)'),
    );
    assert.equal(
      consoleErrors.length - unexpectedConsoleErrors.length,
      2,
      'Expected exactly two 409 Conflict network logs from the two guarded undo checks',
    );
    assert.deepEqual(
      unexpectedConsoleErrors,
      [],
      `Unexpected console errors: ${unexpectedConsoleErrors.join('; ')}`,
    );
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    await page.close();
  },
);

test(
  'Server atomic undo-delete guard (DELETE /api/matters/:id?ifUnusedForSession&expectedUpdatedAt) rejects modified/non-empty matters with 409 and deletes pristine ones',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-atomic-undo-delete-'));
    const projectDir = join(state, 'demo-project');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    const fake = createFixture(projectDir);
    const sPristine = fake.addSession('Pristine Promote');
    const sRename = fake.addSession('Rename Guard');
    const sGrant = fake.addSession('Grant Guard');
    const sRoot = fake.addSession('Root Guard');
    const sMem = fake.addSession('Memory Guard');
    const sMemberLead = fake.addSession('Member Guard Lead');
    const sMemberExtra = fake.addSession('Member Guard Extra');
    const sIndex = fake.addSession('Index Guard');

    const service = new PierService(
      [{ adapter: fake.adapter, source: projectDir, label: 'Codex' }],
      () => true,
    );
    const journal = new SendJournal(state);
    const devices = new DevicesStore(state, 'atomic-undo-hub');
    const hub = new DeviceHub(devices);
    const server = buildServer({
      service,
      journal,
      hub,
      plugins: [createMattersPlugin({ coalesceMs: 20 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await server.close();
      devices.close();
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const listed = (await client.list()).sessions;
    const sid = (nativeId: string) => listed.find((s) => s.nativeId === nativeId)!.id;

    // 1. Pristine newly bootstrapped matter deletes atomically & restores session to standalone.
    const pristine = await matters.bootstrapMatter({
      title: 'Pristine Promote',
      coordinatorSessionId: sid(sPristine.nativeId),
    });
    // Half-specified or blank guard query params must fail closed with 400 (never downgrade to unconditional delete).
    await assert.rejects(
      () =>
        matters.deleteMatter(pristine.matter.id, {
          ifUnusedForSession: sid(sPristine.nativeId),
        }),
      (err: { status?: number; code?: string }) =>
        err.status === 400 && err.code === 'invalid_request',
    );
    const blankGuardRes = await fetch(
      `${base}/api/matters/${encodeURIComponent(pristine.matter.id)}?ifUnusedForSession=&expectedUpdatedAt=%20`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${journal.token}` },
      },
    );
    assert.equal(blankGuardRes.status, 400);
    const blankGuardBody = (await blankGuardRes.json()) as { error?: { code?: string } };
    assert.equal(blankGuardBody.error?.code, 'invalid_request');
    const deletedRes = await matters.deleteMatter(pristine.matter.id, {
      ifUnusedForSession: sid(sPristine.nativeId),
      expectedUpdatedAt: pristine.matter.updatedAt,
    });
    assert.equal(deletedRes.deleted, true);
    const wsAfterPristine = await matters.mattersWorkspace();
    assert.equal(
      wsAfterPristine.matters.some((m) => m.id === pristine.matter.id),
      false,
    );
    assert.equal(
      wsAfterPristine.bindings.some((b) => b.sessionId === sid(sPristine.nativeId)),
      false,
    );

    const expectUndoConflict = async (
      matterId: string,
      sessionId: string,
      expectedUpdatedAt: string,
      label: string,
    ) => {
      await assert.rejects(
        () =>
          matters.deleteMatter(matterId, {
            ifUnusedForSession: sessionId,
            expectedUpdatedAt,
          }),
        (err: { status?: number; code?: string }) =>
          err.status === 409 && err.code === 'matter_undo_not_empty',
        `${label}: expected 409 matter_undo_not_empty`,
      );
    };

    // 2. Rename via PATCH /matters/:id -> 409 and new title preserved.
    const renamedBoot = await matters.bootstrapMatter({
      title: 'Original Title',
      coordinatorSessionId: sid(sRename.nativeId),
    });
    await matters.updateMatter(renamedBoot.matter.id, { title: 'Renamed Title' });
    await expectUndoConflict(
      renamedBoot.matter.id,
      sid(sRename.nativeId),
      renamedBoot.matter.updatedAt,
      'renamed matter',
    );
    assert.equal((await matters.getMatter(renamedBoot.matter.id)).matter.title, 'Renamed Title');

    // 3. Issued grant -> 409 and matter preserved.
    const grantBoot = await matters.bootstrapMatter({
      title: 'Grant Guard',
      coordinatorSessionId: sid(sGrant.nativeId),
    });
    await matters.issueMatterGrant(grantBoot.matter.id, { mode: 'read-only' });
    await expectUndoConflict(
      grantBoot.matter.id,
      sid(sGrant.nativeId),
      grantBoot.matter.updatedAt,
      'matter with grant',
    );
    assert.equal((await matters.listMatterGrants(grantBoot.matter.id)).length, 1);

    // 4. Added project root -> 409 and matter preserved.
    const rootBoot = await matters.bootstrapMatter({
      title: 'Root Guard',
      coordinatorSessionId: sid(sRoot.nativeId),
    });
    await matters.addProjectRoot(rootBoot.matter.id, projectDir);
    await expectUndoConflict(
      rootBoot.matter.id,
      sid(sRoot.nativeId),
      rootBoot.matter.updatedAt,
      'matter with project root',
    );
    assert.equal((await matters.listProjectRoots(rootBoot.matter.id)).length, 1);

    // 5. Written shared memory -> 409 and memory preserved.
    const memBoot = await matters.bootstrapMatter({
      title: 'Memory Guard',
      coordinatorSessionId: sid(sMem.nativeId),
    });
    await matters.upsertMatterMemory(memBoot.matter.id, {
      key: 'k1',
      title: 'Note',
      content: 'Must survive undo',
    });
    await expectUndoConflict(
      memBoot.matter.id,
      sid(sMem.nativeId),
      memBoot.matter.updatedAt,
      'matter with memory',
    );
    assert.equal((await matters.getMatter(memBoot.matter.id)).memory.own.length, 1);

    // 6. Additional member joined -> 409 and both members preserved.
    const memberBoot = await matters.bootstrapMatter({
      title: 'Member Guard',
      coordinatorSessionId: sid(sMemberLead.nativeId),
    });
    await matters.assignSessionMatter(memberBoot.matter.id, {
      sessionId: sid(sMemberExtra.nativeId),
      role: 'member',
      contextMode: 'organize',
    });
    await expectUndoConflict(
      memberBoot.matter.id,
      sid(sMemberLead.nativeId),
      memberBoot.matter.updatedAt,
      'matter with extra member',
    );
    assert.equal((await matters.getMatter(memberBoot.matter.id)).members.length, 2);

    // 7. Coordinator session binding metadata updated (summary/tags/workState) -> 409 and preserved.
    const idxBoot = await matters.bootstrapMatter({
      title: 'Index Guard',
      coordinatorSessionId: sid(sIndex.nativeId),
    });
    await matters.updateMatterSessionIndex(sid(sIndex.nativeId), {
      summary: 'Important session note',
      tags: ['p1'],
    });
    await expectUndoConflict(
      idxBoot.matter.id,
      sid(sIndex.nativeId),
      idxBoot.matter.updatedAt,
      'matter with updated session binding',
    );
    assert.equal((await matters.getMatter(idxBoot.matter.id)).matter.title, 'Index Guard');

    // 8. Structural parity: Postgres store exposes symmetric transactional deleteMatterIfUnused.
    assert.equal(typeof PostgresMattersStore.prototype.deleteMatterIfUnused, 'function');
    assert.equal(typeof deleteMatterIfUnusedPostgres, 'function');
  },
);
