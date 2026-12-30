import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { pickPierSelectOption } from '../../../tests/helpers/pier-select.ts';

const root = resolve(import.meta.dirname, '../../..');

async function bundleCss(): Promise<string> {
  const [designSystem, usageBundle] = await Promise.all([
    readFile(resolve(root, 'apps/web/src/design-system.css'), 'utf8'),
    build({
      entryPoints: [resolve(root, 'plugins/usage/src/web/style.css')],
      bundle: true,
      write: false,
      minify: false,
    }),
  ]);
  const usageCss = usageBundle.outputFiles?.[0]
    ? Buffer.from(usageBundle.outputFiles[0].contents).toString('utf8')
    : '';
  assert.ok(usageCss.length > 0, 'expected bundled usage CSS');
  return `${designSystem}\n${usageCss}`;
}

const browserHarness = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { PierUsageDashboard } from './plugins/usage/src/ui/PierUsageDashboard.tsx';

const now = Date.now();
const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const emptyMetrics = {
  inputTokens: 120000, outputTokens: 32000, cacheReadTokens: 860000,
  cacheWriteTokens: 48000, totalTokens: 1060000, cacheWrite1hTokens: null,
  reasoningTokens: null, cacheHitRate: 0.8366, callCount: 120, sessionCount: 14, exactRatio: 1,
};

const summaryResponse = {
  range: { since: iso(-30 * 86400000), until: iso(0), tz: 'Asia/Shanghai', preset: '30d' },
  totals: emptyMetrics,
  pace: { todayTokens: 45000, todayCalls: 18, avgDailyTokens: 35000, paceRatio: 1.28, projectedTodayTokens: 60000 },
  groupBy: 'channel',
  groups: [{ key: 'native', label: 'Native', kind: 'direct', metrics: emptyMetrics, share: 1 }],
  coverage: { runtimesScanned: ['claude', 'codex'], filesTracked: 42, lastScanAt: iso(-60000), exactCalls: 120, estimatedCalls: 0, exactRatio: 1 },
  devices: [],
};

const timeseriesResponse = {
  range: summaryResponse.range,
  granularity: 'day',
  splitBy: 'channel',
  tz: 'Asia/Shanghai',
  seriesKeys: [{ key: 'native', label: 'Native' }],
  buckets: [{ bucket: '2026-12-26', tsMs: now, totals: emptyMetrics, splits: { native: 1060000 } }],
  heatmap: [],
};

const channelsResponse = {
  channels: [
    { channelId: 'native', channelKind: 'direct', label: 'Native', activeCalls30d: 80, totalTokens30d: 720000, lastSeenAt: iso(-60000) },
    { channelId: 'provider:relay-a', channelKind: 'provider_custom', label: 'Relay Alpha', activeCalls30d: 40, totalTokens30d: 340000, lastSeenAt: iso(-120000) },
  ],
};

const quotaResponse = { version: 1, devices: [] };

