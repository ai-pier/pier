import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Locator, type Page } from 'playwright';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));
const BASE_PREFIX = '/pier/';
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
const HEAVY_CONCEPT_RE = /定时|提示词|作用域|0 模型|策略记忆|多总控|Cron|prompt|scope|policy/i;

const COPY = {
  zh: {
    hint: '有 2 个事项等你拍板，在『总览』里一起处理？',
    open: '打开总览',
    quote: '刚来的时候你甚至看不到它，不用担心要学一堆新概念；它会在需要的时候出现。',
    done: '2 个事项已同步回各自原主控 · 全部清空',
    sentence: '网关先灰度 10%，Q1 简报按脱敏版直接定稿',
    title: '总览',
  },
  en: {
    hint: '2 matters have pending decisions waiting. Handle them together in Overview?',
    open: 'Open Overview',
    quote:
      "You won't even see it on day one—no extra concepts to learn. It simply shows up when you need it.",
    done: '2 matters synced back to their own leads · all clear',
    sentence: 'Gateway canary 10% first, finalize the Q1 brief as the redacted draft',
    title: 'Overview',
  },
} as const;

type Locale = keyof typeof COPY;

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
  const m = await page.evaluate(() => {
    const board = document.querySelector('[data-testid="ov-board"]');
    return {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      boardOverflow: board ? board.scrollWidth - board.clientWidth : 0,
    };
  });
  assert.ok(
    m.scrollWidth <= m.clientWidth,
    `${label}: horizontal overflow (${m.scrollWidth} > ${m.clientWidth})`,
  );
  assert.ok(m.boardOverflow <= 1, `${label}: overview board overflows by ${m.boardOverflow}px`);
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

async function textOf(locator: Locator): Promise<string> {
  return (await locator.innerText()).replace(/\s+/g, ' ').trim();
}

/** Asserts the open board is exactly 2 minimal cards: no tabs, selects, toggles or setting walls. */
async function assertMinimalBoard(page: Page, locale: Locale, label: string): Promise<void> {
  const board = page.getByTestId('ov-board');
  await board.waitFor();
  assert.equal(await page.locator('[data-testid^="ov-card-"]').count(), 2, `${label}: 2 cards`);
  assert.equal(await board.locator('select, textarea, [role="tab"], [role="switch"]').count(), 0);
  assert.equal(await board.locator('input').count(), 1, `${label}: only the one-line batch input`);
  assert.equal(await board.locator('input[type="checkbox"], input[type="radio"]').count(), 0);
  assert.equal(await page.locator('select').count(), 0, `${label}: zero native <select>`);
  const boardText = await textOf(board);
  assert.doesNotMatch(boardText, HEAVY_CONCEPT_RE, `${label}: heavy concept leaked: ${boardText}`);
  assert.equal(await textOf(page.getByTestId('ov-quote')), COPY[locale].quote);
  if (locale === 'en') {
    assert.doesNotMatch(boardText, CJK_RE, `${label}: EN board leaked CJK: ${boardText}`);
  }
}

