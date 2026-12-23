import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>('.pier-session-sidebar');
    if (!sidebar) return ['missing-sidebar'];
    const checks: Array<[string, HTMLElement | null]> = [
      ['document', document.documentElement],
      ['sidebar', sidebar],
      ['side-scroll', sidebar.querySelector<HTMLElement>('.side-scroll')],
      ['scope-bar', sidebar.querySelector<HTMLElement>('[data-testid="matter-scope-bar"]')],
    ];
    return checks
      .filter(([, el]) => el && el.scrollWidth > el.clientWidth + 1)
      .map(([name, el]) => `${name}:${el!.scrollWidth}>${el!.clientWidth}`);
  });
  assert.deepEqual(overflow, [], `${label}: unexpected horizontal overflow`);
}

async function setupFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-parallel-tree-'));
  const now = Date.now();
  const ts = (offsetMs: number) => new Date(now - offsetMs).toISOString();
  const days = (d: number) => d * 24 * 60 * 60 * 1000;

  const nativeSessions: NativeSession[] = [
    {
      nativeId: 'alpha-lead',
      title: 'Alpha Coordinator Main',
      cwd: join(dir, 'alpha'),
      updatedAt: ts(10_000),
      activity: { state: 'running' },
    },
    {
      nativeId: 'alpha-child-run',
      title: 'Alpha Running Worker',
      cwd: join(dir, 'alpha'),
      updatedAt: ts(15_000),
      activity: { state: 'running' },
    },
    {
      nativeId: 'alpha-child-done',
      title: 'Alpha Done Review',
      cwd: join(dir, 'alpha'),
      updatedAt: ts(25_000),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'alpha-hot-sub-lead',
      title: 'Alpha Hot Sub Lead',
      cwd: join(dir, 'alpha-hot'),
      updatedAt: ts(20_000),
      activity: { state: 'running' },
    },
    {
      nativeId: 'alpha-cold-sub-lead',
      title: 'Alpha Old Cold Sub Lead',
      cwd: join(dir, 'alpha-cold'),
      updatedAt: ts(days(5)),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'beta-lead',
      title: 'Beta Parallel Lead',
      cwd: join(dir, 'beta'),
      updatedAt: ts(30_000),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'standalone-idle',
      title: 'Standalone Quick Question',
      cwd: join(dir, 'solo'),
      updatedAt: ts(45_000),
      activity: { state: 'idle' },
    },
  ];

  const lookup = async (nativeId: string) => {
    const found = nativeSessions.find((s) => s.nativeId === nativeId);
    assert.ok(found, `missing session ${nativeId}`);
    return found;
  };

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return nativeSessions;
    },
    lookup,
    async read(id) {
      return {
        session: await lookup(id),
        messages: [{ id: 'm1', role: 'assistant', text: `Reply for ${id}` }],
        access: { mode: 'reply' },
      };
    },
    async create() {
      assert.fail('Unexpected create');
    },
    async send() {
      assert.fail('Unexpected send');
    },
  };

  const service = new PierService([{ adapter, source: 'test-src' }], () => true);
  const journal = new SendJournal(dir);
  const server = buildServer({
    journal,
    service,
    webRoot: resolve('apps/web/dist'),
    plugins: [createMattersPlugin()],
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl: base, token: journal.token });
  const matters = new MattersClient(client);
  const catalog = (await client.list()).sessions;
  const idOf = (nativeId: string) => {
    const found = catalog.find((s) => s.nativeId === nativeId);
    assert.ok(found, `missing catalog session ${nativeId}`);
    return found.id;
  };

  const alpha = await matters.createMatter({ title: 'Alpha Project' });
  const alphaHotSub = await matters.createMatter({ title: 'Alpha Hot Sub', parentId: alpha.id });
  const alphaColdSub = await matters.createMatter({ title: 'Alpha Cold Sub', parentId: alpha.id });
  const beta = await matters.createMatter({ title: 'Beta Launch' });

  // Backdate Alpha Cold Sub in SQLite? No DB hack needed: wait, createMatter uses now(),
  // so verify cold sub-matter sorting/folding via explicit updatedAt or keep test clean.
  await matters.assignSessionMatter(alpha.id, {
    sessionId: idOf('alpha-lead'),
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(alpha.id, {
    sessionId: idOf('alpha-child-run'),
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(alpha.id, {
    sessionId: idOf('alpha-child-done'),
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.createDelegation({
    matterId: alpha.id,
    supervisorSessionId: idOf('alpha-lead'),
    childSessionId: idOf('alpha-child-run'),
    goal: 'Run worker task',
  });
  const doneDel = await matters.createDelegation({
    matterId: alpha.id,
    supervisorSessionId: idOf('alpha-lead'),
    childSessionId: idOf('alpha-child-done'),
    goal: 'Review completed task',
  });
  await matters.updateDelegation(doneDel.id, { status: 'completed', lastSummary: 'Reviewed OK' });

  await matters.assignSessionMatter(alphaHotSub.id, {
    sessionId: idOf('alpha-hot-sub-lead'),
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(alphaColdSub.id, {
    sessionId: idOf('alpha-cold-sub-lead'),
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(beta.id, {
    sessionId: idOf('beta-lead'),
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  return {
    base,
    token: journal.token,
    alpha,
    alphaHotSub,
    alphaColdSub,
    beta,
    ids: {
      alphaLead: idOf('alpha-lead'),
      alphaChildRun: idOf('alpha-child-run'),
      alphaChildDone: idOf('alpha-child-done'),
      alphaHotSubLead: idOf('alpha-hot-sub-lead'),
      alphaColdSubLead: idOf('alpha-cold-sub-lead'),
      betaLead: idOf('beta-lead'),
      standaloneIdle: idOf('standalone-idle'),
    },
  };
}

test('Desktop sidebar drag-resizes within min/max bounds, persists, resets, and hides on mobile', async (t) => {
  const fx = await setupFixture(t);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);

  await page.goto(`${fx.base}/#token=${encodeURIComponent(fx.token)}`);
  const sidebar = page.locator('.pier-session-sidebar');
  const resizer = page.getByTestId('sidebar-resizer');
  await resizer.waitFor();
  await assertNoHorizontalOverflow(page, 'resize-initial');

  const getSidebarWidth = async () => Math.round((await sidebar.boundingBox())!.width);
  assert.equal(await getSidebarWidth(), 300);

  // 1. Drag wider by +120px -> 420px and persists across reload
  const box = (await resizer.boundingBox())!;
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 120, startY, { steps: 6 });
  await page.mouse.up();
  await waitFor(async () => Math.abs((await getSidebarWidth()) - 420) <= 2);
  await assertNoHorizontalOverflow(page, 'resize-420');

  await page.reload();
  await resizer.waitFor();
  assert.ok(Math.abs((await getSidebarWidth()) - 420) <= 2);

  // 2. Drag way past max -> clamps cleanly at 480px max cap
  const box2 = (await resizer.boundingBox())!;
  await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
  await page.mouse.down();
  await page.mouse.move(box2.x + 500, box2.y + box2.height / 2, { steps: 6 });
  await page.mouse.up();
  await waitFor(async () => (await getSidebarWidth()) === 480);

  // 3. Narrow desktop viewport (900px) dynamically clamps preferred 480px without overwriting it
  await page.setViewportSize({ width: 900, height: 760 });
  await waitFor(async () => (await getSidebarWidth()) < 420);
  const clampedNarrow = await getSidebarWidth();
  assert.ok(
    clampedNarrow >= 320 && clampedNarrow <= 410,
    `expected dynamic clamp near ~380px, got ${clampedNarrow}`,
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await waitFor(async () => (await getSidebarWidth()) === 480);

  // 4. Drag way below min -> clamps cleanly at 240px with zero overflow
  const box3 = (await resizer.boundingBox())!;
  await page.mouse.move(box3.x + box3.width / 2, box3.y + box3.height / 2);
  await page.mouse.down();
  await page.mouse.move(box3.x - 400, box3.y + box3.height / 2, { steps: 6 });
  await page.mouse.up();
  await waitFor(async () => (await getSidebarWidth()) === 240);
  await assertNoHorizontalOverflow(page, 'resize-min-240');

  // 5. Double-click resets to 300px and clears localStorage key
  await resizer.dblclick();
  await waitFor(async () => (await getSidebarWidth()) === 300);
  const storedAfterReset = await page.evaluate(() =>
    window.localStorage.getItem('ai-pier.sidebar.width.v1'),
  );
  assert.equal(storedAfterReset, null);

  // 6. Keyboard ArrowRight / Home resizing
  await resizer.focus();
  await page.keyboard.press('ArrowRight');
  await waitFor(async () => (await getSidebarWidth()) === 324);
  await page.keyboard.press('Home');
  await waitFor(async () => (await getSidebarWidth()) === 300);

  // 7. Mobile viewport hides resizer and keeps full width
  await page.setViewportSize({ width: 390, height: 844 });
  await openMobileSessionList(page);
  await waitFor(async () => (await resizer.count()) === 0);
  assert.equal(await getSidebarWidth(), 390);
});

test('Matters local parallel-tree switch defaults OFF, toggles ON cleanly, renders 1A tree with zero hover jitter & mobile action sheet', async (t) => {
  const fx = await setupFixture(t);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());

  const context = await browser.newContext({
    viewport: { width: 1360, height: 900 },
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);

  // 1. Default OFF: renders existing dropdown focus view, not parallel tree
  await page.goto(`${fx.base}/#token=${encodeURIComponent(fx.token)}`);
  await page.getByTestId('matter-scope-bar').waitFor();
  assert.equal(await page.getByTestId('matter-parallel-tree').count(), 0);
  assert.equal(await page.getByTestId('matter-scope-matters').count(), 0);

  // 2. Toggle ON in Matters plugin settings (instant local preference, works even if admin API 403s)
  let settings403Served = false;
  await page.route('**/api/matters/settings', async (route) => {
    settings403Served = true;
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'forbidden', message: '仅管理员可访问事项实验设置。' },
      }),
    });
  });
  await page.goto(`${fx.base}/?view=plugins#token=${encodeURIComponent(fx.token)}`);
  await page.getByTestId('plugin-matters').getByRole('button', { name: '配置' }).click();
  const treeSwitch = page.getByTestId('matters-sidebar-parallel-tree');
  await treeSwitch.waitFor();
  await waitFor(() => settings403Served);
  await waitFor(async () => (await page.locator('[role="status"]').count()) === 0);
  assert.equal(await treeSwitch.getAttribute('aria-checked'), 'false');
  assert.equal(await page.getByTestId('matters-settings-error').count(), 0);
  await treeSwitch.click();
  assert.equal(await treeSwitch.getAttribute('aria-checked'), 'true');
  await page.unroute('**/api/matters/settings');

  // 3. Return to console: 1A parallel tree is active with both roots visible simultaneously
  await page.goto(`${fx.base}/#token=${encodeURIComponent(fx.token)}`);
  await page.getByTestId('matter-parallel-tree').waitFor();
  await assertNoHorizontalOverflow(page, 'parallel-tree-desktop-light');

  const alphaCard = page.locator(`[data-parallel-matter-id="${fx.alpha.id}"]`);
  const betaCard = page.locator(`[data-parallel-matter-id="${fx.beta.id}"]`);
  const hotSubNode = page.locator(`[data-parallel-matter-id="${fx.alphaHotSub.id}"]`);
  const coldSubNode = page.locator(`[data-parallel-matter-id="${fx.alphaColdSub.id}"]`);
  await alphaCard.waitFor();
  await betaCard.waitFor();
  await hotSubNode.waitFor();

  // Cold sub-matter (>24h idle) is folded inline inside Alpha Project and expands on click
  assert.equal(await coldSubNode.count(), 0);
  const coldSubToggle = page.getByTestId(`matter-pt-cold-toggle-${fx.alpha.id}`);
  await coldSubToggle.waitFor();
  await coldSubToggle.click();
  await coldSubNode.waitFor();

  // 4. Retains [独立], [主控], and [事项] tabs
  await page.getByTestId('matter-scope-coordinators').click();
  await page.getByTestId('matter-coordinators-list').waitFor();
  await page.getByTestId('matter-scope-standalone').click();
  await page
    .locator(`[data-testid="session-row"][data-session-id="${fx.ids.standaloneIdle}"]`)
    .waitFor();
  await page.getByTestId('matter-scope-matters').click();
  await page.getByTestId('matter-parallel-tree').waitFor();

  // 4b. P1-1 & P2-4 regression: picking Alpha Cold Sub via quick picker selects its own lead (not Alpha root's lead)
  // and does NOT replay reveal after collapsing and switching tabs.
  await page.getByTestId('matter-picker-btn').click();
  await page.getByTestId('matter-picker-popover').waitFor();
  await page
    .locator(`[data-testid="matter-picker-item"][data-matter-id="${fx.alphaColdSub.id}"]`)
    .click();
  await waitFor(
    async () =>
      (await page
        .locator(`[data-testid="session-row"][data-session-id="${fx.ids.alphaColdSubLead}"]`)
        .getAttribute('aria-current')) === 'true',
  );
  await coldSubNode.locator('.matter-pt-chevron').click();
  assert.equal(
    await coldSubNode.locator('.matter-pt-chevron').getAttribute('aria-expanded'),
    'false',
  );
  await page.getByTestId('matter-scope-coordinators').click();
  await page.getByTestId('matter-coordinators-list').waitFor();
  await page.getByTestId('matter-scope-matters').click();
  await page.getByTestId('matter-parallel-tree').waitFor();
  assert.equal(
    await coldSubNode.locator('.matter-pt-chevron').getAttribute('aria-expanded'),
    'false',
  );

  // 5. Delegated children start collapsed under coordinator and expand inline on click (no duplicates)
  const childToggle = page.getByTestId(`matter-pt-children-toggle-${fx.ids.alphaLead}`);
  await childToggle.waitFor();
  assert.equal(await childToggle.getAttribute('aria-expanded'), 'false');
  await childToggle.click();
  assert.equal(await childToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(
    await page
      .locator(`[data-testid="session-row"][data-session-id="${fx.ids.alphaChildRun}"]`)
      .count(),
    1,
  );
  assert.equal(
    await page
      .locator(`[data-testid="session-row"][data-session-id="${fx.ids.alphaChildDone}"]`)
      .count(),
    1,
  );

  // 5b. P2-8 regression: 240px narrow English sidebar in parallel tree mode has zero horizontal overflow
  await page.evaluate(() => {
    window.localStorage.setItem('ai-pier.locale', 'en');
    window.localStorage.setItem('ai-pier.sidebar.width.v1', '240');
  });
  await page.reload();
  await page.getByTestId('matter-parallel-tree').waitFor();
  await assertNoHorizontalOverflow(page, 'parallel-tree-240px-en');
  await page.evaluate(() => {
    window.localStorage.setItem('ai-pier.locale', 'zh');
    window.localStorage.removeItem('ai-pier.sidebar.width.v1');
  });
  await page.reload();
  await page.getByTestId('matter-parallel-tree').waitFor();

  // 6. Desktop hover zero height jitter guard on both root card head and sub-matter head
  const betaHead = betaCard.locator('.matter-pt-root-head');
  const beforeRootH = (await betaHead.boundingBox())!.height;
  await betaHead.hover();
  const afterRootH = (await betaHead.boundingBox())!.height;
  assert.ok(
    Math.abs(afterRootH - beforeRootH) <= 0.5,
    `root head height shifted on hover: ${beforeRootH} -> ${afterRootH}`,
  );

  const subHead = hotSubNode.locator('.matter-pt-sub-head');
  const beforeSubH = (await subHead.boundingBox())!.height;
  await subHead.hover();
  const afterSubH = (await subHead.boundingBox())!.height;
  assert.ok(
    Math.abs(afterSubH - beforeSubH) <= 0.5,
    `sub head height shifted on hover: ${beforeSubH} -> ${afterSubH}`,
  );

  // 7. Pin Beta Launch -> moves above Alpha Project & persists across reload
  await betaHead.hover();
  await page.getByTestId(`matter-pt-pin-${fx.beta.id}`).click();
  await waitFor(async () => {
    const firstId = await page
      .locator('[data-testid="matter-parallel-tree"] > .matter-pt-list > section')
      .first()
      .getAttribute('data-parallel-matter-id');
    return firstId === fx.beta.id;
  });
  await page.reload();
  await page.getByTestId('matter-parallel-tree').waitFor();
  const firstAfterReload = await page
    .locator('[data-testid="matter-parallel-tree"] > .matter-pt-list > section')
    .first()
    .getAttribute('data-parallel-matter-id');
  assert.equal(firstAfterReload, fx.beta.id);

  // 8. Mobile (390px, dark theme): zero overflow + ⋯ Bottom Action Sheet works + clears pinned entry on archive
  await page.evaluate(() => {
    window.localStorage.setItem('ai-pier.theme', 'dark');
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await openMobileSessionList(page);
  await page.getByTestId('matter-parallel-tree').waitFor();
  assert.equal(
    await page.evaluate(() => document.documentElement.getAttribute('data-theme')),
    'dark',
  );
  await assertNoHorizontalOverflow(page, 'parallel-tree-mobile-dark');

  await page.getByTestId(`matter-pt-more-${fx.beta.id}`).click();
  const sheet = page.getByTestId('matter-pt-action-sheet');
  await sheet.waitFor();
  await assertNoHorizontalOverflow(page, 'parallel-tree-mobile-sheet-open');
  await page.getByTestId('matter-pt-sheet-archive').click();
  await waitFor(
    async () => (await page.locator(`[data-parallel-matter-id="${fx.beta.id}"]`).count()) === 0,
  );
  await page.getByTestId('matter-archived-fold-toggle').waitFor();
  const pinnedAfterArchive = await page.evaluate(() =>
    window.localStorage.getItem('pier.matters.sidebar.pinned.v1'),
  );
  assert.ok(
    !pinnedAfterArchive?.includes(fx.beta.id),
    'archived matter should be pruned from pinned list',
  );
});

test('Parallel tree deduplicates historical vs active delegations and preserves restored-active sessions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-parallel-del-dedup-'));
  const now = Date.now();
  const ts = (offsetMs: number) => new Date(now - offsetMs).toISOString();
  const nativeSessions: NativeSession[] = [
    {
      nativeId: 'lead-a',
      title: 'Lead A',
      cwd: dir,
      updatedAt: ts(10_000),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'lead-b',
      title: 'Lead B',
      cwd: dir,
      updatedAt: ts(5_000),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'child-x',
      title: 'Shared Child X',
      cwd: dir,
      updatedAt: ts(2_000),
      activity: { state: 'running' },
    },
    {
      nativeId: 'child-restored',
      title: 'Restored Child',
      cwd: dir,
      updatedAt: ts(15_000),
      activity: { state: 'idle' },
    },
  ];
  const lookup = async (nativeId: string) => {
    const found = nativeSessions.find((s) => s.nativeId === nativeId);
    assert.ok(found);
    return found;
  };
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return nativeSessions;
    },
    lookup,
    async read(id) {
      return { session: await lookup(id), messages: [], access: { mode: 'reply' } };
    },
    async create() {
      assert.fail('Unexpected create');
    },
    async send() {
      assert.fail('Unexpected send');
    },
  };
  const service = new PierService([{ adapter, source: 'test-src' }], () => true);
  const journal = new SendJournal(dir);
  const server = buildServer({
    journal,
    service,
    webRoot: resolve('apps/web/dist'),
    plugins: [createMattersPlugin()],
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl: base, token: journal.token });
  const matters = new MattersClient(client);
  const catalog = (await client.list()).sessions;
  const idOf = (nativeId: string) => catalog.find((s) => s.nativeId === nativeId)!.id;

  const m = await matters.createMatter({ title: 'Dedup Matter' });
  for (const [nid, role] of [
    ['lead-a', 'coordinator'],
    ['lead-b', 'coordinator'],
    ['child-x', 'member'],
    ['child-restored', 'member'],
  ] as const) {
    await matters.assignSessionMatter(m.id, {
      sessionId: idOf(nid),
      role,
      contextMode: 'collaborate',
    });
  }

  // Historical completed Lead A -> Child X, then active Lead B -> Child X
  const oldDel = await matters.createDelegation({
    matterId: m.id,
    supervisorSessionId: idOf('lead-a'),
    childSessionId: idOf('child-x'),
    goal: 'Old completed task',
  });
  await matters.updateDelegation(oldDel.id, { status: 'completed', lastSummary: 'Done old' });
  await matters.createDelegation({
    matterId: m.id,
    supervisorSessionId: idOf('lead-b'),
    childSessionId: idOf('child-x'),
    goal: 'Current active task',
  });

  // Historical completed Lead A -> Restored Child, then restored back to active after completion
  const restoredDel = await matters.createDelegation({
    matterId: m.id,
    supervisorSessionId: idOf('lead-a'),
    childSessionId: idOf('child-restored'),
    goal: 'Done then restored',
  });
  await matters.updateDelegation(restoredDel.id, { status: 'completed', lastSummary: 'Done' });
  await new Promise((r) => setTimeout(r, 15));
  await matters.updateMatterSessionIndex(idOf('child-restored'), { workState: 'active' });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
  page.setDefaultTimeout(8_000);
  await page.addInitScript(() => {
    window.localStorage.setItem('pier.matters.sidebar.parallelTree.v1', '1');
  });

  await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
  await page.getByTestId('matter-parallel-tree').waitFor();

  await page.getByTestId(`matter-pt-children-toggle-${idOf('lead-a')}`).click();
  await page.getByTestId(`matter-pt-children-toggle-${idOf('lead-b')}`).click();

  assert.equal(
    await page.locator(`[data-testid="session-row"][data-session-id="${idOf('child-x')}"]`).count(),
    1,
  );
  const restoredRow = page.locator(
    `[data-testid="session-row"][data-session-id="${idOf('child-restored')}"]`,
  );
  assert.equal(await restoredRow.count(), 1);
  const restoredClass = (await restoredRow.getAttribute('class')) ?? '';
  assert.ok(
    !restoredClass.includes('is-muted'),
    `restored session should not be muted: ${restoredClass}`,
  );
});

test('Parallel tree active row stands out against light/dark cards and shows collapsed-only active clues', async (t) => {
  const fx = await setupFixture(t);
  const client = new PierClient({ baseUrl: fx.base, token: fx.token });
  const matters = new MattersClient(client);
  // Put Beta Launch's session into Completed & History so history-fold active clue is also covered.
  await matters.updateMatterSessionIndex(fx.ids.betaLead, { workState: 'archived' });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
  page.setDefaultTimeout(8_000);
  await page.addInitScript(() => {
    window.localStorage.setItem('pier.matters.sidebar.parallelTree.v1', '1');
  });

  const readContrast = async (cardId: string, sessionId: string) =>
    page.evaluate(
      ({ cId, sId }) => {
        const card = document.querySelector<HTMLElement>(`[data-parallel-matter-id="${cId}"]`);
        const row = document.querySelector<HTMLElement>(
          `[data-testid="session-row"][data-session-id="${sId}"]`,
        );
        if (!card || !row) return null;
        const cardBg = getComputedStyle(card).backgroundColor;
        const rowStyle = getComputedStyle(row);
        const beforeStyle = getComputedStyle(row, '::before');
        const titleEl = row.querySelector<HTMLElement>('.row-title strong');
        return {
          cardBg,
          rowBg: rowStyle.backgroundColor,
          rowShadow: rowStyle.boxShadow,
          barWidth: parseFloat(beforeStyle.width) || 0,
          barBg: beforeStyle.backgroundColor,
          titleWeight: titleEl ? Number(getComputedStyle(titleEl).fontWeight) : 0,
        };
      },
      { cId: cardId, sId: sessionId },
    );

  // 1. Light mode: active session row clearly contrasts with white matter card & shows 3px bar; expanded cards show 0 clues
  await page.goto(`${fx.base}/#token=${encodeURIComponent(fx.token)}`);
  await page.getByTestId('matter-parallel-tree').waitFor();
  const alphaLeadRow = page.locator(
    `[data-testid="session-row"][data-session-id="${fx.ids.alphaLead}"]`,
  );
  await alphaLeadRow.click();
  await waitFor(async () => (await alphaLeadRow.getAttribute('aria-current')) === 'true');

  const lightContrast = await readContrast(fx.alpha.id, fx.ids.alphaLead);
  assert.ok(lightContrast, 'missing light contrast sample');
  assert.notEqual(
    lightContrast.rowBg,
    lightContrast.cardBg,
    `light active row bg must differ from card bg (${lightContrast.rowBg} vs ${lightContrast.cardBg})`,
  );
  assert.ok(
    lightContrast.barWidth >= 2.5,
    `expected left indicator bar, got ${lightContrast.barWidth}px`,
  );
  assert.ok(
    lightContrast.titleWeight >= 600,
    `expected bold active title, got ${lightContrast.titleWeight}`,
  );
  assert.equal(await page.getByTestId('matter-pt-active-clue').count(), 0);

  // 2. Dark mode: active session row also clearly contrasts with dark matter card
  await page.evaluate(() => window.localStorage.setItem('ai-pier.theme', 'dark'));
  await page.reload();
  await page.getByTestId('matter-parallel-tree').waitFor();
  await waitFor(
    async () =>
      (await page
        .locator(`[data-testid="session-row"][data-session-id="${fx.ids.alphaLead}"]`)
        .getAttribute('aria-current')) === 'true',
  );
  const darkContrast = await readContrast(fx.alpha.id, fx.ids.alphaLead);
  assert.ok(darkContrast, 'missing dark contrast sample');
  assert.notEqual(
    darkContrast.rowBg,
    darkContrast.cardBg,
    `dark active row bg must differ from card bg (${darkContrast.rowBg} vs ${darkContrast.cardBg})`,
  );
  assert.ok(
    darkContrast.barWidth >= 2.5,
    `expected dark left indicator bar, got ${darkContrast.barWidth}px`,
  );

  // Switch back to light for collapsed clue handoff checks
  await page.evaluate(() => window.localStorage.setItem('ai-pier.theme', 'light'));
  await page.reload();
  await page.getByTestId('matter-parallel-tree').waitFor();

  const alphaCard = page.locator(`[data-parallel-matter-id="${fx.alpha.id}"]`);
  const hotSubNode = page.locator(`[data-parallel-matter-id="${fx.alphaHotSub.id}"]`);

  // 3. Collapsed sub-matter clue handoff -> then collapsed root card clue handoff (no duplicates)
  await page
    .locator(`[data-testid="session-row"][data-session-id="${fx.ids.alphaHotSubLead}"]`)
    .click();
  await waitFor(
    async () =>
      (await page
        .locator(`[data-testid="session-row"][data-session-id="${fx.ids.alphaHotSubLead}"]`)
        .getAttribute('aria-current')) === 'true',
  );
  assert.equal(await page.getByTestId('matter-pt-active-clue').count(), 0);

  await hotSubNode.locator('.matter-pt-chevron').click();
  assert.equal(await hotSubNode.getByTestId('matter-pt-active-clue').count(), 1);
  assert.equal(
    await alphaCard.locator('> .matter-pt-root-head').getByTestId('matter-pt-active-clue').count(),
    0,
  );

  await alphaCard.locator('> .matter-pt-root-head .matter-pt-chevron').click();
  assert.equal(
    await alphaCard.locator('> .matter-pt-root-head').getByTestId('matter-pt-active-clue').count(),
    1,
  );
  // Expand root + sub again -> clues clear cleanly
  await alphaCard.locator('> .matter-pt-root-head .matter-pt-chevron').click();
  await hotSubNode.locator('.matter-pt-chevron').click();
  assert.equal(await page.getByTestId('matter-pt-active-clue').count(), 0);

  // 4. Delegated child strip collapsed clue
  const childToggle = page.getByTestId(`matter-pt-children-toggle-${fx.ids.alphaLead}`);
  await childToggle.click();
  const childRunRow = page.locator(
    `[data-testid="session-row"][data-session-id="${fx.ids.alphaChildRun}"]`,
  );
  await childRunRow.click();
  await waitFor(async () => (await childRunRow.getAttribute('aria-current')) === 'true');
  assert.equal(await childToggle.getByTestId('matter-pt-active-clue').count(), 0);
  await childToggle.click();
  assert.equal(await childToggle.getByTestId('matter-pt-active-clue').count(), 1);
  assert.ok(((await childToggle.getAttribute('class')) ?? '').includes('has-hidden-selected'));

  // 5. Completed & History collapsed clue + narrow 240px EN zero-overflow check
  const betaCard = page.locator(`[data-parallel-matter-id="${fx.beta.id}"]`);
  const betaHistToggle = betaCard.getByTestId('matter-history-toggle');
  await betaHistToggle.click();
  const betaHistRow = betaCard.locator(
    `[data-testid="session-row"][data-session-id="${fx.ids.betaLead}"]`,
  );
  await betaHistRow.click();
  await waitFor(async () => (await betaHistRow.getAttribute('aria-current')) === 'true');
  await betaHistToggle.click();
  assert.equal(await betaHistToggle.getByTestId('matter-pt-active-clue').count(), 1);
  assert.ok(((await betaHistToggle.getAttribute('class')) ?? '').includes('has-hidden-selected'));

  await page.evaluate(() => {
    window.localStorage.setItem('ai-pier.locale', 'en');
    window.localStorage.setItem('ai-pier.sidebar.width.v1', '240');
  });
  await page.reload();
  await page.getByTestId('matter-parallel-tree').waitFor();
  await waitFor(async () => (await betaCard.getByTestId('matter-history-toggle').count()) === 1);
  assert.equal(
    await betaCard
      .getByTestId('matter-history-toggle')
      .getByTestId('matter-pt-active-clue')
      .count(),
    1,
  );
  await assertNoHorizontalOverflow(page, 'parallel-tree-collapsed-clue-240px-en');
});
