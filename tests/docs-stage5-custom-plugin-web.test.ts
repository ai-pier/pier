import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));
const BASE_PREFIX = '/pier/';
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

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
      if (pathname.startsWith(BASE_PREFIX)) pathname = pathname.slice(BASE_PREFIX.length);
      else if (pathname === '/pier') pathname = '';
      else {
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
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

async function assertNoOverflow(page: Page, label: string): Promise<void> {
  const m = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    m.scrollWidth <= m.clientWidth,
    `${label}: horizontal overflow (${m.scrollWidth} > ${m.clientWidth})`,
  );
}

async function setDocsTheme(page: Page, target: 'light' | 'dark'): Promise<void> {
  const current = await page.evaluate(() => document.documentElement.dataset.theme ?? 'light');
  if (current !== target) {
    await page.locator('[data-testid="site-theme-toggle"]').click();
    await page.waitForFunction(
      (expected) => document.documentElement.dataset.theme === expected,
      target,
    );
  }
}

async function maybeShot(page: Page, dir: string | undefined, name: string): Promise<void> {
  if (!dir) return;
  await page.screenshot({ path: join(dir, name), fullPage: false, animations: 'disabled' });
}

test(
  'Stage 5 Custom Plugin Hot-Swap (pier-plugin-retro-wall) works end-to-end on homepage & /demo/ across desktop/mobile, light/dark, and ZH/EN (zero CJK)',
  { timeout: 120_000 },
  async (t) => {
    const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-stage5-qa-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const shotDir = process.env.STAGE5_SCREENSHOT_DIR?.trim() || undefined;
    if (shotDir) await mkdir(shotDir, { recursive: true });

    const outDir = join(workDir, 'pages');
    const built = spawnSync(
      process.execPath,
      ['build.mjs', outDir, '--showcase', '--base', BASE_PREFIX, '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(built.status, 0, built.stderr);

    const site = await startStaticSite(outDir);
    t.after(() => site.close());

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
      page.on('pageerror', (err) => errors.push(`[${label}] pageerror: ${err.message}`));
    };

    // 1. Homepage LiveWorkbench Stage 5 — Desktop 1440x900 (Light + Dark)
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    bindErrors(desktop, 'home-desktop-zh');
    await desktop.goto(`${site.origin}${BASE_PREFIX}?lang=zh`, { waitUntil: 'networkidle' });

    await desktop.getByTestId('lw-stage-pill-5').click();
    assert.equal(await desktop.getByTestId('lw-frame').getAttribute('data-onboarding-stage'), '5');
    assert.equal(await desktop.getByTestId('lw-frame').getAttribute('data-retro-plugin'), 'off');
    assert.equal(await desktop.getByTestId('retro-wall-panel').count(), 0);
    assert.equal(await desktop.locator('[data-testid^="lw-retro-pin-"]').count(), 0);
    assert.equal(await desktop.locator('[data-testid^="lw-retro-pills-"]').count(), 0);

    // Enable plugin -> theme, bubble capsules, message action buttons & right Retro Wall mount live
    await desktop.getByTestId('lw-retro-toggle-btn').click();
    assert.equal(await desktop.getByTestId('lw-frame').getAttribute('data-retro-plugin'), 'active');
    await desktop.getByTestId('retro-wall-panel').waitFor();
    await desktop.getByTestId('lw-retro-pills-s5-decision').waitFor();
    await desktop.getByTestId('lw-retro-pills-s5-action').waitFor();
    assert.equal(await desktop.getByTestId('retro-wall-count').innerText(), '1');

    // Pin conclusion message -> count 1 -> 2, dedup on repeat click
    await desktop.getByTestId('lw-retro-pin-s5-decision').click();
    await desktop.getByTestId('retro-card-retro-s5-decision').waitFor();
    assert.equal(await desktop.getByTestId('retro-wall-count').innerText(), '2');
    assert.match(await desktop.getByTestId('lw-retro-pin-s5-decision').innerText(), /已收进复盘墙/);
    await desktop.getByTestId('lw-retro-pin-s5-decision').click();
    assert.equal(await desktop.getByTestId('retro-wall-count').innerText(), '2');

    // Tag filter & Markdown summary export
    await desktop.getByTestId('retro-filter-decision').click();
    assert.equal(await desktop.locator('[data-retro-tag]').count(), 1);
    await desktop.getByTestId('retro-filter-benchmark').click();
    assert.equal(await desktop.locator('[data-retro-tag]').count(), 1);
    await desktop.getByTestId('retro-filter-all').click();
    assert.equal(await desktop.locator('[data-retro-tag]').count(), 2);

    await desktop.getByTestId('retro-export-md-btn').click();
    await desktop.getByTestId('retro-md-preview').waitFor();
    assert.match(await desktop.getByTestId('retro-md-preview').innerText(), /复盘收藏墙摘要/);

    // Verify 1440x900 fold fit & zero overflow in Light mode, then capture screenshot 1
    await setDocsTheme(desktop, 'light');
    await assertNoOverflow(desktop, 'home stage5 desktop light');
    const fold = await desktop.evaluate(() => ({
      frameBottom: Math.round(
        document.querySelector('[data-testid="lw-frame"]')?.getBoundingClientRect().bottom ?? 9999,
      ),
      metricsBottom: Math.round(
        document.querySelector('[data-testid="lw-metrics-strip"]')?.getBoundingClientRect()
          .bottom ?? 9999,
      ),
    }));
    assert.ok(fold.frameBottom <= 900, `Stage 5 frameBottom ${fold.frameBottom}px > 900px`);
    assert.ok(fold.metricsBottom <= 900, `Stage 5 metricsBottom ${fold.metricsBottom}px > 900px`);
    await maybeShot(desktop, shotDir, '01-homepage-stage5-desktop-light-active.png');

    // Open ~25-line real plugin source drawer in Dark mode & verify real APIs
    await setDocsTheme(desktop, 'dark');
    await assertNoOverflow(desktop, 'home stage5 desktop dark');
    await desktop.getByTestId('lw-retro-source-btn').click();
    await desktop.getByTestId('retro-source-drawer').waitFor();
    const sourceCode = await desktop.getByTestId('retro-source-code').innerText();
    assert.match(sourceCode, /registerBubbleTransformer/);
    assert.match(sourceCode, /registerMessageActionProvider/);
    assert.match(sourceCode, /registerSidePaneTab/);
    assert.match(sourceCode, /pier plugin add/);
    await maybeShot(desktop, shotDir, '02-homepage-stage5-desktop-dark-source.png');
    await desktop.keyboard.press('Escape');
    await desktop.getByTestId('retro-source-drawer').waitFor({ state: 'detached' });

    // Disable plugin -> instant pure restore; re-enable -> saved cards retained!
    await desktop.getByTestId('lw-retro-toggle-btn').click();
    assert.equal(await desktop.getByTestId('lw-frame').getAttribute('data-retro-plugin'), 'off');
    assert.equal(await desktop.getByTestId('retro-wall-panel').count(), 0);
    assert.equal(await desktop.locator('[data-testid^="lw-retro-pin-"]').count(), 0);
    assert.equal(await desktop.locator('[data-testid^="lw-retro-pills-"]').count(), 0);

    await desktop.getByTestId('lw-retro-toggle-btn').click();
    assert.equal(await desktop.getByTestId('lw-frame').getAttribute('data-retro-plugin'), 'active');
    await desktop.getByTestId('retro-card-retro-s5-decision').waitFor();
    assert.equal(await desktop.getByTestId('retro-wall-count').innerText(), '2');

    // Undo pinned item -> count returns to 1
    await desktop.getByTestId('lw-retro-undo-s5-decision').click();
    assert.equal(await desktop.getByTestId('retro-wall-count').innerText(), '1');

    // 2. Homepage Stage 5 English (?lang=en) — strict ZERO CJK check
    await desktop.goto(`${site.origin}${BASE_PREFIX}?lang=en`, { waitUntil: 'networkidle' });
    await setDocsTheme(desktop, 'light');
    await desktop.getByTestId('lw-stage-pill-5').click();
    await desktop.getByTestId('lw-retro-toggle-btn').click();
    await desktop.getByTestId('lw-retro-pin-s5-decision').click();
    await desktop.getByTestId('retro-export-md-btn').click();
    await desktop.getByTestId('retro-md-preview').waitFor();
    await desktop.evaluate(() => window.scrollTo(0, 0));
    await assertNoOverflow(desktop, 'home stage5 desktop en');

    // Verify 2nd EN bubble + Save to Retro Wall button sit completely clear above composer dock
    const enBubbleFit = await desktop.evaluate(() => {
      const bubble = document
        .querySelector('[data-testid="lw-msg-s5-action"] .lw-bubble')
        ?.getBoundingClientRect();
      const pinBtn = document
        .querySelector('[data-testid="lw-retro-pin-s5-action"]')
        ?.getBoundingClientRect();
      const dock = document
        .querySelector('[data-testid="lw-composer-dock"]')
        ?.getBoundingClientRect();
      return {
        bubbleBottom: bubble ? Math.round(bubble.bottom) : 9999,
        pinBottom: pinBtn ? Math.round(pinBtn.bottom) : 9999,
        dockTop: dock ? Math.round(dock.top) : 0,
      };
    });
    assert.ok(
      enBubbleFit.bubbleBottom <= enBubbleFit.dockTop - 2 &&
        enBubbleFit.pinBottom <= enBubbleFit.dockTop - 2,
      `EN Stage 5 2nd bubble/button clipped by composer dock: ${JSON.stringify(enBubbleFit)}`,
    );
    await maybeShot(desktop, shotDir, '03-homepage-stage5-desktop-en-active.png');

    await desktop.getByTestId('lw-retro-source-btn').click();
    await desktop.getByTestId('retro-source-drawer').waitFor();
    const enHomeText = await desktop.evaluate(() => {
      const selectors = [
        '[data-testid="landing-hero"]',
        '[data-testid="live-workbench"]',
        '[data-testid="retro-source-drawer"]',
        '[data-testid="trust-cards-section"]',
      ];
      return selectors.map((s) => document.querySelector(s)?.textContent ?? '').join('\n');
    });
    assert.doesNotMatch(
      enHomeText,
      CJK_RE,
      `Homepage ?lang=en Stage 5 leaked CJK: ${enHomeText.match(/[\u4e00-\u9fff]+/g)?.join(', ')}`,
    );
    await desktop.keyboard.press('Escape');

    // 3. Fullscreen /demo/ Stage 5 (Desktop 1440x900, ZH + EN) — real PierWebPluginHost APIs
    await desktop.goto(`${site.origin}${BASE_PREFIX}demo/?lang=zh`, { waitUntil: 'networkidle' });
    await desktop.getByTestId('showcase-card-custom-plugin').click();
    await desktop.getByTestId('demo-retro-hotswap-bar').waitFor();
    assert.equal(
      await desktop.getByTestId('demo-retro-hotswap-bar').getAttribute('data-retro-enabled'),
      'false',
    );
    assert.equal(await desktop.getByTestId('retro-wall-panel').count(), 0);

    // Enable plugin in /demo/ -> real bubble pills, real message action, real side pane tab!
    await desktop.getByTestId('demo-retro-toggle-btn').click();
    await desktop.waitForFunction(() => document.documentElement.dataset.retroPlugin === 'active');
    await desktop.getByTestId('retro-wall-panel').waitFor();
    await desktop.getByTestId('answer-plugin-pills').first().waitFor();
    const pinAction = desktop.getByTestId('message-action-plugin-save-retro-wall').first();
    await pinAction.waitFor();
    assert.equal(await desktop.getByTestId('retro-wall-count').innerText(), '1');

    await pinAction.click();
    assert.equal(await desktop.getByTestId('retro-wall-count').innerText(), '2');
    await assertNoOverflow(desktop, 'demo stage5 desktop zh');
    await maybeShot(desktop, shotDir, '04-demo-stage5-desktop-light-active.png');

    // Soft disable -> pure restore; re-enable -> count stays 2!
    await desktop.getByTestId('demo-retro-toggle-btn').click();
    await desktop.waitForFunction(() => document.documentElement.dataset.retroPlugin === undefined);
    await desktop.getByTestId('retro-wall-panel').waitFor({ state: 'detached' });
    await desktop.getByTestId('answer-plugin-pills').first().waitFor({ state: 'detached' });
    await desktop
      .getByTestId('message-action-plugin-save-retro-wall')
      .first()
      .waitFor({ state: 'detached' });

    await desktop.getByTestId('demo-retro-toggle-btn').click();
    await desktop.getByTestId('retro-wall-panel').waitFor();
    assert.equal(await desktop.getByTestId('retro-wall-count').innerText(), '2');

    // /demo/?lang=en strict ZERO CJK check for Stage 5 plugin UI + source drawer
    await desktop.goto(`${site.origin}${BASE_PREFIX}demo/?lang=en`, { waitUntil: 'networkidle' });
    await desktop.getByTestId('showcase-card-custom-plugin').click();
    await desktop.getByTestId('demo-retro-toggle-btn').click();
    await desktop.getByTestId('retro-wall-panel').waitFor();
    await desktop.getByTestId('demo-retro-source-btn').click();
    await desktop.getByTestId('retro-source-drawer').waitFor();
    const enDemoText = await desktop.evaluate(() => {
      const selectors = [
        '[data-testid="showcase-strip"]',
        '[data-testid="demo-retro-hotswap-bar"]',
        '[data-testid="retro-wall-panel"]',
        '[data-testid="retro-source-drawer"]',
        '[data-testid="answer-plugin-pills"]',
        '[data-testid="message-action-plugin-save-retro-wall"]',
      ];
      return selectors
        .map((s) =>
          [...document.querySelectorAll(s)]
            .map((el) => {
              const clone = el.cloneNode(true) as HTMLElement;
              clone.querySelectorAll('[data-testid="locale-switch"]').forEach((n) => n.remove());
              return clone.textContent ?? '';
            })
            .join('\n'),
        )
        .join('\n');
    });
    assert.doesNotMatch(
      enDemoText,
      CJK_RE,
      `/demo/?lang=en Stage 5 leaked CJK: ${enDemoText.match(/[\u4e00-\u9fff]+/g)?.join(', ')}`,
    );
    await desktop.close();

    // 4. Mobile 390x844 — Homepage Stage 5 Drawer Open/Close + /demo/ Stage 5
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    bindErrors(mobile, 'mobile-stage5');
    await mobile.goto(`${site.origin}${BASE_PREFIX}?lang=zh`, { waitUntil: 'networkidle' });
    await mobile.getByTestId('lw-stage-pill-5').click();
    await mobile.getByTestId('lw-frame').scrollIntoViewIfNeeded();
    await mobile.getByTestId('lw-retro-toggle-btn').click();
    await mobile.getByTestId('lw-retro-pin-s5-decision').click();
    await assertNoOverflow(mobile, 'mobile home stage5 drawer closed');
    assert.equal(await mobile.getByTestId('lw-desktop-retro-slot').isVisible(), false);
    const mobileIconBox = await mobile.evaluate(() => {
      const svg = document.querySelector('[data-testid="lw-mobile-matters-trigger"] svg');
      const rect = svg?.getBoundingClientRect();
      return rect ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null;
    });
    assert.ok(
      mobileIconBox && mobileIconBox.width >= 12 && mobileIconBox.height >= 12,
      `Mobile matters pill SVG icon must not be squished: ${JSON.stringify(mobileIconBox)}`,
    );
    await maybeShot(mobile, shotDir, '06-homepage-stage5-mobile-drawer-closed.png');

    await mobile.getByTestId('lw-mobile-retro-trigger').click();
    const mobileRetroDrawer = mobile.getByTestId('lw-mobile-retro-drawer');
    await mobileRetroDrawer.waitFor();
    await mobileRetroDrawer.getByTestId('retro-card-retro-s5-decision').waitFor();
    await assertNoOverflow(mobile, 'mobile home stage5 drawer open');
    await maybeShot(mobile, shotDir, '05-homepage-stage5-mobile-drawer-open.png');

    await mobileRetroDrawer.getByTestId('retro-panel-close').click();
    await mobileRetroDrawer.waitFor({ state: 'detached' });

    // Mobile /demo/ Stage 5 check
    await mobile.goto(`${site.origin}${BASE_PREFIX}demo/?lang=zh`, { waitUntil: 'networkidle' });
    await mobile.getByTestId('showcase-card-custom-plugin').click();
    await mobile.getByTestId('demo-retro-toggle-btn').click();
    await mobile.waitForFunction(() => document.documentElement.dataset.retroPlugin === 'active');
    await assertNoOverflow(mobile, 'mobile demo stage5 active');
    await mobile.getByTestId('demo-retro-open-wall-btn').click();
    await mobile.getByTestId('retro-wall-panel').waitFor();
    await assertNoOverflow(mobile, 'mobile demo stage5 drawer open');
    await mobile.close();

    assert.deepEqual(errors, [], `Browser errors detected:\n${errors.join('\n')}`);
  },
);