/** One tap per card, replay, then clear both cards at once with one sentence. */
async function decideBothWays(page: Page, locale: Locale, label: string): Promise<void> {
  await page.getByTestId('ov-chip-matter_a-canary-10').click();
  await page.getByTestId('ov-decided-matter_a').waitFor();
  assert.equal(await page.getByTestId('ov-board').getAttribute('data-pending'), '1');
  await page.getByTestId('ov-chip-matter_b-redacted-final').click();
  await page.getByTestId('ov-done').waitFor();
  assert.match(await textOf(page.getByTestId('ov-done')), new RegExp(escapeRe(COPY[locale].done)));
  assert.equal(await page.locator('[data-testid^="ov-card-"]').count(), 0, `${label}: cleared`);

  await page.getByTestId('ov-replay-btn').click();
  await page.getByTestId('ov-card-matter_a').waitFor();
  assert.equal(await page.getByTestId('ov-board').getAttribute('data-pending'), '2');

  await page.getByTestId('ov-batch-input').fill('hello');
  await page.getByTestId('ov-batch-send').click();
  await page.getByTestId('ov-batch-unmatched').waitFor();
  assert.equal(await page.getByTestId('ov-board').getAttribute('data-pending'), '2');

  await page.getByTestId('ov-batch-prefill').click();
  assert.equal(await page.getByTestId('ov-batch-input').inputValue(), COPY[locale].sentence);
  await page.getByTestId('ov-batch-send').click();
  await page.getByTestId('ov-done').waitFor();
  assert.equal(await page.getByTestId('ov-board').getAttribute('data-pending'), '0');
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function openHomepageStage6(page: Page, origin: string, locale: Locale): Promise<void> {
  await page.goto(`${origin}${BASE_PREFIX}?lang=${locale}`, { waitUntil: 'networkidle' });
  await page.getByTestId('lw-stage-pill-6').click();
  await page.getByTestId('lw-ov-stage').waitFor();
}

async function overviewNavEntries(page: Page): Promise<number> {
  return page
    .locator('[data-plugin="showcase-overview"][data-workspace-view-tab="overview"]:visible')
    .count();
}

test(
  'Stage ⑥ Overview shows up on demand on homepage LiveWorkbench & /demo/ Step 05 (ZH/EN, light/dark, desktop/mobile)',
  { timeout: 180_000 },
  async (t) => {
    const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-stage6-qa-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));
    const shotDir = process.env.STAGE6_SCREENSHOT_DIR?.trim() || undefined;
    if (shotDir) await mkdir(shotDir, { recursive: true });

    const outDir = join(workDir, 'pages');
    const built = spawnSync(
      process.execPath,
      ['build.mjs', outDir, '--showcase', '--base', BASE_PREFIX, '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 90_000 },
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

    // 1. Homepage Stage ⑥ — desktop 1440x900, ZH + EN, light + dark
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    bindErrors(desktop, 'home-desktop');
    for (const locale of ['zh', 'en'] as const) {
      await openHomepageStage6(desktop, site.origin, locale);
      const frame = desktop.getByTestId('lw-frame');
      assert.equal(await frame.getAttribute('data-onboarding-stage'), '6');
      assert.equal(await textOf(desktop.getByTestId('lw-stage-pill-6')), `⑥ ${COPY[locale].title}`);

      // Hidden by default: no Overview entry anywhere, only a light hint + backlog badges.
      const stage = desktop.getByTestId('lw-ov-stage');
      assert.equal(await stage.getAttribute('data-overview'), 'hidden');
      assert.equal(await desktop.getByTestId('lw-ov-rail-entry').count(), 0);
      assert.equal(await desktop.getByTestId('ov-board').count(), 0);
      assert.equal(await stage.locator('input, select, textarea').count(), 0);
      await desktop.getByTestId('lw-ov-badge-matter_a').waitFor();
      await desktop.getByTestId('lw-ov-badge-matter_b').waitFor();
      const railHint = desktop.getByTestId('ov-hint-rail');
      assert.equal(await textOf(railHint.locator('.ov-hint-text')), COPY[locale].hint);
      assert.equal(await textOf(desktop.getByTestId('ov-open-btn-rail')), COPY[locale].open);
      assert.equal(await desktop.getByTestId('ov-hint-main').isVisible(), false);
      if (locale === 'en') {
        assert.doesNotMatch(await textOf(stage), CJK_RE, 'EN hidden stage leaked CJK');
      }

      for (const theme of ['light', 'dark'] as const) {
        await setDocsTheme(desktop, theme);
        await assertNoOverflow(desktop, `home stage6 hidden ${locale} ${theme}`);
      }
      await setDocsTheme(desktop, 'light');
      await maybeShot(desktop, shotDir, `01-home-stage6-hidden-${locale}.png`);

      await desktop.getByTestId('ov-open-btn-rail').click();
      assert.equal(await stage.getAttribute('data-overview'), 'open');
      await desktop.getByTestId('lw-ov-rail-entry').waitFor();
      assert.equal(await desktop.getByTestId('ov-hint-rail').count(), 0);
      await assertMinimalBoard(desktop, locale, `home desktop ${locale}`);
      const fold = await desktop.evaluate(() =>
        Math.round(
          document.querySelector('[data-testid="lw-frame"]')?.getBoundingClientRect().bottom ??
            9999,
        ),
      );
      assert.ok(fold <= 900, `Stage 6 frameBottom ${fold}px > 900px`);
      for (const theme of ['light', 'dark'] as const) {
        await setDocsTheme(desktop, theme);
        await assertNoOverflow(desktop, `home stage6 open ${locale} ${theme}`);
        await maybeShot(desktop, shotDir, `02-home-stage6-open-${locale}-${theme}.png`);
      }
      await setDocsTheme(desktop, 'light');

      await decideBothWays(desktop, locale, `home desktop ${locale}`);
      assert.equal(await desktop.getByTestId('lw-ov-badge-matter_a').count(), 0);
      await maybeShot(desktop, shotDir, `03-home-stage6-done-${locale}.png`);
      if (locale === 'en') {
        assert.doesNotMatch(await textOf(stage), CJK_RE, 'EN done stage leaked CJK');
      }

      await desktop.getByTestId('ov-restore-btn').click();
      assert.equal(await stage.getAttribute('data-overview'), 'hidden');
      await desktop.getByTestId('ov-hint-rail').waitFor();
      assert.equal(await desktop.getByTestId('lw-ov-rail-entry').count(), 0);
    }

    // 1b. Homepage simulator in mobile mode inside the desktop page
    await openHomepageStage6(desktop, site.origin, 'zh');
    await desktop.getByTestId('lw-viewport-toggle').click();
    assert.equal(await desktop.getByTestId('lw-frame').getAttribute('data-viewport'), 'mobile');
    assert.equal(await desktop.getByTestId('ov-hint-rail').isVisible(), false);
    await desktop.getByTestId('ov-open-btn-main').click();
    await assertMinimalBoard(desktop, 'zh', 'home simulator mobile');
    for (const theme of ['dark', 'light'] as const) {
      await setDocsTheme(desktop, theme);
      await assertNoOverflow(desktop, `home simulator mobile ${theme}`);
      await maybeShot(desktop, shotDir, `04-home-stage6-simulator-mobile-${theme}.png`);
    }
    await decideBothWays(desktop, 'zh', 'home simulator mobile');

    // 2. /demo/ Step 05 — desktop, ZH + EN
    for (const locale of ['zh', 'en'] as const) {
      await desktop.goto(`${site.origin}${BASE_PREFIX}demo/?lang=${locale}`, {
        waitUntil: 'networkidle',
      });
      for (const stepId of ['context', 'matters', 'ecosystem', 'custom-plugin']) {
        await desktop.getByTestId(`showcase-card-${stepId}`).click();
        await desktop.waitForTimeout(120);
        assert.equal(await overviewNavEntries(desktop), 0, `${stepId}: no Overview rail entry`);
        assert.equal(await desktop.locator('[data-testid^="ov-hint-"]:visible').count(), 0);
      }

      await desktop.getByTestId('showcase-card-overview').click();
      await desktop
        .locator('[data-testid="showcase-card-overview"][aria-current="page"]')
        .waitFor();
      const sidebarHint = desktop.getByTestId('ov-hint-sidebar');
      await sidebarHint.waitFor();
      assert.equal(await textOf(sidebarHint.locator('.ov-hint-text')), COPY[locale].hint);
      assert.equal(await desktop.getByTestId('ov-hint-thread').isVisible(), false);
      assert.equal(await overviewNavEntries(desktop), 0, 'hint shown, view still unregistered');
      const order = await desktop.evaluate(() => {
        const hint = document.querySelector('[data-testid="ov-hint-sidebar"]');
        const matters = document.querySelector('.sc-matters-stack');
        if (!hint || !matters) return true;
        return hint.getBoundingClientRect().top < matters.getBoundingClientRect().top;
      });
      assert.equal(order, true, 'hint must sit above the Matter sidebar');
      await assertNoOverflow(desktop, `demo step05 hint ${locale}`);
      await maybeShot(desktop, shotDir, `05-demo-step05-hint-${locale}.png`);

      await desktop.getByTestId('ov-open-btn-sidebar').click();
      await desktop.getByTestId('demo-ov-view').waitFor();
      assert.equal(await overviewNavEntries(desktop), 1, 'Overview entry registered on demand');
      await desktop.getByTestId('rail-view-badge-overview').waitFor();
      await desktop
        .locator('[data-testid="showcase-card-overview"][aria-current="page"]')
        .waitFor();
      await assertMinimalBoard(desktop, locale, `demo desktop ${locale}`);
      await assertNoOverflow(desktop, `demo step05 open ${locale}`);
      await maybeShot(desktop, shotDir, `06-demo-step05-open-${locale}.png`);
      await decideBothWays(desktop, locale, `demo desktop ${locale}`);
      assert.equal(await desktop.getByTestId('rail-view-badge-overview').count(), 0);

      await desktop.getByTestId('ov-restore-btn').click();
      await desktop.getByTestId('demo-ov-view').waitFor({ state: 'detached' });
      assert.equal(await overviewNavEntries(desktop), 0, 'restore unregisters the view');
      await desktop.getByTestId('ov-hint-sidebar').waitFor();

      // Open again, then leave the step: the view must vanish cleanly.
      await desktop.getByTestId('ov-open-btn-sidebar').click();
      await desktop.getByTestId('demo-ov-view').waitFor();
      await desktop.getByTestId('showcase-card-context').click();
      await desktop.getByTestId('demo-ov-view').waitFor({ state: 'detached' });
      assert.equal(await overviewNavEntries(desktop), 0, 'leaving Step 05 unregisters the view');
      assert.equal(await desktop.locator('[data-testid^="ov-hint-"]:visible').count(), 0);
    }

    // 2b. /demo/ dark theme
    const demoDark = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
    });
    bindErrors(demoDark, 'demo-dark');
    await demoDark.addInitScript(() => {
      try {
        if (window === window.top) localStorage.setItem('ai-pier.theme', 'dark');
      } catch {
        /* ignore sandboxed iframes */
      }
    });
    await demoDark.goto(`${site.origin}${BASE_PREFIX}demo/?lang=zh`, { waitUntil: 'networkidle' });
    await demoDark.waitForFunction(() => document.documentElement.style.colorScheme === 'dark');
    await demoDark.getByTestId('showcase-card-overview').click();
    await demoDark.getByTestId('ov-open-btn-sidebar').click();
    await assertMinimalBoard(demoDark, 'zh', 'demo dark');
    await assertNoOverflow(demoDark, 'demo step05 dark');
    await maybeShot(demoDark, shotDir, '07-demo-step05-open-dark.png');
    await decideBothWays(demoDark, 'zh', 'demo dark');
    await demoDark.close();
    await desktop.close();

    // 3. Mobile 390x844 — homepage Stage ⑥ + /demo/ Step 05, ZH + EN, light + dark
    for (const theme of ['light', 'dark'] as const) {
      const mobile = await browser.newPage({
        viewport: { width: 390, height: 844 },
        colorScheme: theme,
      });
      bindErrors(mobile, `mobile-${theme}`);
      await mobile.addInitScript((value) => {
        try {
          if (window === window.top) localStorage.setItem('ai-pier.theme', value);
        } catch {
          /* ignore sandboxed iframes */
        }
      }, theme);
      for (const locale of ['zh', 'en'] as const) {
        await openHomepageStage6(mobile, site.origin, locale);
        await setDocsTheme(mobile, theme);
        await mobile.getByTestId('lw-frame').scrollIntoViewIfNeeded();
        assert.equal(await mobile.getByTestId('lw-ov-rail-entry').count(), 0);
        const mainHint = mobile.getByTestId('ov-hint-main');
        await mainHint.waitFor();
        assert.equal(await textOf(mainHint.locator('.ov-hint-text')), COPY[locale].hint);
        await assertNoOverflow(mobile, `mobile home hidden ${locale} ${theme}`);
        await mobile.getByTestId('ov-open-btn-main').click();
        await assertMinimalBoard(mobile, locale, `mobile home ${locale} ${theme}`);
        await assertNoOverflow(mobile, `mobile home open ${locale} ${theme}`);
        await maybeShot(mobile, shotDir, `08-mobile-home-open-${locale}-${theme}.png`);
        await decideBothWays(mobile, locale, `mobile home ${locale} ${theme}`);
        await assertNoOverflow(mobile, `mobile home done ${locale} ${theme}`);

        await mobile.goto(`${site.origin}${BASE_PREFIX}demo/?lang=${locale}`, {
          waitUntil: 'networkidle',
        });
        for (const stepId of ['context', 'matters', 'ecosystem', 'custom-plugin']) {
          await mobile.getByTestId(`showcase-card-${stepId}`).click();
          await mobile.waitForTimeout(120);
          assert.equal(await overviewNavEntries(mobile), 0, `mobile ${stepId}: no Overview tab`);
          assert.equal(await mobile.locator('[data-testid^="ov-hint-"]:visible').count(), 0);
        }
        await mobile.getByTestId('showcase-card-overview').click();
        const threadHint = mobile.getByTestId('ov-hint-thread');
        await threadHint.waitFor();
        assert.equal(await textOf(threadHint.locator('.ov-hint-text')), COPY[locale].hint);
        await assertNoOverflow(mobile, `mobile demo hint ${locale} ${theme}`);
        await maybeShot(mobile, shotDir, `09-mobile-demo-hint-${locale}-${theme}.png`);
        await mobile.getByTestId('ov-open-btn-thread').click();
        await mobile.getByTestId('demo-ov-view').waitFor();
        assert.equal(await overviewNavEntries(mobile), 1, 'mobile tab registered on demand');
        await assertMinimalBoard(mobile, locale, `mobile demo ${locale} ${theme}`);
        await assertNoOverflow(mobile, `mobile demo open ${locale} ${theme}`);
        await maybeShot(mobile, shotDir, `10-mobile-demo-open-${locale}-${theme}.png`);
        await decideBothWays(mobile, locale, `mobile demo ${locale} ${theme}`);
        await assertNoOverflow(mobile, `mobile demo done ${locale} ${theme}`);
        await mobile.getByTestId('ov-restore-btn').click();
        await mobile.getByTestId('demo-ov-view').waitFor({ state: 'detached' });
        assert.equal(await overviewNavEntries(mobile), 0, 'mobile restore unregisters the tab');
      }
      await mobile.close();
    }

    assert.deepEqual(errors, [], `Browser errors detected:\n${errors.join('\n')}`);
  },
);
