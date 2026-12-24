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

function createDemoAdapter(cwdBase: string) {
  const nowIso = new Date().toISOString();
  const resetIso = new Date(Date.now() + 18 * 60_000).toISOString();
  const sessions = new Map<string, NativeSession>([
    [
      'lead-core',
      {
        nativeId: 'lead-core',
        title: 'Release Coordinator · 主控',
        cwd: join(cwdBase, 'core-platform'),
        updatedAt: nowIso,
        activity: { state: 'running', focus: { text: 'Coordinating 3 parallel streams' } },
      },
    ],
    [
      'worker-canvas',
      {
        nativeId: 'worker-canvas',
        title: 'Canvas 2D Isometric Engine',
        cwd: join(cwdBase, 'core-platform'),
        updatedAt: nowIso,
        activity: { state: 'running', focus: { text: 'Welding zero-idle frame throttler' } },
      },
    ],
    [
      'worker-approval',
      {
        nativeId: 'worker-approval',
        title: 'Deploy Production Config',
        cwd: join(cwdBase, 'core-platform'),
        updatedAt: nowIso,
        activity: { state: 'waiting-approval' },
      },
    ],
    [
      'worker-design',
      {
        nativeId: 'worker-design',
        title: 'Dual-Skin Pixel Palette',
        cwd: join(cwdBase, 'design-studio'),
        updatedAt: nowIso,
        activity: { state: 'running', focus: { text: 'Polishing Cyber & Farm themes' } },
      },
    ],
    [
      'worker-quota',
      {
        nativeId: 'worker-quota',
        title: 'Batch Log Inspector',
        cwd: join(cwdBase, 'quota-reactor'),
        updatedAt: nowIso,
        activity: { state: 'failed' },
      },
    ],
  ]);

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'Session not found', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      const isQuota = nativeId === 'worker-quota';
      return {
        session: s,
        messages: [
          { id: 'm1', turnId: 't1', role: 'user', text: s.title, at: s.updatedAt },
          ...(isQuota
            ? [
                {
                  id: 'm2',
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
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: 'turn-ok' };
    },
  };
  return { adapter };
}

test('Pier World Web E2E: dual skins, 4 viewports (desktop/mobile x light/dark), zero-idle background pause, drawer session jump & daily report poster', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-world-e2e-'));
  const mock = createDemoAdapter(stateDir);
  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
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

  // Group sessions into realistic matters so buildings show lead + workers + approval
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

  const designMatter = await matters.createMatter({ title: 'Pixel Art Studio' });
  await matters.assignSessionMatter(designMatter.id, {
    sessionId: byNative.get('worker-design')!,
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
    skin: 'cyber' | 'farm';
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
      name: 'mobile-dark-cyber',
      viewport: { width: 390, height: 844 },
      theme: 'dark',
      skin: 'cyber',
    },
    {
      name: 'mobile-light-farm',
      viewport: { width: 390, height: 844 },
      theme: 'light',
      skin: 'farm',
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

    // Switch skin via HUD button
    await page.locator(`[data-testid="world-skin-${q.skin}"]`).click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="pier-world-root"]')?.getAttribute('data-skin') ===
        expected,
      q.skin,
    );

    // Wait a couple of animation frames so canvas draws richly
    await page.waitForTimeout(350);

    // Assert DPR cap <= 2 and active RAF while visible with running workers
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
      assert.notEqual(
        metrics.hudBg,
        'rgb(255, 255, 255)',
        `[${q.name}] dark mode HUD must never render pure white background`,
      );
    }

    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${q.name}.png`), fullPage: false });
    }

    // On first desktop quadrant, also verify:
    // 1) Zero-idle pause when tab goes hidden
    // 2) Attention jump -> drawer -> direct session jump
    // 3) Daily report poster generation
    if (q.name === 'desktop-dark-cyber') {
      // Simulate hidden tab -> engine must immediately stop RAF (0% CPU)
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
      const hiddenReason = await root.getAttribute('data-sleep-reason');
      assert.equal(hiddenReason, 'hidden');

      // Restore visibility -> resumes cleanly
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

      // Open Daily Report Poster modal & verify PNG data URL
      await page.locator('[data-testid="world-open-report"]').click();
      const posterImg = page.locator('[data-testid="world-poster-image"]');
      await posterImg.waitFor({ state: 'visible', timeout: 5_000 });
      const src = await posterImg.getAttribute('src');
      assert.ok(src?.startsWith('data:image/png;base64,'), 'expected valid PNG poster data URL');
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'daily-poster-modal.png') });
      }
      await page.locator('[data-testid="world-report-modal"] .pw-icon-btn').click();

      // Click Attention alert button to open inspector drawer and jump directly into approval session
      await page.locator('[data-testid="world-attention-jump"]').click();
      await page.locator('[data-testid="world-inspector-drawer"]').waitFor({ state: 'visible' });
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-dark-drawer.png') });
      }
      const approvalSessionId = byNative.get('worker-approval')!;
      await page.locator(`[data-testid="world-open-session-${approvalSessionId}"]`).click();
      await page.waitForURL(
        (url) =>
          url.href.includes(encodeURIComponent(approvalSessionId)) ||
          url.hash.includes(approvalSessionId),
        {
          timeout: 8_000,
        },
      );
    }

    await context.close();
  }

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
