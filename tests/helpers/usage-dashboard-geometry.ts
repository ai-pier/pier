import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright';

export interface ElementGeometry {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
  visibleHeight: number;
  visibleWidth: number;
}

export interface FirstFoldMetrics {
  viewport: string;
  theme: 'light' | 'dark';
  deviceCount: number;
  quotaHeight: number;
  attentionMaxHeight: number;
  kpiHeight: number;
  kpiBottom: number;
  trendVisibleHeight: number;
  trendBarCount: number;
  distributionVisibleRows: number;
  horizontalOverflow: number;
}

export async function measureGeometry(locator: Locator): Promise<ElementGeometry> {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();

    let top = Math.max(rect.top, 0);
    let bottom = Math.min(rect.bottom, window.innerHeight);
    let left = Math.max(rect.left, 0);
    let right = Math.min(rect.right, window.innerWidth);

    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const bounds = parent.getBoundingClientRect();

      if (style.overflowY !== 'visible') {
        top = Math.max(top, bounds.top + parent.clientTop);
        bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
      }
      if (style.overflowX !== 'visible') {
        left = Math.max(left, bounds.left + parent.clientLeft);
        right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
      }
    }

    return {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      width: rect.width,
      height: rect.height,
      visibleHeight: Math.max(0, bottom - top),
      visibleWidth: Math.max(0, right - left),
    };
  });
}

export async function assertFullyVisible(
  locator: Locator,
  label: string,
): Promise<ElementGeometry> {
  assert.ok(await locator.isVisible(), `${label} must be visible`);
  const box = await measureGeometry(locator);
  assert.ok(box.height > 0 && box.width > 0, `${label} must have positive size`);
  assert.ok(
    box.visibleHeight >= box.height - 1.5,
    `${label} clipped vertically: visible ${box.visibleHeight}px / total ${box.height}px`,
  );
  assert.ok(
    box.visibleWidth >= box.width - 1.5,
    `${label} clipped horizontally: visible ${box.visibleWidth}px / total ${box.width}px`,
  );
  return box;
}

export async function assertNotOccluded(locator: Locator, label: string): Promise<void> {
  const hit = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) {
      return { insideViewport: false, hitSelf: false, tag: '' };
    }
    const target = document.elementFromPoint(cx, cy);
    const hitSelf = Boolean(
      target && (target === element || element.contains(target) || target.contains(element)),
    );
    return {
      insideViewport: true,
      hitSelf,
      tag: target ? `${target.tagName.toLowerCase()}.${target.className}` : 'null',
    };
  });
  assert.ok(hit.insideViewport, `${label} center must be inside viewport`);
  assert.ok(hit.hitSelf, `${label} is occluded at its center by ${hit.tag}`);
}

