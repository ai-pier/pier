import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

async function startStaticSite(
  rootDir: string,
  basePrefix: '/' | '/pier/',
): Promise<{
  origin: string;
  close: () => Promise<void>;
}> {
  const rootResolved = resolve(rootDir);
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(reqUrl.pathname);
      if (basePrefix === '/pier/') {
        if (pathname.startsWith('/pier/')) {
          pathname = pathname.slice('/pier/'.length);
        } else if (pathname === '/pier') {
          pathname = '';
        } else {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
      } else {
        pathname = pathname.replace(/^\/+/, '');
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
  assert.ok(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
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

async function assertCleanLayout(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const clippedButtons: string[] = [];
    for (const btn of document.querySelectorAll<HTMLElement>(
      '[data-testid="hero-perspective-switch"] button, [data-testid="build-ade-cta-row"] button',
    )) {
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.right > window.innerWidth + 1 || rect.left < -1) {
        clippedButtons.push(
          `${btn.textContent?.trim() ?? ''} (${Math.round(rect.right)}>${window.innerWidth})`,
        );
      }
      if (btn.scrollWidth > btn.clientWidth + 2) {
        clippedButtons.push(`truncated:${btn.textContent?.trim() ?? ''}`);
      }
    }
    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      clippedButtons,
    };
  });
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth,
    `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.clientWidth})`,
  );
  assert.deepEqual(metrics.clippedButtons, [], `${label}: clipped/truncated buttons`);
}

