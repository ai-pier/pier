import assert from 'node:assert/strict';
import { openSessionMenu } from './helpers/mobile-nav.ts';
import type { Locator, Page } from 'playwright';
import type { PierWebPluginRuntime } from '../packages/sdk/src/index.ts';

export async function checkWidth(page: Page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
}

function luminance(color: string) {
  const channels = color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
  assert.ok(channels, `Expected an opaque RGB color, got ${color}`);
  const [r, g, b] = channels.slice(1).map((value) => {
    const v = Number(value) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function checkContrast(background: string, foreground: string, theme: string) {
  const bg = luminance(background);
  const fg = luminance(foreground);
  const ratio = (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
  assert.equal(bg < fg, theme === 'dark', `${theme} background ${background}, ink ${foreground}`);
  assert.ok(ratio >= 4.5, `${background} / ${foreground} contrast ${ratio}`);
}

async function colors(locator: Locator) {
  return locator.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
    const css = getComputedStyle(el);
    return { background: css.backgroundColor, ink: css.color, border: css.borderTopColor };
  });
}

async function checkBadge(badge: Locator, theme: string) {
  await badge.page().mouse.move(1, 1);
  await badge.waitFor();
  const initial = await colors(badge);
  if (theme === 'dark') assert.notEqual(initial.background, 'rgb(243, 244, 246)');
  checkContrast(initial.background, initial.ink, theme);
  assert.equal(await badge.evaluate((el) => getComputedStyle(el).borderTopWidth), '1px');
  await badge.hover();
  const hover = await colors(badge);
  checkContrast(hover.background, hover.ink, theme);
  assert.notEqual(initial.background, hover.background);
  assert.notEqual(initial.border, hover.border);
}

type HeaderLayout = 'standalone' | 'embed' | 'inline' | 'sheet';

/** The scenario specifies the expected layout, independently of the rendered controls. */
export async function webHeaderContext(page: Page, density: 'full' | 'compact' | 'stacked') {
  const header = page.locator(`.thread-head[data-density="${density}"]`);
  await header.waitFor();
  if (density === 'full') return header.locator('[data-pier-header-density="inline"]');
  assert.equal(await header.locator('[data-pier-slot="session.header.actions"]').count(), 0);
  assert.equal(
    await header.getByTestId('session-more-menu').getAttribute('aria-expanded'),
    'false',
  );
  await openSessionMenu(page, header);
  const target = density === 'compact' ? 'menu' : 'sheet';
  return page.getByTestId('session-menu').locator(`[data-pier-header-density="${target}"]`);
}

/** Embedded and wide controls share a row. Narrow contexts share a column. */
async function checkControlHeights(page: Page, layout: HeaderLayout) {
  const slot = page.locator('[data-pier-slot="session.header.actions"]');
  const vertical = layout === 'sheet';
  const controls = [
    slot.locator('.matter-entry-trigger'),
    slot.locator('.pier-usage-badge'),
    ...(layout === 'standalone' || vertical
      ? []
      : [page.getByTestId('plugin-sidepane-tools-trigger')]),
  ];
  for (const control of controls) {
    await control.waitFor();
  }
  await page.evaluate(async () => {
    const slots = Array.from(
      document.querySelectorAll('[data-pier-slot="session.header.actions"]'),
    );
    const animated = [
      ...slots,
      ...slots.flatMap((slotEl) => Array.from(slotEl.querySelectorAll('*'))),
      ...Array.from(document.querySelectorAll('[data-testid="session-menu"]')),
    ];
    await Promise.all(
      animated.flatMap((node) => node.getAnimations().map((animation) => animation.finished)),
    );
  });
  const boxes = await page.evaluate(
    ({ includeTools }) => {
      const targets = [
        document.querySelector('[data-pier-slot="session.header.actions"] .matter-entry-trigger'),
        document.querySelector('[data-pier-slot="session.header.actions"] .pier-usage-badge'),
        ...(includeTools
          ? [document.querySelector('[data-testid="plugin-sidepane-tools-trigger"]')]
          : []),
      ];
      return targets.map((el) => {
        if (!(el instanceof HTMLElement)) {
          throw new Error('Missing header control element during atomic geometry check');
        }
        const rect = el.getBoundingClientRect();
        return {
          name: el.className,
          top: rect.top,
          height: rect.height,
          right: rect.right,
          clipped: el.scrollWidth > el.clientWidth + 1,
          wrap: getComputedStyle(el).whiteSpace,
        };
      });
    },
    { includeTools: !(layout === 'standalone' || vertical) },
  );
  const detail = JSON.stringify(boxes);
  const heights = boxes.map((box) => box.height);
  const centers = boxes.map((box) => box.top + box.height / 2);
  assert.ok(Math.max(...heights) - Math.min(...heights) <= 1, `header heights differ: ${detail}`);
  for (const height of heights) assert.ok(Math.abs(height - (vertical ? 44 : 28)) <= 0.5, detail);
  if (vertical) assert.ok(Math.abs(centers[1] - centers[0]) >= 44, detail);
  else assert.ok(Math.max(...centers) - Math.min(...centers) <= 1, `header row wraps: ${detail}`);
  const viewport = page.viewportSize()!;
  for (const box of boxes) {
    assert.ok(!box.clipped && box.right <= viewport.width + 1, `header control clipped: ${detail}`);
    assert.equal(box.wrap, 'nowrap', detail);
  }
}

export async function checkHeaderActions(page: Page, theme: string, layout: HeaderLayout) {
  const standalone = layout === 'standalone';
  const vertical = layout === 'sheet';
  const web = vertical || layout === 'inline';
  const tools = page.getByTestId('plugin-sidepane-tools-trigger');
  if (!standalone) {
    await tools.waitFor();
    await checkControlHeights(page, layout);
    assert.equal(
      await tools.evaluate((el) =>
        el.closest('[data-pier-theme]')?.getAttribute('data-pier-theme'),
      ),
      theme,
    );
  }
  const slot = page.locator('[data-pier-slot="session.header.actions"]');
  const badge = slot.locator('.pier-usage-badge');
  if (web) {
    await badge.hover();
    const hover = await colors(badge);
    checkContrast(hover.background, hover.ink, theme);
  } else await checkBadge(badge, theme);
  const menu = slot.locator('details.head-menu');
  const trigger = menu.getByTestId('thread-matter-menu');
  const initial = await trigger.evaluate((el) => {
    const css = getComputedStyle(el);
    const firstChild = el.firstElementChild;
    const contentStart =
      el.getBoundingClientRect().left +
      parseFloat(css.borderLeftWidth) +
      parseFloat(css.paddingLeft);
    return {
      marker: getComputedStyle(el, '::marker').content,
      listStyle: css.listStyleType,
      border: css.borderTopWidth,
      style: css.borderTopStyle,
      radius: parseFloat(css.borderRadius),
      padding: [css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft],
      alignment: [css.alignItems, css.justifyContent] as [string, string],
      startOffset: firstChild ? firstChild.getBoundingClientRect().left - contentStart : null,
      background: css.backgroundColor,
      color: css.borderTopColor,
    };
  });
  assert.equal(initial.marker, '""');
  assert.equal(initial.listStyle, 'none');
  assert.equal(initial.border, web ? '0px' : '1px');
  assert.equal(initial.style, web ? 'none' : 'solid');
  assert.ok(initial.radius > 0);
  assert.deepEqual(initial.padding, vertical ? ['0px', '8px', '0px', '8px'] : Array(4).fill('4px'));
  assert.equal(initial.alignment[0], 'center');
  if (vertical) {
    // Chrome 159+ canonicalizes computed `justify-content: flex-start` to `flow-start`
    // (CSS Box Alignment); older Chromium reports `flex-start`. Also verify the leading
    // child aligns with the start padding edge so real centering regressions fail.
    assert.ok(
      initial.alignment[1] === 'flex-start' || initial.alignment[1] === 'flow-start',
      `expected vertical justify-content flex-start/flow-start, got ${initial.alignment[1]}`,
    );
    assert.ok(
      initial.startOffset !== null && Math.abs(initial.startOffset) <= 1.5,
      `expected vertical trigger content flush with start padding, got ${initial.startOffset}px`,
    );
  } else {
    assert.equal(initial.alignment[1], 'center');
  }
  if (!standalone) assert.equal(initial.background, (await colors(tools)).background);
  await trigger.hover();
  const hover = await colors(trigger);
  assert.notEqual(initial.background, hover.background);
  if (!web) assert.notEqual(initial.color, hover.border);
  if (!standalone && !vertical) {
    await tools.hover();
    assert.equal(hover.background, (await colors(tools)).background);
  }
  await trigger.click();
  const nav = menu.locator(':scope > nav');
  const promote = nav.getByTestId('thread-start-matter-coordinator');
  await promote.waitFor();
  // The sheet grows upward when the disclosure opens, moving rows under the pointer.
  await page.mouse.move(1, 1);
  assert.equal(await promote.evaluate((el) => el.matches(':hover')), false);
  const bounds = await nav.boundingBox();
  const viewport = page.viewportSize()!;
  assert.ok(
    bounds &&
      bounds.x >= 0 &&
      bounds.x + bounds.width <= viewport.width &&
      bounds.y >= 0 &&
      bounds.y + bounds.height <= viewport.height,
    JSON.stringify(bounds),
  );
  const panel = await colors(nav);
  const button = await colors(promote);
  checkContrast(panel.background, button.ink, theme);
  assert.equal(button.background, 'rgba(0, 0, 0, 0)');
  assert.ok(
    await nav.evaluate((el, vertical) => {
      const css = getComputedStyle(el);
      return (
        css.display === 'flex' &&
        (vertical ? css.position === 'static' : css.boxShadow !== 'none') &&
        parseFloat(css.borderRadius) > 0
      );
    }, vertical),
  );
  assert.ok(
    await promote.evaluate((el) => {
      const css = getComputedStyle(el);
      return (
        css.display === 'flex' &&
        css.borderTopWidth === '0px' &&
        parseFloat(css.borderRadius) > 0 &&
        css.paddingLeft === '8px' &&
        css.cursor === 'pointer'
      );
    }),
  );
  await promote.hover();
  assert.equal(await promote.evaluate((el) => el.matches(':hover')), true);
  assert.notEqual((await colors(promote)).background, button.background);
  await checkWidth(page);
  await trigger.click();
}

export async function checkStandalone(page: Page, theme: string) {
  // The independent component can render before discovery loads the plugin stylesheets.
  await page.waitForFunction(() =>
    ['usage', 'matters'].every(
      (id) => document.querySelector<HTMLLinkElement>(`link[data-pier-plugin="${id}"]`)?.sheet,
    ),
  );
  const badge = page.locator('#direct-badge .pier-usage-badge');
  await badge.waitFor();
  await checkControlHeights(page, 'standalone');
  assert.equal(await badge.getAttribute('data-pier-theme'), theme);
  assert.equal(await page.locator('.pier-sp-header-actions').count(), 0);
  await checkBadge(badge, theme);
  await checkHeaderActions(page, theme, 'standalone');

  // Verify both the host styles alone and the independently delivered plugin styles.
  const pluginCss = page.locator('link[data-pier-plugin="matters"]');
  await pluginCss.evaluate((el: HTMLLinkElement) => {
    el.disabled = true;
  });
  await checkHeaderActions(page, theme, 'standalone');
  await pluginCss.evaluate((el: HTMLLinkElement) => {
    el.disabled = false;
  });
  await page.locator('link[href="/entry.css"]').evaluate((el: HTMLLinkElement) => {
    el.disabled = true;
  });
  await page.locator('.layout > header').evaluate((header) => {
    header.style.justifyContent = 'flex-end';
  });
  await checkHeaderActions(page, theme, 'standalone');
  await checkBadge(badge, theme);
  if (theme === 'dark') {
    for (const attribute of ['data-pier-theme', 'data-theme', 'class']) {
      await badge.evaluate((el, attribute) => {
        el.removeAttribute('data-pier-theme');
        el.parentElement!.setAttribute(attribute, 'dark');
      }, attribute);
      await checkBadge(badge, theme);
      await badge.evaluate(
        (el, attribute) => el.parentElement!.removeAttribute(attribute),
        attribute,
      );
    }
  }
}

async function activate(page: Page, key: string) {
  await page.evaluate((key) => {
    const host = (window as unknown as { pluginHost: PierWebPluginRuntime }).pluginHost;
    host.openSidePaneTab(key);
  }, key);
  await page.locator(`.pier-sp-tab[data-tab-id="${key}"][data-active="true"]`).waitFor();
}

async function checkActiveTab(page: Page) {
  const bounds = await page.locator('.pier-sp-tab.is-active').evaluate((el) => {
    const tab = el.getBoundingClientRect();
    const strip = el.closest('.pier-sp-tab-strip')!;
    const rect = strip.getBoundingClientRect();
    const edge = (side: string) =>
      strip.querySelector(`[data-direction="${side}"]`)?.getBoundingClientRect();
    return {
      left: tab.left - (edge('left')?.right ?? rect.left),
      right: (edge('right')?.left ?? rect.right) - tab.right,
    };
  });
  assert.ok(bounds.left >= -1 && bounds.right >= -1, JSON.stringify(bounds));
  await checkWidth(page);
}

export async function checkTabOverflow(page: Page) {
  const pane = page.getByTestId('pier-side-pane');
  assert.equal((await pane.boundingBox())?.width, 380);
  const count = page.getByTestId('plugin-sidepane-tools-count');
  const left = pane.getByTestId('side-pane-scroll-left');
  const right = pane.getByTestId('side-pane-scroll-right');
  assert.equal(await pane.locator('.pier-sp-tab-scroll').count(), 0);
  await activate(page, 'probe:logs');
  await activate(page, 'probe:output');
  assert.equal(await pane.getByRole('tab').count(), 4);
  assert.equal(await count.textContent(), '4');
  await left.waitFor();
  assert.equal(await right.count(), 0);
  await checkActiveTab(page);
  const strip = pane.getByRole('tablist');
  const end = await strip.evaluate((el) => el.scrollLeft);
  assert.ok(end > 0);
  await left.click();
  await right.waitFor();
  await left.waitFor({ state: 'detached' });
  const scrolled = await strip.evaluate((el) => el.scrollLeft);
  assert.ok(scrolled < end);
  await right.click();
  await right.waitFor({ state: 'detached' });
  assert.ok((await strip.evaluate((el) => el.scrollLeft)) > scrolled);
  await activate(page, 'files:files');
  await left.waitFor({ state: 'detached' });
  await right.waitFor();
  await checkActiveTab(page);
  await activate(page, 'probe:output');
  await left.waitFor();
  await right.waitFor({ state: 'detached' });
  await checkActiveTab(page);
  const maximize = pane.getByTestId('side-pane-maximize');
  await maximize.click();
  await left.waitFor({ state: 'detached' });
  assert.equal(await right.count(), 0);
  await maximize.click();
  await left.waitFor();
  await checkActiveTab(page);
}
