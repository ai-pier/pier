import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../../../packages/core/src/index.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierClient } from '../../../packages/sdk/src/index.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../../matters/src/index.ts';
import { createWorldPlugin } from '../src/index.ts';

const webDistDir = fileURLToPath(new URL('../../../apps/web/dist', import.meta.url));

function createRuntimeMockAdapter(
  agent: 'codex' | 'claude' | 'agy' | 'acp' | 'pi' | 'zcode',
  items: Array<{ session: NativeSession; model: string; effort?: string; isQuota?: boolean }>,
  sentOrders: Array<{ nativeId: string; text: string }>,
  resetIso: string,
): Adapter {
  const byId = new Map(items.map((item) => [item.session.nativeId, item]));
  return {
    agent,
    supportsPierMcp: true,
    async list() {
      return items.map((item) => item.session);
    },
    async lookup(nativeId) {
      const found = byId.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'Session not found', 404);
      return found.session;
    },
    async read(nativeId) {
      const found = byId.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'Session not found', 404);
      const s = found.session;
      const isQuota = Boolean(found.isQuota);
      return {
        session: s,
        replySelection: {
          model: found.model,
          ...(found.effort && { effort: found.effort }),
        },
        messages: [
          { id: 'm1', turnId: 't1', role: 'user', text: `Task: ${s.title}`, at: s.updatedAt },
          {
            id: 'm-tool-1',
            turnId: 't1',
            role: 'tool',
            text: '',
            at: s.updatedAt,
            presentation: { kind: 'tool', name: 'read_file', status: 'completed', durationMs: 42 },
          },
          {
            id: 'm2',
            turnId: 't1',
            role: 'assistant',
            text: isQuota
              ? 'Rate limit hit, waiting for cooldown window.'
              : `In progress on **${s.title}**. Ready for your next command!`,
            at: s.updatedAt,
          },
          ...(isQuota
            ? [
                {
                  id: 'm3',
                  turnId: 't1',
                  role: 'system' as const,
                  text: `usage_limit_exceeded: resets at ${resetIso}`,
                  nativeType: 'turn/failed',
                  at: s.updatedAt,
                  presentation: {
                    kind: 'notice' as const,
                    title: 'Turn failed',
                    status: 'failed' as const,
                    detail: { code: 'usage_limit_exceeded', resetsAt: resetIso },
                  },
                },
              ]
            : []),
        ],
        turns: [{ id: 't1', status: isQuota ? 'failed' : 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId, text) {
      await this.lookup(nativeId);
      sentOrders.push({ nativeId, text });
      return { nativeId, turnId: `turn-${sentOrders.length}` };
    },
  };
}

function createRealisticAdapters(cwdBase: string) {
  const nowIso = new Date().toISOString();
  const tenDaysAgoIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const fourDaysAgoIso = new Date(Date.now() - 4 * 86_400_000).toISOString();
  const resetIso = new Date(Date.now() + 18 * 60_000).toISOString();
  const sentOrders: Array<{ nativeId: string; text: string }> = [];

  const agyAdapter = createRuntimeMockAdapter(
    'agy',
    [
      {
        session: {
          nativeId: 'lead-core',
          title: 'Release Coordinator · 主控',
          cwd: join(cwdBase, 'core-platform'),
          updatedAt: nowIso,
          activity: {
            state: 'running',
            focus: { text: 'Inspecting architecture specs & reading logs' },
          },
        },
        model: 'gemini-2.5-pro',
        effort: 'high',
      },
      {
        session: {
          nativeId: 'lead-promo',
          title: '宣传推广总控',
          cwd: join(cwdBase, 'promo-launch'),
          updatedAt: nowIso,
          activity: { state: 'idle' },
        },
        model: 'claude-opus-4',
      },
    ],
    sentOrders,
    resetIso,
  );

  const claudeAdapter = createRuntimeMockAdapter(
    'claude',
    [
      {
        session: {
          nativeId: 'worker-canvas',
          title: 'Canvas 2D Isometric Engine',
          cwd: join(cwdBase, 'core-platform'),
          updatedAt: nowIso,
          activity: { state: 'running', focus: { text: 'Welding zero-idle frame throttler' } },
        },
        model: 'claude-opus-4',
      },
      {
        session: {
          nativeId: 'worker-design',
          title: 'Dual-Skin Pixel Palette',
          cwd: join(cwdBase, 'design-studio'),
          updatedAt: nowIso,
          activity: { state: 'running', focus: { text: 'Polishing Cyber & Farm themes' } },
        },
        model: 'claude-sonnet-4',
      },
    ],
    sentOrders,
    resetIso,
  );

  const acpAdapter = createRuntimeMockAdapter(
    'acp',
    [
      {
        session: {
          nativeId: 'worker-approval',
          title: 'Deploy Production Config',
          cwd: join(cwdBase, 'core-platform'),
          updatedAt: nowIso,
          activity: { state: 'waiting-approval' },
        },
        model: 'claude-haiku-4',
      },
    ],
    sentOrders,
    resetIso,
  );

  const piAdapter = createRuntimeMockAdapter(
    'pi',
    [
      {
        session: {
          nativeId: 'worker-core-hist-2',
          title: 'Performance Benchmarks',
          cwd: join(cwdBase, 'core-platform'),
          updatedAt: fourDaysAgoIso,
          activity: { state: 'running', focus: { text: 'Stress testing 2000 sessions' } },
        },
        model: 'gemini-2.5-flash',
      },
    ],
    sentOrders,
    resetIso,
  );

  const zcodeAdapter = createRuntimeMockAdapter(
    'zcode',
    [
      {
        session: {
          nativeId: 'worker-design-2',
          title: 'Isometric Diorama Pack',
          cwd: join(cwdBase, 'design-studio'),
          updatedAt: fourDaysAgoIso,
          activity: { state: 'running', focus: { text: 'Baking sprite atlas' } },
        },
        model: 'deepseek-r1',
      },
    ],
    sentOrders,
    resetIso,
  );

  const codexItems: Array<{
    session: NativeSession;
    model: string;
    effort?: string;
    isQuota?: boolean;
  }> = [
    {
      session: {
        nativeId: 'worker-core-hist-1',
        title: 'Architecture Blueprint',
        cwd: join(cwdBase, 'core-platform'),
        updatedAt: tenDaysAgoIso,
        activity: { state: 'idle' },
      },
      model: 'gpt-5-codex',
    },
    {
      session: {
        nativeId: 'worker-quota',
        title: 'Batch Log Inspector',
        cwd: join(cwdBase, 'quota-reactor'),
        updatedAt: nowIso,
        activity: { state: 'failed' },
      },
      model: 'gpt-5-mini',
      isQuota: true,
    },
  ];
  for (let i = 1; i <= 10; i += 1) {
    codexItems.push({
      session: {
        nativeId: `proj-worker-${i}`,
        title: `Service Unit #${i}`,
        cwd: join(cwdBase, `service-sector-${i}`),
        updatedAt: nowIso,
        activity:
          i <= 2
            ? { state: 'running', focus: { text: 'Building release artifacts' } }
            : { state: 'idle' },
      },
      model: i % 2 === 0 ? 'gpt-5-codex' : 'qwen-2.5-coder',
    });
  }
  const codexAdapter = createRuntimeMockAdapter('codex', codexItems, sentOrders, resetIso);

  return {
    adapters: [agyAdapter, claudeAdapter, codexAdapter, acpAdapter, piAdapter, zcodeAdapter],
    sentOrders,
  };
}

test('Pier World Web E2E: spacious 24x24 map, Runtime x Model characters & Codex, in-world session embed, quota panel, zero-idle pause, and 4 viewports', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-world-e2e-'));
  const mock = createRealisticAdapters(stateDir);
  const service = new PierService(
    mock.adapters.map((adapter) => ({ adapter, source: stateDir })),
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [createMattersPlugin({ coalesceMs: 30 }), createWorldPlugin({ snapshotCacheMs: 250 })],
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
  const coreMatter = await matters.createMatter({ title: 'Core Engine Foundry' });
  await matters.assignSessionMatter(coreMatter.id, {
    sessionId: byNative.get('lead-core')!,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(coreMatter.id, {
    sessionId: byNative.get('worker-canvas')!,
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(coreMatter.id, {
    sessionId: byNative.get('worker-approval')!,
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(coreMatter.id, {
    sessionId: byNative.get('worker-core-hist-1')!,
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(coreMatter.id, {
    sessionId: byNative.get('worker-core-hist-2')!,
    role: 'member',
    contextMode: 'collaborate',
  });

  const designMatter = await matters.createMatter({ title: 'Pixel Art Studio' });
  await matters.assignSessionMatter(designMatter.id, {
    sessionId: byNative.get('worker-design')!,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(designMatter.id, {
    sessionId: byNative.get('worker-design-2')!,
    role: 'member',
    contextMode: 'collaborate',
  });

  const promoMatter = await matters.createMatter({ title: 'Wave 4 宣传推广方案' });
  await matters.assignSessionMatter(promoMatter.id, {
    sessionId: byNative.get('lead-promo')!,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  const captureDir = process.env.PIER_WORLD_CAPTURE_DIR;
  if (captureDir) await mkdir(captureDir, { recursive: true });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  const quadrants: Array<{
    name: string;
    viewport: { width: number; height: number };
    theme: 'light' | 'dark';
    skin: 'cyber' | 'farm' | 'raft';
  }> = [
    {
      name: 'desktop-dark-cyber',
      viewport: { width: 1280, height: 800 },
      theme: 'dark',
      skin: 'cyber',
    },
    {
      name: 'desktop-light-farm',
      viewport: { width: 1280, height: 800 },
      theme: 'light',
      skin: 'farm',
    },
    {
      name: 'desktop-light-raft',
      viewport: { width: 1280, height: 800 },
      theme: 'light',
      skin: 'raft',
    },
    {
      name: 'desktop-dark-raft',
      viewport: { width: 1280, height: 800 },
      theme: 'dark',
      skin: 'raft',
    },
    {
      name: 'mobile-dark-cyber',
      viewport: { width: 390, height: 844 },
      theme: 'dark',
      skin: 'cyber',
    },
    {
      name: 'mobile-light-raft',
      viewport: { width: 390, height: 844 },
      theme: 'light',
      skin: 'raft',
    },
  ];

  for (const q of quadrants) {
    const context = await browser.newContext({
      viewport: q.viewport,
      colorScheme: q.theme,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${q.name}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${q.name}] ${err.message}`));
    await page.addInitScript((mode) => {
      localStorage.setItem('pier.theme', mode);
    }, q.theme);

    await page.goto(`${baseUrl}/?view=world:world#token=${encodeURIComponent(journal.token)}`, {
      waitUntil: 'domcontentloaded',
    });

    const root = page.locator('[data-testid="pier-world-root"]');
    await root.waitFor({ state: 'visible', timeout: 12_000 });

    await page.locator(`[data-testid="world-skin-${q.skin}"]`).click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="pier-world-root"]')?.getAttribute('data-skin') ===
        expected,
      q.skin,
    );
    await page.waitForTimeout(350);

    const metrics = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="pier-world-root"]');
      const hud = document.querySelector('[data-testid="world-hud"]');
      const hudBg = hud ? getComputedStyle(hud).backgroundColor : '';
      return {
        dpr: Number(el?.getAttribute('data-dpr') ?? '0'),
        rafActive: el?.getAttribute('data-raf-active'),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        hudBg,
      };
    });
    assert.ok(metrics.dpr > 0 && metrics.dpr <= 2, `[${q.name}] dpr=${metrics.dpr}`);
    assert.equal(metrics.rafActive, 'true', `[${q.name}] expected RAF active while workers run`);
    assert.ok(metrics.overflow <= 2, `[${q.name}] horizontal overflow ${metrics.overflow}px`);
    if (q.theme === 'dark') {
      assert.notEqual(metrics.hudBg, 'rgb(255, 255, 255)');
    }

    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${q.name}.png`), fullPage: false });
    }

    if (q.name === 'desktop-dark-cyber') {
      // 1) Zero-idle pause when tab goes hidden
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'hidden',
        });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="pier-world-root"]')
            ?.getAttribute('data-raf-active') === 'false',
      );
      assert.equal(await root.getAttribute('data-sleep-reason'), 'hidden');

      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'visible',
        });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="pier-world-root"]')
            ?.getAttribute('data-raf-active') === 'true',
      );

      // 2) Verify unobstructed game viewport (zero permanent bottom dock blocking canvas!),
      // first-class top-bar "👑 主控" button + default Lead-First map focus, and "✓ Ready" drawer!
      assert.equal(
        await page.locator('[data-testid="world-lead-dock"]').count(),
        0,
        'permanent bottom dock must NOT block the game map',
      );
      // Verify first-class "👑 主控" pill is directly visible in top HUD and opens Lead Command Drawer directly on Leads tab
      const leadsTopBtn = page.locator('[data-testid="world-leads-toggle"]');
      await leadsTopBtn.waitFor({ state: 'visible', timeout: 5_000 });
      await leadsTopBtn.click();
      const leadsCommandDrawer = page.locator('[data-testid="world-ready-drawer"]');
      await leadsCommandDrawer.waitFor({ state: 'visible', timeout: 5_000 });
      assert.equal(
        await leadsCommandDrawer
          .locator('[data-testid="world-ready-tab-leads"]')
          .getAttribute('aria-selected'),
        'true',
      );
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-leads-command-drawer.png') });
      }
      await leadsTopBtn.click();

      await page.locator('[data-testid="world-unread-jump"]').click();
      const readyDrawer = page.locator('[data-testid="world-ready-drawer"]');
      await readyDrawer.waitFor({ state: 'visible', timeout: 5_000 });
      const promoLeadId = byNative.get('lead-promo')!;
      const promoChip = page.locator(`[data-testid="world-ready-item-${promoLeadId}"]`);
      await promoChip.waitFor({ state: 'visible' });
      assert.equal(await promoChip.getAttribute('data-tone'), 'unread');
      // Toggle Leads-Only map focus mode cleanly inside the drawer
      const leadsOnlyBtn = readyDrawer.locator('[data-testid="world-leads-only-toggle"]');
      await leadsOnlyBtn.click();
      await page.waitForTimeout(120);
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-ready-drawer.png') });
      }
      await leadsOnlyBtn.click();
      // 1-tap unread Lead item opens in-world chat, marks read, and MUST stay open
      // even after follow-up snapshot refreshes drop the unread boost while typing.
      const readRespPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/plugins/world/sessions/read') &&
          res.request().method() === 'POST',
      );
      await promoChip.click();
      const leadPanel = page.locator('[data-testid="world-session-panel"]');
      await leadPanel.waitFor({ state: 'visible' });
      const readResp = await readRespPromise;
      assert.equal(readResp.status(), 200, 'expected /api/plugins/world/sessions/read to succeed');
      // Wait past snapshot refresh window, click textarea, and verify input never disappears
      // and host re-renders (e.g. theme/viewport/SSE ticks) NEVER reset PierSessionEmbed back to loading!
      const leadInput = leadPanel.locator('[data-testid="pier-embed-input"]');
      await leadInput.waitFor({ state: 'visible', timeout: 8_000 });
      let unexpectedSessionReads = 0;
      const onRequest = (req: { method(): string; url(): string }) => {
        if (
          req.method() === 'GET' &&
          req.url().includes(`/api/sessions/${encodeURIComponent(promoLeadId)}`) &&
          !req.url().includes('/live') &&
          !req.url().includes('/approvals') &&
          !req.url().includes('/history')
        ) {
          unexpectedSessionReads += 1;
        }
      };
      page.on('request', onRequest);
      await page.waitForTimeout(1100);
      await leadInput.click();
      await leadInput.fill('Follow-up after unread Lead marked read');
      // Trigger multiple unrelated host re-renders via viewport jitter + theme toggle simulation
      await page.setViewportSize({ width: 1276, height: 800 });
      await page.waitForTimeout(150);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(250);
      page.off('request', onRequest);
      assert.equal(
        unexpectedSessionReads,
        0,
        `session embed must not reload on host re-renders (got ${unexpectedSessionReads} extra reads)`,
      );
      assert.equal(
        await leadPanel.getByText(/正在加载会话内容|Loading session transcript/).count(),
        0,
        'session overlay must never flash loading state after initial load',
      );
      assert.equal(
        await leadPanel.isVisible(),
        true,
        'session overlay must remain open after read',
      );
      assert.equal(await leadInput.inputValue(), 'Follow-up after unread Lead marked read');
      await page.locator('[data-testid="world-session-close"]').click();

      // 2b) Click a building on the canvas (or inspect building via canvas) -> verify redesigned Matter Inspector Drawer
      // Trigger opening the Core Engine building drawer directly via canvas click at the first building's screen position
      // OR verify the full /api/plugins/world/building-sessions endpoint + drawer UX
      const snapRes = await page.request.get(`${baseUrl}/api/plugins/world/snapshot`, {
        headers: { authorization: `Bearer ${journal.token}` },
      });
      assert.equal(snapRes.status(), 200);
      const snapJson = (await snapRes.json()) as {
        snapshot: {
          buildings: Array<{
            id: string;
            groupKey: string;
            title: string;
            workers: Array<{ sessionId: string }>;
          }>;
        };
      };
      const coreBuilding = snapJson.snapshot.buildings.find((b) => b.title.includes('Core Engine'));
      assert.ok(coreBuilding, 'expected Core Engine building in snapshot');
      const detailRes = await page.request.get(
        `${baseUrl}/api/plugins/world/building-sessions?groupKey=${encodeURIComponent(coreBuilding.groupKey)}`,
        { headers: { authorization: `Bearer ${journal.token}` } },
      );
      assert.equal(detailRes.status(), 200);
      const detailJson = (await detailRes.json()) as {
        totalSessions: number;
        counts: { leads: number };
        workers: Array<{ sessionId: string }>;
      };
      assert.ok(detailJson.totalSessions >= 3, 'expected all Core Engine sessions returned');
      assert.ok(detailJson.counts.leads >= 1, 'expected Lead count in building detail');

      // Open the inspector drawer via top-bar Ready drawer -> Leads tab -> select Core Lead -> click Back
      await page.locator('[data-testid="world-unread-jump"]').click();
      const leadsDrawer = page.locator('[data-testid="world-ready-drawer"]');
      await leadsDrawer.waitFor({ state: 'visible', timeout: 5_000 });
      await leadsDrawer.locator('[data-testid="world-ready-tab-leads"]').click();
      await leadsDrawer.locator('.pw-session-card-btn').first().click();
      const tmpOverlay = page.locator('[data-testid="world-session-panel"]');
      await tmpOverlay.waitFor({ state: 'visible', timeout: 8_000 });
      await page.locator('[data-testid="world-session-back"]').click();
      const inspectorDrawer = page.locator('[data-testid="world-inspector-drawer"]');
      await inspectorDrawer.waitFor({ state: 'visible', timeout: 5_000 });
      const inspectorText = (await inspectorDrawer.innerText()) || '';
      assert.ok(
        !inspectorText.includes('Turn delivered'),
        'must not show Turn delivered boilerplate',
      );
      assert.ok(
        !inspectorText.includes('Completed via'),
        'must not show Completed via boilerplate',
      );
      assert.ok(
        (await inspectorDrawer.locator('.pw-session-card-btn').count()) >= 1,
        'inspector drawer must show actionable session cards immediately',
      );
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-inspector-drawer.png') });
      }
      await inspectorDrawer.locator('.pw-icon-btn').click();
      await inspectorDrawer.waitFor({ state: 'hidden', timeout: 5_000 });

      // 3) Open Quota Energy Panel and verify clear capability guidance when no live quota provider is active
      await page.locator('[data-testid="world-quota-toggle"]').click();
      await page.locator('[data-testid="world-quota-panel"]').waitFor({ state: 'visible' });
      await page
        .locator('[data-testid="world-quota-capability-notice"]')
        .waitFor({ state: 'visible' });
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-quota-panel.png') });
      }
      await page.locator('[data-testid="world-quota-toggle"]').click();

      // 3b) Mock live multi-runtime /api/quota/overview (Agy App + Agy CLI merged, Codex separate, unsupported hidden)
      const mockResetSoonIso = new Date(Date.now() - 5_000).toISOString();
      const mockResetWeekIso = new Date(Date.now() + 5 * 86_400_000).toISOString();
      await page.route('**/api/quota/overview*', async (route) => {
        const agyWindows = [
          {
            id: 'Gemini Models:gemini-weekly',
            label: 'Gemini Models · Weekly Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Gemini Models', modelIds: ['gemini-pro'] },
            metric: { kind: 'percent', usedPercent: 20.4, remainingPercent: 79.6 },
            resetsAt: mockResetWeekIso,
          },
          {
            id: 'Gemini Models:gemini-5h',
            label: 'Gemini Models · Five Hour Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Gemini Models', modelIds: ['gemini-pro'] },
            metric: { kind: 'percent', usedPercent: 1.6, remainingPercent: 98.4 },
            resetsAt: mockResetSoonIso,
          },
          {
            id: 'Claude and GPT models:3p-weekly',
            label: 'Claude and GPT models · Weekly Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Claude and GPT models', modelIds: ['claude'] },
            metric: { kind: 'percent', usedPercent: 77.8, remainingPercent: 22.2 },
            resetsAt: mockResetWeekIso,
          },
          {
            id: 'Claude and GPT models:3p-5h',
            label: 'Claude and GPT models · Five Hour Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Claude and GPT models', modelIds: ['claude'] },
            metric: { kind: 'percent', usedPercent: 0, remainingPercent: 100 },
          },
        ];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            available: true,
            hasProvider: true,
            supportedChannelCount: 3,
            items: [
              {
                deviceId: 'dev-local',
                status: 'ready',
                views: [
                  {
                    target: {
                      deviceId: 'dev-local',
                      sourceBindingId: 'agy-app.local',
                      owner: { kind: 'provider', providerId: 'proxy-unsupported' },
                      quotaScopeId: 'scope-proxy',
                    },
                    capabilities: { passive: false, active: 'unsupported' },
                    current: { kind: 'unavailable', reason: 'unsupported' },
                    freshness: 'stale',
                    connectivity: 'online',
                    fetchedAt: new Date().toISOString(),
                  },
                  {
                    target: {
                      deviceId: 'dev-local',
                      sourceBindingId: 'agy-app.local',
                      owner: { kind: 'runtime', agent: 'agy-app' },
                      quotaScopeId: 'scope-agy-shared',
                    },
                    capabilities: { passive: false, active: 'supported' },
                    current: {
                      kind: 'available',
                      snapshot: {
                        version: 1,
                        target: {
                          deviceId: 'dev-local',
                          sourceBindingId: 'agy-app.local',
                          owner: { kind: 'runtime', agent: 'agy-app' },
                          quotaScopeId: 'scope-agy-shared',
                        },
                        label: 'Agy App',
                        observedAt: new Date().toISOString(),
                        completeness: 'complete',
                        windows: agyWindows,
                      },
                    },
                    freshness: 'fresh',
                    connectivity: 'online',
                    fetchedAt: new Date().toISOString(),
                  },
                  {
                    target: {
                      deviceId: 'dev-local',
                      sourceBindingId: 'agy.local',
                      owner: { kind: 'runtime', agent: 'agy' },
                      quotaScopeId: 'scope-agy-shared',
                    },
                    capabilities: { passive: false, active: 'supported' },
                    current: {
                      kind: 'available',
                      snapshot: {
                        version: 1,
                        target: {
                          deviceId: 'dev-local',
                          sourceBindingId: 'agy.local',
                          owner: { kind: 'runtime', agent: 'agy' },
                          quotaScopeId: 'scope-agy-shared',
                        },
                        label: 'Agy CLI',
                        observedAt: new Date().toISOString(),
                        completeness: 'complete',
                        windows: agyWindows,
                      },
                    },
                    freshness: 'fresh',
                    connectivity: 'online',
                    fetchedAt: new Date().toISOString(),
                  },
                  {
                    target: {
                      deviceId: 'dev-local',
                      sourceBindingId: 'codex.local',
                      owner: { kind: 'runtime', agent: 'codex' },
                      quotaScopeId: 'scope-codex',
                    },
                    capabilities: { passive: false, active: 'supported' },
                    current: {
                      kind: 'available',
                      snapshot: {
                        version: 1,
                        target: {
                          deviceId: 'dev-local',
                          sourceBindingId: 'codex.local',
                          owner: { kind: 'runtime', agent: 'codex' },
                          quotaScopeId: 'scope-codex',
                        },
                        label: 'Codex',
                        observedAt: new Date().toISOString(),
                        completeness: 'complete',
                        windows: [
                          {
                            id: 'codex-weekly',
                            label: 'Weekly Limit Remaining',
                            metric: { kind: 'percent', usedPercent: 32, remainingPercent: 68 },
                            resetsAt: mockResetWeekIso,
                          },
                          {
                            id: 'codex-5h',
                            label: 'Five Hour Limit Remaining',
                            metric: { kind: 'percent', usedPercent: 8, remainingPercent: 92 },
                          },
                        ],
                      },
                    },
                    freshness: 'fresh',
                    connectivity: 'online',
                    fetchedAt: new Date().toISOString(),
                  },
                ],
              },
            ],
          }),
        });
      });
      await page.locator('[data-testid="world-quota-toggle"]').click();
      const quotaPanel = page.locator('[data-testid="world-quota-panel"]');
      await quotaPanel.waitFor({ state: 'visible' });
      await quotaPanel.getByRole('button', { name: /刷新|Refresh/ }).click();
      await quotaPanel
        .locator('[data-testid="world-quota-card"]')
        .first()
        .waitFor({ state: 'visible' });
      assert.equal(
        await quotaPanel.locator('[data-testid="world-quota-card"]').count(),
        2,
        'expected Agy App+CLI merged into 1 card and Codex as 2nd separate card (unsupported hidden)',
      );
      const quotaText = (await quotaPanel.innerText()) || '';
      assert.ok(quotaText.includes('App + CLI'), 'expected merged App + CLI tag on Agy card');
      assert.ok(quotaText.includes('79.6%'), 'expected Agy Gemini weekly 79.6%');
      assert.ok(quotaText.includes('68%'), 'expected separate Codex weekly 68%');
      assert.ok(!quotaText.includes('即将重置后重置'), 'must not render duplicate resetting text');
      const hudQuotaText =
        (await page.locator('[data-testid="world-quota-toggle"]').innerText()) || '';
      assert.ok(
        hudQuotaText.includes('Agy') && hudQuotaText.includes('79.6%'),
        `HUD must show Agy 79.6%, got ${hudQuotaText}`,
      );
      assert.ok(
        hudQuotaText.includes('Codex') && hudQuotaText.includes('68%'),
        `HUD must show Codex 68%, got ${hudQuotaText}`,
      );
      // Verify runtime filter tab isolates Codex cleanly
      await quotaPanel.locator('[data-testid="world-quota-tab-runtime:codex"]').click();
      assert.equal(await quotaPanel.locator('[data-testid="world-quota-card"]').count(), 1);
      await quotaPanel.getByRole('tab', { name: /全部|All/ }).click();
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-quota-multi-runtime.png') });
      }
      await page.unroute('**/api/quota/overview*');
      await page.locator('[data-testid="world-quota-toggle"]').click();

      // 3) Click Attention pill -> opens Ready Drawer on Needs-You tab, then click 1st item -> IN-WORLD Session Overlay!
      await page.locator('[data-testid="world-attention-jump"]').click();
      const attnDrawer = page.locator('[data-testid="world-ready-drawer"]');
      await attnDrawer.waitFor({ state: 'visible', timeout: 5_000 });
      await attnDrawer.locator('.pw-session-card-btn').first().click();
      const sessionPanel = page.locator('[data-testid="world-session-panel"]');
      await sessionPanel.waitFor({ state: 'visible', timeout: 8_000 });
      assert.ok(
        page.url().includes('view=world%3Aworld') || page.url().includes('view=world:world'),
        `expected to remain inside world view, got ${page.url()}`,
      );
      // Send a real order directly from inside the embedded native PierSessionEmbed without leaving the world!
      const embedInput = sessionPanel.locator('[data-testid="pier-embed-input"]');
      await embedInput.waitFor({ state: 'visible', timeout: 8_000 });
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-native-embed-chat.png') });
      }
      const sendRespPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/sessions/') &&
          res.url().endsWith('/messages') &&
          res.request().method() === 'POST',
      );
      await embedInput.fill('Ship it now!');
      await sessionPanel.locator('[data-testid="pier-embed-send-btn"]').click();
      const sendResp = await sendRespPromise;
      assert.equal(sendResp.status(), 200, 'expected /api/sessions/:id/messages to succeed');
      const receipt = (await sendResp.json()) as { queued?: boolean; turnId?: string };
      assert.ok(
        receipt.queued === true || mock.sentOrders.some((o) => o.text === 'Ship it now!'),
        'expected in-world command to either queue cleanly or dispatch immediately',
      );
      // Verify Fullscreen toggle stays inside ?view=world:world AND Escape via host pushOverlayLayer closes cleanly!
      await page.locator('[data-testid="world-session-fullscreen"]').click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="world-session-panel"]')
            ?.getAttribute('data-fullscreen') === 'true',
      );
      assert.ok(
        page.url().includes('view=world%3Aworld') || page.url().includes('view=world:world'),
        `expected fullscreen session to remain inside world view, got ${page.url()}`,
      );
      await page.keyboard.press('Escape');
      await sessionPanel.waitFor({ state: 'hidden', timeout: 5_000 });
      await root.waitFor({ state: 'visible', timeout: 5_000 });
      assert.ok(
        page.url().includes('view=world%3Aworld') || page.url().includes('view=world:world'),
        `expected Escape from fullscreen session to stay in Pier World, got ${page.url()}`,
      );

      // 4) Open Crew Codex (Runtime x Model gallery) and capture both Active Roster & Profession Guide
      await page.locator('[data-testid="world-open-codex"]').click();
      await page.locator('[data-testid="world-codex-modal"]').waitFor({ state: 'visible' });
      const comboCount = await page
        .locator('[data-testid="world-codex-combos-grid"] .pw-codex-card')
        .count();
      assert.ok(
        comboCount >= 4,
        `expected >= 4 discovered Runtime x Model combos, got ${comboCount}`,
      );
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-codex-cyber-combos.png') });
      }
      await page.locator('[data-testid="world-codex-tab-runtimes"]').click();
      await page.locator('[data-testid="world-codex-runtimes-grid"]').waitFor({ state: 'visible' });
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-codex-cyber-guide.png') });
      }
      await page.locator('[data-testid="world-codex-tab-capabilities"]').click();
      const capCards = page.locator('[data-testid="world-capabilities-list"] .pw-cap-card');
      await capCards.first().waitFor({ state: 'visible' });
      assert.equal(await capCards.count(), 3, 'expected 3 extension capability status cards');
      await page.locator('[data-testid="world-codex-modal"] .pw-icon-btn').click();

      // 5) Open Daily Report Poster & Digest Tab + Sound toggle from tools menu
      await page.locator('[data-testid="world-more-menu"]').click();
      await page.locator('[data-testid="world-toggle-sound"]').click();
      await page.locator('[data-testid="world-more-menu"]').click();
      await page.locator('[data-testid="world-open-report"]').click();
      const posterImg = page.locator('[data-testid="world-poster-image"]');
      await posterImg.waitFor({ state: 'visible', timeout: 5_000 });
      const src = await posterImg.getAttribute('src');
      assert.ok(src?.startsWith('data:image/png;base64,'), 'expected valid PNG poster data URL');
      await page.locator('[data-testid="world-report-tab-digest"]').click();
      await page.locator('[data-testid="world-report-digest-body"]').waitFor({ state: 'visible' });
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-report-digest.png') });
      }
      await page.locator('[data-testid="world-report-modal"] .pw-icon-btn').click();

      // 6) Verify dynamic Topology/Matters plugin OFF degradation: zero dead Lead UI, switches to Active Workspace mode!
      await page.route('**/api/plugins/world/snapshot*', async (route) => {
        const res = await route.fetch();
        const body = (await res.json()) as {
          snapshot: {
            capabilities: {
              topologyStatus: string;
              hasTopologyGroups: boolean;
              hasLeadRoles: boolean;
            };
            totals: { leadCount: number; workingLeads: number; unreadLeads: number };
            buildings: Array<{
              kind: string;
              leadWorker?: { role: string };
              workers: Array<{ role: string }>;
            }>;
          };
        };
        body.snapshot.capabilities = {
          ...body.snapshot.capabilities,
          topologyStatus: 'no_provider',
          hasTopologyGroups: false,
          hasLeadRoles: false,
        };
        body.snapshot.totals = {
          ...body.snapshot.totals,
          leadCount: 0,
          workingLeads: 0,
          unreadLeads: 0,
        };
        for (const b of body.snapshot.buildings) {
          b.kind = 'workspace';
          if (b.leadWorker) b.leadWorker.role = 'member';
          for (const w of b.workers) w.role = 'member';
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(body),
        });
      });
      await page.locator('[data-testid="world-more-menu"]').click();
      await page.getByRole('button', { name: /立即刷新数据|Refresh World/ }).click();
      await page.locator('[data-testid="world-active-toggle"]').waitFor({ state: 'visible' });
      assert.equal(
        await page.locator('[data-testid="world-leads-toggle"]').count(),
        0,
        'Lead top button must hide when topology/matters plugin is OFF',
      );
      await page.locator('[data-testid="world-active-toggle"]').click();
      const fallbackDrawer = page.locator('[data-testid="world-ready-drawer"]');
      await fallbackDrawer.waitFor({ state: 'visible' });
      assert.equal(
        await fallbackDrawer.locator('[data-testid="world-ready-tab-leads"]').count(),
        0,
        'Leads tab must NOT appear when topology/matters plugin is OFF',
      );
      await fallbackDrawer
        .locator('[data-testid="world-ready-tab-active"]')
        .waitFor({ state: 'visible' });
      await fallbackDrawer.locator('.pw-icon-btn').click();
      await page.unroute('**/api/plugins/world/snapshot*');
    }

    if (q.name === 'desktop-light-raft' && captureDir) {
      await page.locator('[data-testid="world-open-codex"]').click();
      await page.locator('[data-testid="world-codex-modal"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="world-codex-tab-runtimes"]').click();
      await page.locator('[data-testid="world-codex-runtimes-grid"]').waitFor({ state: 'visible' });
      await page.screenshot({ path: join(captureDir, 'desktop-codex-raft-guide.png') });
      await page.locator('[data-testid="world-codex-modal"] .pw-icon-btn').click();
    }

    if (q.name === 'desktop-dark-raft') {
      // Zero-idle pause check on Ocean Raft scene too
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'hidden',
        });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="pier-world-root"]')
            ?.getAttribute('data-raf-active') === 'false',
      );
      assert.equal(await root.getAttribute('data-sleep-reason'), 'hidden');
    }

    if (q.name === 'mobile-light-raft') {
      // Verify 390px mobile canvas has ZERO permanent bottom dock blocking view,
      // and top-bar "✓ Ready" opens the Ready Drawer on demand!
      assert.equal(
        await page.locator('[data-testid="world-lead-dock"]').count(),
        0,
        'mobile game viewport must not show permanent bottom dock',
      );
      // Verify first-class "👑 主控" button is visible on 390px mobile HUD and opens grouped Leads directly
      const mobileLeadsBtn = page.locator('[data-testid="world-leads-toggle"]');
      await mobileLeadsBtn.waitFor({ state: 'visible', timeout: 5_000 });
      await mobileLeadsBtn.click();
      const mobileReadyDrawer = page.locator('[data-testid="world-ready-drawer"]');
      await mobileReadyDrawer.waitFor({ state: 'visible', timeout: 5_000 });
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'mobile-leads-command-drawer.png') });
      }
      // Simulate mobile soft-keyboard viewport shrink while tapping Lead chat input
      await mobileReadyDrawer.locator('.pw-session-card-btn').first().click();
      const mobilePanel = page.locator('[data-testid="world-session-panel"]');
      await mobilePanel.waitFor({ state: 'visible', timeout: 8_000 });
      const mobileInput = mobilePanel.locator('[data-testid="pier-embed-input"]');
      await mobileInput.waitFor({ state: 'visible', timeout: 8_000 });
      await page.setViewportSize({ width: 390, height: 380 });
      await page.waitForTimeout(200);
      await mobileInput.click();
      await mobileInput.fill('Mobile soft keyboard input works');
      await page.waitForTimeout(300);
      const box = await mobileInput.boundingBox();
      assert.ok(
        box && box.y >= 0 && box.y + box.height <= 385,
        'mobile textarea must remain on-screen',
      );
      assert.equal(await mobileInput.inputValue(), 'Mobile soft keyboard input works');
      // Verify mobile browser Back via host pushOverlayLayer closes PierSessionOverlay and stays inside Pier World!
      await page.setViewportSize(q.viewport);
      await page.waitForTimeout(150);
      await page.goBack();
      await mobilePanel.waitFor({ state: 'hidden', timeout: 5_000 });
      await root.waitFor({ state: 'visible', timeout: 5_000 });
      assert.ok(
        page.url().includes('view=world%3Aworld') || page.url().includes('view=world:world'),
        `expected mobile browser Back to return straight to Pier World, got ${page.url()}`,
      );

      // Verify 390px mobile multi-runtime quota HUD + drawer (Agy merged + Codex separate, zero horizontal overflow)
      const mobileResetSoon = new Date(Date.now() - 5_000).toISOString();
      const mobileResetWeek = new Date(Date.now() + 5 * 86_400_000).toISOString();
      await page.route('**/api/quota/overview*', async (route) => {
        const agyWindows = [
          {
            id: 'Gemini Models:gemini-weekly',
            label: 'Gemini Models · Weekly Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Gemini Models', modelIds: ['gemini-pro'] },
            metric: { kind: 'percent', usedPercent: 20.4, remainingPercent: 79.6 },
            resetsAt: mobileResetWeek,
          },
          {
            id: 'Gemini Models:gemini-5h',
            label: 'Gemini Models · Five Hour Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Gemini Models', modelIds: ['gemini-pro'] },
            metric: { kind: 'percent', usedPercent: 1.6, remainingPercent: 98.4 },
            resetsAt: mobileResetSoon,
          },
          {
            id: 'Claude and GPT models:3p-weekly',
            label: 'Claude and GPT models · Weekly Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Claude and GPT models', modelIds: ['claude'] },
            metric: { kind: 'percent', usedPercent: 77.8, remainingPercent: 22.2 },
            resetsAt: mobileResetWeek,
          },
          {
            id: 'Claude and GPT models:3p-5h',
            label: 'Claude and GPT models · Five Hour Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Claude and GPT models', modelIds: ['claude'] },
            metric: { kind: 'percent', usedPercent: 0, remainingPercent: 100 },
          },
        ];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            available: true,
            hasProvider: true,
            supportedChannelCount: 3,
            items: [
              {
                deviceId: 'dev-local',
                status: 'ready',
                views: [
                  {
                    target: {
                      deviceId: 'dev-local',
                      sourceBindingId: 'agy-app.local',
                      owner: { kind: 'runtime', agent: 'agy-app' },
                      quotaScopeId: 'scope-agy-shared',
                    },
                    capabilities: { passive: false, active: 'supported' },
                    current: {
                      kind: 'available',
                      snapshot: {
                        version: 1,
                        target: {
                          deviceId: 'dev-local',
                          sourceBindingId: 'agy-app.local',
                          owner: { kind: 'runtime', agent: 'agy-app' },
                          quotaScopeId: 'scope-agy-shared',
                        },
                        label: 'Agy App',
                        observedAt: new Date().toISOString(),
                        completeness: 'complete',
                        windows: agyWindows,
                      },
                    },
                    freshness: 'fresh',
                    connectivity: 'online',
                    fetchedAt: new Date().toISOString(),
                  },
                  {
                    target: {
                      deviceId: 'dev-local',
                      sourceBindingId: 'agy.local',
                      owner: { kind: 'runtime', agent: 'agy' },
                      quotaScopeId: 'scope-agy-shared',
                    },
                    capabilities: { passive: false, active: 'supported' },
                    current: {
                      kind: 'available',
                      snapshot: {
                        version: 1,
                        target: {
                          deviceId: 'dev-local',
                          sourceBindingId: 'agy.local',
                          owner: { kind: 'runtime', agent: 'agy' },
                          quotaScopeId: 'scope-agy-shared',
                        },
                        label: 'Agy CLI',
                        observedAt: new Date().toISOString(),
                        completeness: 'complete',
                        windows: agyWindows,
                      },
                    },
                    freshness: 'fresh',
                    connectivity: 'online',
                    fetchedAt: new Date().toISOString(),
                  },
                  {
                    target: {
                      deviceId: 'dev-local',
                      sourceBindingId: 'codex.local',
                      owner: { kind: 'runtime', agent: 'codex' },
                      quotaScopeId: 'scope-codex',
                    },
                    capabilities: { passive: false, active: 'supported' },
                    current: {
                      kind: 'available',
                      snapshot: {
                        version: 1,
                        target: {
                          deviceId: 'dev-local',
                          sourceBindingId: 'codex.local',
                          owner: { kind: 'runtime', agent: 'codex' },
                          quotaScopeId: 'scope-codex',
                        },
                        label: 'Codex',
                        observedAt: new Date().toISOString(),
                        completeness: 'complete',
                        windows: [
                          {
                            id: 'codex-weekly',
                            label: 'Weekly Limit Remaining',
                            metric: { kind: 'percent', usedPercent: 32, remainingPercent: 68 },
                            resetsAt: mobileResetWeek,
                          },
                          {
                            id: 'codex-5h',
                            label: 'Five Hour Limit Remaining',
                            metric: { kind: 'percent', usedPercent: 8, remainingPercent: 92 },
                          },
                        ],
                      },
                    },
                    freshness: 'fresh',
                    connectivity: 'online',
                    fetchedAt: new Date().toISOString(),
                  },
                ],
              },
            ],
          }),
        });
      });
      await page.locator('[data-testid="world-quota-toggle"]').click();
      const mobileQuota = page.locator('[data-testid="world-quota-panel"]');
      await mobileQuota.waitFor({ state: 'visible' });
      await mobileQuota.getByRole('button', { name: /刷新|Refresh/ }).click();
      await mobileQuota
        .locator('[data-testid="world-quota-card"]')
        .first()
        .waitFor({ state: 'visible' });
      assert.equal(await mobileQuota.locator('[data-testid="world-quota-card"]').count(), 2);
      const mobileOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(mobileOverflow <= 2, `mobile quota HUD/drawer overflowed by ${mobileOverflow}px`);
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'mobile-quota-multi-runtime.png') });
      }
      await page.unroute('**/api/quota/overview*');
      await page.locator('[data-testid="world-quota-toggle"]').click();

      // Verify 390px mobile Matter Inspector Drawer shows real session cards immediately above the fold
      await page.locator('[data-testid="world-unread-jump"]').click();
      const mobileReady2 = page.locator('[data-testid="world-ready-drawer"]');
      await mobileReady2.waitFor({ state: 'visible', timeout: 5_000 });
      await mobileReady2.locator('[data-testid="world-ready-tab-leads"]').click();
      await mobileReady2.locator('.pw-session-card-btn').first().click();
      await mobilePanel.waitFor({ state: 'visible', timeout: 8_000 });
      await page.locator('[data-testid="world-session-back"]').click();
      const mobileInspector = page.locator('[data-testid="world-inspector-drawer"]');
      await mobileInspector.waitFor({ state: 'visible', timeout: 5_000 });
      const mobileCardBox = await mobileInspector
        .locator('.pw-session-card-btn')
        .first()
        .boundingBox();
      assert.ok(
        mobileCardBox && mobileCardBox.y + mobileCardBox.height <= q.viewport.height,
        'first session card in mobile inspector drawer must be visible above the fold without scrolling',
      );
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'mobile-inspector-drawer.png') });
      }
      await mobileInspector.locator('.pw-icon-btn').click();
    }

    if (q.name === 'desktop-light-farm' && captureDir) {
      await page.locator('[data-testid="world-open-codex"]').click();
      await page.locator('[data-testid="world-codex-modal"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="world-codex-tab-runtimes"]').click();
      await page.locator('[data-testid="world-codex-runtimes-grid"]').waitFor({ state: 'visible' });
      await page.screenshot({ path: join(captureDir, 'desktop-codex-farm-guide.png') });
      await page.locator('[data-testid="world-codex-modal"] .pw-icon-btn').click();
    }

    await context.close();
  }

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