test(
  'docs landing dual-perspective switcher (?view=use <-> ?view=build), 3-mode ADE morph, 4-quadrant QA & / vs /pier/ base parity',
  { timeout: 120_000 },
  async (t) => {
    const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-dual-perspective-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const subpathOut = join(workDir, 'pages-subpath');
    const rootOut = join(workDir, 'pages-root');

    const builtSubpath = spawnSync(
      process.execPath,
      ['build.mjs', subpathOut, '--showcase', '--base', '/pier/', '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(builtSubpath.status, 0, builtSubpath.stderr);

    const builtRoot = spawnSync(
      process.execPath,
      ['build.mjs', rootOut, '--showcase', '--base', '/', '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(builtRoot.status, 0, builtRoot.stderr);

    const subpathSite = await startStaticSite(subpathOut, '/pier/');
    const rootSite = await startStaticSite(rootOut, '/');
    t.after(async () => {
      await subpathSite.close();
      await rootSite.close();
    });

    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const errors: string[] = [];
    const bindErrors = (page: Page, label: string) => {
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`[${label}] console.error: ${msg.text()}`);
      });
      page.on('pageerror', (err) => {
        errors.push(`[${label}] pageerror: ${err.message}`);
      });
    };

    // 1. Desktop 1440x900 on /pier/ subpath: URL sync, keyboard navigation, all 5 Build ADE modules
    const desktopPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await desktopPage.addInitScript(() => {
      let copiedText = '';
      Object.defineProperty(window, '__pierLastCopied', {
        get: () => copiedText,
        configurable: true,
      });
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text: string) => {
            copiedText = text;
          },
        },
        configurable: true,
      });
    });
    bindErrors(desktopPage, 'desktop-subpath');

    await desktopPage.goto(`${subpathSite.origin}/pier/?lang=zh`, { waitUntil: 'networkidle' });
    assert.equal(
      await desktopPage.getByTestId('perspective-tab-use').getAttribute('aria-selected'),
      'true',
    );
    await desktopPage.getByTestId('live-workbench').waitFor();

    // Keyboard ArrowRight switches to ?view=build without reload and syncs URL
    await desktopPage.getByTestId('perspective-tab-use').focus();
    await desktopPage.keyboard.press('ArrowRight');
    await desktopPage.getByTestId('build-ade-landing').waitFor();
    assert.equal(
      await desktopPage.getByTestId('perspective-tab-build').getAttribute('aria-selected'),
      'true',
    );
    assert.match(desktopPage.url(), /[?&]view=build/);
    assert.match(desktopPage.url(), /[?&]lang=zh/);

    // Copy /llms.txt uses /pier/ base path
    await desktopPage.getByTestId('build-cta-llms').click();
    assert.match(await desktopPage.getByTestId('build-cta-llms').innerText(), /已复制/);
    const copiedSubpathLlms = await desktopPage.evaluate(
      () => (window as unknown as { __pierLastCopied?: string }).__pierLastCopied ?? '',
    );
    assert.equal(copiedSubpathLlms, `${subpathSite.origin}/pier/llms.txt`);

    // Module 2: 3-column Kanban (default), coordinator filter, approval overlay open/approve/Esc close
    assert.equal(
      await desktopPage.locator('[data-testid="ade-kb-col-working"] .ade-kb-card').count(),
      2,
    );
    assert.equal(
      await desktopPage.locator('[data-testid="ade-kb-col-waiting"] .ade-kb-card').count(),
      1,
    );
    assert.equal(
      await desktopPage.locator('[data-testid="ade-kb-col-done"] .ade-kb-card').count(),
      2,
    );

    await desktopPage.getByTestId('ade-kb-filter-coordinators').click();
    assert.equal(
      await desktopPage.locator('[data-testid="ade-kb-col-working"] .ade-kb-card').count(),
      1,
    );
    assert.equal(
      await desktopPage.locator('[data-testid="ade-kb-col-waiting"] .ade-kb-card').count(),
      0,
    );
    await desktopPage.getByTestId('ade-kb-filter-coordinators').click();

    await desktopPage.getByTestId('ade-kb-open-overlay').click();
    await desktopPage.getByTestId('ade-kb-overlay').waitFor();
    await desktopPage.getByTestId('ade-kb-overlay-approve').click();
    await desktopPage.getByTestId('ade-kb-overlay-result').waitFor();
    await desktopPage.keyboard.press('Escape');
    await desktopPage.getByTestId('ade-kb-overlay').waitFor({ state: 'detached' });

    // Switch to 01 Workbench and 03 Pier World (verify image loads cleanly)
    await desktopPage.getByTestId('ade-morph-tab-workbench').click();
    await desktopPage.getByTestId('ade-morph-panel-workbench').waitFor();
    await desktopPage.getByTestId('ade-wb-item-loadtest-lead').click();
    assert.match(
      await desktopPage.getByTestId('ade-morph-panel-workbench').innerText(),
      /P99 从 310ms 降至 84ms/,
    );

    await desktopPage.getByTestId('ade-morph-tab-world').click();
    await desktopPage.getByTestId('ade-world-callout').waitFor();
    assert.match(
      await desktopPage.getByTestId('ade-world-callout').innerText(),
      /仅为官方插件示例/,
    );
    await desktopPage.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('.ade-world-shot img');
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });

    // Module 3: 6 substrate pillars
    assert.equal(await desktopPage.locator('[data-testid^="ade-pillar-"]').count(), 6);

    // Module 4: 3 build path tabs + React/Vue toggle
    await desktopPage.getByTestId('ade-path-tab-plugin-v1').click();
    assert.match(await desktopPage.getByTestId('build-ade-paths').innerText(), /apiVersion:\s*1/);
    await desktopPage.getByTestId('ade-path-tab-embed-sdk').click();
    assert.match(await desktopPage.getByTestId('build-ade-paths').innerText(), /@ai-pier\/react/);
    await desktopPage.getByTestId('ade-fw-vue').click();
    assert.match(await desktopPage.getByTestId('build-ade-paths').innerText(), /@ai-pier\/vue/);

    // Module 5: AI prompt contains real subpath docs/plugins.md URL
    assert.match(
      await desktopPage.getByTestId('build-ade-prompt-section').innerText(),
      new RegExp(
        `${subpathSite.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pier/docs/plugins\\.md`,
      ),
    );

    // Open-source hygiene check: zero intranet terms
    const zhBuildText = await desktopPage.locator('main.landing-main').innerText();
    assert.doesNotMatch(
      zhBuildText,
      /FakeModel|ByteDance|字节跳动|飞书|bytedance\.net|Goofy/i,
      'Public Build ADE page must not contain internal terms',
    );

    // CTA navigation check: plugins & architecture both open real docs without 404
    await desktopPage.getByTestId('build-cta-plugins').click();
    await desktopPage.locator('.docs-content').waitFor();
    assert.match(desktopPage.url(), /#docs\/plugins/);

    await desktopPage.goto(`${subpathSite.origin}/pier/?lang=zh&view=build`, {
      waitUntil: 'networkidle',
    });
    await desktopPage.getByTestId('build-cta-embed').click();
    await desktopPage.locator('.docs-content').waitFor();
    assert.match(desktopPage.url(), /#docs\/architecture/);

    // Four-quadrant QA on Desktop (light + dark, use + build)
    await desktopPage.goto(`${subpathSite.origin}/pier/?lang=zh&view=build`, {
      waitUntil: 'networkidle',
    });
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(desktopPage, theme);
      await assertCleanLayout(desktopPage, `desktop ${theme} build`);
      await desktopPage.getByTestId('perspective-tab-use').click();
      await desktopPage.getByTestId('live-workbench').waitFor();
      await assertCleanLayout(desktopPage, `desktop ${theme} use`);
      await desktopPage.getByTestId('perspective-tab-build').click();
      await desktopPage.getByTestId('build-ade-landing').waitFor();
    }

    // Strict English (?lang=en&view=build) zero-Chinese check
    await desktopPage.goto(`${subpathSite.origin}/pier/?lang=en&view=build`, {
      waitUntil: 'networkidle',
    });
    await desktopPage.getByTestId('build-ade-landing').waitFor();
    const enBuildText = await desktopPage.locator('main.landing-main').innerText();
    assert.doesNotMatch(
      enBuildText,
      /[\u4e00-\u9fff]/,
      `English ?view=build must contain zero Chinese characters, found: ${enBuildText.match(/[\u4e00-\u9fff]+/g)?.join(', ')}`,
    );
    await desktopPage.close();

    // 2. Mobile 390x844 light & dark QA across ?view=use <-> ?view=build
    const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    bindErrors(mobilePage, 'mobile-subpath');
    await mobilePage.goto(`${subpathSite.origin}/pier/?lang=zh&view=build`, {
      waitUntil: 'networkidle',
    });
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(mobilePage, theme);
      await assertCleanLayout(mobilePage, `mobile ${theme} build`);
      await mobilePage.getByTestId('ade-kb-open-overlay').click();
      await mobilePage.getByTestId('ade-kb-overlay').waitFor();
      await assertCleanLayout(mobilePage, `mobile ${theme} build overlay`);
      await mobilePage.getByTestId('ade-kb-overlay-close').click();
      await mobilePage.getByTestId('ade-kb-overlay').waitFor({ state: 'detached' });

      await mobilePage.getByTestId('perspective-tab-use').click();
      await mobilePage.getByTestId('live-workbench').waitFor();
      await assertCleanLayout(mobilePage, `mobile ${theme} use`);
      await mobilePage.getByTestId('perspective-tab-build').click();
      await mobilePage.getByTestId('build-ade-landing').waitFor();
    }
    await mobilePage.close();

    // 3. Root '/' base parity check (/llms.txt & /docs/plugins.md without /pier/ prefix)
    const rootPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    bindErrors(rootPage, 'desktop-root');
    await rootPage.goto(`${rootSite.origin}/?lang=zh&view=build`, { waitUntil: 'networkidle' });
    await rootPage.getByTestId('build-ade-landing').waitFor();
    assert.equal(
      await rootPage.getByTestId('build-cta-llms').getAttribute('data-llms-url'),
      `${rootSite.origin}/llms.txt`,
    );
    assert.match(
      await rootPage.getByTestId('build-ade-prompt-section').innerText(),
      new RegExp(`${rootSite.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/docs/plugins\\.md`),
    );
    await rootPage.close();

    assert.deepEqual(errors, [], `Browser errors detected:\n${errors.join('\n')}`);
  },
);
