import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { validatePlugin } from '../apps/daemon/src/plugin-module.ts';
import { BUILD_PATH_TABS } from '../apps/web/src/docs-site/build-ade-data.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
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
      '[data-testid="hero-perspective-switch"] button, [data-testid="build-ade-cta-row"] button, [data-testid="build-ade-paths"] .quickstart-body button',
    )) {
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.right > window.innerWidth + 1 || rect.left < -1) {
        clippedButtons.push(
          `${btn.textContent?.trim() ?? ''} (${Math.round(rect.right)}>${window.innerWidth})`,
        );
      }
      const card = btn.closest<HTMLElement>('.quickstart-card');
      if (card) {
        const cardRect = card.getBoundingClientRect();
        if (rect.right > cardRect.right + 1) {
          clippedButtons.push(
            `card-overflow:${btn.textContent?.trim() ?? ''} (${Math.round(rect.right)}>${Math.round(cardRect.right)})`,
          );
        }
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

test('Build ADE 3-tier code snippets compile with real esbuild and pass real validatePlugin()', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-ade-snippets-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const externalPackages = [
    'react',
    'react-dom',
    'react-dom/client',
    'react/jsx-runtime',
    'vue',
    '@ai-pier/core',
    '@ai-pier/core/plugin',
    '@ai-pier/sdk',
    '@ai-pier/react',
    '@ai-pier/react/styles.css',
    '@ai-pier/vue',
    '@ai-pier/vue/styles.css',
  ];

  // Tier 1: WorkspaceView pure-frontend snippets (zh & en) bundle cleanly via esbuild
  const tier1 = BUILD_PATH_TABS.find((tab) => tab.id === 'workspace-view');
  assert.ok(tier1?.code);
  for (const locale of ['zh', 'en'] as const) {
    const built: esbuild.BuildResult<{ write: false }> = await esbuild.build({
      stdin: {
        contents: tier1.code[locale],
        loader: 'tsx',
        resolveDir: repoRoot,
        sourcefile: `tier1-${locale}.tsx`,
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      jsx: 'automatic',
      write: false,
      external: externalPackages,
    });
    assert.equal(built.errors.length, 0);
    const outText = built.outputFiles[0]?.text ?? '';
    assert.match(outText, /registerWorkspaceView/);
    assert.match(outText, /PierSessionOverlay/);
  }

  // Tier 2: PierPlugin v1 entry snippets (zh & en) load as ESM and pass real validatePlugin()
  const tier2 = BUILD_PATH_TABS.find((tab) => tab.id === 'plugin-v1');
  assert.ok(tier2?.code);
  for (const locale of ['zh', 'en'] as const) {
    const pluginDir = join(workDir, `plugin-v1-${locale}`);
    await mkdir(join(pluginDir, 'dist'), { recursive: true });
    await writeFile(join(pluginDir, 'dist/web.js'), 'export function register() {}\n');
    await writeFile(join(pluginDir, 'dist/style.css'), '.ade { display: block; }\n');
    const entryPath = join(pluginDir, 'index.mjs');
    await writeFile(entryPath, tier2.code[locale]);
    const loaded = (await import(pathToFileURL(entryPath).href)) as { default: unknown };
    await validatePlugin(loaded.default as Parameters<typeof validatePlugin>[0]);
  }

  // Tier 3: React 19 & Vue 3 embed snippets compile cleanly with real PierClient / component APIs
  const tier3 = BUILD_PATH_TABS.find((tab) => tab.id === 'embed-sdk');
  assert.ok(tier3?.frameworkCode);

  const builtReact: esbuild.BuildResult<{ write: false }> = await esbuild.build({
    stdin: {
      contents: tier3.frameworkCode.react,
      loader: 'tsx',
      resolveDir: repoRoot,
      sourcefile: 'tier3-react.tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    write: false,
    external: externalPackages,
  });
  assert.equal(builtReact.errors.length, 0);
  const reactOut = builtReact.outputFiles[0]?.text ?? '';
  assert.match(reactOut, /new PierClient/);
  assert.match(reactOut, /onSelectSession/);

  const vueScriptMatch = /<script\s+setup\s+lang="ts">([\s\S]*?)<\/script>/.exec(
    tier3.frameworkCode.vue,
  );
  assert.ok(vueScriptMatch, 'Vue 3 snippet must contain <script setup lang="ts">');
  const vueScriptWrapped = `declare function defineProps<T>(): T;\n${vueScriptMatch[1]}`;
  const builtVueScript: esbuild.BuildResult<{ write: false }> = await esbuild.build({
    stdin: {
      contents: vueScriptWrapped,
      loader: 'ts',
      resolveDir: repoRoot,
      sourcefile: 'tier3-vue.ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    external: externalPackages,
  });
  assert.equal(builtVueScript.errors.length, 0);
  assert.match(tier3.frameworkCode.vue, /@select-session=/);
  assert.match(tier3.frameworkCode.vue, /@open-file=/);
});

test(
  'docs landing dual-perspective switcher, 1440x900 EN/ZH fold, stateful morph, focus trap, error guards & / vs /pier/ parity',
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

    // 1. Desktop 1440x900: EN & ZH default (?view=use) above-the-fold guard in light & dark themes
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

    for (const lang of ['zh', 'en'] as const) {
      await desktopPage.goto(`${subpathSite.origin}/pier/?lang=${lang}`, {
        waitUntil: 'networkidle',
      });
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(desktopPage, theme);
        const fold = await desktopPage.evaluate(() => {
          const hero = document
            .querySelector('[data-testid="landing-hero"]')
            ?.getBoundingClientRect();
          const frame = document.querySelector('[data-testid="lw-frame"]')?.getBoundingClientRect();
          const sendBtn = document
            .querySelector('[data-testid="lw-send-btn"]')
            ?.getBoundingClientRect();
          const metrics = document
            .querySelector('[data-testid="lw-metrics-strip"]')
            ?.getBoundingClientRect();
          return {
            heroHeight: hero ? Math.round(hero.height) : 9999,
            frameBottom: frame ? Math.round(frame.bottom) : 9999,
            sendBottom: sendBtn ? Math.round(sendBtn.bottom) : 9999,
            metricsBottom: metrics ? Math.round(metrics.bottom) : 9999,
          };
        });
        assert.ok(
          fold.heroHeight <= 234,
          `${lang} ${theme} heroHeight=${fold.heroHeight}px exceeds 234px`,
        );
        assert.ok(
          fold.frameBottom <= 900,
          `${lang} ${theme} frameBottom=${fold.frameBottom}px exceeds 900px`,
        );
        assert.ok(
          fold.sendBottom <= 900,
          `${lang} ${theme} sendBottom=${fold.sendBottom}px exceeds 900px`,
        );
        assert.ok(
          fold.metricsBottom <= 900,
          `${lang} ${theme} metricsBottom=${fold.metricsBottom}px exceeds 900px`,
        );
      }
    }

    // 2. Perspective switch keyboard nav + URL sync + /llms.txt copy
    await desktopPage.goto(`${subpathSite.origin}/pier/?lang=zh`, { waitUntil: 'networkidle' });
    await desktopPage.getByTestId('perspective-tab-use').focus();
    await desktopPage.keyboard.press('ArrowRight');
    await desktopPage.getByTestId('build-ade-landing').waitFor();
    assert.match(desktopPage.url(), /[?&]view=build/);
    assert.match(desktopPage.url(), /[?&]lang=zh/);

    await desktopPage.getByTestId('build-cta-llms').click();
    assert.equal(
      await desktopPage.getByTestId('build-cta-llms').getAttribute('data-copy-state'),
      'copied',
    );
    const copiedSubpathLlms = await desktopPage.evaluate(
      () => (window as unknown as { __pierLastCopied?: string }).__pierLastCopied ?? '',
    );
    assert.equal(copiedSubpathLlms, `${subpathSite.origin}/pier/llms.txt`);

    // 3. Single-source-of-truth Kanban approval -> 3 / 0 / 2 + Workbench sync + Focus trap & restore + Drag-drop
    assert.equal(await desktopPage.getByTestId('ade-kb-count-working').innerText(), '2');
    assert.equal(await desktopPage.getByTestId('ade-kb-count-waiting').innerText(), '1');
    assert.equal(await desktopPage.getByTestId('ade-kb-count-done').innerText(), '2');

    // Open overlay, verify focus moves inside and Tab stays trapped inside overlay
    await desktopPage.getByTestId('ade-kb-open-overlay').click();
    await desktopPage.getByTestId('ade-kb-overlay').waitFor();
    const initialFocusInside = await desktopPage.evaluate(() => {
      const overlay = document.querySelector('[data-testid="ade-kb-overlay"]');
      return Boolean(overlay && overlay.contains(document.activeElement));
    });
    assert.equal(initialFocusInside, true, 'Overlay must move focus inside when opened');

    for (let i = 0; i < 6; i += 1) {
      await desktopPage.keyboard.press('Tab');
      const stillInside = await desktopPage.evaluate(() => {
        const overlay = document.querySelector('[data-testid="ade-kb-overlay"]');
        return Boolean(overlay && overlay.contains(document.activeElement));
      });
      assert.equal(stillInside, true, `Tab press ${i + 1} escaped overlay focus trap`);
    }
    await desktopPage.keyboard.press('Shift+Tab');
    const shiftTabInside = await desktopPage.evaluate(() => {
      const overlay = document.querySelector('[data-testid="ade-kb-overlay"]');
      return Boolean(overlay && overlay.contains(document.activeElement));
    });
    assert.equal(shiftTabInside, true, 'Shift+Tab escaped overlay focus trap');

    // Approve -> counts update immediately to 3 / 0 / 2, Esc closes & restores focus
    await desktopPage.getByTestId('ade-kb-overlay-approve').click();
    await desktopPage.getByTestId('ade-kb-overlay-result').waitFor();
    await desktopPage.keyboard.press('Escape');
    await desktopPage.getByTestId('ade-kb-overlay').waitFor({ state: 'detached' });

    assert.equal(await desktopPage.getByTestId('ade-kb-count-working').innerText(), '3');
    assert.equal(await desktopPage.getByTestId('ade-kb-count-waiting').innerText(), '0');
    assert.equal(await desktopPage.getByTestId('ade-kb-count-done').innerText(), '2');

    // Switch to 01 Workbench -> starlight-approval reflects live 'working' status from shared state
    await desktopPage.getByTestId('ade-morph-tab-workbench').click();
    await desktopPage.getByTestId('ade-wb-item-starlight-approval').click();
    assert.equal(
      await desktopPage
        .getByTestId('ade-wb-item-starlight-approval')
        .getAttribute('data-session-status'),
      'working',
    );
    assert.match(
      await desktopPage.getByTestId('ade-morph-panel-workbench').innerText(),
      /熔断回归测试/,
    );

    // Switch back to Kanban, reset demo -> returns to 2 / 1 / 2, then test drag-drop opens overlay
    await desktopPage.getByTestId('ade-morph-tab-kanban').click();
    await desktopPage.getByTestId('ade-kb-reset-demo').click();
    assert.equal(await desktopPage.getByTestId('ade-kb-count-working').innerText(), '2');
    assert.equal(await desktopPage.getByTestId('ade-kb-count-waiting').innerText(), '1');

    // Verify Esc restores focus directly to the trigger button when card stays in place
    await desktopPage.getByTestId('ade-kb-open-overlay').click();
    await desktopPage.getByTestId('ade-kb-overlay').waitFor();
    await desktopPage.keyboard.press('Escape');
    await desktopPage.getByTestId('ade-kb-overlay').waitFor({ state: 'detached' });
    const restoredTestId = await desktopPage.evaluate(() =>
      document.activeElement?.getAttribute('data-testid'),
    );
    assert.equal(restoredTestId, 'ade-kb-open-overlay', 'Escape must restore focus to trigger');

    // Verify single native button stretched across the entire waiting card (zero nested buttons)
    const waitingCard = desktopPage.getByTestId('ade-kb-card-starlight-approval');
    const cardA11y = await waitingCard.evaluate((el) => ({
      outerRole: el.getAttribute('role'),
      outerTabIndex: el.getAttribute('tabindex'),
      cursor: getComputedStyle(el).cursor,
      interactiveCount: el.querySelectorAll('button, [role="button"], a[href]').length,
    }));
    assert.equal(cardA11y.outerRole, null, 'Outer card must not have nested role="button"');
    assert.equal(cardA11y.outerTabIndex, null, 'Outer card must not create a duplicate Tab stop');
    assert.equal(cardA11y.cursor, 'pointer', 'Waiting approval card must show pointer cursor');
    assert.equal(cardA11y.interactiveCount, 1, 'Card must contain exactly one native button');

    // Clicking the card title/header area (outside button bounds) activates the stretched native button
    const titleBox = await waitingCard.locator('.ade-kb-title').boundingBox();
    assert.ok(titleBox, 'Waiting card title must be visible');
    await desktopPage.mouse.click(
      titleBox.x + titleBox.width / 2,
      titleBox.y + titleBox.height / 2,
    );
    await desktopPage.getByTestId('ade-kb-overlay').waitFor();
    assert.equal(await desktopPage.locator('[role="dialog"]').count(), 1);
    await desktopPage.keyboard.press('Escape');
    await desktopPage.getByTestId('ade-kb-overlay').waitFor({ state: 'detached' });
    assert.equal(
      await desktopPage.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'ade-kb-open-overlay',
      'Escape after card-body click must restore focus to the single native card button',
    );

    // Verify keyboard Enter & Space on the focused native card button both open the dialog
    for (const key of ['Enter', 'Space'] as const) {
      await desktopPage.getByTestId('ade-kb-open-overlay').focus();
      await desktopPage.keyboard.press(key);
      await desktopPage.getByTestId('ade-kb-overlay').waitFor();
      assert.equal(await desktopPage.locator('[role="dialog"]').count(), 1);
      await desktopPage.keyboard.press('Escape');
      await desktopPage.getByTestId('ade-kb-overlay').waitFor({ state: 'detached' });
      assert.equal(
        await desktopPage.evaluate(() => document.activeElement?.getAttribute('data-testid')),
        'ade-kb-open-overlay',
        `Escape after keyboard ${key} must restore focus to the card button`,
      );
    }

    // Simulate dragging waiting card into working column -> opens approval overlay
    // Verify focus restores to the session card button (never BODY) on both cancel and approve close
    const triggerDragDropToWorking = async () => {
      await desktopPage.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        const card = document.querySelector('[data-testid="ade-kb-card-starlight-approval"]');
        const target = document.querySelector('[data-testid="ade-kb-col-working"]');
        if (!card || !target) throw new Error('missing kanban drag nodes');
        const dt = new DataTransfer();
        card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
        target.dispatchEvent(
          new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }),
        );
        target.dispatchEvent(
          new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }),
        );
      });
    };

    await triggerDragDropToWorking();
    await desktopPage.getByTestId('ade-kb-overlay').waitFor();
    await desktopPage.getByTestId('ade-kb-overlay-close').click();
    await desktopPage.getByTestId('ade-kb-overlay').waitFor({ state: 'detached' });
    const afterDragCancelFocus = await desktopPage.evaluate(() => ({
      tag: document.activeElement?.tagName ?? '',
      cardId: document.activeElement?.getAttribute('data-morph-card-id') ?? '',
    }));
    assert.notEqual(afterDragCancelFocus.tag, 'BODY', 'Drag cancel must not drop focus to BODY');
    assert.equal(afterDragCancelFocus.cardId, 'starlight-approval');

    await triggerDragDropToWorking();
    await desktopPage.getByTestId('ade-kb-overlay').waitFor();
    await desktopPage.getByTestId('ade-kb-overlay-approve').click();
    await desktopPage.getByTestId('ade-kb-overlay-result').waitFor();
    await desktopPage.getByTestId('ade-kb-overlay-close').click();
    await desktopPage.getByTestId('ade-kb-overlay').waitFor({ state: 'detached' });
    const afterDragApproveFocus = await desktopPage.evaluate(() => ({
      tag: document.activeElement?.tagName ?? '',
      cardId: document.activeElement?.getAttribute('data-morph-card-id') ?? '',
    }));
    assert.notEqual(
      afterDragApproveFocus.tag,
      'BODY',
      'Drag approve close must not drop focus to BODY',
    );
    assert.equal(afterDragApproveFocus.cardId, 'starlight-approval');
    await desktopPage.getByTestId('ade-kb-reset-demo').click();

    // Morph 03 Pier World image check
    await desktopPage.getByTestId('ade-morph-tab-world').click();
    await desktopPage.getByTestId('ade-world-callout').waitFor();
    await desktopPage.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('.ade-world-shot img');
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });

    // Module 3: 6 substrate pillars
    assert.equal(await desktopPage.locator('[data-testid^="ade-pillar-"]').count(), 6);

    // Module 4: 3 build path tabs keyboard navigation + React/Vue toggle
    await desktopPage.getByTestId('ade-path-tab-workspace-view').focus();
    await desktopPage.keyboard.press('ArrowRight');
    assert.equal(
      await desktopPage.getByTestId('ade-path-tab-plugin-v1').getAttribute('aria-selected'),
      'true',
    );
    assert.match(
      await desktopPage.getByTestId('build-ade-paths').innerText(),
      /protocolVersion:\s*1/,
    );

    await desktopPage.keyboard.press('ArrowRight');
    assert.equal(
      await desktopPage.getByTestId('ade-path-tab-embed-sdk').getAttribute('aria-selected'),
      'true',
    );
    assert.match(await desktopPage.getByTestId('build-ade-paths').innerText(), /new PierClient/);

    await desktopPage.keyboard.press('Home');
    assert.equal(
      await desktopPage.getByTestId('ade-path-tab-workspace-view').getAttribute('aria-selected'),
      'true',
    );
    await desktopPage.keyboard.press('End');
    assert.equal(
      await desktopPage.getByTestId('ade-path-tab-embed-sdk').getAttribute('aria-selected'),
      'true',
    );

    await desktopPage.getByTestId('ade-fw-vue').click();
    assert.match(await desktopPage.getByTestId('build-ade-paths').innerText(), /@select-session=/);

    // Module 5: AI prompt contains real subpath docs/plugins.md URL
    assert.match(
      await desktopPage.getByTestId('build-ade-prompt-section').innerText(),
      new RegExp(
        `${subpathSite.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pier/docs/plugins\\.md`,
      ),
    );

    // Formal #docs/integration alias: both direct navigation and CTA click open docs without redirecting home
    await desktopPage.goto(`${subpathSite.origin}/pier/?lang=zh#docs/integration`, {
      waitUntil: 'networkidle',
    });
    await desktopPage.locator('.docs-content').waitFor();
    assert.match(desktopPage.url(), /#docs\/integration/);

    await desktopPage.goto(`${subpathSite.origin}/pier/?lang=zh&view=build`, {
      waitUntil: 'networkidle',
    });
    await desktopPage.getByTestId('build-cta-embed').click();
    await desktopPage.locator('.docs-content').waitFor();
    assert.match(desktopPage.url(), /#docs\/integration/);

    // Clicking site Logo or Overview nav from ?view=build must keep URL & perspective in sync across reload
    for (const navTestId of ['site-brand-home', 'nav-overview'] as const) {
      await desktopPage.goto(`${subpathSite.origin}/pier/?lang=zh&view=build`, {
        waitUntil: 'networkidle',
      });
      await desktopPage.getByTestId('build-ade-landing').waitFor();
      await desktopPage.getByTestId(navTestId).click();
      await desktopPage.getByTestId('live-workbench').waitFor();
      assert.equal(
        await desktopPage.locator('main.landing-main').getAttribute('data-perspective'),
        'use',
        `${navTestId} must reset landing perspective to use`,
      );
      assert.doesNotMatch(desktopPage.url(), /[?&]view=build/);
      await desktopPage.reload({ waitUntil: 'networkidle' });
      await desktopPage.getByTestId('live-workbench').waitFor();
      assert.equal(
        await desktopPage.locator('main.landing-main').getAttribute('data-perspective'),
        'use',
        `reload after ${navTestId} must stay consistent in use perspective`,
      );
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

    // 4. Restricted History SecurityError + Clipboard permission denial: zero pageerror + explicit UX state
    const restrictedPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await restrictedPage.addInitScript(() => {
      window.history.replaceState = () => {
        throw new DOMException('Blocked by restricted history policy', 'SecurityError');
      };
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async () => {
            throw new DOMException('Clipboard permission denied', 'NotAllowedError');
          },
        },
        configurable: true,
      });
    });
    bindErrors(restrictedPage, 'restricted-env');
    await restrictedPage.goto(`${subpathSite.origin}/pier/?lang=en`, { waitUntil: 'networkidle' });
    await restrictedPage.getByTestId('perspective-tab-build').click();
    await restrictedPage.getByTestId('build-ade-landing').waitFor();
    await restrictedPage.getByTestId('perspective-url-sync-warning').waitFor();

    await restrictedPage.getByTestId('build-cta-llms').click();
    assert.equal(
      await restrictedPage.getByTestId('build-cta-llms').getAttribute('data-copy-state'),
      'error',
    );
    const lightErrorColor = await restrictedPage
      .getByTestId('build-cta-llms')
      .evaluate((el) => getComputedStyle(el).color);
    assert.equal(
      lightErrorColor,
      'rgb(185, 28, 28)',
      'Light-mode copy error button must use #b91c1c (>= 4.5:1 contrast on #fef2f2)',
    );
    await restrictedPage.getByTestId('ade-path-copy-btn').click();
    assert.equal(
      await restrictedPage.getByTestId('ade-path-copy-btn').getAttribute('data-copy-state'),
      'error',
    );
    await restrictedPage.close();

    // 5. Mobile 390x844 light & dark QA (both ZH and EN, verifying zero card-button clipping)
    const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    bindErrors(mobilePage, 'mobile-subpath');
    for (const lang of ['zh', 'en'] as const) {
      await mobilePage.goto(`${subpathSite.origin}/pier/?lang=${lang}&view=build`, {
        waitUntil: 'networkidle',
      });
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(mobilePage, theme);
        await mobilePage.getByTestId('ade-path-tab-embed-sdk').click();
        await assertCleanLayout(mobilePage, `mobile ${lang} ${theme} build embed-sdk`);
        await mobilePage.getByTestId('ade-path-tab-workspace-view').click();
        await assertCleanLayout(mobilePage, `mobile ${lang} ${theme} build workspace-view`);
        await mobilePage.getByTestId('perspective-tab-use').click();
        await mobilePage.getByTestId('live-workbench').waitFor();
        await assertCleanLayout(mobilePage, `mobile ${lang} ${theme} use`);
        await mobilePage.getByTestId('perspective-tab-build').click();
        await mobilePage.getByTestId('build-ade-landing').waitFor();
      }
    }
    await mobilePage.close();

    // 6. Root '/' base parity check (/llms.txt & /docs/plugins.md without /pier/ prefix)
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
