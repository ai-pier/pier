import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { openMobileSessionList } from './helpers/mobile-nav.ts';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

async function waitFor(fn: () => Promise<boolean>, timeoutMs = 8000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`);
}

function createMockAdapter(cwd: string) {
  const sessions = new Map<
    string,
    {
      session: NativeSession;
      messages: Array<{
        id: string;
        turnId: string;
        role: 'user' | 'assistant';
        text: string;
        at: string;
      }>;
    }
  >();
  let seq = 0;

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()].map((item) => item.session);
    },
    async lookup(nativeId) {
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在。', 404);
      return rec.session;
    },
    async read(nativeId) {
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在。', 404);
      return {
        session: rec.session,
        messages: rec.messages,
        turns: [{ id: 't-1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: `turn-${randomUUID().slice(0, 6)}` };
    },
  };

  return {
    adapter,
    addSession(nativeId: string, title: string, updatedAt: string) {
      sessions.set(nativeId, {
        session: {
          nativeId,
          title,
          cwd,
          updatedAt,
          activity: { state: 'idle' },
        },
        messages: [{ id: `u-${++seq}`, turnId: 't-1', role: 'user', text: title, at: updatedAt }],
      });
    },
    setActivity(
      nativeId: string,
      state: NonNullable<NativeSession['activity']>['state'],
      opts?: { assistantReply?: string },
    ) {
      const rec = sessions.get(nativeId);
      assert.ok(rec, `missing mock session ${nativeId}`);
      const now = new Date().toISOString();
      rec.session = {
        ...rec.session,
        updatedAt: now,
        activity: { state },
      };
      if (opts?.assistantReply) {
        rec.messages = [
          ...rec.messages,
          {
            id: `a-${++seq}`,
            turnId: `t-${seq}`,
            role: 'assistant',
            text: opts.assistantReply,
            at: now,
          },
        ];
      }
    },
  };
}

async function getGroupMatterIds(page: Page): Promise<string[]> {
  return page
    .getByTestId('matter-coordinators-list')
    .getByTestId('matter-coord-group')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-matter-id') ?? ''));
}

async function dragGroupHandle(page: Page, fromMatterId: string, toMatterId: string) {
  const fromHandle = page
    .locator(`[data-testid="matter-coord-group"][data-matter-id="${fromMatterId}"]`)
    .getByTestId('matter-coord-drag-handle');
  const toGroup = page.locator(
    `[data-testid="matter-coord-group"][data-matter-id="${toMatterId}"]`,
  );
  const fromBox = await fromHandle.boundingBox();
  const toBox = await toGroup.boundingBox();
  assert.ok(fromBox && toBox, 'drag handle or target group bounding box missing');
  const startX = fromBox.x + fromBox.width / 2;
  const startY = fromBox.y + fromBox.height / 2;
  const targetX = toBox.x + toBox.width / 2;
  const targetY =
    fromBox.y > toBox.y ? toBox.y + Math.min(12, toBox.height / 3) : toBox.y + toBox.height - 6;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX, startY + (targetY < startY ? -10 : 10), { steps: 3 });
  await page.mouse.move(targetX, targetY, { steps: 14 });
  await page.mouse.up();
}

test(
  'Matter group order, persistent collapse, coordinator-never-auto-history, drag-and-drop & mobile 390px light/dark UX',
  { timeout: 90_000 },
  async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-matter-order-web-'));
    const mock = createMockAdapter(stateDir);
    const nowMs = Date.now();
    const tenDaysAgo = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
    const fiveDaysAgo = new Date(nowMs - 5 * 24 * 60 * 60 * 1000).toISOString();
    const relIso = (minutesAgo: number) => new Date(nowMs - minutesAgo * 60_000).toISOString();
    mock.addSession('lead-alpha', 'Alpha Main Lead', relIso(120));
    mock.addSession('lead-alpha-legacy-done', 'Alpha Legacy Done Lead', fiveDaysAgo);
    mock.addSession('member-alpha-done', 'Alpha Done Member', relIso(180));
    mock.addSession('lead-beta', 'Beta Release Lead', relIso(110));
    mock.addSession('lead-beta-archived', 'Beta Archived Lead', tenDaysAgo);
    mock.addSession('lead-gamma', 'Gamma Ops Lead', relIso(100));
    mock.addSession('lead-promoted-sub', 'Promoted Sub Lead', relIso(95));
    mock.addSession('member-quiet-cold', 'Cold Member Only', fiveDaysAgo);
    mock.addSession('solo-1', 'Standalone Chat', relIso(90));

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
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });

    t.after(async () => {
      await browser.close();
      await app.close();
      journal.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    const listed = (await service.list()).sessions;
    const byNative = new Map(listed.map((s) => [s.nativeId, s.id]));
    const leadAlphaId = byNative.get('lead-alpha')!;
    const leadAlphaLegacyDoneId = byNative.get('lead-alpha-legacy-done')!;
    const memberAlphaDoneId = byNative.get('member-alpha-done')!;
    const leadBetaId = byNative.get('lead-beta')!;
    const leadBetaArchivedId = byNative.get('lead-beta-archived')!;
    const leadGammaId = byNative.get('lead-gamma')!;
    const leadPromotedSubId = byNative.get('lead-promoted-sub')!;
    const memberQuietColdId = byNative.get('member-quiet-cold')!;

    // Create root matters in strict creation order (including 1 cold member-only root between Beta & Gamma).
    const matterAlpha = await matters.createMatter({ title: 'Alpha Core' });
    await new Promise((r) => setTimeout(r, 15));
    const matterBeta = await matters.createMatter({ title: 'Beta Cockpit' });
    await new Promise((r) => setTimeout(r, 15));
    const matterQuietCold = await matters.createMatter({ title: 'Quiet Member Matter' });
    await new Promise((r) => setTimeout(r, 15));
    const matterGamma = await matters.createMatter({ title: 'Gamma Infra' });
    const archivedParent = await matters.createMatter({ title: 'Archived Parent' });
    await new Promise((r) => setTimeout(r, 15));
    const promotedChildMatter = await matters.createMatter({
      title: 'Promoted Orphan Child',
      parentId: archivedParent.id,
    });
    await matters.updateMatter(archivedParent.id, { status: 'archived' });

    await matters.assignSessionMatter(matterAlpha.id, {
      sessionId: leadAlphaId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matterAlpha.id, {
      sessionId: leadAlphaLegacyDoneId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matterAlpha.id, {
      sessionId: memberAlphaDoneId,
      role: 'member',
      contextMode: 'collaborate',
    });
    await matters.updateMatterSessionIndex(memberAlphaDoneId, { workState: 'done' });

    // Backend single-source guard: marking a coordinator as done via API is rejected with 409.
    await assert.rejects(
      () => matters.updateMatterSessionIndex(leadAlphaLegacyDoneId, { workState: 'done' }),
      { code: 'coordinator_cannot_mark_done', status: 409 },
    );

    // Simulate a legacy pre-existing DB row where a coordinator already had work_state='done'.
    const rawDb = new DatabaseSync(join(stateDir, 'matters.sqlite'));
    rawDb
      .prepare("UPDATE matter_sessions SET work_state = 'done' WHERE session_id = ?")
      .run(leadAlphaLegacyDoneId);
    // Also backdate Alpha's updated_at to 5 days ago to verify >24h matter with unarchived coordinator stays hot in ParallelTree.
    rawDb
      .prepare('UPDATE matters SET updated_at = ? WHERE id = ?')
      .run(fiveDaysAgo, matterAlpha.id);
    rawDb
      .prepare('UPDATE matters SET updated_at = ? WHERE id = ?')
      .run(fiveDaysAgo, matterQuietCold.id);
    rawDb.close();

    await matters.assignSessionMatter(matterBeta.id, {
      sessionId: leadBetaId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matterBeta.id, {
      sessionId: leadBetaArchivedId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.updateMatterSessionIndex(leadBetaArchivedId, { workState: 'archived' });

    await matters.assignSessionMatter(matterQuietCold.id, {
      sessionId: memberQuietColdId,
      role: 'member',
      contextMode: 'organize',
    });

    await matters.assignSessionMatter(matterGamma.id, {
      sessionId: leadGammaId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    // Give Gamma coordinator a historical completed delegation as child to verify it is NEVER kicked to history!
    const histDel = await matters.createDelegation({
      matterId: matterGamma.id,
      supervisorSessionId: leadAlphaId,
      childSessionId: leadGammaId,
      goal: 'Historical completed coordination',
    });
    await matters.updateDelegation(histDel.id, { status: 'completed', lastSummary: 'Finished' });

    await matters.assignSessionMatter(promotedChildMatter.id, {
      sessionId: leadPromotedSubId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.route('**/api/devices', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
      }),
    );
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await page.getByTestId('matter-scope-coordinators').click();
    const coordList = page.getByTestId('matter-coordinators-list');
    await coordList.waitFor();

    // 1. Fixed default order [Alpha, Beta, Gamma, PromotedChild].
    //    Coordinator-never-auto-history: legacy done coordinator & completed-delegation coordinator
    //    STAY unconditionally visible in active Leads; only archived coordinators & members are excluded.
    assert.deepEqual(await getGroupMatterIds(page), [
      matterAlpha.id,
      matterBeta.id,
      matterGamma.id,
      promotedChildMatter.id,
    ]);
    assert.equal(
      await coordList.locator(`[data-session-id="${leadAlphaLegacyDoneId}"]`).count(),
      1,
    );
    assert.equal(await coordList.locator(`[data-session-id="${leadGammaId}"]`).count(), 1);
    assert.equal(await coordList.locator(`[data-session-id="${leadBetaArchivedId}"]`).count(), 0);
    assert.equal(await coordList.locator(`[data-session-id="${memberAlphaDoneId}"]`).count(), 0);
    assert.equal(await page.getByTestId('matter-coord-done-toggle').count(), 0);

    // Promoted sub-matter (archived parent, parentId !== null) must NOT expose a drag handle (prevents 400 on root reorder).
    assert.equal(
      await page
        .locator(`[data-testid="matter-coord-group"][data-matter-id="${promotedChildMatter.id}"]`)
        .getByTestId('matter-coord-drag-handle')
        .count(),
      0,
    );

    // 1b. Focused Matter view: Alpha's legacy-done coordinator stays in active list (NOT under Completed & History),
    //     while Alpha's done member folds into Completed & History.
    await page
      .locator(`[data-testid="matter-coord-group"][data-matter-id="${matterAlpha.id}"]`)
      .getByTestId('matter-coord-group-jump')
      .click();
    await page.locator(`[data-testid="matter-node"][data-matter-id="${matterAlpha.id}"]`).waitFor();
    const alphaNode = page.locator(
      `[data-testid="matter-node"][data-matter-id="${matterAlpha.id}"]`,
    );
    assert.equal(await alphaNode.locator(`[data-session-id="${leadAlphaId}"]`).count(), 1);
    assert.equal(
      await alphaNode.locator(`[data-session-id="${leadAlphaLegacyDoneId}"]`).count(),
      1,
    );
    assert.equal(await alphaNode.locator(`[data-session-id="${memberAlphaDoneId}"]`).count(), 0);
    await alphaNode.getByTestId('matter-history-toggle').waitFor();

    // 1c. ParallelMatterTree: >24h matter WITH an unarchived coordinator stays hot & visible
    //     (never folded into quiet roots), while >24h member-only matter folds into quiet roots!
    await page.evaluate(() => {
      window.localStorage.setItem('pier.matters.sidebar.parallelTree.v1', '1');
    });
    await page.reload();
    await page.getByTestId('matter-parallel-tree').waitFor();
    await page.locator(`[data-parallel-matter-id="${matterAlpha.id}"]`).waitFor();
    assert.equal(
      await page.locator(`[data-parallel-matter-id="${matterQuietCold.id}"]`).count(),
      0,
    );
    await page.getByTestId('matter-pt-cold-roots-toggle').waitFor();
    await page.evaluate(() => {
      window.localStorage.removeItem('pier.matters.sidebar.parallelTree.v1');
    });
    await page.reload();
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await page.getByTestId('matter-scope-coordinators').click();
    await coordList.waitFor();

    // 2. Anti-jump check: new unread reply in Gamma & waiting-approval in Beta must NOT jump group positions!
    mock.setActivity('lead-gamma', 'running');
    await new Promise((r) => setTimeout(r, 25));
    mock.setActivity('lead-gamma', 'idle', {
      assistantReply: 'Gamma release checks passed.',
    });
    mock.setActivity('lead-beta', 'waiting-approval');
    await waitFor(
      async () =>
        (await page.getByTestId('matter-coordinators-dot').getAttribute('data-tone')) === 'alert',
    );
    assert.deepEqual(
      await getGroupMatterIds(page),
      [matterAlpha.id, matterBeta.id, matterGamma.id, promotedChildMatter.id],
      'New messages & alerts must NOT cause matter groups to jump in fixed mode',
    );

    // 3. Persistent collapse across tab switches & full page reload + Collapse All / Expand All.
    const alphaHeader = page
      .locator(`[data-testid="matter-coord-group"][data-matter-id="${matterAlpha.id}"]`)
      .getByTestId('matter-coord-group-header');
    await alphaHeader.click();
    assert.equal(await alphaHeader.getAttribute('aria-expanded'), 'false');

    await page.getByTestId('matter-scope-standalone').click();
    await page.getByTestId('matter-scope-coordinators').click();
    await coordList.waitFor();
    assert.equal(await alphaHeader.getAttribute('aria-expanded'), 'false');

    await page.reload();
    await page.waitForSelector('[data-testid="matter-coordinators-list"]');
    assert.equal(await alphaHeader.getAttribute('aria-expanded'), 'false');

    // One-click Collapse All -> collapses all 4 groups & persists across reload.
    const collapseAllBtn = page.getByTestId('matter-coord-collapse-all');
    await collapseAllBtn.click();
    assert.equal(await collapseAllBtn.getAttribute('data-state'), 'collapsed');
    assert.equal(await coordList.locator('[data-testid="session-row"]').count(), 0);

    await page.reload();
    await page.waitForSelector('[data-testid="matter-coordinators-list"]');
    assert.equal(await collapseAllBtn.getAttribute('data-state'), 'collapsed');
    assert.equal(await coordList.locator('[data-testid="session-row"]').count(), 0);

    // One-click Expand All -> restores all 5 active coordinator rows & clears falsy keys from localStorage cleanly.
    await collapseAllBtn.click();
    assert.equal(await collapseAllBtn.getAttribute('data-state'), 'expanded');
    assert.equal(await coordList.locator('[data-testid="session-row"]').count(), 5);
    const collapsedStorageAfterExpand = await page.evaluate(() =>
      window.localStorage.getItem('pier.matters.sidebar.coordGroupsCollapsed.v1'),
    );
    assert.equal(
      collapsedStorageAfterExpand,
      null,
      'Expanding all groups must remove empty collapsed map from localStorage',
    );

    // 4. Restrained view options menu: Flat list toggle & Recent Activity sort toggle.
    await page.getByTestId('matter-coord-view-menu-btn').click();
    await page.getByTestId('matter-coord-opt-flat').click();
    await page.getByTestId('matter-coord-flat-list').waitFor();
    assert.equal(await coordList.getByTestId('matter-coord-group').count(), 0);

    await page.reload();
    await page.getByTestId('matter-coord-flat-list').waitFor();

    // Switch back to grouped + recent activity -> Beta (alert) jumps first, Gamma (unread) second.
    await page.getByTestId('matter-coord-view-menu-btn').click();
    await page.getByTestId('matter-coord-opt-grouped').click();
    await page.getByTestId('matter-coord-view-menu-btn').click();
    await page.getByTestId('matter-coord-opt-recent').click();
    await waitFor(async () => {
      const ids = await getGroupMatterIds(page);
      return (
        ids[0] === matterBeta.id &&
        ids[1] === matterGamma.id &&
        ids[2] === promotedChildMatter.id &&
        ids[3] === matterAlpha.id
      );
    });
    // Drag handles are hidden in recent-activity mode.
    assert.equal(await page.getByTestId('matter-coord-drag-handle').count(), 0);

    // Switch back to fixed order -> returns to [Alpha, Beta, Gamma, PromotedChild] with 3 true-root drag handles enabled.
    await page.getByTestId('matter-coord-view-menu-btn').click();
    await page.getByTestId('matter-coord-opt-fixed').click();
    assert.deepEqual(await getGroupMatterIds(page), [
      matterAlpha.id,
      matterBeta.id,
      matterGamma.id,
      promotedChildMatter.id,
    ]);
    assert.equal(await page.getByTestId('matter-coord-drag-handle').count(), 3);

    // 5. Desktop drag-and-drop reorder: drag Gamma above Alpha -> persists on server & across devices!
    const reorderSynced = page.waitForResponse(
      (res) =>
        res.url().includes('/api/matters/order') &&
        res.request().method() === 'PUT' &&
        res.status() === 200,
    );
    await dragGroupHandle(page, matterGamma.id, matterAlpha.id);
    await reorderSynced;
    await waitFor(async () => {
      const ids = await getGroupMatterIds(page);
      return ids[0] === matterGamma.id && ids[1] === matterAlpha.id && ids[2] === matterBeta.id;
    });

    // Reload desktop -> persisted [Gamma, Alpha, Beta, PromotedChild].
    await page.reload();
    await page.waitForSelector('[data-testid="matter-coordinators-list"]');
    assert.deepEqual(await getGroupMatterIds(page), [
      matterGamma.id,
      matterAlpha.id,
      matterBeta.id,
      promotedChildMatter.id,
    ]);

    // Verify hidden root matter (matterQuietCold) was preserved without sortOrder collision in DB.
    const serverRoots = await matters.listMatters({ parentId: null });
    assert.deepEqual(
      serverRoots.map((m) => m.id),
      [matterGamma.id, matterAlpha.id, matterBeta.id, matterQuietCold.id],
    );

    // Keyboard reorder accessibility: focus Gamma's drag handle -> Space -> ArrowDown -> Space -> [Alpha, Gamma, Beta].
    const gammaHandle = page
      .locator(`[data-testid="matter-coord-group"][data-matter-id="${matterGamma.id}"]`)
      .getByTestId('matter-coord-drag-handle');
    const kbReorderSynced = page.waitForResponse(
      (res) =>
        res.url().includes('/api/matters/order') &&
        res.request().method() === 'PUT' &&
        res.status() === 200,
    );
    await gammaHandle.focus();
    await page.keyboard.press('Space');
    const draggingGamma = page.locator(
      `[data-testid="matter-coord-group"][data-matter-id="${matterGamma.id}"][data-dragging="true"]`,
    );
    await draggingGamma.waitFor();
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
    const alphaGroup = page.locator(
      `[data-testid="matter-coord-group"][data-matter-id="${matterAlpha.id}"]`,
    );
    await page.keyboard.press('ArrowDown');
    await waitFor(async () => {
      const transform = await alphaGroup.evaluate((el) => (el as HTMLElement).style.transform);
      return Boolean(transform && !/^translate3d\(0px,\s*0px,\s*0(?:px)?\)$/.test(transform));
    });
    await page.keyboard.press('Space');
    await kbReorderSynced;
    await waitFor(async () => {
      const ids = await getGroupMatterIds(page);
      return ids[0] === matterAlpha.id && ids[1] === matterGamma.id && ids[2] === matterBeta.id;
    });

    // 6. Cross-device Mobile 390x844 (Light & Dark themes): inherits server order, >= 40px touch targets, zero overflow, mobile drag works!
    for (const theme of ['light', 'dark'] as const) {
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        colorScheme: theme,
      });
      const mobilePage = await mobileCtx.newPage();
      await mobilePage.route('**/api/devices', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
        }),
      );
      mobilePage.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(`[mobile-${theme}] ${msg.text()}`);
      });
      mobilePage.on('pageerror', (err) => pageErrors.push(`[mobile-${theme}] ${err.message}`));
      await mobilePage.addInitScript((mode) => {
        window.localStorage.setItem('pier.theme', mode);
      }, theme);
      await mobilePage.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
      await openMobileSessionList(mobilePage);
      await mobilePage.waitForSelector('[data-testid="matter-scope-bar"]');
      await mobilePage.getByTestId('matter-scope-coordinators').click();
      await mobilePage.getByTestId('matter-coordinators-list').waitFor();

      if (theme === 'light') {
        assert.deepEqual(await getGroupMatterIds(mobilePage), [
          matterAlpha.id,
          matterGamma.id,
          matterBeta.id,
          promotedChildMatter.id,
        ]);
      }

      const mobileGeom = await mobilePage.evaluate(() => {
        const list = document.querySelector<HTMLElement>(
          '[data-testid="matter-coordinators-list"]',
        );
        const collapseBtn = document.querySelector<HTMLElement>(
          '[data-testid="matter-coord-collapse-all"]',
        );
        const menuBtn = document.querySelector<HTMLElement>(
          '[data-testid="matter-coord-view-menu-btn"]',
        );
        const handle = document.querySelector<HTMLElement>(
          '[data-testid="matter-coord-drag-handle"]',
        );
        const head = document.querySelector<HTMLElement>(
          '[data-testid="matter-coord-group-header"]',
        );
        const jump = document.querySelector<HTMLElement>('[data-testid="matter-coord-group-jump"]');
        return {
          docOverflow: document.documentElement.scrollWidth > window.innerWidth,
          listOverflow: !!list && list.scrollWidth > list.clientWidth + 1,
          collapseH: collapseBtn?.getBoundingClientRect().height ?? 0,
          menuH: menuBtn?.getBoundingClientRect().height ?? 0,
          handleH: handle?.getBoundingClientRect().height ?? 0,
          handleTouchAction: handle ? getComputedStyle(handle).touchAction : '',
          headH: head?.getBoundingClientRect().height ?? 0,
          jumpH: jump?.getBoundingClientRect().height ?? 0,
        };
      });
      assert.equal(mobileGeom.docOverflow, false, `mobile-${theme} document horizontal overflow`);
      assert.equal(mobileGeom.listOverflow, false, `mobile-${theme} list horizontal overflow`);
      assert.ok(
        mobileGeom.collapseH >= 40,
        `mobile-${theme} collapse-all height ${mobileGeom.collapseH} < 40`,
      );
      assert.ok(
        mobileGeom.menuH >= 40,
        `mobile-${theme} menu button height ${mobileGeom.menuH} < 40`,
      );
      assert.ok(
        mobileGeom.handleH >= 40,
        `mobile-${theme} drag handle height ${mobileGeom.handleH} < 40`,
      );
      assert.equal(mobileGeom.handleTouchAction, 'none');
      assert.ok(
        mobileGeom.headH >= 40,
        `mobile-${theme} group header height ${mobileGeom.headH} < 40`,
      );
      assert.ok(
        mobileGeom.jumpH >= 40,
        `mobile-${theme} jump button height ${mobileGeom.jumpH} < 40`,
      );

      await mobilePage.getByTestId('matter-coord-view-menu-btn').click();
      const menuRect = await mobilePage.getByTestId('matter-coord-view-menu').boundingBox();
      assert.ok(menuRect && menuRect.x >= 0 && menuRect.x + menuRect.width <= 390);
      await mobilePage.keyboard.press('Escape');

      if (theme === 'dark') {
        const mobileReorderSynced = mobilePage.waitForResponse(
          (res) =>
            res.url().includes('/api/matters/order') &&
            res.request().method() === 'PUT' &&
            res.status() === 200,
        );
        await dragGroupHandle(mobilePage, matterBeta.id, matterAlpha.id);
        await mobileReorderSynced;
        await waitFor(async () => {
          const ids = await getGroupMatterIds(mobilePage);
          return ids[0] === matterBeta.id;
        });
        await mobilePage.reload();
        await openMobileSessionList(mobilePage);
        await mobilePage.getByTestId('matter-coordinators-list').waitFor();
        assert.deepEqual(await getGroupMatterIds(mobilePage), [
          matterBeta.id,
          matterAlpha.id,
          matterGamma.id,
          promotedChildMatter.id,
        ]);
      }

      await mobileCtx.close();
    }

    await context.close();
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);
