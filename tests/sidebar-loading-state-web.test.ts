import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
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

async function assertLoadingNoOverflow(page: Page, label: string) {
  const issues = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>('.pier-session-sidebar');
    if (!sidebar) return ['missing-sidebar'];
    const loadingEl = sidebar.querySelector<HTMLElement>('[data-testid="matter-sessions-loading"]');
    if (!loadingEl) return ['missing-loading-placeholder'];
    const checks: Array<[string, HTMLElement | null]> = [
      ['document', document.documentElement],
      ['sidebar', sidebar],
      ['side-scroll', sidebar.querySelector<HTMLElement>('.side-scroll')],
      ['loading', loadingEl],
    ];
    const out = checks
      .filter(([, el]) => el && el.scrollWidth > el.clientWidth + 1)
      .map(([name, el]) => `${name}:${el!.scrollWidth}>${el!.clientWidth}`);
    const rect = loadingEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) out.push('loading-zero-box');
    return out;
  });
  assert.deepEqual(issues, [], `${label}: loading layout/overflow check failed`);
}

test(
  'Matters sidebar renders loading placeholder instead of empty state while /api/sessions is pending (light, dark, and 390px narrow screen)',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-sidebar-loading-web-'));
    const now = new Date().toISOString();
    const nativeSessions: NativeSession[] = [
      {
        nativeId: 'chat-lead',
        title: 'Channel Coordinator',
        cwd: join(dir, 'chat'),
        updatedAt: now,
        activity: { state: 'running' },
      },
      {
        nativeId: 'chat-worker',
        title: 'Channel Worker',
        cwd: join(dir, 'chat'),
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ];
    const adapter: Adapter = {
      agent: 'codex',
      supportsPierMcp: true,
      async list() {
        return nativeSessions;
      },
      async lookup(nativeId: string) {
        const found = nativeSessions.find((s) => s.nativeId === nativeId);
        assert.ok(found, `missing session ${nativeId}`);
        return found;
      },
      async read(nativeId: string) {
        const found = nativeSessions.find((s) => s.nativeId === nativeId);
        assert.ok(found, `missing session ${nativeId}`);
        return { session: found, access: { mode: 'reply' as const }, messages: [] };
      },
      async send(nativeId: string) {
        return { nativeId };
      },
    };

    const journal = new SendJournal(join(dir, 'state'));
    const service = new PierService([{ adapter, source: join(dir, 'src') }], () => true);
    const app = buildServer({
      journal,
      service,
      plugins: [createMattersPlugin()],
      webRoot: resolve('apps/web/dist'),
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(async () => {
      await browser.close();
      await app.close();
      await service.close();
      await rm(dir, { recursive: true, force: true });
    });

    const sdk = new PierClient({ baseUrl, token: journal.token });
    await waitFor(async () => (await sdk.list()).sessions.length === 2);
    const listed = (await sdk.list()).sessions;
    const leadId = listed.find((s) => s.nativeId === 'chat-lead')!.id;
    const workerId = listed.find((s) => s.nativeId === 'chat-worker')!.id;

    const matters = new MattersClient(sdk);
    const created = await matters.createMatter({ title: 'Messages Hub' });
    await matters.assignSessionMatter(created.id, { sessionId: leadId, role: 'coordinator' });
    await matters.assignSessionMatter(created.id, { sessionId: workerId, role: 'member' });

    const nestedParent = await matters.createMatter({ title: 'Nested Parent' });
    const nestedChild = await matters.createMatter({
      title: 'Nested Child',
      parentId: nestedParent.id,
    });
    const nestedLeaf = await matters.createMatter({
      title: 'Nested Leaf',
      parentId: nestedChild.id,
    });
    const extraSession: NativeSession = {
      nativeId: 'nested-lead',
      title: 'Nested Leaf Coordinator',
      cwd: join(dir, 'nested'),
      updatedAt: now,
      activity: { state: 'idle' },
    };
    nativeSessions.push(extraSession);
    await sdk.refreshCatalog();
    await waitFor(async () => (await sdk.list()).sessions.length === 3);
    const nestedLeadId = (await sdk.list()).sessions.find((s) => s.nativeId === 'nested-lead')!.id;
    await matters.assignSessionMatter(nestedLeaf.id, {
      sessionId: nestedLeadId,
      role: 'coordinator',
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    let releaseCatalog!: () => void;
    let catalogGate = new Promise<void>((r) => {
      releaseCatalog = r;
    });
    let gateEnabled = true;

    await page.route('**/api/sessions**', async (route) => {
      const url = new URL(route.request().url());
      if (gateEnabled && url.pathname === '/api/sessions') {
        await catalogGate;
      }
      await route.continue();
    });

    // 1. Focused matter view while /api/sessions is pending (light theme, desktop)
    await page.addInitScript(
      ({ matterId }) => {
        if (localStorage.getItem('ai-pier.locale') === null) {
          localStorage.setItem('ai-pier.locale', 'zh');
        }
        if (localStorage.getItem('ai-pier.theme') === null) {
          localStorage.setItem('ai-pier.theme', 'light');
        }
        if (localStorage.getItem('pier.matters.sidebar.scope.v1') === null) {
          localStorage.setItem('pier.matters.sidebar.scope.v1', matterId);
        }
        if (localStorage.getItem('pier.matters.sidebar.parallelTree.v1') === null) {
          localStorage.setItem('pier.matters.sidebar.parallelTree.v1', '0');
        }
      },
      { matterId: created.id },
    );

    await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    const focusedText = await page.locator('[data-testid="matter-tree"]').innerText();
    assert.ok(focusedText.includes('正在加载会话…'), 'focused matter should show loading label');
    assert.ok(!focusedText.includes('暂无会话'), 'must NEVER show false empty state while loading');
    await assertLoadingNoOverflow(page, 'desktop-light-focused');

    // 2. Switch to Leads (coordinators) tab while /api/sessions is still pending
    await page.locator('[data-testid="matter-scope-coordinators"]').click();
    await page.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'visible',
      timeout: 5_000,
    });
    const coordText = await page.locator('[data-testid="matter-tree"]').innerText();
    assert.ok(!coordText.includes('暂无主控会话'), 'leads tab must NEVER show false empty state');
    assert.equal(await page.locator('[data-testid="matter-coordinators-empty"]').count(), 0);

    // 3. Switch to dark theme + 390px narrow mobile viewport while still loading
    await page.evaluate(() => {
      localStorage.setItem('ai-pier.theme', 'dark');
      document.documentElement.dataset.theme = 'dark';
      document.documentElement.classList.add('dark');
      const sidebar = document.querySelector<HTMLElement>('.pier-session-sidebar');
      if (sidebar) sidebar.dataset.pierTheme = 'dark';
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await openMobileSessionList(page);
    await page.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'visible',
      timeout: 5_000,
    });
    await assertLoadingNoOverflow(page, 'mobile-390-dark-loading');

    // 4. Release /api/sessions -> loading disappears and real coordinator renders cleanly
    gateEnabled = false;
    releaseCatalog();
    await page.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'detached',
      timeout: 10_000,
    });
    await page.getByText('Channel Coordinator').first().waitFor({
      state: 'visible',
      timeout: 10_000,
    });

    // 5. Parallel tree mode while /api/sessions is pending (dark theme, desktop)
    gateEnabled = true;
    catalogGate = new Promise<void>((r) => {
      releaseCatalog = r;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(
      ({ matterId }) => {
        localStorage.setItem('ai-pier.theme', 'dark');
        localStorage.setItem('pier.matters.sidebar.parallelTree.v1', '1');
        localStorage.setItem('pier.matters.sidebar.scope.v1', matterId);
      },
      { matterId: created.id },
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid="matter-parallel-tree"]').waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    await page.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    const parallelText = await page.locator('[data-testid="matter-parallel-tree"]').innerText();
    assert.ok(parallelText.includes('正在加载会话…'), 'parallel tree should show loading label');
    assert.ok(!parallelText.includes('暂无会话'), 'parallel tree must NEVER show false empty');
    await assertLoadingNoOverflow(page, 'desktop-dark-parallel');

    gateEnabled = false;
    releaseCatalog();
    await page.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'detached',
      timeout: 10_000,
    });
    await page.getByText('Channel Coordinator').first().waitFor({
      state: 'visible',
      timeout: 10_000,
    });

    // 6. P1-6 + Nested sub-matter: block /api/sessions -> focus nested parent (verify loading placeholder, no '0' badge)
    //    -> pick Messages Hub (arms pendingAutoSelect) -> manually click New Chat (home-composer) -> release /api/sessions
    //    -> assert home-composer remains visible and is NOT hijacked to Channel Coordinator!
    gateEnabled = true;
    catalogGate = new Promise<void>((r) => {
      releaseCatalog = r;
    });
    await page.evaluate(
      ({ parentId }) => {
        localStorage.setItem('pier.matters.sidebar.parallelTree.v1', '0');
        localStorage.setItem('pier.matters.sidebar.scope.v1', parentId);
      },
      { parentId: nestedParent.id },
    );
    await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    assert.equal(
      await page.locator('[data-testid="matter-tree"] .matter-node-count').count(),
      0,
      'nested child matter must not display misleading 0 count while catalog is loading',
    );

    // Pick Messages Hub via picker while /api/sessions is still pending (arms deferred autoSelect).
    await page.getByTestId('matter-picker-btn').click();
    await page
      .getByRole('button', { name: /Messages Hub/ })
      .first()
      .click();

    // Manually click New Chat -> opens home-composer and must cancel deferred autoSelect.
    const newSessionBtn = page.getByRole('button', { name: /新对话|新建会话/ }).first();
    await newSessionBtn.click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 5_000 });

    // Release /api/sessions -> sessions appear in sidebar, but home-composer stays open (zero hijack!).
    gateEnabled = false;
    releaseCatalog();
    await page.getByText('Channel Coordinator').first().waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
      await page.getByTestId('home-composer').isVisible(),
      true,
      'home-composer must remain open after catalog resolves when user clicked New Chat',
    );

    // 7. 3-level ParallelMatterTree (Parent -> Mid -> Leaf, only Leaf bound):
    //    expand Parent and Mid while Leaf stays collapsed & /api/sessions is pending
    //    -> intermediate node Mid MUST display matter-sessions-loading placeholder!
    gateEnabled = true;
    catalogGate = new Promise<void>((r) => {
      releaseCatalog = r;
    });
    await page.evaluate(
      ({ parentId, midId, leafId }) => {
        localStorage.setItem('pier.matters.sidebar.parallelTree.v1', '1');
        localStorage.setItem('pier.matters.sidebar.scope.v1', parentId);
        localStorage.setItem(
          'pier.matters.sidebar.treeExpanded.v1',
          JSON.stringify({ [parentId]: true, [midId]: true, [leafId]: false }),
        );
      },
      { parentId: nestedParent.id, midId: nestedChild.id, leafId: nestedLeaf.id },
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    const midNode = page.locator(`[data-parallel-matter-id="${nestedChild.id}"]`);
    await midNode.waitFor({ state: 'visible', timeout: 10_000 });
    await midNode.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'visible',
      timeout: 5_000,
    });
    gateEnabled = false;
    releaseCatalog();
    await midNode.locator('[data-testid="matter-sessions-loading"]').first().waitFor({
      state: 'detached',
      timeout: 10_000,
    });

    await context.close();
  },
);