export async function waitForStableFirstFold(page: Page): Promise<void> {
  await page.getByTestId('pier-usage-dashboard').waitFor({ state: 'visible', timeout: 15_000 });
  await page.getByTestId('pier-quota-overview').waitFor({ state: 'visible', timeout: 15_000 });
  await page.getByTestId('kpi-total-tokens').waitFor({ state: 'visible', timeout: 15_000 });
  await page.waitForFunction(
    () => {
      const kpi = document.querySelector('[data-testid="kpi-total-tokens"]');
      const text = kpi?.textContent ?? '';
      return text.length > 0 && !text.includes('—');
    },
    undefined,
    { timeout: 15_000 },
  );
  await page.evaluate(() => document.fonts?.ready);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

export async function assertDesktopFirstFold(
  page: Page,
  options: {
    theme: 'light' | 'dark';
    deviceCount: number;
    expectedCurrentCards: number;
    expectedAttentionCount: number;
    expectedQuietCount?: number;
  },
): Promise<FirstFoldMetrics> {
  const scrollTop = await page.evaluate(() => {
    const dash = document.querySelector('[data-testid="pier-usage-dashboard"]');
    let cur = dash?.parentElement ?? null;
    while (cur) {
      if (cur.scrollTop > 0) return cur.scrollTop;
      cur = cur.parentElement;
    }
    return window.scrollY;
  });
  assert.equal(scrollTop, 0, `Initial scrollTop must be 0, got ${scrollTop}`);

  const quota = page.getByTestId('pier-quota-overview');
  const quotaBox = await assertFullyVisible(quota, 'pier-quota-overview');
  await assertNotOccluded(quota, 'pier-quota-overview');
  assert.ok(
    quotaBox.height <= 240,
    `Quota overview height ${quotaBox.height.toFixed(1)}px exceeds 240px hard limit`,
  );

  assert.equal(
    await page.getByTestId('quota-device-panel').count(),
    1,
    'Only one device quota panel may be rendered at a time',
  );

  const matrix = page.getByTestId('quota-runtime-matrix');
  assert.equal(
    await matrix.getByTestId('pier-quota-card').count(),
    options.expectedCurrentCards,
    `Expected ${options.expectedCurrentCards} current quota cards`,
  );

  const attention = page.getByTestId('quota-attention-item');
  assert.equal(
    await attention.count(),
    options.expectedAttentionCount,
    `Expected ${options.expectedAttentionCount} attention items`,
  );
  let attentionMaxHeight = 0;
  for (const item of await attention.all()) {
    const box = await measureGeometry(item);
    attentionMaxHeight = Math.max(attentionMaxHeight, box.height);
    assert.ok(
      box.height > 0 && box.height <= 40,
      `Attention chip height ${box.height.toFixed(1)}px must be <= 40px`,
    );
    assert.equal(await item.getByRole('progressbar').count(), 0, 'Attention item must have no bar');
    assert.equal(
      await item.getByTestId('pier-quota-card').count(),
      0,
      'Attention item must not nest pier-quota-card',
    );
  }

  if (options.expectedQuietCount !== undefined) {
    const other = page.getByTestId('quota-other-section');
    await other.waitFor({ state: 'visible' });
    assert.equal(
      await other.evaluate((el) => (el as HTMLDetailsElement).open),
      false,
      'Other channels must stay collapsed by default',
    );
    const toggleText = await page.getByTestId('quota-other-toggle').innerText();
    assert.ok(
      toggleText.includes(String(options.expectedQuietCount)),
      `Other channels toggle "${toggleText}" must report count ${options.expectedQuietCount}`,
    );
  }

  const kpiStrip = page.getByTestId('usage-kpi-strip');
  const kpiBox = await assertFullyVisible(kpiStrip, 'usage-kpi-strip');
  assert.ok(
    kpiBox.height <= 104,
    `KPI strip height ${kpiBox.height.toFixed(1)}px exceeds 104px hard limit`,
  );
  for (const id of [
    'kpi-total-tokens',
    'kpi-io-tokens',
    'kpi-cache-hit',
    'kpi-today-pace',
    'kpi-exact-ratio',
  ]) {
    await assertFullyVisible(page.getByTestId(id), id);
  }

  const trendCard = page.getByTestId('usage-timeseries-card');
  const distCard = page.getByTestId('usage-distribution');
  const [trendCardBox, distCardBox] = await Promise.all([
    measureGeometry(trendCard),
    measureGeometry(distCard),
  ]);
  assert.ok(
    Math.abs(trendCardBox.top - distCardBox.top) <= 4,
    `Trend (${trendCardBox.top.toFixed(1)}) and Distribution (${distCardBox.top.toFixed(1)}) must align in same row`,
  );

  const plot = page.getByTestId('usage-trend-plot');
  const plotBox = await measureGeometry(plot);
  assert.ok(
    plotBox.visibleHeight >= 120,
    `Trend plot visibleHeight ${plotBox.visibleHeight.toFixed(1)}px must be >= 120px`,
  );
  const trendBarCount = await plot.evaluate((el) => {
    const bars = [...el.querySelectorAll('[data-trend-bar="true"]')];
    return bars.filter((bar) => bar.getBoundingClientRect().height > 0).length;
  });
  assert.ok(trendBarCount > 0, 'Trend plot must render at least one positive-height data bar');

  const distRows = page.getByTestId('usage-distribution-row');
  const distCount = await distRows.count();
  assert.ok(distCount >= 3, `Expected >= 3 distribution rows, got ${distCount}`);
  let distributionVisibleRows = 0;
  for (let i = 0; i < distCount; i += 1) {
    const rowBox = await measureGeometry(distRows.nth(i));
    if (rowBox.height > 0 && rowBox.visibleHeight >= rowBox.height - 1.5) {
      distributionVisibleRows += 1;
    }
  }
  assert.ok(
    distributionVisibleRows >= 3,
    `At least 3 distribution rows must be fully visible above the fold, got ${distributionVisibleRows}`,
  );

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflow <= 1, `Desktop horizontal overflow ${overflow}px exceeds 1px`);

  return {
    viewport: '1440x900',
    theme: options.theme,
    deviceCount: options.deviceCount,
    quotaHeight: Math.round(quotaBox.height),
    attentionMaxHeight: Math.round(attentionMaxHeight),
    kpiHeight: Math.round(kpiBox.height),
    kpiBottom: Math.round(kpiBox.bottom),
    trendVisibleHeight: Math.round(plotBox.visibleHeight),
    trendBarCount,
    distributionVisibleRows,
    horizontalOverflow: overflow,
  };
}

