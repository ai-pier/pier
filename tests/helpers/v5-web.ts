import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Browser, Locator, Page } from 'playwright';

export async function screen(browser: Browser, mobile: boolean, theme: 'light' | 'dark') {
  const viewport = mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const context = await browser.newContext({
    locale: 'zh-CN',
    colorScheme: theme,
    viewport,
    hasTouch: mobile,
    isMobile: mobile,
  });
  await context.addInitScript((value) => localStorage.setItem('ai-pier.theme', value), theme);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname);
  });
  page.on('requestfailed', (r) => {
    const error = r.failure()?.errorText;
    if (error === 'net::ERR_ABORTED' && ['fetch', 'eventsource'].includes(r.resourceType())) return;
    errors.push(error + ' ' + new URL(r.url()).pathname);
  });
  const label = viewport.width + '-' + theme;
  const measurements: Record<string, unknown> = { theme, viewport };
  async function snap(state: string) {
    await page.evaluate(() => document.fonts.ready);
    const dir = process.env.V5_QA_SCREENSHOT_DIR ?? resolve('dist/v5-qa');
    await mkdir(dir, { recursive: true });
    const filename = join(dir, 'qa-final-' + label + '-' + state);
    const sizes = await page
      .locator('html,.sg-menu,.sg-menu-list,.sg-readonly-bar,[data-testid=quick-config-page]')
      .evaluateAll((els) => els.map((el) => [el.scrollWidth, el.clientWidth]));
    await page.screenshot({ path: filename + '.png' });
    await writeFile(filename + '.json', JSON.stringify({ state, sizes, ...measurements }, null, 2));
    for (const [width, client] of sizes)
      assert.ok(width <= client, JSON.stringify({ state, width, client }));
  }
  async function check(button: Locator, name: string, text = true) {
    await button.scrollIntoViewIfNeeded();
    const value = await button.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      const center = el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      const paint = (color: string) => {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
      };
      function light() {
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data)
          .map((v) => v / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
      }
      const chain = [];
      for (let node: Element | null = el; node; node = node.parentElement)
        chain.unshift(getComputedStyle(node).backgroundColor);
      chain.forEach(paint);
      const bg = light();
      paint(getComputedStyle(el).color);
      const fg = light();
      return {
        width,
        height,
        center,
        interactive: el.matches('button, a, [role=button]'),
        contrast: Math.max(bg, fg) / Math.min(bg, fg),
      };
    });
    measurements[name] = value;
    assert.ok(
      value.center &&
        (!mobile || !value.interactive || (value.width >= 44 && value.height >= 44)) &&
        value.contrast >= (text ? 4.5 : 3),
      label + ' ' + name + ' ' + JSON.stringify(value),
    );
  }
  const press = (el: Locator) => (mobile ? el.tap() : el.click());
  return {
    page,
    press,
    check,
    snap,
    measurements,
    async finish() {
      await context.close();
      assert.deepEqual(errors, []);
    },
  };
}
export async function quick(page: Page, mobile: boolean, captain: boolean) {
  if (mobile) {
    const labels = page.getByTestId('mobile-tabbar').locator('.mobile-tab-label');
    await labels.first().waitFor();
    if (captain) await labels.filter({ hasText: '船长' }).waitFor();
    assert.deepEqual(
      await labels.allInnerTexts(),
      captain ? ['会话', '船长', '常用', '更多'] : ['会话', '常用', '更多'],
    );
    await page.getByTestId('mobile-tab-quick-config').tap();
  } else await page.getByTestId('nav-quick-config-btn').click();
  await page.getByTestId('quick-config-new-session-defaults').waitFor();
  await page
    .locator(
      '[data-testid="quick-config-runtime-list"], [data-testid="quick-config-all-native-status"]',
    )
    .first()
    .waitFor();
  assert.doesNotMatch(
    await page.getByTestId('quick-config-page').innerText(),
    /openai-responses|anthropic-messages|wireApi/i,
  );
  assert.equal(
    await page
      .getByTestId('quick-config-banner-slot')
      .evaluate((e) => e.getBoundingClientRect().height),
    0,
  );
}
