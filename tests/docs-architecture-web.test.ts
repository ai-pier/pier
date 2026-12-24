import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));
const BASE_PREFIX = '/pier/';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

async function startStaticSite(rootDir: string): Promise<{
  origin: string;
  close: () => Promise<void>;
}> {
  const rootResolved = resolve(rootDir);
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(reqUrl.pathname);
      if (pathname.startsWith(BASE_PREFIX)) {
        pathname = pathname.slice(BASE_PREFIX.length);
      } else if (pathname === '/pier') {
        pathname = '';
      } else {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      if (!pathname || pathname.endsWith('/')) pathname += 'index.html';
      const candidate = resolve(rootResolved, normalize(pathname).replace(/^[/\\]+/, ''));
      if (!candidate.startsWith(rootResolved)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const info = await stat(candidate).catch(() => null);
      const target = info?.isFile() ? candidate : join(rootResolved, 'index.html');
      const body = await readFile(target);
      res.writeHead(200, {
        'content-type': MIME_TYPES[extname(target)] ?? 'application/octet-stream',
      });
      res.end(body);
    } catch {
      res.writeHead(500);
      res.end('Internal Error');
    }
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'expected bound TCP port');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

async function assertNoHorizontalOverflow(page: Page, context: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth,
    `${context}: horizontal overflow detected (${metrics.scrollWidth} > ${metrics.clientWidth})`,
  );
}

async function setTheme(page: Page, target: 'light' | 'dark'): Promise<void> {
  const current = await page.evaluate(() => document.documentElement.dataset.theme ?? 'light');
  if (current !== target) {
    await page.locator('[data-testid="site-theme-toggle"]').click();
    await page.waitForFunction(
      (expected) => document.documentElement.dataset.theme === expected,
      target,
    );
  }
}

async function setLocale(page: Page, locale: 'zh' | 'en'): Promise<void> {
  await page.locator(`[data-testid="site-locale-${locale}"]`).click();
  await page.waitForFunction(
    (expected) =>
      document
        .querySelector(`[data-testid="site-locale-${expected}"]`)
        ?.getAttribute('aria-pressed') === 'true',
    locale,
  );
}