const observabilityResponse = {
  window: {
    weeks: 8,
    since: iso(-56 * 86400000),
    until: iso(0),
    tz: 'Asia/Shanghai',
    channelWindowDays: 7,
    currentWindowSince: iso(-7 * 86400000),
    currentWindowUntil: iso(0),
    previousWindowSince: iso(-14 * 86400000),
    previousWindowUntil: iso(-7 * 86400000),
  },
  weeks: [
    { weekStart: '2026-11-02', weekEnd: '2026-11-08', isCurrentWeek: false, calls: 64, inputTokens: 160000, cacheReadTokens: 1120000, cacheWriteTokens: 80000, outputTokens: 42000, totalTokens: 1402000, cacheHitRate: 0.8235, cacheWriteRate: 0.0588, avgInputPerCall: 21250, avgUncachedInputPerCall: 2500, avgOutputPerCall: 656 },
    { weekStart: '2026-11-09', weekEnd: '2026-11-15', isCurrentWeek: false, calls: 78, inputTokens: 171600, cacheReadTokens: 1450800, cacheWriteTokens: 93600, outputTokens: 51000, totalTokens: 1767000, cacheHitRate: 0.8455, cacheWriteRate: 0.0545, avgInputPerCall: 22000, avgUncachedInputPerCall: 2200, avgOutputPerCall: 654 },
    { weekStart: '2026-11-16', weekEnd: '2026-11-22', isCurrentWeek: false, calls: 92, inputTokens: 211600, cacheReadTokens: 1840000, cacheWriteTokens: 110400, outputTokens: 61000, totalTokens: 2223000, cacheHitRate: 0.8511, cacheWriteRate: 0.0511, avgInputPerCall: 23500, avgUncachedInputPerCall: 2300, avgOutputPerCall: 663 },
    { weekStart: '2026-11-23', weekEnd: '2026-11-29', isCurrentWeek: false, calls: 88, inputTokens: 184800, cacheReadTokens: 1880000, cacheWriteTokens: 88000, outputTokens: 55000, totalTokens: 2207800, cacheHitRate: 0.8733, cacheWriteRate: 0.0409, avgInputPerCall: 24464, avgUncachedInputPerCall: 2100, avgOutputPerCall: 625 },
    { weekStart: '2026-11-30', weekEnd: '2026-12-06', isCurrentWeek: false, calls: 104, inputTokens: 208000, cacheReadTokens: 2340000, cacheWriteTokens: 104000, outputTokens: 68000, totalTokens: 2720000, cacheHitRate: 0.8824, cacheWriteRate: 0.0392, avgInputPerCall: 25500, avgUncachedInputPerCall: 2000, avgOutputPerCall: 654 },
    { weekStart: '2026-12-07', weekEnd: '2026-12-13', isCurrentWeek: false, calls: 112, inputTokens: 235200, cacheReadTokens: 2688000, cacheWriteTokens: 112000, outputTokens: 73000, totalTokens: 3108200, cacheHitRate: 0.8856, cacheWriteRate: 0.0369, avgInputPerCall: 27100, avgUncachedInputPerCall: 2100, avgOutputPerCall: 652 },
    { weekStart: '2026-12-14', weekEnd: '2026-12-20', isCurrentWeek: false, calls: 118, inputTokens: 247800, cacheReadTokens: 2890000, cacheWriteTokens: 118000, outputTokens: 77000, totalTokens: 3332800, cacheHitRate: 0.8876, cacheWriteRate: 0.0362, avgInputPerCall: 27592, avgUncachedInputPerCall: 2100, avgOutputPerCall: 653 },
    { weekStart: '2026-12-21', weekEnd: '2026-12-27', isCurrentWeek: true, calls: 84, inputTokens: 159600, cacheReadTokens: 2226000, cacheWriteTokens: 84000, outputTokens: 54600, totalTokens: 2524200, cacheHitRate: 0.9014, cacheWriteRate: 0.034, avgInputPerCall: 29400, avgUncachedInputPerCall: 1900, avgOutputPerCall: 650 },
  ],
  comparison: {
    basis: 'current_week',
    currentWeekLowSample: false,
    currentWeekStart: '2026-12-21',
    currentWeekCalls: 84,
    comparedWeekStart: '2026-12-21',
    previousWeekStart: '2026-12-14',
    comparedWeekCalls: 84,
    previousWeekCalls: 118,
    comparedCacheHitRate: 0.9014,
    comparedAvgUncachedInputPerCall: 1900,
    comparedAvgInputPerCall: 29400,
    comparedCacheSavedTokens: 2226000,
    cacheHitRateDeltaPp: 1.4,
    avgUncachedInputRatio: 0.9,
    avgInputRatio: 1.07,
    cacheSavedTokens: 2226000,
  },
  channelBreakdown: [
    {
      channelId: 'native', channelLabel: 'Native', channelKind: 'direct', runtime: 'claude',
      model: 'claude-sonnet-4-6', calls: 48, prevCalls: 52, cacheHitRate: 0.918, prevCacheHitRate: 0.902,
      deltaPp: 1.6, avgInputPerCall: 31200, prevAvgInputPerCall: 30100, avgUncachedInputPerCall: 1620,
      prevAvgUncachedInputPerCall: 1700, avgOutputPerCall: 640, inputTokens: 77760, cacheReadTokens: 1374800,
      cacheWriteTokens: 45040, outputTokens: 30720, totalTokens: 1528320, status: 'healthy', flags: [],
    },
    {
      channelId: 'provider:relay-a', channelLabel: 'Relay Alpha', channelKind: 'provider_custom', runtime: 'claude',
      model: 'claude-sonnet-4-6', calls: 26, prevCalls: 22, cacheHitRate: 0.442, prevCacheHitRate: 0.684,
      deltaPp: -24.2, avgInputPerCall: 28500, prevAvgInputPerCall: 26000, avgUncachedInputPerCall: 12400,
      prevAvgUncachedInputPerCall: 4800, avgOutputPerCall: 610, inputTokens: 322400, cacheReadTokens: 327522,
      cacheWriteTokens: 91078, outputTokens: 15860, totalTokens: 756860, status: 'watch',
      flags: ['low_cache_hit', 'cache_drop', 'uncached_input_spike'],
    },
    {
      channelId: 'native', channelLabel: 'Native', channelKind: 'direct', runtime: 'codex',
      model: 'gpt-5-codex', calls: 7, prevCalls: 4, cacheHitRate: 0.55, prevCacheHitRate: 0.5,
      deltaPp: 5.0, avgInputPerCall: 18400, prevAvgInputPerCall: 17200, avgUncachedInputPerCall: 7200,
      prevAvgUncachedInputPerCall: 6900, avgOutputPerCall: 520, inputTokens: 50400, cacheReadTokens: 70840,
      cacheWriteTokens: 7560, outputTokens: 3640, totalTokens: 132440, status: 'insufficient', flags: [],
    },
  ],
};

