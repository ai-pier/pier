import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../../../packages/core/src/index.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
} from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierClient } from '../../../packages/sdk/src/index.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../../matters/src/index.ts';
import { createWorldPlugin } from '../src/index.ts';

const webDistDir = fileURLToPath(new URL('../../../apps/web/dist', import.meta.url));

function createDemoAdapter(cwdBase: string): Adapter {
  const nowIso = new Date().toISOString();
  const sessions: NativeSession[] = [
    {
      nativeId: 'cap-lead-1',
      title: 'Capability Rollout Lead',
      cwd: join(cwdBase, 'platform'),
      updatedAt: nowIso,
      activity: { state: 'running', focus: { text: 'Coordinating multi-plugin verification' } },
    },
    {
      nativeId: 'cap-worker-1',
      title: 'Landmark Canvas Worker',
      cwd: join(cwdBase, 'platform'),
      updatedAt: nowIso,
      activity: { state: 'running', focus: { text: 'Rendering clock tower & vault landmarks' } },
    },
  ];
  const byId = new Map(sessions.map((s) => [s.nativeId, s]));
  return {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return sessions;
    },
    async lookup(nativeId) {
      const s = byId.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'Not found', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      return {
        session: s,
        replySelection: { model: 'gpt-5-codex' },
        messages: [
          {
            id: 'm1',
            turnId: 't1',
            role: 'user',
            text: 'Verify capability projections',
            at: nowIso,
          },
          { id: 'm2', turnId: 't1', role: 'assistant', text: 'All projections ready.', at: nowIso },
        ],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: 't2' };
    },
  };
}

function createCapabilityFixturePlugins(targetSessionIdRef: { id: string }): PierPlugin[] {
  const nextRunIso = new Date(Date.now() + 25 * 60_000).toISOString();
  const lastRunIso = new Date(Date.now() - 10 * 60_000).toISOString();

  const projectionsPlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'demo-projections',
    name: 'Demo Projections',
    description: 'Provides generic schedule, channel, usage, and summary projections for tests',
    version: '1.0.0',
    server(host: PierPluginServerHost) {
      host.registerScheduleOverviewProvider?.(() => [
        {
          id: 'sched-patrol',
          name: 'Nightly Regression Patrol',
          scheduleExpr: '0 2 * * *',
          enabled: true,
          status: 'running',
          lastRunAt: lastRunIso,
          nextRunAt: nextRunIso,
          targetSessionId: targetSessionIdRef.id || undefined,
          lastSummary: '18/18 checks passed on previous patrol',
        },
      ]);
      host.registerChannelOverviewProvider?.(() => [
        {
          id: 'chan-bridge',
          label: 'Team IM Relay',
          kind: 'im',
          connected: true,
          activeRulesCount: 4,
          recentInboundCount: 12,
          lastActivityAt: lastRunIso,
        },
      ]);
      host.registerUsageOverviewProvider?.(() => ({
        today: {
          totalTokens: 1_840_000,
          inputTokens: 1_120_000,
          outputTokens: 720_000,
          activeSessions: 5,
          completedTurns: 24,
        },
        trailing7dTokens: 9_650_000,
        byAgent: [
          { agent: 'codex', totalTokens: 1_240_000, turns: 16 },
          { agent: 'claude', totalTokens: 600_000, turns: 8 },
        ],
      }));
      host.registerExtensionSummaryProvider?.(() => [
        {
          id: 'ci-health',
          title: 'Release Pipeline Health',
          status: 'active',
          metricLabel: 'Pass Rate',
          metricValue: '100%',
          detail: 'All recent builds green across test runners',
        },
      ]);
    },
  };

  const unknownCompanionPlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'demo-sandbox',
    name: 'Sandbox Inspector',
    description: 'Experimental workspace sandbox viewer',
    version: '1.0.0',
    server() {
      // Intentionally registers no generic world capability so Pier World marks it "coming soon".
    },
  };

  return [projectionsPlugin, unknownCompanionPlugin];
}