export async function assertMobileFirstFold(
  page: Page,
  options: { theme: 'light' | 'dark'; deviceCount: number },
): Promise<FirstFoldMetrics> {
  const overflow = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth - window.innerWidth,
    dash:
      (document.querySelector('[data-testid="pier-usage-dashboard"]')?.scrollWidth ?? 0) -
      (document.querySelector('[data-testid="pier-usage-dashboard"]')?.clientWidth ?? 0),
    quota:
      (document.querySelector('[data-testid="pier-quota-overview"]')?.scrollWidth ?? 0) -
      (document.querySelector('[data-testid="pier-quota-overview"]')?.clientWidth ?? 0),
  }));
  assert.equal(overflow.doc, 0, `Mobile document overflow must be 0, got ${overflow.doc}`);
  assert.ok(overflow.dash <= 1, `Mobile dashboard overflow must be <= 1, got ${overflow.dash}`);
  assert.ok(overflow.quota <= 1, `Mobile quota overflow must be <= 1, got ${overflow.quota}`);

  const quota = page.getByTestId('pier-quota-overview');
  const quotaBox = await assertFullyVisible(quota, 'mobile pier-quota-overview');
  assert.ok(
    quotaBox.height <= 360,
    `Mobile quota height ${quotaBox.height.toFixed(1)}px exceeds 360px hard limit`,
  );

  // First 4-window card (Agy) must stay 2x2 and <= 160px
  const firstCard = page.getByTestId('pier-quota-card').first();
  const cardBox = await measureGeometry(firstCard);
  assert.ok(
    cardBox.height <= 160,
    `Mobile 4-window card height ${cardBox.height.toFixed(1)}px exceeds 160px`,
  );
  const twoCol = await firstCard.evaluate((card) => {
    const items = [...card.querySelectorAll('.pier-qw-list > li')];
    const r0 = items[0]?.getBoundingClientRect();
    const r1 = items[1]?.getBoundingClientRect();
    return {
      count: items.length,
      sideBySide: Boolean(r0 && r1 && Math.abs(r0.top - r1.top) < 2 && r1.left > r0.right),
    };
  });
  assert.equal(twoCol.count, 4);
  assert.equal(twoCol.sideBySide, true, 'Mobile 4-window card must stay 2x2');

  // Primary touch targets >= 44x44px
  for (const testid of ['usage-refresh-btn', 'usage-more-menu-btn']) {
    const box = await page.getByTestId(testid).boundingBox();
    assert.ok(box && box.height >= 44 && box.width >= 44, `${testid} touch target must be >= 44px`);
  }
  const refreshBox = await page.getByTestId('quota-card-refresh').first().boundingBox();
  assert.ok(
    refreshBox && refreshBox.width >= 44 && refreshBox.height >= 44,
    `Mobile quota refresh touch target must be >= 44x44, got ${refreshBox?.width}x${refreshBox?.height}`,
  );

  // Total Tokens and Today's Pace must be fully visible above the fold
  await assertFullyVisible(page.getByTestId('kpi-total-tokens'), 'mobile kpi-total-tokens');
  await assertFullyVisible(page.getByTestId('kpi-today-pace'), 'mobile kpi-today-pace');

  const kpiBox = await measureGeometry(page.getByTestId('usage-kpi-strip'));
  const trendTitle = page.getByTestId('usage-timeseries-card').locator('.pier-usage-card-title');
  const trendTitleBox = await measureGeometry(trendTitle);
  assert.ok(
    trendTitleBox.visibleHeight > 0,
    'Mobile trend card title must be visible in first fold',
  );

  const plotBox = await measureGeometry(page.getByTestId('usage-trend-plot'));
  const attention = page.getByTestId('quota-attention-item');
  let attentionMaxHeight = 0;
  for (const item of await attention.all()) {
    const box = await measureGeometry(item);
    attentionMaxHeight = Math.max(attentionMaxHeight, box.height);
    assert.equal(await item.getByRole('progressbar').count(), 0);
  }

  return {
    viewport: '390x844',
    theme: options.theme,
    deviceCount: options.deviceCount,
    quotaHeight: Math.round(quotaBox.height),
    attentionMaxHeight: Math.round(attentionMaxHeight),
    kpiHeight: Math.round(kpiBox.height),
    kpiBottom: Math.round(kpiBox.bottom),
    trendVisibleHeight: Math.round(plotBox.visibleHeight),
    trendBarCount: await page
      .getByTestId('usage-trend-plot')
      .locator('[data-trend-bar="true"]')
      .count(),
    distributionVisibleRows: 0,
    horizontalOverflow: overflow.doc,
  };
}