window.__requests = [];
window.__failObsRuntime = '';
const client = {
  requestJson: async (path) => {
    window.__requests.push(path);
    if (path.indexOf('/observability') >= 0) {
      const rtMatch = /runtime=([^&]+)/.exec(path);
      const rt = rtMatch ? decodeURIComponent(rtMatch[1]) : '';
      if (window.__failObsRuntime && rt === window.__failObsRuntime) {
        throw new Error('HTTP 500 Observability Backend Unavailable');
      }
      const weeksMatch = /weeks=(\d+)/.exec(path);
      const weeks = weeksMatch ? Number(weeksMatch[1]) : 8;
      const filteredRows = rt
        ? observabilityResponse.channelBreakdown.filter((r) => r.runtime === rt)
        : observabilityResponse.channelBreakdown;
      return {
        ...observabilityResponse,
        window: { ...observabilityResponse.window, weeks },
        weeks: observabilityResponse.weeks.slice(-weeks),
        channelBreakdown: filteredRows,
      };
    }
    if (path.indexOf('/rescan') >= 0) {
      return { scannedFiles: 42, updatedFiles: 1, callsUpserted: 2, durationMs: 120, lastScanAt: iso(0) };
    }
    if (path.indexOf('/quota') >= 0) return quotaResponse;
    if (path.indexOf('/timeseries') >= 0) return timeseriesResponse;
    if (path.indexOf('/channels') >= 0) return channelsResponse;
    if (path.indexOf('/summary') >= 0) return summaryResponse;
    throw new Error('Unexpected path: ' + path);
  },
};

