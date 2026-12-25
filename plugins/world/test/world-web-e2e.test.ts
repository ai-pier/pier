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

function createRealisticAdapter(cwdBase: string) {
  const nowIso = new Date().toISOString();
  const tenDaysAgoIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const fourDaysAgoIso = new Date(Date.now() - 4 * 86_400_000).toISOString();
  const resetIso = new Date(Date.now() + 18 * 60_000).toISOString();
  const sentOrders: Array<{ nativeId: string; text: string }> = [];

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
      'worker-core-hist-1',
      {
        nativeId: 'worker-core-hist-1',
        title: 'Architecture Blueprint',
        cwd: join(cwdBase, 'core-platform'),
        updatedAt: tenDaysAgoIso,
        activity: { state: 'idle' },
      },
    ],
    [
      'worker-core-hist-2',
      {
        nativeId: 'worker-core-hist-2',
        title: 'Performance Benchmarks',
        cwd: join(cwdBase, 'core-platform'),
        updatedAt: fourDaysAgoIso,
        activity: { state: 'running', focus: { text: 'Stress testing 2000 sessions' } },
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
      'worker-design-2',
      {
        nativeId: 'worker-design-2',
        title: 'Isometric Diorama Pack',
        cwd: join(cwdBase, 'design-studio'),
        updatedAt: fourDaysAgoIso,
        activity: { state: 'running', focus: { text: 'Baking sprite atlas' } },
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

  // Add 10 more idle/active workspace projects to verify 24x24 spacious city rendering
  for (let i = 1; i <= 10; i += 1) {
    sessions.set(`proj-worker-${i}`, {
      nativeId: `proj-worker-${i}`,
      title: `Service Unit #${i}`,
      cwd: join(cwdBase, `service-sector-${i}`),
      updatedAt: nowIso,
      activity:
        i <= 2
          ? { state: 'running', focus: { text: 'Building release artifacts' } }
          : { state: 'idle' },
    });
  }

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
  return { adapter, sentOrders };
}

test('Pier World Web E2E: spacious 24x24 map, in-world session command panel (no jump away), quota panel, zero-idle pause, and 4 viewports', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-world-e2e-'));
  const mock = createRealisticAdapter(stateDir);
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

      // 2) Open Quota Energy Panel
      await page.locator('[data-testid="world-quota-toggle"]').click();
      await page.locator('[data-testid="world-quota-panel"]').waitFor({ state: 'visible' });
      if (captureDir) {
        await page.screenshot({ path: join(captureDir, 'desktop-quota-panel.png') });
      }
      await page.locator('[data-testid="world-quota-toggle"]').click();

      // 3) Click Attention jump -> opens IN-WORLD Session Command Overlay WITHOUT leaving ?view=world:world!
      await page.locator('[data-testid="world-attention-jump"]').click();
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
      await page.locator('[data-testid="world-session-close"]').click();

      // 4) Open Daily Report Poster from tools menu
      await page.locator('[data-testid="world-more-menu"]').click();
      await page.locator('[data-testid="world-open-report"]').click();
      const posterImg = page.locator('[data-testid="world-poster-image"]');
      await posterImg.waitFor({ state: 'visible', timeout: 5_000 });
      const src = await posterImg.getAttribute('src');
      assert.ok(src?.startsWith('data:image/png;base64,'), 'expected valid PNG poster data URL');
      await page.locator('[data-testid="world-report-modal"] .pw-icon-btn').click();
    }

    await context.close();
  }

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