test('Pier World E2E: full generic capabilities ON vs all optional capabilities OFF (desktop dark & 390px mobile light)', async (t) => {
  const captureDir = process.env.WORLD_CAPTURE_DIR;
  if (captureDir) await mkdir(captureDir, { recursive: true });

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());

  // ---------------------------------------------------------------------------
  // Phase 1: Full Capabilities ON (Matters + Schedules + Channels + Usage + Summaries + Unknown Plugin)
  // ---------------------------------------------------------------------------
  const dirOn = await mkdtemp(join(tmpdir(), 'pier-world-caps-on-'));
  const journalOn = new SendJournal(dirOn);
  const serviceOn = new PierService(
    [{ adapter: createDemoAdapter(dirOn), source: dirOn }],
    () => true,
  );
  const targetSessionRef = { id: '' };
  const appOn = buildServer({
    service: serviceOn,
    journal: journalOn,
    webRoot: webDistDir,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createWorldPlugin({ snapshotCacheMs: 200 }),
      ...createCapabilityFixturePlugins(targetSessionRef),
    ],
  });
  t.after(async () => {
    await appOn.close();
    journalOn.close();
    await rm(dirOn, { recursive: true, force: true });
  });
  const baseUrlOn = await appOn.listen({ port: 0, host: '127.0.0.1' });

  const listed = (await serviceOn.list()).sessions;
  const leadSession = listed.find((s) => s.nativeId === 'cap-lead-1')!;
  const workerSession = listed.find((s) => s.nativeId === 'cap-worker-1')!;
  targetSessionRef.id = leadSession.id;

  const apiOn = new PierClient({ baseUrl: baseUrlOn, token: journalOn.token });
  const mattersClient = new MattersClient(apiOn);
  const createdMatter = await mattersClient.createMatter({
    title: 'Generic Capability Launch',
    summary: 'Unify plugin gameplay through read-only capability projections',
  });
  await mattersClient.assignSessionMatter(createdMatter.id, {
    sessionId: leadSession.id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await mattersClient.assignSessionMatter(createdMatter.id, {
    sessionId: workerSession.id,
    role: 'member',
    contextMode: 'collaborate',
  });

  const snapOnRes = await fetch(`${baseUrlOn}/api/plugins/world/snapshot`, {
    headers: { authorization: `Bearer ${journalOn.token}` },
  });
  assert.equal(snapOnRes.status, 200);
  const snapOn = (await snapOnRes.json()) as {
    snapshot: {
      capabilities: {
        topologyStatus: string;
        schedulesStatus: string;
        channelsStatus: string;
        usageStatus: string;
        comingSoonExtensionsCount: number;
      };
      capabilityData: {
        schedules: { hasProvider: boolean; items: unknown[] };
        channels: { hasProvider: boolean; items: unknown[] };
        usage: { hasProvider: boolean; today?: { totalTokens: number } };
        summaries: unknown[];
      };
    };
  };
  assert.equal(snapOn.snapshot.capabilities.topologyStatus, 'active');
  assert.equal(snapOn.snapshot.capabilities.schedulesStatus, 'active');
  assert.equal(snapOn.snapshot.capabilities.channelsStatus, 'active');
  assert.equal(snapOn.snapshot.capabilities.usageStatus, 'active');
  assert.ok(snapOn.snapshot.capabilities.comingSoonExtensionsCount >= 1);
  assert.equal(snapOn.snapshot.capabilityData.usage.today?.totalTokens, 1_840_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  for (const cfg of [
    {
      name: 'caps-on-desktop-dark',
      viewport: { width: 1280, height: 800 },
      theme: 'dark' as const,
    },
    {
      name: 'caps-on-mobile-light',
      viewport: { width: 390, height: 844 },
      theme: 'light' as const,
    },
  ]) {
    const context = await browser.newContext({
      viewport: cfg.viewport,
      colorScheme: cfg.theme,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${cfg.name}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${cfg.name}] ${err.message}`));
    await page.addInitScript((themeValue) => {
      localStorage.setItem('pier.theme', themeValue);
      localStorage.setItem('pier.locale', 'zh');
      localStorage.removeItem('pier.world.scope.v1');
    }, cfg.theme);

    await page.goto(`${baseUrlOn}/?view=world:world#token=${encodeURIComponent(journalOn.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page
      .locator('[data-testid="pier-world-root"]')
      .waitFor({ state: 'visible', timeout: 12_000 });
    await page
      .locator('[data-testid="world-leads-toggle"]')
      .waitFor({ state: 'visible', timeout: 12_000 });
    await page.waitForTimeout(350);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflow <= 2, `${cfg.name} overflowed by ${overflow}px`);

    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${cfg.name}-map.png`) });
    }

    // Open More Menu -> verify landmark shortcuts & Capabilities Center
    await page.locator('[data-testid="world-more-menu"]').click();
    await page
      .locator('[data-testid="world-menu-landmark-schedules"]')
      .waitFor({ state: 'visible' });
    await page
      .locator('[data-testid="world-menu-landmark-channels"]')
      .waitFor({ state: 'visible' });
    await page.locator('[data-testid="world-menu-landmark-usage"]').waitFor({ state: 'visible' });

    // Open Schedules Landmark Drawer & verify schedule item
    await page.locator('[data-testid="world-menu-landmark-schedules"]').click();
    const landmarkDrawer = page.locator('[data-testid="world-landmark-drawer"]');
    await landmarkDrawer.waitFor({ state: 'visible' });
    assert.match(await landmarkDrawer.innerText(), /Nightly Regression Patrol/);

    // Switch to Channels & Usage tabs inside Landmark Drawer
    await landmarkDrawer.locator('[data-testid="world-landmark-tab-channels"]').click();
    assert.match(await landmarkDrawer.innerText(), /Team IM Relay/);
    await landmarkDrawer.locator('[data-testid="world-landmark-tab-usage"]').click();
    assert.match(await landmarkDrawer.innerText(), /1\.8M/);
    if (captureDir && cfg.name === 'caps-on-desktop-dark') {
      await page.screenshot({ path: join(captureDir, `${cfg.name}-landmark-usage.png`) });
    }
    await landmarkDrawer.locator('.pw-icon-btn').click();

    // Open Capabilities Center -> verify borrowed summary + unknown plugin "游戏玩法开发中" + Manage Plugins CTA
    await page.locator('[data-testid="world-more-menu"]').click();
    await page.locator('[data-testid="world-open-capabilities"]').click();
    const capList = page.locator('[data-testid="world-capabilities-list"]');
    await capList.waitFor({ state: 'visible' });
    const borrowed = capList.locator('[data-testid="world-borrowed-summaries"]');
    await borrowed.waitFor({ state: 'visible' });
    assert.match(await borrowed.innerText(), /Release Pipeline Health/);

    const unknownCard = capList.locator('[data-ext-id="demo-sandbox"]');
    await unknownCard.waitFor({ state: 'visible' });
    assert.equal(await unknownCard.getAttribute('data-integration'), 'coming_soon');
    assert.match(await unknownCard.innerText(), /游戏玩法开发中/);

    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${cfg.name}-capabilities.png`) });
    }

    // Verify 1-click "前往插件管理开关" navigates to host Plugins management view
    // (under the host's LRU <Activity mode="hidden"> keep-alive pool, World stays
    // mounted but hidden with its canvas RAF loop paused).
    const manageBtn = capList.locator('[data-testid="world-cap-open-plugins"]');
    await manageBtn.waitFor({ state: 'visible' });
    await manageBtn.click();
    const worldRoot = page.locator('[data-testid="pier-world-root"]');
    await worldRoot.waitFor({ state: 'hidden', timeout: 6_000 });
    await page
      .getByRole('main', { name: '插件管理' })
      .waitFor({ state: 'visible', timeout: 6_000 });
    assert.equal(new URL(page.url()).searchParams.get('view'), 'plugins');
    if ((await worldRoot.count()) > 0) {
      assert.equal(await worldRoot.getAttribute('data-raf-active'), 'false');
    }

    await context.close();
  }

  // ---------------------------------------------------------------------------
  // Phase 2: All Optional Capabilities OFF (ONLY World plugin enabled)
  // ---------------------------------------------------------------------------
  const dirOff = await mkdtemp(join(tmpdir(), 'pier-world-caps-off-'));
  const journalOff = new SendJournal(dirOff);
  const serviceOff = new PierService(
    [{ adapter: createDemoAdapter(dirOff), source: dirOff }],
    () => true,
  );
  const appOff = buildServer({
    service: serviceOff,
    journal: journalOff,
    webRoot: webDistDir,
    plugins: [createWorldPlugin({ snapshotCacheMs: 200 })],
  });
  t.after(async () => {
    await appOff.close();
    journalOff.close();
    await rm(dirOff, { recursive: true, force: true });
  });
  const baseUrlOff = await appOff.listen({ port: 0, host: '127.0.0.1' });

  const ctxOff = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    deviceScaleFactor: 2,
  });
  const pageOff = await ctxOff.newPage();
  pageOff.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
      consoleErrors.push(`[caps-off] ${msg.text()}`);
    }
  });
  pageOff.on('pageerror', (err) => pageErrors.push(`[caps-off] ${err.message}`));
  await pageOff.addInitScript(() => {
    localStorage.setItem('pier.theme', 'light');
    localStorage.setItem('pier.locale', 'zh');
    localStorage.setItem('pier.world.scope.v1', 'leads');
  });

  await pageOff.goto(
    `${baseUrlOff}/?view=world:world#token=${encodeURIComponent(journalOff.token)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await pageOff
    .locator('[data-testid="pier-world-root"]')
    .waitFor({ state: 'visible', timeout: 12_000 });
  await pageOff
    .locator('[data-testid="world-active-toggle"]')
    .waitFor({ state: 'visible', timeout: 12_000 });
  assert.equal(await pageOff.locator('[data-testid="world-leads-toggle"]').count(), 0);

  // Open More Menu -> zero landmark items should exist when optional extensions are OFF
  await pageOff.locator('[data-testid="world-more-menu"]').click();
  assert.equal(await pageOff.locator('[data-testid="world-menu-landmark-schedules"]').count(), 0);
  assert.equal(await pageOff.locator('[data-testid="world-menu-landmark-channels"]').count(), 0);
  assert.equal(await pageOff.locator('[data-testid="world-menu-landmark-usage"]').count(), 0);

  await pageOff.locator('[data-testid="world-open-capabilities"]').click();
  const capListOff = pageOff.locator('[data-testid="world-capabilities-list"]');
  await capListOff.waitFor({ state: 'visible' });
  assert.equal(
    await capListOff.locator('[data-cap-id="topology"]').getAttribute('data-active'),
    'false',
  );
  assert.equal(
    await capListOff.locator('[data-cap-id="schedules"]').getAttribute('data-active'),
    'false',
  );
  assert.equal(
    await capListOff.locator('[data-cap-id="channels"]').getAttribute('data-active'),
    'false',
  );
  assert.equal(
    await capListOff.locator('[data-cap-id="usage"]').getAttribute('data-active'),
    'false',
  );
  assert.equal(await capListOff.locator('[data-testid="world-borrowed-summaries"]').count(), 0);

  const overflowOff = await pageOff.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflowOff <= 2, `caps-off 390px mobile overflowed by ${overflowOff}px`);

  if (captureDir) {
    await pageOff.screenshot({ path: join(captureDir, 'caps-off-mobile-light-capabilities.png') });
  }
  await ctxOff.close();

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