/** Verify dark theme has no stark white background cards and contrast is healthy. */
export async function assertThemeSanity(page: Page, theme: 'light' | 'dark'): Promise<void> {
  const result = await page.evaluate((expectedTheme) => {
    function parseRgb(color: string): [number, number, number, number] | null {
      const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    }
    function luminance([r, g, b]: [number, number, number]): number {
      const toLin = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
    }
    function contrast(a: [number, number, number], b: [number, number, number]): number {
      const la = luminance(a);
      const lb = luminance(b);
      const hi = Math.max(la, lb);
      const lo = Math.min(la, lb);
      return (hi + 0.05) / (lo + 0.05);
    }
    function effectiveBg(el: Element): [number, number, number] {
      let cur: Element | null = el;
      while (cur) {
        const rgb = parseRgb(getComputedStyle(cur).backgroundColor);
        if (rgb && rgb[3] > 0.85) return [rgb[0], rgb[1], rgb[2]];
        cur = cur.parentElement;
      }
      return expectedTheme === 'dark' ? [20, 23, 30] : [255, 255, 255];
    }

    const dash = document.querySelector('[data-testid="pier-usage-dashboard"]');
    if (!dash) return { ok: false, reason: 'dashboard missing' };
    const bg = effectiveBg(dash);
    const fgRaw = parseRgb(getComputedStyle(dash).color);
    if (!fgRaw) return { ok: false, reason: 'unparseable foreground color' };
    const fg: [number, number, number] = [fgRaw[0], fgRaw[1], fgRaw[2]];
    const textRatio = contrast(fg, bg);

    const quota = document.querySelector('[data-testid="pier-quota-overview"]');
    const quotaBg = quota ? effectiveBg(quota) : bg;
    const whiteLeak =
      expectedTheme === 'dark' && (luminance(bg) > 0.25 || luminance(quotaBg) > 0.25);

    const kpiVal = document.querySelector('[data-testid="kpi-total-tokens"] .pier-usage-kpi-value');
    const kpiFgRaw = kpiVal ? parseRgb(getComputedStyle(kpiVal).color) : fgRaw;
    const kpiBg = kpiVal ? effectiveBg(kpiVal) : bg;
    const kpiRatio = kpiFgRaw
      ? contrast([kpiFgRaw[0], kpiFgRaw[1], kpiFgRaw[2]], kpiBg)
      : textRatio;

    return {
      ok: !whiteLeak && textRatio >= 4.5 && kpiRatio >= 4.5,
      whiteLeak,
      textRatio: Number(textRatio.toFixed(2)),
      kpiRatio: Number(kpiRatio.toFixed(2)),
    };
  }, theme);

  assert.ok(result.ok, `Theme sanity failed (${theme}): ${JSON.stringify(result)}`);
}