test(
  'interactive architecture docs page builds cleanly and passes desktop/mobile, light/dark, zh/en QA',
  { timeout: 120_000 },
  async (t) => {
    const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-arch-docs-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));
    const outDir = join(workDir, 'pages');

    const built = spawnSync(
      process.execPath,
      ['build.mjs', outDir, '--showcase', '--base', BASE_PREFIX, '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(built.status, 0, built.stderr);

    const indexHtml = await readFile(join(outDir, 'index.html'), 'utf8');
    const jsAsset = indexHtml.match(/src="\/pier\/(assets\/main-[^"]+\.js)"/)?.[1];
    const cssAsset = indexHtml.match(/href="\/pier\/(assets\/docs-[^"]+\.css)"/)?.[1];
    assert.ok(jsAsset, 'built index.html must reference docs main JS bundle');
    assert.ok(cssAsset, 'built index.html must reference docs CSS bundle');
    await access(join(outDir, jsAsset));
    await access(join(outDir, cssAsset));
    await access(join(outDir, 'docs-bundle.json'));

    const site = await startStaticSite(outDir);
    t.after(() => site.close());

    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const errors: string[] = [];
    const bindErrorListeners = (page: Page, label: string) => {
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`[${label}] console.error: ${msg.text()}`);
      });
      page.on('pageerror', (err) => {
        errors.push(`[${label}] pageerror: ${err.message}`);
      });
    };

    // 1. Desktop (1280x800): navigate via top nav, verify all 4 views, inspector sync, toggle, keyboard, light/dark & zh/en
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    bindErrorListeners(desktop, 'desktop');
    await desktop.goto(`${site.origin}${BASE_PREFIX}?lang=zh`, { waitUntil: 'networkidle' });
    await desktop.locator('[data-testid="nav-architecture"]').click();
    await desktop.locator('[data-testid="arch-interactive-root"]').waitFor();
    await assertNoHorizontalOverflow(desktop, 'desktop zh light layers');

    // View 01: click Extensions layer & verify all 10 official plugins + Core package focus
    await desktop.locator('[data-testid="arch-layer-extensions"]').click();
    const extInspectorText = await desktop.locator('[data-testid="arch-inspector"]').innerText();
    assert.match(extInspectorText, /10 个官方插件/);
    for (const pluginId of [
      'matters',
      'terminal',
      'preview',
      'files',
      'git',
      'screen',
      'cron',
      'usage',
      'notify',
      'sync',
    ]) {
      assert.ok(extInspectorText.includes(pluginId), `missing plugin ${pluginId} in L2 inspector`);
    }
    assert.equal(
      extInspectorText.includes('briefing'),
      false,
      'briefing must not appear in L2 inspector',
    );
    await desktop.locator('[data-testid="arch-pkg-pkg-core"]').click();
    const coreInspectorText = await desktop.locator('[data-testid="arch-inspector"]').innerText();
    assert.ok(coreInspectorText.includes('@ai-pier/core'));

    // Keyboard ArrowRight -> View 02 Topology
    await desktop.keyboard.press('ArrowRight');
    await desktop.locator('[data-testid="arch-view-topology"]').waitFor();
    const hopsFullyVisible = await desktop.evaluate(() => {
      const strip = document.querySelector('.arch-hop-strip');
      if (!strip) return false;
      const stripRect = strip.getBoundingClientRect();
      if (strip.scrollWidth > strip.clientWidth + 1) return false;
      for (let i = 1; i <= 6; i++) {
        const el = document.querySelector(`[data-testid="arch-hop-${i}"]`);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.left < stripRect.left - 1 || r.right > stripRect.right + 1) return false;
      }
      return true;
    });
    assert.equal(hopsFullyVisible, true, 'all 6 topology hop buttons must be unclipped at 1280px');
    await desktop.locator('[data-testid="arch-topo-node-runtime-broker"]').click();
    const brokerInspectorText = await desktop.locator('[data-testid="arch-inspector"]').innerText();
    assert.ok(brokerInspectorText.includes('runtime-broker.sock'));
    assert.ok(brokerInspectorText.includes('管什么'));
    assert.ok(brokerInspectorText.includes('存什么'));
    assert.ok(brokerInspectorText.includes('挂了会怎样'));

    // Dark theme check on View 02
    await setTheme(desktop, 'dark');
    await assertNoHorizontalOverflow(desktop, 'desktop zh dark topology');

    // View 03: Minimal Intrusion live toggle (Standalone vs Matters)
    await desktop.locator('[data-testid="arch-tab-intrusion"]').click();
    await desktop.locator('[data-testid="arch-view-intrusion"]').waitFor();
    const standaloneMetrics = await desktop
      .locator('[data-testid="arch-intrusion-metrics"]')
      .innerText();
    assert.ok(standaloneMetrics.includes('0 字节'));
    await desktop.locator('[data-testid="arch-mode-matters"]').click();
    const mattersMetrics = await desktop
      .locator('[data-testid="arch-intrusion-metrics"]')
      .innerText();
    assert.ok(mattersMetrics.includes('matters.sqlite'));
    const mattersWire = await desktop.locator('[data-testid="arch-intrusion-wire"]').innerText();
    assert.ok(mattersWire.includes('coordinatorHint'));
    await desktop.locator('[data-testid="arch-mode-standalone"]').click();
    await assertNoHorizontalOverflow(desktop, 'desktop zh dark intrusion');

    // View 04: Invariants + layer cross-highlight + EN locale switch
    await desktop.locator('[data-testid="arch-tab-invariants"]').click();
    await desktop.locator('[data-testid="arch-view-invariants"]').waitFor();
    await desktop.locator('[data-testid="arch-invariant-zero-reverse-coupling"]').click();
    assert.equal(
      await desktop
        .locator('[data-testid="arch-inv-layer-extensions"]')
        .getAttribute('data-active'),
      'true',
    );
    assert.equal(
      await desktop
        .locator('[data-testid="arch-inv-layer-orchestration"]')
        .getAttribute('data-active'),
      'false',
    );
    const invInspectorZh = await desktop.locator('[data-testid="arch-inspector"]').innerText();
    assert.ok(invInspectorZh.includes('tests/plugin-isolation-guard.test.ts'));
    assert.ok(invInspectorZh.includes('tests/plugins.test.ts'));

    // Switch to English + Light mode & check ArrowLeft back to Intrusion
    await setTheme(desktop, 'light');
    await setLocale(desktop, 'en');
    const invInspectorEn = await desktop.locator('[data-testid="arch-inspector"]').innerText();
    assert.ok(invInspectorEn.includes('Zero Reverse Coupling'));
    await assertNoHorizontalOverflow(desktop, 'desktop en light invariants');
    await desktop.keyboard.press('ArrowLeft');
    await desktop.locator('[data-testid="arch-view-intrusion"]').waitFor();
    const enStandalone = await desktop
      .locator('[data-testid="arch-intrusion-metrics"]')
      .innerText();
    assert.ok(enStandalone.includes('0 Bytes'));

    await desktop.close();

    // 2. Mobile (390x844): open via #architecture deep-link, verify light/dark + zh/en + all 4 tabs + zero overflow
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    bindErrorListeners(mobile, 'mobile');
    await mobile.goto(`${site.origin}${BASE_PREFIX}?lang=zh#architecture`, {
      waitUntil: 'networkidle',
    });
    await mobile.locator('[data-testid="arch-interactive-root"]').waitFor();

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(mobile, theme);
      for (const locale of ['zh', 'en'] as const) {
        await setLocale(mobile, locale);
        for (const tab of ['layers', 'topology', 'intrusion', 'invariants'] as const) {
          const tabEl = mobile.locator(`[data-testid="arch-tab-${tab}"]`);
          await tabEl.click();
          await mobile.locator(`[data-testid="arch-view-${tab}"]`).waitFor();
          await assertNoHorizontalOverflow(mobile, `mobile ${locale} ${theme} ${tab}`);
        }
      }
    }

    // Verify mobile layout guards: 2x2 unclipped tab grid & 1-column layer package chips
    await mobile.locator('[data-testid="arch-tab-layers"]').click();
    await mobile.locator('[data-testid="arch-view-layers"]').waitFor();
    const mobileLayersAudit = await mobile.evaluate(() => {
      const rail = document.querySelector('.arch-tabs-rail');
      if (!rail) return { ok: false, reason: 'missing rail' };
      const railRect = rail.getBoundingClientRect();
      const tabTops = new Set<number>();
      for (const id of ['layers', 'topology', 'intrusion', 'invariants']) {
        const el = document.querySelector(`[data-testid="arch-tab-${id}"]`);
        if (!el) return { ok: false, reason: `missing tab ${id}` };
        const r = el.getBoundingClientRect();
        if (r.left < railRect.left - 1 || r.right > railRect.right + 1) {
          return { ok: false, reason: `clipped tab ${id}` };
        }
        tabTops.add(Math.round(r.top));
      }
      const daemonChip = document
        .querySelector('[data-testid="arch-pkg-apps-daemon"]')
        ?.getBoundingClientRect();
      const hubChip = document
        .querySelector('[data-testid="arch-pkg-pkg-hub"]')
        ?.getBoundingClientRect();
      const stackedSingleCol = Boolean(
        daemonChip &&
        hubChip &&
        Math.abs(daemonChip.left - hubChip.left) <= 2 &&
        hubChip.top >= daemonChip.bottom - 1,
      );
      return {
        ok: rail.scrollWidth <= rail.clientWidth + 1 && tabTops.size === 2 && stackedSingleCol,
        rows: tabTops.size,
        stackedSingleCol,
      };
    });
    assert.equal(
      mobileLayersAudit.ok,
      true,
      `mobile 390px layout must use unclipped 2x2 tabs and 1-col pkg chips: ${JSON.stringify(mobileLayersAudit)}`,
    );

    // Direct deep-link to a later tab on mobile must keep all 4 tabs visible without clipping
    await mobile.goto(`${site.origin}${BASE_PREFIX}?lang=zh#architecture/intrusion`, {
      waitUntil: 'networkidle',
    });
    await mobile.locator('[data-testid="arch-view-intrusion"]').waitFor();
    const tabInView = await mobile.evaluate(() => {
      const rail = document.querySelector('.arch-tabs-rail')?.getBoundingClientRect();
      const tab = document
        .querySelector('[data-testid="arch-tab-intrusion"]')
        ?.getBoundingClientRect();
      if (!rail || !tab) return false;
      return tab.left >= rail.left - 2 && tab.right <= rail.right + 2;
    });
    assert.equal(tabInView, true, 'deep-linked mobile tab must be visible without clipping');

    await mobile.close();
    assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join('\n')}`);
  },
);