window.mountDashboard = (theme, locale) => {
  const root = createRoot(document.getElementById('app'));
  root.render(React.createElement(PierUsageDashboard, { client, theme, locale, tz: 'Asia/Shanghai' }));
};
`;

async function buildBundle() {
  return build({
    stdin: { contents: browserHarness, resolveDir: root, loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    nodePaths: [resolve(root, 'plugins/usage/node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' },
  });
}

test(
  'UsageObservabilityPanel E2E: unified dashboard summary card, shared filters, zero-duplicate-fetch view switch, light/dark desktop & 390px mobile',
  { timeout: 120_000 },
  async () => {
    const [bundle, css] = await Promise.all([buildBundle(), bundleCss()]);
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      const cases = [
        { width: 1440, height: 900, theme: 'light' as const, locale: 'zh' as const },
        { width: 1440, height: 900, theme: 'dark' as const, locale: 'zh' as const },
        { width: 390, height: 844, theme: 'light' as const, locale: 'zh' as const },
        { width: 390, height: 844, theme: 'dark' as const, locale: 'en' as const },
      ];

      for (const c of cases) {
        const context = await browser.newContext({
          viewport: { width: c.width, height: c.height },
          hasTouch: c.width === 390,
        });
        const page = await context.newPage();
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });

        try {
          await page.setContent(
            `<html data-theme="${c.theme}" style="color-scheme:${c.theme}"><head><meta charset="utf-8"><style>${css}</style></head>` +
              `<body style="margin:0;background:${c.theme === 'dark' ? '#14171e' : '#ffffff'}"><div id="app"></div></body></html>`,
          );
          await page.addScriptTag({ content: bundle.outputFiles[0].text });
          await page.evaluate(
            ({ theme, locale }) =>
              (
                window as unknown as { mountDashboard: (t: string, l: string) => void }
              ).mountDashboard(theme, locale),
            { theme: c.theme, locale: c.locale },
          );

          await page.getByTestId('pier-usage-dashboard').waitFor();
          await page.getByTestId('kpi-total-tokens').waitFor();
          // 1. Unified dashboard first screen: summary card + watch pill visible alongside KPIs & shared filters
          await page.getByTestId('usage-observability-summary-card').waitFor();
          assert.match(await page.getByTestId('obs-summary-cache-hit').innerText(), /90\.1%/);
          assert.match(await page.getByTestId('obs-summary-uncached-input').innerText(), /1\.90k/);
          assert.match(await page.getByTestId('obs-summary-total-input').innerText(), /29\.4k/);
          assert.match(await page.getByTestId('obs-summary-cache-saved').innerText(), /2\.23M/);
          await page.getByTestId('obs-summary-watch-btn').waitFor();

          const obsCallsBeforeSwitch = await page.evaluate(
            () =>
              (window as unknown as { __requests: string[] }).__requests.filter((p) =>
                p.includes('/observability'),
              ).length,
          );
          assert.equal(
            obsCallsBeforeSwitch,
            1,
            'initial unified dashboard fetches observability once',
          );

          // Zero horizontal overflow on default unified dashboard view too
          const overviewOverflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          assert.equal(
            overviewOverflow,
            0,
            `${c.width}px ${c.theme} (${c.locale}) overview must have zero horizontal overflow`,
          );

          // 2. Click watch pill -> switches to full Performance view using the cached response (0 extra fetches!)
          await page.getByTestId('obs-summary-watch-btn').click();
          await page.getByTestId('usage-observability-panel').waitFor();
          await page.getByTestId('obs-chart-cache-hit').waitFor();
          await page.getByTestId('obs-chart-avg-input').waitFor();

          const obsCallsAfterSwitch = await page.evaluate(
            () =>
              (window as unknown as { __requests: string[] }).__requests.filter((p) =>
                p.includes('/observability'),
              ).length,
          );
          assert.equal(
            obsCallsAfterSwitch,
            1,
            'switching from summary card to full observability view must reuse cached response with zero duplicate requests',
          );

          // Shared filter bar remains mounted in full Performance view (expand compact advanced filters)
          await page.getByTestId('usage-advanced-filters').click();
          await page.getByTestId('usage-filter-channel').waitFor();
          await page.getByTestId('usage-filter-runtime').waitFor();

          // Verify zero native <select> elements inside the entire dashboard
          const nativeSelectCount = await page
            .getByTestId('pier-usage-dashboard')
            .locator('select')
            .count();
          assert.equal(nativeSelectCount, 0, 'must use PierSelect, never native <select>');

          // Verify 4 KPI cards rendered real values
          assert.match(await page.getByTestId('obs-kpi-cache-hit').innerText(), /90\.1%/);
          assert.match(await page.getByTestId('obs-kpi-uncached-input').innerText(), /1\.90k/);
          assert.match(await page.getByTestId('obs-kpi-total-input').innerText(), /29\.4k/);
          assert.match(await page.getByTestId('obs-kpi-cache-saved').innerText(), /2\.23M/);

          // Verify SVG trend charts have non-zero bounding boxes
          for (const chartId of ['obs-chart-cache-hit', 'obs-chart-avg-input']) {
            const box = await page.getByTestId(chartId).boundingBox();
            assert.ok(box && box.width > 200 && box.height > 80, `${chartId} rendered cleanly`);
          }

          // Verify desktop table vs mobile compact cards + model pin & search interaction
          if (c.width >= 1024) {
            await page.getByTestId('obs-channel-table').waitFor({ state: 'visible' });
            assert.equal(await page.getByTestId('obs-channel-row').count(), 3);
            // Click model to pin same-model cross-channel rows (claude-sonnet-4-6 has 2 channels)
            await page
              .getByTestId('obs-channel-table')
              .getByRole('button', { name: 'claude-sonnet-4-6' })
              .first()
              .click();
            assert.equal(await page.getByTestId('obs-channel-row').count(), 2);
            await page.getByTestId('obs-clear-model-pin').click();
            assert.equal(await page.getByTestId('obs-channel-row').count(), 3);

            // Change weeks via shared controls PierSelect -> triggers weeks=4 query
            await pickPierSelectOption(page, page.getByTestId('obs-filter-weeks'), '4');
            await page.waitForFunction(() =>
              (window as unknown as { __requests: string[] }).__requests.some((p) =>
                p.includes('/observability?weeks=4'),
              ),
            );
            // [P1-2] Click Refresh -> sends refresh=1 ONCE; subsequent filter change & rescan do NOT send refresh=1
            await page.getByTestId('usage-refresh-btn').click();
            await page.waitForFunction(() =>
              (window as unknown as { __requests: string[] }).__requests.some(
                (p) => p.includes('/observability?') && p.includes('refresh=1'),
              ),
            );
            const refreshCountAfterBtn = await page.evaluate(
              () =>
                (window as unknown as { __requests: string[] }).__requests.filter(
                  (p) => p.includes('/observability') && p.includes('refresh=1'),
                ).length,
            );
            assert.equal(refreshCountAfterBtn, 1, 'refresh button triggers refresh=1 once');

            // [P2-3] Pin gpt-5-codex, then switch runtime to claude -> pinnedModel auto-clears instead of empty table
            await page
              .getByTestId('obs-channel-table')
              .getByRole('button', { name: 'gpt-5-codex' })
              .first()
              .click();
            assert.equal(await page.getByTestId('obs-channel-row').count(), 1);
            await pickPierSelectOption(page, page.getByTestId('usage-filter-runtime'), 'claude');
            await page.waitForFunction(() =>
              (window as unknown as { __requests: string[] }).__requests.some(
                (p) => p.includes('/observability?') && p.includes('runtime=claude'),
              ),
            );
            assert.equal(
              await page.getByTestId('obs-clear-model-pin').count(),
              0,
              'stale pinnedModel must auto-clear when absent from filtered results',
            );
            assert.equal(await page.getByTestId('obs-channel-row').count(), 2);

            // Subsequent runtime filter request MUST NOT carry refresh=1
            const claudeObsReq = await page.evaluate(() =>
              (window as unknown as { __requests: string[] }).__requests
                .filter((p) => p.includes('/observability?') && p.includes('runtime=claude'))
                .at(-1),
            );
            assert.ok(
              claudeObsReq && !claudeObsReq.includes('refresh=1'),
              'filter change must not carry refresh=1',
            );

            // Rescan reloads observability WITHOUT refresh=1
            await page.getByTestId('usage-more-menu-btn').click();
            await page.getByTestId('usage-rescan-btn').click();
            await page.waitForFunction(() =>
              (window as unknown as { __requests: string[] }).__requests.some((p) =>
                p.includes('/rescan'),
              ),
            );
            await page.waitForTimeout(150);
            const refreshCountAfterRescan = await page.evaluate(
              () =>
                (window as unknown as { __requests: string[] }).__requests.filter(
                  (p) => p.includes('/observability') && p.includes('refresh=1'),
                ).length,
            );
            assert.equal(refreshCountAfterRescan, 1, 'rescan reload must not re-send refresh=1');

            // [P1-3] Filter failure (HTTP 500) must clear stale numbers & surface error in both full and summary views
            await page.evaluate(() => {
              (window as unknown as { __failObsRuntime: string }).__failObsRuntime = 'codex';
            });
            await pickPierSelectOption(page, page.getByTestId('usage-filter-runtime'), 'codex');
            await page.getByTestId('obs-full-error').waitFor();
            assert.match(
              await page.getByTestId('obs-full-error').innerText(),
              /500 Observability Backend Unavailable/,
            );
            assert.doesNotMatch(
              await page.getByTestId('obs-kpi-cache-hit').innerText(),
              /90\.1%/,
              'full view must not show stale KPI from previous filter on error',
            );
            assert.equal(
              await page.getByTestId('obs-channel-row').count(),
              0,
              'full view must not show stale rows from previous filter on error',
            );

            // Switch to Overview -> summary card surfaces error and hides stale KPI numbers
            await page.getByTestId('usage-tab-overview').click();
            await page.getByTestId('obs-summary-error').waitFor();
            assert.equal(
              await page.getByTestId('obs-summary-grid').count(),
              0,
              'summary card must not show stale KPI grid on error',
            );

            // Reset filter back to All Runtimes so clean recovery works
            await page.evaluate(() => {
              (window as unknown as { __failObsRuntime: string }).__failObsRuntime = '';
            });
            await pickPierSelectOption(page, page.getByTestId('usage-filter-runtime'), '');
            await page.getByTestId('obs-summary-grid').waitFor();
          } else {
            await page.getByTestId('obs-channel-mobile-cards').waitFor({ state: 'visible' });
            assert.equal(await page.getByTestId('obs-mobile-card').count(), 3);
            await page.getByTestId('obs-channel-search').fill('Relay');
            assert.equal(await page.getByTestId('obs-mobile-card').count(), 1);
            await page.getByTestId('obs-channel-search').fill('');
            assert.equal(await page.getByTestId('obs-mobile-card').count(), 3);
          }

          // Zero horizontal overflow on both desktop and 390px mobile
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          assert.equal(
            overflow,
            0,
            `${c.width}px ${c.theme} (${c.locale}) must have zero horizontal overflow, got ${overflow}`,
          );
          assert.deepEqual(pageErrors, [], `zero page errors in ${c.width}-${c.theme}-${c.locale}`);
          assert.deepEqual(
            consoleErrors,
            [],
            `zero console errors in ${c.width}-${c.theme}-${c.locale}`,
          );
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  },
);
