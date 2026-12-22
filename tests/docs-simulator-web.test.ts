import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
  assert.ok(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth,
    `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.clientWidth})`,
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

async function assertNoTextInputFocused(page: Page, label: string): Promise<void> {
  const activeTag = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return '';
    const tag = el.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || el.getAttribute('contenteditable') === 'true'
      ? tag
      : '';
  });
  assert.equal(activeTag, '', `${label}: touch interaction must not autofocus text input`);
}

test(
  'docs landing MatterSimulator and /demo/ pass 4-quadrant QA (desktop/mobile x light/dark) and overlay override',
  { timeout: 120_000 },
  async (t) => {
    const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-simulator-qa-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    // 1. Build public showcase site
    const publicOut = join(workDir, 'public-pages');
    const builtPublic = spawnSync(
      process.execPath,
      ['build.mjs', publicOut, '--showcase', '--base', BASE_PREFIX, '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(builtPublic.status, 0, builtPublic.stderr);

    // 2. Build overlay showcase site overriding scenario 3
    const overlayDoc = join(workDir, 'custom-guide.md');
    await writeFile(overlayDoc, '# Custom Org Guide\n\nHello overlay.\n');
    const overlayManifestPath = join(workDir, 'overlay.json');
    await writeFile(
      overlayManifestPath,
      JSON.stringify({
        siteBadge: { zh: '扩展演示版', en: 'Extended Edition' },
        extraGroups: [{ id: 'custom-org', label: { zh: '组织扩展', en: 'Org Guides' } }],
        extraDocs: [
          {
            slug: 'custom-guide',
            group: 'custom-org',
            title: { zh: '组织开箱指南', en: 'Org Quick Start' },
            summary: { zh: '自定义指南摘要', en: 'Custom guide summary' },
            files: { zh: './custom-guide.md', en: './custom-guide.md' },
          },
        ],
        simulatorOverrides: {
          ai_native_observe: {
            title: { zh: '组织专属 IM 闭环覆盖测试', en: 'Org Custom IM Loop Override' },
            badge: { zh: '组织专属回执', en: 'Org Ack Loop' },
            steps: [
              {
                id: 'ao-ack',
                headline: {
                  zh: '覆盖验证：源消息已贴自定义处理回执',
                  en: 'Override verified: custom ack attached',
                },
                cta: {
                  kind: 'approve_decision',
                  label: { zh: '查看结论并撤回自定义回执', en: 'Inspect & Clear Custom Ack' },
                  feedback: { zh: '自定义回执已撤回。', en: 'Custom ack cleared.' },
                  postActionNodePatch: {
                    nodeId: 'ao-channel',
                    badge: { zh: '自定义回执已撤', en: 'Custom Cleared' },
                    status: 'done',
                  },
                },
              },
            ],
          },
        },
      }),
    );

    const overlayOut = join(workDir, 'overlay-pages');
    const builtOverlay = spawnSync(
      process.execPath,
      [
        'build.mjs',
        overlayOut,
        '--showcase',
        '--base',
        BASE_PREFIX,
        '--no-sourcemaps',
        '--docs-overlay',
        overlayManifestPath,
      ],
      { cwd: webDir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(builtOverlay.status, 0, builtOverlay.stderr);

    const publicSite = await startStaticSite(publicOut);
    const overlaySite = await startStaticSite(overlayOut);
    t.after(async () => {
      await publicSite.close();
      await overlaySite.close();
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

    const viewports = [
      { name: 'desktop', width: 1280, height: 800 },
      { name: 'mobile', width: 390, height: 844 },
    ] as const;

    for (const vp of viewports) {
      const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
      bindErrors(page, `public-${vp.name}`);
      await page.goto(`${publicSite.origin}${BASE_PREFIX}?lang=zh`, { waitUntil: 'networkidle' });

      // Verify updated v0.16 Hero & zero native <select>/<datalist>
      const eyebrowText = await page.getByTestId('hero-eyebrow').innerText();
      assert.match(eyebrowText, /v0\.16/);
      assert.match(eyebrowText, /10 大官方跨设备插件/);
      assert.equal(await page.locator('select, datalist').count(), 0);

      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        await assertNoHorizontalOverflow(page, `${vp.name} ${theme} landing`);

        // Scenario 1: General Matter + @session + .pdf preview + Handover 2.0 Easter egg
        await page.getByTestId('msim-scenario-general_matter').click();
        await page.getByTestId('msim-nongit-note').waitFor();
        await page.getByTestId('msim-step-2').click();
        await page.getByTestId('msim-cta-open_mention').click();
        await page.getByTestId('msim-mention-preview').waitFor();

        await page.getByTestId('msim-step-3').click();
        await page.getByTestId('msim-cta-preview_artifact').click();
        await page.getByTestId('msim-artifact-preview').waitFor();

        await page.getByTestId('msim-step-4').click();
        await page.getByTestId('msim-cta-trigger_handover').click();
        await page.getByTestId('msim-handover-card').waitFor();
        assert.match(
          await page.getByTestId('msim-handover-card').innerText(),
          /coordinator_handed_over/,
        );

        // Scenario 2: Mobile 4-track + Smart routing xhigh guard + Approve decision
        await page.getByTestId('msim-scenario-mobile_parallel_dev').click();
        assert.equal(
          await page.getByTestId('msim-stage-frame').getAttribute('data-viewport'),
          'mobile',
        );
        await page.getByTestId('msim-step-2').click();
        await page.getByTestId('msim-routing-proof-toggle').click();
        await page.getByTestId('msim-routing-proof').waitFor();
        await page.getByTestId('msim-step-3').click();
        await page.getByTestId('msim-cta-approve_decision').click();
        await page.getByTestId('msim-cta-feedback').waitFor();

        // Scenario 3: AI-native observe + recommender interaction
        await page.getByTestId('msim-scenario-ai_native_observe').click();
        await page.getByTestId('msim-assist-mock').waitFor();
        await page.getByTestId('msim-step-3').click();
        await page.getByTestId('msim-cta-approve_decision').click();
        await page.getByTestId('msim-q-role-research').click();
        await page.getByTestId('msim-q-pain-quota').click();
        assert.match(await page.getByTestId('msim-rec-cmd').innerText(), /@ai-pier\/setup/);

        if (vp.name === 'mobile') {
          await assertNoTextInputFocused(page, `mobile ${theme} simulator`);
        }
        await assertNoHorizontalOverflow(page, `${vp.name} ${theme} after simulator clicks`);
      }

      // Verify /demo/ in both desktop & 390px mobile
      await page.goto(`${publicSite.origin}${BASE_PREFIX}demo/?lang=zh`, {
        waitUntil: 'networkidle',
      });
      await page.getByTestId('showcase-card-context').waitFor();
      await page.getByTestId('showcase-card-matters').click();
      await page.getByTestId('showcase-decision-card').waitFor();
      await page.getByTestId('showcase-card-ecosystem').click();
      await assertNoHorizontalOverflow(page, `${vp.name} /demo/`);
      if (vp.name === 'mobile') {
        await assertNoTextInputFocused(page, 'mobile /demo/');
      }

      await page.close();
    }

    // 3. Verify overlay build overrides Scenario 3 cleanly
    const overlayPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    bindErrors(overlayPage, 'overlay-desktop');
    await overlayPage.goto(`${overlaySite.origin}${BASE_PREFIX}?lang=zh`, {
      waitUntil: 'networkidle',
    });
    await overlayPage.getByTestId('site-overlay-badge').waitFor();
    await overlayPage.getByTestId('msim-scenario-ai_native_observe').click();
    assert.match(
      await overlayPage.getByTestId('msim-stage-frame').innerText(),
      /组织专属 IM 闭环覆盖测试/,
    );
    await overlayPage.getByTestId('msim-step-3').click();
    assert.match(
      await overlayPage.getByTestId('msim-step-headline').innerText(),
      /覆盖验证：源消息已贴自定义处理回执/,
    );
    await overlayPage.getByTestId('msim-cta-approve_decision').click();
    assert.match(await overlayPage.getByTestId('msim-tree').innerText(), /自定义回执已撤/);
    await overlayPage.close();

    // 4. Verify overlay markdown containment rejects path escape
    const badManifestPath = join(workDir, 'bad-escape-overlay.json');
    await writeFile(
      badManifestPath,
      JSON.stringify({
        extraGroups: [{ id: 'bad-org', label: { zh: '坏路径', en: 'Bad' } }],
        extraDocs: [
          {
            slug: 'escape-doc',
            group: 'bad-org',
            title: { zh: '逃逸测试', en: 'Escape' },
            files: { zh: '../../../etc/hosts', en: '../../../etc/hosts' },
          },
        ],
      }),
    );
    const badEscape = spawnSync(
      process.execPath,
      ['build.mjs', join(workDir, 'bad-out'), '--showcase', '--docs-overlay', badManifestPath],
      { cwd: webDir, encoding: 'utf8', timeout: 30_000 },
    );
    assert.notEqual(badEscape.status, 0, 'overlay build must reject path traversal outside root');
    assert.match(badEscape.stderr, /escapes overlay root/i);

    assert.deepEqual(errors, [], `Browser errors detected:\n${errors.join('\n')}`);
  },
);
