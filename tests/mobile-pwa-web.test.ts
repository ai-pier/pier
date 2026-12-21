import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, devices, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  mobileLayer,
  openMobileCompose,
  openMobileSessionList,
  openSessionMenu,
  waitForMobileLayer,
  waitForOverlayHistorySettled,
} from './helpers/mobile-nav.ts';

interface Manifest {
  name: string;
  short_name: string;
  display: string;
  start_url: string;
  scope: string;
  background_color: string;
  theme_color: string;
  icons: { src: string; sizes: string; type: string }[];
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'pier-mobile-pwa-'));
  const session: NativeSession = {
    nativeId: '11111111-1111-4111-8111-111111111111',
    title: '移动端浏览器回归',
    activity: { state: 'idle' },
    cwd: directory,
    updatedAt: new Date().toISOString(),
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return {
        session,
        messages: Array.from({ length: 48 }, (_, i) => ({
          id: 'mobile-' + i,
          role: i % 2 ? ('assistant' as const) : ('user' as const),
          text: '核对窄屏、主题与内部滚动边界 ' + i,
        })),
        access: { mode: 'reply' },
      };
    },
    async send() {
      assert.fail('Read-only mobile PWA regression must not send');
    },
  };
  const service = new PierService([{ adapter, source: 'mobile-pwa' }], () => true);
  const id = (await service.list()).sessions[0].id;
  const journal = new SendJournal(directory);
  const server = buildServer({ service, journal, webRoot: resolve('apps/web/dist') });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const thread = base + '/#token=' + journal.token + '&session=' + encodeURIComponent(id);
  const home = base + '/#token=' + journal.token;
  return { browser, base, thread, home, id };
}

async function assertTheme(page: Page, theme: 'light' | 'dark') {
  await page.waitForFunction(
    (expected) =>
      document.documentElement.dataset.theme === expected &&
      document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ===
        getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim(),
    theme,
  );
  const colors = await page.evaluate(() => {
    const content = document.querySelector('meta[name="theme-color"]')!.getAttribute('content')!;
    const sample = document.createElement('div');
    sample.style.backgroundColor = content;
    document.body.append(sample);
    const actual = getComputedStyle(sample).backgroundColor;
    sample.remove();
    return {
      content,
      actual,
      frame: getComputedStyle(document.querySelector('.app-frame')!).backgroundColor,
      header: getComputedStyle(document.querySelector('.thread-head')!).backgroundColor,
      scheme: document.querySelector('meta[name="color-scheme"]')!.getAttribute('content'),
    };
  });
  assert.equal(colors.content, theme === 'dark' ? '#14171e' : '#ffffff');
  assert.equal(colors.actual, colors.frame);
  assert.equal(colors.actual, colors.header);
  assert.equal(colors.scheme, theme);
}

