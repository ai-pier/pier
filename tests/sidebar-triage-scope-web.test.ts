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

async function assertSidebarNoHorizontalOverflow(page: Page, label: string) {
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
  const dir = await mkdtemp(join(tmpdir(), 'pier-triage-scope-'));
  const now = new Date();
  const ts = (offsetSec: number) => new Date(now.getTime() - offsetSec * 1000).toISOString();

  const nativeSessions: NativeSession[] = [
    {
      nativeId: 'alpha-lead',
      title: 'Alpha Lead Engine',
      cwd: join(dir, 'alpha'),
      updatedAt: ts(10),
      activity: { state: 'running' },
    },
    {
      nativeId: 'alpha-member-run',
      title: 'Alpha Member Worker',
      cwd: join(dir, 'alpha'),
      updatedAt: ts(20),
      activity: { state: 'running' },
    },
    {
      nativeId: 'alpha-sub-alert',
      title: 'Alpha Sub Escalated',
      cwd: join(dir, 'alpha-sub'),
      updatedAt: ts(30),
      activity: { state: 'waiting-input' },
    },
    {
      nativeId: 'beta-lead',
      title: 'Beta Coordinator Idle',
      cwd: join(dir, 'beta'),
      updatedAt: ts(40),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'beta-member-run',
      title: 'Beta Running Job',
      cwd: join(dir, 'beta'),
      updatedAt: ts(50),
      activity: { state: 'running' },
    },
    {
      nativeId: 'gamma-archived-lead',
      title: 'Gamma Archived Matter Lead',
      cwd: join(dir, 'gamma'),
      updatedAt: ts(55),
      activity: { state: 'running' },
    },
    {
      nativeId: 'standalone-run',
      title: 'Standalone Live Runner',
      cwd: join(dir, 'solo'),
      updatedAt: ts(15),
      activity: { state: 'running' },
    },
    {
      nativeId: 'standalone-alert',
      title: 'Standalone Pending Check',
      cwd: join(dir, 'solo'),
      updatedAt: ts(25),
      activity: { state: 'waiting-approval' },
    },
    {
      nativeId: 'standalone-idle',
      title: 'Standalone Idle Note',
      cwd: join(dir, 'solo'),
      updatedAt: ts(60),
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
  const alphaSub = await matters.createMatter({ title: 'Alpha Quiet Sub', parentId: alpha.id });
  const beta = await matters.createMatter({ title: 'Beta Launch' });
  const gamma = await matters.createMatter({ title: 'Gamma Archived' });

  await matters.assignSessionMatter(alpha.id, {
    sessionId: idOf('alpha-lead'),
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(alpha.id, {
    sessionId: idOf('alpha-member-run'),
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(alphaSub.id, {
    sessionId: idOf('alpha-sub-alert'),
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(beta.id, {
    sessionId: idOf('beta-lead'),
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(beta.id, {
    sessionId: idOf('beta-member-run'),
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(gamma.id, {
    sessionId: idOf('gamma-archived-lead'),
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.updateMatter(gamma.id, { status: 'archived' });

  return {
    base,
    token: journal.token,
    alpha,
    alphaSub,
    beta,
    ids: {
      alphaLead: idOf('alpha-lead'),
      alphaMemberRun: idOf('alpha-member-run'),
      alphaSubAlert: idOf('alpha-sub-alert'),
      betaLead: idOf('beta-lead'),
      betaMemberRun: idOf('beta-member-run'),
      gammaArchivedLead: idOf('gamma-archived-lead'),
      standaloneRun: idOf('standalone-run'),
      standaloneAlert: idOf('standalone-alert'),
      standaloneIdle: idOf('standalone-idle'),
    },
  };
}

async function runFilterScopeMatrix(
  page: Page,
  fx: Awaited<ReturnType<typeof setupFixture>>,
  mode: { name: string; mobile: boolean; theme: 'light' | 'dark' },
) {
  await page.addInitScript((theme: string) => {
    window.localStorage.setItem('ai-pier.theme', theme);
    window.localStorage.setItem('ai-pier.locale', 'zh');
    // Pre-seed legacy collapsed standalone flag to verify Bug 3 fix.
    window.localStorage.setItem('ai-pier.sidebar.standalone-collapsed.v1', '1');
  }, mode.theme);

  await page.goto(`${fx.base}/#token=${encodeURIComponent(fx.token)}`);
  if (mode.mobile) {
    await openMobileSessionList(page);
  }
  await page.getByTestId('matter-scope-bar').waitFor();
  await assertSidebarNoHorizontalOverflow(page, `${mode.name}-initial`);

  const standaloneBtn = page.getByTestId('matter-scope-standalone');
  const coordBtn = page.getByTestId('matter-scope-coordinators');
  const pickerBtn = page.getByTestId('matter-picker-btn');
  const allTab = page.locator('.triage-tab', { hasText: '全部' });
  const attentionTab = page.locator('.triage-tab', { hasText: '待介入' });
  const runningTab = page.locator('.triage-tab', { hasText: '运行中' });
  const searchBox = page.getByRole('searchbox', { name: '搜索会话' });
  const row = (id: string) => page.locator(`[data-testid="session-row"][data-session-id="${id}"]`);

  // 1. Bug 3: Normal-mode [独立] expands directly despite legacy standalone-collapsed='1'
  await standaloneBtn.click();
  await waitFor(async () => (await standaloneBtn.getAttribute('aria-pressed')) === 'true');
  await row(fx.ids.standaloneRun).waitFor();
  await row(fx.ids.standaloneAlert).waitFor();
  await row(fx.ids.standaloneIdle).waitFor();
  assert.equal(await row(fx.ids.gammaArchivedLead).count(), 0);
  assert.equal(await page.getByTestId('standalone-section-toggle').count(), 0);

  // Switch to [主控] and open alphaLead so we can verify no autoSelect / no scope hijack later.
  await coordBtn.click();
  await row(fx.ids.alphaLead).waitFor();
  await row(fx.ids.betaLead).waitFor();
  assert.equal(await row(fx.ids.alphaMemberRun).count(), 0);
  assert.equal(await row(fx.ids.standaloneRun).count(), 0);
  if (!mode.mobile) {
    await row(fx.ids.alphaLead).click();
    await page.locator(`[data-session-id="${fx.ids.alphaLead}"][aria-current="true"]`).waitFor();
  }

  // 2. Bug 1 & Bug 6: Switch to「运行中」-> full opacity (not 0.72), across-all shows all 4 running sessions
  await runningTab.click();
  await row(fx.ids.alphaLead).waitFor();
  await row(fx.ids.alphaMemberRun).waitFor();
  await row(fx.ids.betaMemberRun).waitFor();
  await row(fx.ids.standaloneRun).waitFor();

  const opacities = await page.getByTestId('matter-scope-bar').evaluate((bar) => ({
    standalone: getComputedStyle(bar.querySelector('[data-testid="matter-scope-standalone"]')!)
      .opacity,
    coordinators: getComputedStyle(bar.querySelector('[data-testid="matter-scope-coordinators"]')!)
      .opacity,
    picker: getComputedStyle(bar.querySelector('[data-testid="matter-picker-btn"]')!).opacity,
  }));
  assert.deepEqual(opacities, { standalone: '1', coordinators: '1', picker: '1' });
  assert.equal(await standaloneBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(await coordBtn.getAttribute('aria-pressed'), 'false');
  await assertSidebarNoHorizontalOverflow(page, `${mode.name}-running-all`);

  // 3. Running -> click [主控]: highlights button, only running lead of active matter visible (no archived matter lead, no members, no standalone)
  await coordBtn.click();
  await page
    .getByTestId('matter-filter-scope-banner')
    .getByText('运行中 · 仅主控（1 条）')
    .waitFor();
  assert.equal(await coordBtn.getAttribute('aria-pressed'), 'true');
  await row(fx.ids.alphaLead).waitFor();
  assert.equal(await row(fx.ids.alphaMemberRun).count(), 0);
  assert.equal(await row(fx.ids.betaMemberRun).count(), 0);
  assert.equal(await row(fx.ids.betaLead).count(), 0);
  assert.equal(await row(fx.ids.gammaArchivedLead).count(), 0);
  assert.equal(await row(fx.ids.standaloneRun).count(), 0);
  await assertSidebarNoHorizontalOverflow(page, `${mode.name}-running-coordinators`);

  // Click highlighted [主控] again -> returns to across-all running sessions
  await coordBtn.click();
  await waitFor(async () => (await coordBtn.getAttribute('aria-pressed')) === 'false');
  await row(fx.ids.standaloneRun).waitFor();
  await row(fx.ids.betaMemberRun).waitFor();

  // 4. Running -> click [独立]: only running unattached sessions visible (uncollapsed), active matter sessions hidden
  await standaloneBtn.click();
  await page
    .getByTestId('matter-filter-scope-banner')
    .getByText('运行中 · 仅独立会话（1 条）')
    .waitFor();
  assert.equal(await standaloneBtn.getAttribute('aria-pressed'), 'true');
  await row(fx.ids.standaloneRun).waitFor();
  assert.equal(await row(fx.ids.gammaArchivedLead).count(), 0);
  assert.equal(await row(fx.ids.alphaLead).count(), 0);
  assert.equal(await row(fx.ids.betaMemberRun).count(), 0);
  assert.equal(await page.getByTestId('standalone-section-toggle').count(), 0);
  if (!mode.mobile) {
    // Active right-pane session was NOT hijacked by clicking [独立] in filter mode
    assert.equal(
      await page
        .locator(`[data-session-id="${fx.ids.standaloneRun}"][aria-current="true"]`)
        .count(),
      0,
    );
  }
  await page.getByTestId('matter-filter-scope-reset').click();
  await waitFor(async () => (await standaloneBtn.getAttribute('aria-pressed')) === 'false');
  await row(fx.ids.alphaLead).waitFor();

  // 5. Running -> pick Matter Beta from picker: only Beta running sessions visible, standalone hidden
  await pickerBtn.click();
  await page.getByTestId('matter-picker-popover').waitFor();
  await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${fx.beta.id}"]`).click();
  await page
    .getByTestId('matter-filter-scope-banner')
    .getByText('运行中 · Beta Launch（1 条）')
    .waitFor();
  assert.equal(await pickerBtn.getAttribute('data-active-matter-id'), fx.beta.id);
  await row(fx.ids.betaMemberRun).waitFor();
  assert.equal(await row(fx.ids.alphaLead).count(), 0);
  assert.equal(await row(fx.ids.standaloneRun).count(), 0);

  // Pick quiet sub-matter with 0 running sessions -> single clean scoped empty state (no duplicate .empty)
  await pickerBtn.click();
  await page
    .locator(`[data-testid="matter-picker-item"][data-matter-id="${fx.alphaSub.id}"]`)
    .click();
  await page.getByTestId('matter-filter-scope-empty').waitFor();
  assert.equal(await page.locator('.pier-session-sidebar .empty').count(), 0);
  await page.getByTestId('matter-filter-scope-empty-reset').click();
  await row(fx.ids.alphaLead).waitFor();
  await row(fx.ids.standaloneRun).waitFor();

  // 6. Bug 4: Inspect a Beta running session in across-all Running, then return to All -> original [主控] scope preserved!
  if (!mode.mobile) {
    await row(fx.ids.betaMemberRun).click();
    await page
      .locator(`[data-session-id="${fx.ids.betaMemberRun}"][aria-current="true"]`)
      .waitFor();
    await allTab.click();
    await waitFor(async () => (await coordBtn.getAttribute('aria-pressed')) === 'true');
    await row(fx.ids.alphaLead).waitFor();
    await row(fx.ids.betaLead).waitFor();
    assert.equal(await row(fx.ids.betaMemberRun).count(), 0);
  } else {
    await allTab.click();
    await waitFor(async () => (await coordBtn.getAttribute('aria-pressed')) === 'true');
  }

  // Smooth handoff: narrow in Running to Beta, then switch to All -> smoothly keeps Beta focused!
  await runningTab.click();
  await pickerBtn.click();
  await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${fx.beta.id}"]`).click();
  await allTab.click();
  await waitFor(async () => (await pickerBtn.getAttribute('data-active-matter-id')) === fx.beta.id);
  await row(fx.ids.betaLead).waitFor();

  // 7. Attention triage: [独立] / [主控] (0-match empty + reset) / [事项]
  await attentionTab.click();
  await row(fx.ids.alphaSubAlert).waitFor();
  await row(fx.ids.standaloneAlert).waitFor();

  await standaloneBtn.click();
  await row(fx.ids.standaloneAlert).waitFor();
  assert.equal(await row(fx.ids.alphaSubAlert).count(), 0);

  await coordBtn.click();
  await page.getByTestId('matter-filter-scope-empty').waitFor();
  assert.equal(await page.locator('.pier-session-sidebar .empty').count(), 0);
  await page.getByTestId('matter-filter-scope-empty-reset').click();
  await row(fx.ids.alphaSubAlert).waitFor();

  // 8. Bug 5: Search matter name -> click quick jump row -> clears search and enters matter focus view!
  await allTab.click();
  await searchBox.fill('Alpha Project');
  const jumpBtn = page.locator(
    `[data-testid="matter-quick-jump-row"][data-matter-id="${fx.alpha.id}"]`,
  );
  await jumpBtn.waitFor();
  await jumpBtn.click();
  await waitFor(async () => (await searchBox.inputValue()) === '');
  await waitFor(
    async () => (await pickerBtn.getAttribute('data-active-matter-id')) === fx.alpha.id,
  );
  await row(fx.ids.alphaLead).waitFor();
  await assertSidebarNoHorizontalOverflow(page, `${mode.name}-after-jump`);
}

test('Sidebar triage/search filters stay orthogonal with standalone, leads, and matters across desktop & mobile light/dark', async (t) => {
  const fx = await setupFixture(t);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());

  const matrix: Array<{
    name: string;
    viewport: { width: number; height: number };
    mobile: boolean;
    theme: 'light' | 'dark';
  }> = [
    {
      name: 'desktop-light',
      viewport: { width: 1440, height: 900 },
      mobile: false,
      theme: 'light',
    },
    { name: 'desktop-dark', viewport: { width: 1440, height: 900 }, mobile: false, theme: 'dark' },
    { name: 'mobile-light', viewport: { width: 390, height: 844 }, mobile: true, theme: 'light' },
    { name: 'mobile-dark', viewport: { width: 390, height: 844 }, mobile: true, theme: 'dark' },
  ];

  for (const mode of matrix) {
    const context = await browser.newContext({
      locale: 'zh-CN',
      viewport: mode.viewport,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    try {
      await runFilterScopeMatrix(page, fx, mode);
      assert.deepEqual(errors, [], `${mode.name}: unexpected pageerror`);
    } finally {
      await context.close();
    }
  }
});
