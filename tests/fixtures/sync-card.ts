import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright';

export async function checkSyncCard(
  page: Page,
  card: Locator,
  name: string,
  checkOpen: () => Promise<void>,
) {
  const directory = process.env.PIER_SCREENSHOT_DIR;
  const { width } = page.viewportSize()!;
  const theme = await page.locator('html').getAttribute('data-theme');
  const toggle = card.locator('.flow-sync-toggle');
  async function capture(state: string) {
    await card.scrollIntoViewIfNeeded();
    assert.ok(
      await card.evaluate((el) => {
        const { left, right, top, bottom } = el.getBoundingClientRect();
        const transcript = el.closest('[data-testid="transcript"]')!.getBoundingClientRect();
        return (
          left >= 0 &&
          right <= window.innerWidth &&
          top >= transcript.top - 1 &&
          bottom <= transcript.bottom + 1 &&
          el.scrollWidth <= el.clientWidth + 1
        );
      }),
      `${name} overflows at ${width}px`,
    );
    if (directory && width !== 360) {
      await mkdir(directory, { recursive: true });
      await page.screenshot({
        path: join(directory, `${name}-${state}-${theme}-${width}.png`),
        animations: 'disabled',
      });
    }
  }

  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await capture('collapsed');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await toggle.evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
  if (width === 360 && (await card.locator('.flow-sync-dot').count())) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(
      await card.locator('.flow-sync-dot').evaluate((el) => getComputedStyle(el).animationName),
      'none',
    );
    await page.emulateMedia({ reducedMotion: null });
  }
  await checkOpen();
  await capture('expanded');
  await page.keyboard.press('Tab');
  await toggle.focus();
  assert.ok(await toggle.evaluate((el) => el.matches(':focus-visible')));
  assert.equal(await toggle.evaluate((el) => getComputedStyle(el).outlineWidth), '2px');
  await page.keyboard.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await toggle.blur();
}