test('public PWA resources and 390px touch workbench work in light and dark modes', async (t) => {
  const { browser, base, thread } = await fixture(t);
  const screenshots = resolve('node_modules/.cache/mobile-pwa');
  await mkdir(screenshots, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await t.test(theme, async () => {
      const context = await browser.newContext({
        ...devices['iPhone 13'],
        viewport: { width: 390, height: 844 },
        colorScheme: theme,
      });
      try {
        // This context has never logged in. Manifest and icons are data-free public dist assets.
        const response = await context.request.get(base + '/manifest.webmanifest');
        assert.equal(response.status(), 200);
        assert.match(response.headers()['content-type'], /^application\/manifest\+json\b/);
        const manifest = (await response.json()) as Manifest;
        assert.equal(manifest.name, 'AI Pier');
        assert.equal(manifest.short_name, 'Pier');
        assert.equal(manifest.display, 'standalone');
        assert.equal(manifest.start_url, './');
        assert.equal(manifest.scope, './');
        assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
        assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
        assert.ok(manifest.icons.length >= 3);
        for (const icon of manifest.icons) {
          const resource = await context.request.get(
            new URL(icon.src, base + '/manifest.webmanifest').href,
          );
          assert.equal(resource.status(), 200);
          assert.ok(resource.headers()['content-type'].startsWith(icon.type));
        }
        assert.equal((await context.request.get(base + '/api/sessions')).status(), 401);
        assert.equal((await context.request.get(base + '/.env')).status(), 404);

        await context.addInitScript((value) => {
          if (localStorage.getItem('ai-pier.theme') === null) {
            localStorage.setItem('ai-pier.theme', value);
          }
        }, theme);
        const page = await context.newPage();
        await page.goto(thread);
        await page.locator('.transcript [data-message-id]').first().waitFor();
        await assertTheme(page, theme);
        assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
        assert.equal(
          await page.locator('meta[name="mobile-web-app-capable"]').getAttribute('content'),
          'yes',
        );
        const layout = await page.evaluate(() => ({
          body: getComputedStyle(document.body).overscrollBehaviorY,
          html: getComputedStyle(document.documentElement).overscrollBehaviorY,
          transcript: getComputedStyle(document.querySelector('.transcript')!).overscrollBehaviorY,
          height: document.querySelector('.app-frame')!.getBoundingClientRect().height,
          viewport: innerHeight,
          units: getComputedStyle(document.body).getPropertyValue('--pier-vv-height').trim(),
          expectedUnits: CSS.supports('height', '100dvh') ? '100dvh' : '100vh',
          overflow: document.documentElement.scrollWidth - innerWidth,
        }));
        assert.equal(layout.body, 'none');
        assert.equal(layout.html, 'none');
        assert.equal(layout.transcript, 'contain');
        assert.equal(layout.height, layout.viewport);
        assert.equal(layout.units, layout.expectedUnits);
        assert.equal(layout.overflow, 0);
        await page.screenshot({ path: join(screenshots, theme + '.png') });
        const next = theme === 'light' ? 'dark' : 'light';
        await page.locator('.thread-head .back').click();
        await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
        await page.getByTestId('mobile-tab-more').click();
        await page.getByTestId('mobile-more-page').waitFor();
        await page.getByRole('button', { name: /切换到.*模式|Switch to.*mode/ }).click();
        // The theme row is on the More layer; re-enter the thread so the
        // header-color assertion samples the real detail chrome.
        await page.getByTestId('mobile-tab-console').click();
        await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
        await page.locator('[data-session-id]').first().click();
        await page.locator('.transcript [data-message-id]').first().waitFor();
        await assertTheme(page, next);
        await page.goto(thread);
        await page.reload();
        await page.locator('.transcript [data-message-id]').first().waitFor();
        await assertTheme(page, next);
        await page.locator('.thread-head .back').click();
        await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
        await page.locator('[data-pier-sidebar]').first().waitFor();
        const beforeGesture = page.url();
        const touch = await context.newCDPSession(page);
        await touch.send('Input.synthesizeScrollGesture', {
          x: 160,
          y: 100,
          yDistance: 180,
          gestureSourceType: 'touch',
        });
        assert.equal(page.url(), beforeGesture);
        assert.equal(await page.evaluate(() => scrollY), 0);
        await page.screenshot({ path: join(screenshots, next + '-drawer.png') });
        await touch.detach();
      } finally {
        await context.close();
      }
    });
  }
  t.diagnostic('390px iPhone touch screenshots: ' + screenshots);
});

async function historyFacts(page: Page) {
  return page.evaluate(() => ({
    length: history.length,
    session: new URLSearchParams(location.hash.slice(1)).get('session'),
    compose: new URLSearchParams(location.hash.slice(1)).get('compose'),
  }));
}

async function openShare(page: Page, expectedLength: number) {
  await openSessionMenu(page);
  assert.equal((await historyFacts(page)).length, expectedLength);
  const menu = page.getByTestId('session-menu');
  await menu.getByRole('button', { name: '分享会话' }).click();
  await menu.waitFor({ state: 'detached' });
  await page.locator('.share-panel').waitFor();
}

