import type { Page } from 'playwright';

/**
 * Shared mobile navigation entry points for browser tests. Each helper is
 * idempotent: it only acts when the requested layer is not already visible.
 * The visible layer is the URL-derived `.app-frame[data-mobile-layer]`.
 */

export type MobileLayer = 'list' | 'compose' | 'detail' | 'view' | 'more';

export async function mobileLayer(page: Page): Promise<string | null> {
  return page.locator('.app-frame').first().getAttribute('data-mobile-layer');
}

export async function waitForMobileLayer(page: Page, layer: MobileLayer): Promise<void> {
  await page.locator(`.app-frame[data-mobile-layer="${layer}"]`).waitFor();
}

/** Show the mobile session list root, using the visible back control when needed. */
export async function openMobileSessionList(page: Page): Promise<void> {
  await page.locator('.app-frame[data-mobile-layer]').first().waitFor();
  const layer = await mobileLayer(page);
  if (layer === 'list') {
    await page.locator('[data-pier-sidebar]').first().waitFor();
    return;
  }
  if (layer === 'compose') await page.getByTestId('mobile-sidebar-toggle').click();
  else if (layer === 'detail') await page.locator('.thread-head .back').click();
  else throw new Error(`openMobileSessionList: unsupported mobile layer ${String(layer)}`);
  await waitForMobileLayer(page, 'list');
  await page.locator('[data-pier-sidebar]').first().waitFor();
}

/** Open the new-session (compose) layer from the session list. */
export async function openMobileCompose(page: Page): Promise<void> {
  await page.locator('.app-frame[data-mobile-layer]').first().waitFor();
  if ((await mobileLayer(page)) === 'compose') {
    await page.getByTestId('home-composer').waitFor();
    return;
  }
  await openMobileSessionList(page);
  await page.getByTestId('sidebar-new-chat').click();
  await waitForMobileLayer(page, 'compose');
  await page.getByTestId('home-composer').waitFor();
}

/** Open the session menu of the current thread header (legacy ⓘ details menu for now). */
export async function openSessionMenu(page: Page): Promise<void> {
  const menu = page.locator(
    '.thread-head .head-menu:has(> summary:is([aria-label="会话信息"], [aria-label="Session details"]))',
  );
  if ((await menu.getAttribute('open')) !== null) return;
  await menu.locator('> summary').click();
  await page.locator('.thread-head .head-menu[open] > dl').waitFor();
}

/** Wait until a closed mobile overlay has removed its own history step. */
export async function waitForOverlayHistorySettled(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      !(history.state && typeof history.state === 'object' && 'pierOverlayKey' in history.state),
  );
}

/** Open the mobile "more" layer via the Tab Bar More cell. */
export async function openMobileMore(page: Page): Promise<void> {
  await page.locator('.app-frame[data-mobile-layer]').first().waitFor();
  if ((await mobileLayer(page)) === 'more') {
    await page.getByTestId('mobile-more-page').waitFor();
    return;
  }
  const layer = await mobileLayer(page);
  if (layer === 'compose' || layer === 'detail') await openMobileSessionList(page);
  await page.getByTestId('mobile-tab-more').click();
  await waitForMobileLayer(page, 'more');
  await page.getByTestId('mobile-more-page').waitFor();
}
