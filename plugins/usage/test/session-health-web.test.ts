import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';

const root = resolve(import.meta.dirname, '../../..');
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

interface Rgb {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(value: string): Rgb {
  const match = value.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/,
  );
  assert.ok(match, `expected rgb/rgba color, got "${value}"`);
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function relativeLuminance(rgb: Rgb): number {
  const toLinear = (channel: number) => {
    const v = channel / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

function compositeOver(fg: Rgb, bg: Rgb): Rgb {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function contrastRatio(bg: Rgb, fg: Rgb): number {
  const l1 = relativeLuminance(bg);
  const l2 = relativeLuminance(fg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function readEffectiveColors(
  page: Page,
  selector: string,
): Promise<{ bg: Rgb; fg: Rgb; rawBg: string; rawFg: string }> {
  const raw = await page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const style = getComputedStyle(el);
      let bgColor = style.backgroundColor;
      let cur: Element | null = el;
      while (
        cur &&
        (bgColor === 'transparent' ||
          bgColor === 'rgba(0, 0, 0, 0)' ||
          (bgColor.startsWith('rgba(') && bgColor.endsWith(', 0)')))
      ) {
        cur = cur.parentElement;
        if (cur) bgColor = getComputedStyle(cur).backgroundColor;
      }
      return {
        rawBg: style.backgroundColor,
        resolvedBg: bgColor,
        rawFg: style.color,
        bodyBg: getComputedStyle(document.body).backgroundColor,
      };
    });
  const baseBg = parseColor(raw.bodyBg);
  const parsedBg = parseColor(raw.resolvedBg);
  const bg = parsedBg.a < 1 ? compositeOver(parsedBg, baseBg) : parsedBg;
  const parsedFg = parseColor(raw.rawFg);
  const fg = parsedFg.a < 1 ? compositeOver(parsedFg, bg) : parsedFg;
  return { bg, fg, rawBg: raw.rawBg, rawFg: raw.rawFg };
}

async function bundleUsageStyles(): Promise<string> {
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
import { PierUsageBadge } from './plugins/usage/src/ui/PierUsageBadge.tsx';
import { PierUsageSessionPane } from './plugins/usage/src/ui/PierUsageSessionPane.tsx';

const emptyMetrics = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  totalTokens: 0, cacheWrite1hTokens: null, reasoningTokens: null,
  cacheHitRate: 0, callCount: 0, sessionCount: 0, exactRatio: 1,
};

const sessionFixtures = {
  'sess-empty': {
    sessionId: 'sess-empty',
    totals: emptyMetrics,
    subagentTotals: emptyMetrics,
    subagentCount: 0,
    byChannel: [],
    byModel: [],
    calls: [],
  },
  'sess-healthy': {
    sessionId: 'sess-healthy',
    deviceName: 'DevBox',
    totals: {
      inputTokens: 12000, outputTokens: 3200, cacheReadTokens: 84000, cacheWriteTokens: 4000,
      totalTokens: 103200, cacheWrite1hTokens: null, reasoningTokens: null,
      cacheHitRate: 0.84, callCount: 18, sessionCount: 1, exactRatio: 1,
    },
    subagentTotals: emptyMetrics,
    subagentCount: 0,
    byChannel: [{
      channelId: 'native', channelKind: 'direct', label: 'Native',
      metrics: {
        inputTokens: 12000, outputTokens: 3200, cacheReadTokens: 84000, cacheWriteTokens: 4000,
        totalTokens: 103200, cacheWrite1hTokens: null, reasoningTokens: null,
        cacheHitRate: 0.84, callCount: 18, sessionCount: 1, exactRatio: 1,
      },
    }],
    byModel: [{
      canonicalModel: 'claude-sonnet-4-6', rawModels: ['claude-sonnet-4-6'],
      metrics: {
        inputTokens: 12000, outputTokens: 3200, cacheReadTokens: 84000, cacheWriteTokens: 4000,
        totalTokens: 103200, cacheWrite1hTokens: null, reasoningTokens: null,
        cacheHitRate: 0.84, callCount: 18, sessionCount: 1, exactRatio: 1,
      },
    }],
    calls: [],
    health: {
      level: 'healthy',
      dimensions: {
        activeContext: { tokens: 34000, contextWindow: 200000, ratio: 0.17, level: 'healthy' },
        compaction: { count: 0, level: 'healthy' },
        disk: { bytes: 2400000, storageKind: 'jsonl', level: 'healthy' },
        lifecycle: { humanTurns: 11, callCount: 18, level: 'healthy' },
      },
      reasons: [],
    },
  },
  'sess-warn': {
    sessionId: 'sess-warn',
    deviceName: 'DevBox',
    totals: {
      inputTokens: 85000, outputTokens: 21000, cacheReadTokens: 1420000, cacheWriteTokens: 45000,
      totalTokens: 1571000, cacheWrite1hTokens: null, reasoningTokens: null,
      cacheHitRate: 0.916, callCount: 265, sessionCount: 2, exactRatio: 1,
    },
    subagentTotals: emptyMetrics,
    subagentCount: 1,
    byChannel: [],
    byModel: [],
    calls: [],
    health: {
      level: 'warn',
      dimensions: {
        activeContext: { tokens: 132000, contextWindow: 272000, ratio: 0.4853, level: 'warn' },
        compaction: { count: 2, postCompactFloorTokens: 42000, level: 'warn' },
        disk: { bytes: 22 * 1024 * 1024, storageKind: 'jsonl', level: 'warn' },
        lifecycle: { humanTurns: 54, callCount: 265, level: 'warn' },
      },
      reasons: [
        {
          dimension: 'activeContext', level: 'warn', code: 'active_context_warn',
          labelZh: '当前活跃上下文 132k（49%），收口后适合换新会话',
          labelEn: 'Active context at 132k (49%) — good to rotate after wrapping up',
        },
        {
          dimension: 'compaction', level: 'warn', code: 'compaction_warn',
          labelZh: '已压缩 2 次，压后基线 42k，细节易漂移',
          labelEn: 'Compacted 2×, floor 42k — detail drift risk',
        },
      ],
    },
  },
  'sess-retire': {
    sessionId: 'sess-retire',
    deviceName: 'DevBox',
    totals: {
      inputTokens: 920000, outputTokens: 140000, cacheReadTokens: 320000000, cacheWriteTokens: 1200000,
      totalTokens: 322260000, cacheWrite1hTokens: null, reasoningTokens: null,
      cacheHitRate: 0.993, callCount: 680, sessionCount: 4, exactRatio: 1,
    },
    subagentTotals: emptyMetrics,
    subagentCount: 3,
    byChannel: [],
    byModel: [],
    calls: [],
    health: {
      level: 'retire',
      dimensions: {
        activeContext: { tokens: 368000, contextWindow: 512000, ratio: 0.7188, level: 'retire' },
        compaction: { count: 6, postCompactFloorTokens: 61000, level: 'retire' },
        disk: { bytes: 86 * 1024 * 1024, storageKind: 'sqlite', level: 'retire' },
        lifecycle: { humanTurns: 118, callCount: 680, level: 'retire' },
      },
      reasons: [
        {
          dimension: 'activeContext', level: 'retire', code: 'active_context_retire',
          labelZh: '当前活跃上下文 368k（72%），冷启成本高且注意力易衰减',
          labelEn: 'Active context at 368k (72%) — high cold-cache cost & recall decay',
        },
        {
          dimension: 'disk', level: 'retire', code: 'disk_retire',
          labelZh: '原生会话体积 86.0 MB（SQLite），读盘与刷新易变慢',
          labelEn: 'Native log is 86.0 MB (SQLite) — read & refresh latency risk',
        },
      ],
    },
  },
};

const summaryResponse = {
  range: { since: '2026-12-18T00:00:00.000Z', until: '2026-12-25T00:00:00.000Z', tz: 'UTC', preset: '7d' },
  totals: {
    inputTokens: 120000, outputTokens: 40000, cacheReadTokens: 900000, cacheWriteTokens: 20000,
    totalTokens: 1080000, cacheWrite1hTokens: null, reasoningTokens: null,
    cacheHitRate: 0.865, callCount: 95, sessionCount: 5, exactRatio: 1,
  },
  pace: { todayTokens: 150000, todayCalls: 12, avgDailyTokens: 154000, paceRatio: 0.97, projectedTodayTokens: 160000 },
  groupBy: 'channel',
  groups: [],
  coverage: { runtimesScanned: ['agy-app'], filesTracked: 12, lastScanAt: null, exactCalls: 95, estimatedCalls: 0, exactRatio: 1 },
};

const client = {
  async requestJson(path) {
    if (path.indexOf('/api/plugins/usage/summary') === 0) return summaryResponse;
    for (const [id, payload] of Object.entries(sessionFixtures)) {
      if (path.indexOf('/api/plugins/usage/sessions/' + id) === 0) return payload;
    }
    throw new Error('Unexpected usage path: ' + path);
  },
};

let currentRoot = null;
window.mountHealthDemo = (opts) => {
  const container = document.getElementById('app');
  if (currentRoot) currentRoot.unmount();
  currentRoot = createRoot(container);
  document.documentElement.dataset.theme = opts.theme;
  currentRoot.render(
    React.createElement('div', { className: 'demo-shell' },
      React.createElement('header', {
        className: 'demo-header',
        'data-pier-slot': 'session.header.actions',
      },
        React.createElement('div', { 'data-testid': 'badge-wrap-empty' },
          React.createElement(PierUsageBadge, {
            client, sessionId: 'sess-empty', locale: opts.locale, theme: opts.theme,
          })
        ),
        React.createElement('div', { 'data-testid': 'badge-wrap-healthy' },
          React.createElement(PierUsageBadge, {
            client, sessionId: 'sess-healthy', locale: opts.locale, theme: opts.theme,
          })
        ),
        React.createElement('div', { 'data-testid': 'badge-wrap-warn' },
          React.createElement(PierUsageBadge, {
            client, sessionId: 'sess-warn', locale: opts.locale, theme: opts.theme,
          })
        ),
        React.createElement('div', { 'data-testid': 'badge-wrap-retire' },
          React.createElement(PierUsageBadge, {
            client, sessionId: 'sess-retire', locale: opts.locale, theme: opts.theme,
          })
        ),
      ),
      React.createElement('main', { className: 'demo-sidepane' },
        React.createElement(PierUsageSessionPane, {
          client, sessionId: opts.sessionId, locale: opts.locale, theme: opts.theme,
        })
      )
    )
  );
};
`;

test(
  'usage session health UI renders restrained badge dots and 4D health card across light/dark themes and desktop/390px viewports',
  { timeout: 120_000 },
  async (t) => {
    const [css, jsResult] = await Promise.all([
      bundleUsageStyles(),
      build({
        stdin: { contents: browserHarness, resolveDir: root, loader: 'tsx' },
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        nodePaths: [resolve(root, 'plugins/usage/node_modules')],
        define: { 'process.env.NODE_ENV': '"production"' },
      }),
    ]);
    const js = jsResult.outputFiles?.[0]?.text ?? '';
    assert.ok(js.length > 0, 'expected bundled harness script');

    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => browser.close());

    const html = `<!doctype html>
<html lang="zh" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
${css}
.demo-shell { display: flex; flex-direction: column; min-height: 100vh; background: var(--bg-app); }
.demo-header { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 12px; background: var(--bg-canvas); border-bottom: 1px solid var(--border-default); }
.demo-sidepane { width: min(390px, 100%); max-width: 100%; background: var(--bg-canvas); border-right: 1px solid var(--border-default); }
</style>
</head>
<body><div id="app"></div><script>${js}</script></body>
</html>`;

    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [DESKTOP, MOBILE]) {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        await page.emulateMedia({ colorScheme: theme });
        await page.setContent(html, { waitUntil: 'domcontentloaded' });

        for (const scenario of [
          { sessionId: 'sess-healthy', level: 'healthy', pillZh: '状态轻盈' },
          { sessionId: 'sess-warn', level: 'warn', pillZh: '收口后适合换代' },
          { sessionId: 'sess-retire', level: 'retire', pillZh: '建议换代接棒' },
        ] as const) {
          await page.evaluate(
            (opts) => {
              (
                window as unknown as {
                  mountHealthDemo: (o: {
                    theme: string;
                    locale: string;
                    sessionId: string;
                  }) => void;
                }
              ).mountHealthDemo(opts);
            },
            { theme, locale: 'zh', sessionId: scenario.sessionId },
          );

          await page
            .locator(
              `[data-testid="usage-session-health-card"][data-health-level="${scenario.level}"]`,
            )
            .waitFor({ timeout: 10_000 });
          await page
            .locator('[data-testid="badge-wrap-retire"] [data-testid="pier-usage-badge"]')
            .waitFor({ timeout: 10_000 });

          // 1. Restrained top-bar badges: empty & healthy have NO health dot; warn & retire have small soft dots + tooltip
          assert.equal(
            await page
              .locator(
                '[data-testid="badge-wrap-empty"] [data-testid="pier-usage-badge-health-dot"]',
              )
              .count(),
            0,
            'empty badge without health data must render cleanly with no health dot',
          );
          assert.equal(
            await page
              .locator(
                '[data-testid="badge-wrap-healthy"] [data-testid="pier-usage-badge-health-dot"]',
              )
              .count(),
            0,
            'healthy badge must remain completely dot-free',
          );
          for (const state of ['warn', 'retire'] as const) {
            const dot = page.locator(
              `[data-testid="badge-wrap-${state}"] [data-testid="pier-usage-badge-health-dot"]`,
            );
            assert.equal(await dot.count(), 1, `${state} badge must show restrained micro-dot`);
            const dotBox = await dot.boundingBox();
            assert.ok(
              dotBox && dotBox.width <= 8 && dotBox.height <= 8,
              'health dot must stay tiny',
            );

            const badge = page.locator(
              `[data-testid="badge-wrap-${state}"] [data-testid="pier-usage-badge"]`,
            );
            const title = await badge.getAttribute('title');
            assert.ok(
              title && title.includes('换新'),
              `${state} badge tooltip must carry calm advice`,
            );
          }

          // 2. Four-dimension card content & bilingual-safe human copy
          const pillText = await page
            .locator('[data-testid="usage-health-level-pill"]')
            .innerText();
          assert.ok(
            pillText.includes(scenario.pillZh),
            `expected pill "${scenario.pillZh}", got "${pillText}"`,
          );
          for (const dim of ['activeContext', 'compaction', 'disk', 'lifecycle'] as const) {
            assert.equal(
              await page.locator(`[data-testid="usage-health-dim-${dim}"]`).count(),
              1,
              `missing dimension ${dim}`,
            );
          }
          if (scenario.level === 'retire') {
            const advice = await page.locator('[data-testid="usage-health-advice"]').innerText();
            assert.ok(advice.includes('冷启成本'));
            assert.ok((await page.locator('[data-testid="usage-health-reasons"] li').count()) >= 2);
          }

          // 3. Dark/Light surface luminance & readable text contrast (zero dark-mode white bars)
          const cardColors = await readEffectiveColors(
            page,
            '[data-testid="usage-session-health-card"]',
          );
          const dimColors = await readEffectiveColors(
            page,
            '[data-testid="usage-health-dim-activeContext"]',
          );
          const badgeColors = await readEffectiveColors(
            page,
            '[data-testid="badge-wrap-retire"] [data-testid="pier-usage-badge"]',
          );
          const cardLum = relativeLuminance(cardColors.bg);
          const dimLum = relativeLuminance(dimColors.bg);
          const badgeLum = relativeLuminance(badgeColors.bg);

          if (theme === 'dark') {
            assert.ok(
              cardLum < 0.08,
              `dark health card must not render white bar (lum=${cardLum})`,
            );
            assert.ok(dimLum < 0.08, `dark dim tile must not render white bar (lum=${dimLum})`);
            assert.ok(badgeLum < 0.1, `dark badge must stay dark/neutral (lum=${badgeLum})`);
          } else {
            assert.ok(cardLum > 0.75, `light health card should be light (lum=${cardLum})`);
          }
          const adviceColors = await readEffectiveColors(
            page,
            '[data-testid="usage-health-advice"]',
          );
          const ratio = contrastRatio(cardColors.bg, adviceColors.fg);
          assert.ok(
            ratio >= 4.5,
            `advice text contrast too low (${ratio.toFixed(2)}) in ${theme} ${viewport.width}x${viewport.height}`,
          );

          // 4. Zero horizontal overflow on both desktop (1440px) and mobile (390px)
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          assert.ok(
            overflow <= 1,
            `horizontal overflow ${overflow}px in ${theme} ${viewport.width}x${viewport.height} (${scenario.level})`,
          );
        }

        // Verify empty session (no health) & English locale render cleanly without crashing
        await page.evaluate(
          (opts) => {
            (
              window as unknown as {
                mountHealthDemo: (o: { theme: string; locale: string; sessionId: string }) => void;
              }
            ).mountHealthDemo(opts);
          },
          { theme, locale: 'en', sessionId: 'sess-empty' },
        );
        await page.locator('[data-testid="pier-usage-sidepane"]').waitFor({ timeout: 10_000 });
        assert.equal(await page.locator('[data-testid="usage-session-health-card"]').count(), 0);

        await page.evaluate(
          (opts) => {
            (
              window as unknown as {
                mountHealthDemo: (o: { theme: string; locale: string; sessionId: string }) => void;
              }
            ).mountHealthDemo(opts);
          },
          { theme, locale: 'en', sessionId: 'sess-retire' },
        );
        await page
          .locator('[data-testid="usage-session-health-card"][data-health-level="retire"]')
          .waitFor({ timeout: 10_000 });
        const enPill = await page.locator('[data-testid="usage-health-level-pill"]').innerText();
        assert.ok(enPill.includes('Handover recommended'), `expected EN pill, got "${enPill}"`);

        await context.close();
      }
    }
  },
);