test('390px system back walks the URL-derived navigation stack and 1440 history is unchanged', async (t) => {
  const { browser, thread, id } = await fixture(t);
  await t.test('390 deep link, overlays, compose and reload', async () => {
    // A brand-new context opens a public session ID directly, as a notification would.
    const context = await browser.newContext({
      ...devices['iPhone 13'],
      viewport: { width: 390, height: 844 },
    });
    t.after(() => context.close());
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(thread);
    await page.locator('.transcript [data-message-id]').first().waitFor();
    await waitForMobileLayer(page, 'detail');
    assert.equal(await page.locator('[data-pier-sidebar]').first().isVisible(), false);
    const deep = await historyFacts(page);
    assert.equal(deep.session, id);
    // about:blank + synthesized list root + the deep link itself.
    assert.equal(deep.length, 3);

    // Synthesized back stack: one back step lands on the list root, forward restores detail.
    await page.goBack();
    await waitForMobileLayer(page, 'list');
    await page.locator('[data-pier-sidebar]').first().waitFor();
    assert.equal((await historyFacts(page)).session, null);
    await page.goForward();
    await waitForMobileLayer(page, 'detail');
    await page.locator('.transcript [data-message-id]').first().waitFor();

    // A reload keeps the layer and does not synthesize a second root entry.
    await page.reload();
    await page.locator('.transcript [data-message-id]').first().waitFor();
    assert.equal(await mobileLayer(page), 'detail');
    assert.equal((await historyFacts(page)).length, deep.length);

    // The share dialog replaces the menu's step. Back closes only the dialog.
    await openShare(page, deep.length + 1);
    const share = page.locator('.share-panel');
    await page.waitForFunction(() => history.state?.pierOverlay === 'share');
    assert.equal((await historyFacts(page)).length, deep.length + 1);
    await page.goBack();
    await share.waitFor({ state: 'detached' });
    assert.equal(await mobileLayer(page), 'detail');
    assert.equal((await historyFacts(page)).session, id);

    // Closing in code pops its history step: the next back goes to the list, not a stale step.
    await openShare(page, deep.length + 1);
    await page.waitForFunction(() => history.state?.pierOverlay === 'share');
    await page.keyboard.press('Escape');
    await share.waitFor({ state: 'detached' });
    await waitForOverlayHistorySettled(page);
    assert.equal(await mobileLayer(page), 'detail');
    await page.goBack();
    await waitForMobileLayer(page, 'list');

    // List -> detail pushes; system back returns; the header back control pops instead of pushing.
    await page.locator('[data-session-id="' + id + '"]').click();
    await waitForMobileLayer(page, 'detail');
    const pushed = await historyFacts(page);
    await page.goBack();
    await waitForMobileLayer(page, 'list');
    await page.locator('[data-session-id="' + id + '"]').click();
    await waitForMobileLayer(page, 'detail');
    await openMobileSessionList(page);
    assert.equal((await historyFacts(page)).length, pushed.length);

    // Compose is its own layer pushed from the list, with a labelled back control and no list close button.
    assert.equal(await page.locator('.sidebar-mobile-close').count(), 0);
    await openMobileCompose(page);
    assert.equal((await historyFacts(page)).compose, '1');
    assert.equal((await page.getByTestId('mobile-sidebar-toggle').innerText()).trim(), '会话列表');
    await page.reload();
    await page.getByTestId('home-composer').waitFor();
    assert.equal(await mobileLayer(page), 'compose');
    await page.goBack();
    await waitForMobileLayer(page, 'list');
    await openMobileCompose(page);
    await openMobileSessionList(page);
    assert.equal((await historyFacts(page)).compose, null);
    assert.deepEqual(errors, []);
  });

  await t.test('1440 desktop adds no history entries for overlays or deep links', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    t.after(() => page.close());
    await page.goto(thread);
    await page.locator('.transcript [data-message-id]').first().waitFor();
    assert.equal(await page.locator('.app-frame').getAttribute('data-mobile-layer'), null);
    // about:blank + the deep link: desktop never synthesizes a list root.
    assert.equal((await historyFacts(page)).length, 2);
    await openShare(page, 2);
    assert.equal((await historyFacts(page)).length, 2);
    await page.keyboard.press('Escape');
    await page.locator('.share-panel').waitFor({ state: 'detached' });
    assert.equal((await historyFacts(page)).length, 2);
    await page.getByTestId('sidebar-new-chat').click();
    await page.getByTestId('home-composer').waitFor();
    const fresh = await historyFacts(page);
    assert.deepEqual([fresh.length, fresh.session, fresh.compose], [3, null, null]);
    await page.goBack();
    await page.locator('.transcript [data-message-id]').first().waitFor();
    assert.equal((await historyFacts(page)).session, id);
  });
});

test('viewport CSS keeps 100vh/body protection without modern supports and leaves embed hosts alone', async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const viewportCss = await readFile('apps/web/src/viewport.css', 'utf8');
  await page.setContent('<body data-pier-workbench><div class="app-frame"></div></body>');
  await page.addStyleTag({ content: viewportCss });
  await page.addStyleTag({ content: '.app-frame{height:var(--pier-vv-height)}' });
  // Remove exactly the rules an old parser cannot apply, without replacing the production body rule.
  await page.evaluate(() => {
    const sheet = document.styleSheets[0];
    for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
      const rule = sheet.cssRules[i];
      if (
        (rule instanceof CSSSupportsRule && rule.conditionText.includes('100dvh')) ||
        (rule instanceof CSSStyleRule && rule.selectorText.includes(':has('))
      ) {
        sheet.deleteRule(i);
      }
    }
  });
  const legacy = await page.evaluate(() => ({
    unit: getComputedStyle(document.body).getPropertyValue('--pier-vv-height').trim(),
    body: getComputedStyle(document.body).overscrollBehaviorY,
    html: getComputedStyle(document.documentElement).overscrollBehaviorY,
    height: document.querySelector('.app-frame')!.getBoundingClientRect().height,
    viewport: innerHeight,
  }));
  assert.equal(legacy.unit, '100vh');
  assert.equal(legacy.body, 'none');
  assert.equal(legacy.html, 'auto');
  assert.equal(legacy.height, legacy.viewport);

  await page.setContent('<body><div data-pier-embed><div class="dlg-embed-body">Embed</div></div>');
  await page.addStyleTag({ content: viewportCss });
  await page.addStyleTag({ content: await readFile('packages/react/src/embed.css', 'utf8') });
  const host = await page.evaluate(() => ({
    body: getComputedStyle(document.body).overscrollBehaviorY,
    html: getComputedStyle(document.documentElement).overscrollBehaviorY,
    units: getComputedStyle(document.body).getPropertyValue('--pier-vv-height'),
    embed: getComputedStyle(document.querySelector('.dlg-embed-body')!).overscrollBehaviorY,
  }));
  assert.deepEqual(host, { body: 'auto', html: 'auto', units: '', embed: 'contain' });
});
