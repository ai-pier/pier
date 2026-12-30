import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const qaDir = resolve(root, 'dist/usage-redesign-qa');

async function readDashboardCss(): Promise<string> {
  const uiDir = resolve(root, 'plugins/usage/src/ui');
  const [base, quota, card, windowGrid, matrix, viz, session, redesign, layout, obs] =
    await Promise.all([
      readFile(resolve(uiDir, 'usage.css'), 'utf8'),
      readFile(resolve(uiDir, 'quota.css'), 'utf8'),
      readFile(resolve(uiDir, 'quota-card.css'), 'utf8'),
      readFile(resolve(uiDir, 'quota-window-grid.css'), 'utf8'),
      readFile(resolve(uiDir, 'quota-matrix.css'), 'utf8'),
      readFile(resolve(uiDir, 'usage-visualizations.css'), 'utf8'),
      readFile(resolve(uiDir, 'usage-session.css'), 'utf8'),
      readFile(resolve(uiDir, 'usage-redesign.css'), 'utf8'),
      readFile(resolve(uiDir, 'usage-dashboard-layout.css'), 'utf8'),
      readFile(resolve(uiDir, 'usage-observability.css'), 'utf8'),
    ]);
  const baseWithoutImports = base.replace(/^\s*@import\s+['"][^'"]+['"];\s*$/gm, '');
  return [
    quota,
    card,
    windowGrid,
    matrix,
    viz,
    session,
    redesign,
    baseWithoutImports,
    layout,
    obs,
  ].join('\n');
}

const browserSource = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { PierUsageDashboard } from './plugins/usage/src/ui/PierUsageDashboard.tsx';
import { quotaTargetKey } from './plugins/usage/src/quota-model.ts';

const now = Date.now();
const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const metrics = (over) => Object.assign({
  inputTokens: 1240000, outputTokens: 318000, cacheReadTokens: 860000,
  cacheWriteTokens: 126000, totalTokens: 2544000, cacheWrite1hTokens: 18200,
  reasoningTokens: 41200, cacheHitRate: 0.46, callCount: 1284, sessionCount: 86,
  exactRatio: 0.982,
}, over || {});
// Keep token components summing to totalTokens so stacked/table fixtures stay truthful.
const scaledMetrics = (totalTokens, callCount) => {
  const k = totalTokens / 2544000;
  const inputTokens = Math.round(1240000 * k);
  const outputTokens = Math.round(318000 * k);
  const cacheReadTokens = Math.round(860000 * k);
  const cacheWriteTokens = totalTokens - inputTokens - outputTokens - cacheReadTokens;
  return metrics({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    totalTokens, callCount });
};

const deviceA = { deviceId: 'dev-studio', name: '工作室主机', role: 'hub', local: true,
  online: true, hasUsagePlugin: true, syncStatus: 'synced', lastSyncedAt: iso(-4 * 60000),
  lastSeenAt: iso(-30000), lastSyncDurationMs: 1240, filesTracked: 1280,
  runtimesScanned: ['agy-app', 'codex', 'claude-code'], callsSyncedTotal: 12840,
  totalTokens30d: 88420000, callCount30d: 12840, error: null };
const deviceB = { deviceId: 'dev-laptop', name: '笔记本 B', role: 'node', local: false,
  online: true, hasUsagePlugin: true, syncStatus: 'synced', lastSyncedAt: iso(-22 * 60000),
  lastSeenAt: iso(-2 * 60000), lastSyncDurationMs: 860, filesTracked: 642,
  runtimesScanned: ['codex'], callsSyncedTotal: 4210, totalTokens30d: 31200000,
  callCount30d: 4210, error: null };
const deviceC = { deviceId: 'dev-mini', name: '迷你主机 C', role: 'node', local: false,
  online: false, hasUsagePlugin: true, syncStatus: 'offline_cached',
  lastSyncedAt: iso(-26 * 3600000), lastSeenAt: iso(-26 * 3600000),
  lastSyncDurationMs: 2100, filesTracked: 318, runtimesScanned: ['agy-app'],
  callsSyncedTotal: 1980, totalTokens30d: 12800000, callCount30d: 1980, error: null };
const devices = [deviceA, deviceB, deviceC];

function target(deviceId, agent, binding, scope, generation) {
  return { deviceId, sourceBindingId: binding, owner: { kind: 'runtime', agent },
    quotaScopeId: scope, accountGeneration: generation };
}
function win(id, label, remaining, resetOffsetMs) {
  return { id, label, observedAt: iso(-3 * 60000), source: 'active',
    resetsAt: iso(resetOffsetMs), modelMatch: { kind: 'all' },
    metric: { kind: 'percent', usedPercent: 100 - remaining, remainingPercent: remaining } };
}

const agyTarget = target('dev-studio', 'agy-app', 'runtime.agy-app.e407e00ddfb10dfaf05aa616',
  '550e8400-e29b-41d4-a716-446655440000', 'gen-agy-01');
const agySnapshot = { version: 1, label: 'Agy', observedAt: iso(-3 * 60000),
  completeness: 'complete', target: agyTarget,
  plan: { id: 'pro', label: 'Pro 套餐' },
  windows: [
    win('gemini-week', 'Gemini · 周额度', 62, 2 * 86400000),
    win('gemini-5h', 'Gemini · 5 小时额度', 88, 3 * 3600000),
    win('claude-week', 'Claude · 周额度', 24, 5 * 86400000),
    win('gpt-week', 'GPT · 周额度', 8, 20 * 3600000),
  ] };
const agyView = { target: agyTarget, current: { kind: 'available', snapshot: agySnapshot },
  capabilities: { active: 'supported', passive: false }, freshness: 'fresh', connectivity: 'online' };

const codexTarget = target('dev-studio', 'codex', 'runtime.codex.7f3a91c2e5b84d16',
  'scope-codex-02', 'gen-codex-02');
const codexSnapshot = { version: 1, label: 'Codex', observedAt: iso(-11 * 60000),
  completeness: 'complete', target: codexTarget,
  windows: [
    win('cx-5h-1', 'Codex · 5 小时额度', 91, 2 * 3600000),
    win('cx-week-1', 'Codex · 周额度', 74, 4 * 86400000),
    win('cx-week-2', 'Codex · 月度额度', 55, 18 * 86400000),
    win('cx-model', 'Codex · GPT-5 额度', 40, 6 * 86400000),
    win('cx-group', 'Codex · 团队共享额度', 22, 9 * 86400000),
    win('cx-burst', 'Codex · 高峰额度', 9, 45 * 60000),
  ] };
const codexView = { target: codexTarget, current: { kind: 'available', snapshot: codexSnapshot },
  capabilities: { active: 'supported', passive: false }, freshness: 'fresh', connectivity: 'online' };

const kimiTarget = target('dev-studio', 'kimi-code', 'runtime.kimi-code.9f8e7d6c5b4a3928',
  'scope-kimi-03', 'gen-kimi-03');
const kimiStaleSnapshot = { version: 1, label: 'Kimi', observedAt: iso(-20 * 60000),
  completeness: 'complete', target: kimiTarget,
  plan: { id: 'pro', label: 'Leaked Prior Plan' },
  windows: [win('kimi-prior-99', 'Prior Account · 7d', 99, 5 * 86400000)] };
const kimiView = { target: kimiTarget,
  current: { kind: 'unavailable', reason: 'scope-unverified' },
  lastSnapshot: kimiStaleSnapshot,
  capabilities: { active: 'supported', passive: false }, freshness: 'stale', connectivity: 'online' };

const cursorTarget = target('dev-studio', 'cursor-cli', 'runtime.cursor-cli.1c2d9e4f7a6b8053',
  'scope-cursor-04', 'gen-cursor-04');
const cursorView = { target: cursorTarget, current: { kind: 'failed', code: 'timeout' },
  capabilities: { active: 'supported', passive: false }, freshness: 'stale', connectivity: 'online' };

function unsupportedView(agent, binding, scope) {
  const t = target('dev-studio', agent, binding, scope, 'gen-' + agent);
  return { target: t, current: { kind: 'unavailable', reason: 'unsupported' },
    capabilities: { active: 'unsupported', passive: false }, freshness: 'stale',
    connectivity: 'online' };
}
const relayView = unsupportedView('relay-gateway', 'runtime.relay-gateway.5b6e2d8a1c4f9073', 'scope-relay-05');
const traeView = unsupportedView('trae', 'runtime.trae.3a7c1f9d5e2b6840', 'scope-trae-06');
const claudeUnsupported = unsupportedView('claude-code', 'runtime.claude-code.8d4f1a6c2e9b7053', 'scope-claude-07');

const laptopTarget = target('dev-laptop', 'codex', 'runtime.codex.2b9f4d6a8c1e0735',
  'scope-codex-laptop', 'gen-codex-laptop');
const laptopSnapshot = { version: 1, label: 'Codex', observedAt: iso(-5 * 60000),
  completeness: 'complete', target: laptopTarget,
  windows: [win('lp-5h', 'Codex · 5 小时额度', 66, 1 * 3600000),
    win('lp-week', 'Codex · 周额度', 48, 3 * 86400000)] };
const laptopView = { target: laptopTarget, current: { kind: 'available', snapshot: laptopSnapshot },
  capabilities: { active: 'supported', passive: false }, freshness: 'fresh', connectivity: 'online' };

const quotaResponse = { version: 1, devices: [
  { deviceId: 'dev-studio', deviceName: '工作室主机', online: true, status: 'ready',
    lastSeen: iso(-30000), refreshableTargets: [quotaTargetKey(kimiTarget)],
    views: [agyView, codexView, kimiView, cursorView, relayView, traeView, claudeUnsupported] },
  { deviceId: 'dev-laptop', deviceName: '笔记本 B', online: true, status: 'ready',
    lastSeen: iso(-2 * 60000), refreshableTargets: [], views: [laptopView] },
  { deviceId: 'dev-mini', deviceName: '迷你主机 C', online: false, status: 'offline',
    lastSeen: iso(-26 * 3600000), refreshableTargets: [], views: [] },
] };

const summaryResponse = {
  range: { since: iso(-30 * 86400000), until: iso(0), tz: 'Asia/Shanghai', preset: '30d' },
  totals: metrics(),
  pace: { todayTokens: 184200, todayCalls: 142, avgDailyTokens: 84800,
    paceRatio: 1.08, projectedTodayTokens: 201000 },
  groupBy: 'channel',
  groups: [
    { key: 'agy-app', label: 'Agy App', runtime: 'agy-app', metrics: scaledMetrics(982000, 512), share: 0.39 },
    { key: 'codex', label: 'Codex', runtime: 'codex', metrics: scaledMetrics(742000, 401), share: 0.29 },
    { key: 'claude-code', label: 'Claude Code', runtime: 'claude-code', metrics: scaledMetrics(418000, 188), share: 0.16 },
    { key: 'cursor-cli', label: 'Cursor CLI', runtime: 'cursor-cli', metrics: scaledMetrics(256000, 104), share: 0.10 },
    { key: 'trae', label: 'Trae', runtime: 'trae', metrics: scaledMetrics(146000, 79), share: 0.06 },
  ],
  coverage: { runtimesScanned: ['agy-app', 'codex', 'claude-code', 'cursor-cli', 'trae'],
    filesTracked: 2240, lastScanAt: iso(-6 * 60000), exactCalls: 1261, estimatedCalls: 23,
    exactRatio: 0.982, devicesTotal: 3, devicesOnline: 2, devicesCachedOffline: 1,
    lastFederatedSyncAt: iso(-4 * 60000) },
  devices,
};

const seriesKeys = [
  { key: 'agy-app', label: 'Agy App' }, { key: 'codex', label: 'Codex' },
  { key: 'claude-code', label: 'Claude Code' }, { key: 'cursor-cli', label: 'Cursor CLI' },
];
const buckets = Array.from({ length: 14 }, (_, i) => {
  const dayOffset = (13 - i) * 86400000;
  const totalTokens = (60000 + ((i * 37) % 5) * 24000) * 1000;
  const splits = {
    'agy-app': Math.round(totalTokens * 0.4), 'codex': Math.round(totalTokens * 0.3),
    'claude-code': Math.round(totalTokens * 0.18), 'cursor-cli': totalTokens
      - Math.round(totalTokens * 0.4) - Math.round(totalTokens * 0.3)
      - Math.round(totalTokens * 0.18),
  };
  return { bucket: iso(-dayOffset).slice(0, 10), tsMs: now - dayOffset,
    totals: scaledMetrics(totalTokens, 40 + i), splits };
});
const heatmap = Array.from({ length: 84 }, (_, i) => ({
  date: iso(-(83 - i) * 86400000).slice(0, 10),
  totalTokens: 20000 + ((i * 53) % 120) * 1000,
  callCount: 20 + (i * 7) % 120,
  level: (i % 5),
}));
const timeseriesResponse = {
  range: { since: iso(-30 * 86400000), until: iso(0), tz: 'Asia/Shanghai', preset: '30d' },
  granularity: 'day', splitBy: 'channel', tz: 'Asia/Shanghai', seriesKeys, buckets, heatmap, devices,
};
const channelsResponse = { channels: [
  { channelId: 'agy-app', label: 'Agy App' }, { channelId: 'codex', label: 'Codex' },
  { channelId: 'claude-code', label: 'Claude Code' }, { channelId: 'cursor-cli', label: 'Cursor CLI' },
] };

window.__calls = [];
const client = { requestJson: async (path, init) => {
  window.__calls.push({ path, method: (init && init.method) || 'GET' });
  if (path.indexOf('/api/plugins/usage/quota/refresh') === 0) {
    let body = {};
    try { body = JSON.parse((init && init.body) || '{}'); } catch { body = {}; }
    const t = target(body.deviceId || 'dev-studio',
      (body.owner && body.owner.agent) || 'kimi-code',
      body.sourceBindingId || 'runtime.kimi-code.9f8e7d6c5b4a3928',
      'scope-kimi-03', 'gen-kimi-03');
    return { target: t, current: { kind: 'unavailable', reason: 'scope-unverified' },
      capabilities: { active: 'supported', passive: false }, freshness: 'stale', connectivity: 'online' };
  }
  if (path.indexOf('/api/plugins/usage/quota') === 0) return quotaResponse;
  if (path.indexOf('/rescan') >= 0) return { scannedFiles: 2240, updatedFiles: 4,
    callsUpserted: 12, durationMs: 812, lastScanAt: iso(0) };
  if (path.indexOf('/export') >= 0) return summaryResponse;
  if (path.indexOf('/timeseries') >= 0) return timeseriesResponse;
  if (path.indexOf('/channels') >= 0) return channelsResponse;
  if (path.indexOf('/summary') >= 0) return summaryResponse;
  throw new Error('Unexpected path: ' + path);
} };

window.mountDashboard = (theme, locale) => {
  const root = createRoot(document.getElementById('app'));
  root.render(React.createElement(PierUsageDashboard, { client, theme: theme || 'light', locale: locale || 'zh' }));
  window.__dispose = () => root.unmount();
};
`;

async function buildBundle() {
  return build({
    stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    nodePaths: [resolve(root, 'plugins/usage/node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' },
  });
}

test(
  'usage redesign: four-quadrant screenshots, no raw IDs/ISO in visible chrome, stable layout and menu wiring',
  { timeout: 180_000 },
  async () => {
    const bundle = await buildBundle();
    const css = await readDashboardCss();
    await mkdir(qaDir, { recursive: true });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      const variants = [
        { width: 390, height: 844, theme: 'light' },
        { width: 390, height: 844, theme: 'dark' },
        { width: 1440, height: 900, theme: 'light' },
        { width: 1440, height: 900, theme: 'dark' },
      ];
      for (const variant of variants) {
        const { width, height, theme } = variant;
        const context = await browser.newContext({
          viewport: { width, height },
          hasTouch: width === 390,
          deviceScaleFactor: 1,
        });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        try {
          await page.setContent(
            `<html lang="zh-CN" style="color-scheme:${theme}"><head><meta charset="utf-8">` +
              `<style>${css}</style></head>` +
              `<body style="margin:0;background:${theme === 'dark' ? '#14171e' : '#f6f7f9'}"><div id="app"></div></body></html>`,
          );
          await page.addScriptTag({ content: bundle.outputFiles[0].text });
          await page.evaluate(
            ({ theme }) =>
              (
                window as unknown as {
                  mountDashboard: (theme: string, locale: string) => void;
                }
              ).mountDashboard(theme, 'zh'),
            { theme },
          );
          await page.getByTestId('pier-usage-dashboard').waitFor();
          await page.getByTestId('quota-window-percent').first().waitFor();
          await page.getByTestId('kpi-total-tokens').waitFor();
          // Let the bounded auto-establish probe and charts settle.
          await page.waitForTimeout(600);

          const visibleText = await page.evaluate(() => document.body.innerText);
          assert.ok(
            !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(visibleText),
            `UUID must stay in diagnostics only (${width}-${theme})`,
          );
          assert.ok(
            !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(visibleText),
            `raw ISO timestamp must stay in diagnostics only (${width}-${theme})`,
          );
          assert.ok(
            !visibleText.includes('scope-unverified'),
            `raw reason enum must not be visible (${width}-${theme})`,
          );
          assert.ok(
            !visibleText.includes('零凭据探测') && !visibleText.includes('100% exact'),
            `marketing slogans removed (${width}-${theme})`,
          );
          assert.equal(
            await page.getByTestId('usage-exact-badge').count(),
            0,
            'old exact badge removed',
          );
          assert.match(await page.locator('h1').first().innerText(), /用量与额度/);
          assert.match(await page.getByTestId('usage-devices-badge').innerText(), /2\/3 设备在线/);

          // Percent + progress bar are directly visible on the headline card.
          const agyCard = page
            .locator('[data-testid="pier-quota-card"]', { hasText: 'Agy App' })
            .first();
          await agyCard.getByRole('progressbar').first().waitFor();
          const percent = (
            await agyCard.locator('[data-testid="quota-window-percent"]').first().innerText()
          ).trim();
          assert.match(percent, /^\d+%$/);

          // Quiet channels are collapsed by default with an explicit count (lazy-mounted).
          const other = page.getByTestId('quota-other-section');
          await other.waitFor();
          assert.equal(await other.evaluate((el) => (el as HTMLDetailsElement).open), false);
          assert.match(
            await page.getByTestId('quota-other-toggle').innerText(),
            /其他通道（暂不提供额度 · 3）/,
          );
          assert.equal(await page.getByTestId('quota-other-row').count(), 0);

          // Attention items render as compact single-line chips without progress bars.
          // Even when scope-unverified carries a stale 99% lastSnapshot, it must never
          // leak into primary chrome or diagnostics.
          const attentionItems = page.getByTestId('quota-attention-item');
          assert.equal(await attentionItems.count(), 2);
          for (const item of await attentionItems.all()) {
            assert.equal(await item.getByRole('progressbar').count(), 0);
          }
          assert.ok(
            !visibleText.includes('Leaked Prior Plan') && !visibleText.includes('Prior Account'),
            `unverified scope must never leak prior snapshot (${width}-${theme})`,
          );
          const kimiItem = page
            .locator('[data-testid="quota-attention-item"]', { hasText: 'Kimi Code' })
            .first();
          const kimiDiag = kimiItem.getByTestId('quota-card-diagnostics');
          await kimiDiag.locator('summary').click();
          const kimiDiagText = await kimiDiag.innerText();
          assert.ok(
            !kimiDiagText.includes('Prior Account') && !kimiDiagText.includes('99%'),
            `unverified scope diagnostics must not expose historical snapshot (${width}-${theme})`,
          );
          await kimiDiag.locator('summary').click();

          // Raw identifiers exist only inside the diagnostic disclosure.
          const diag = agyCard.getByTestId('quota-card-diagnostics');
          assert.equal(await diag.evaluate((el) => (el as HTMLDetailsElement).open), false);
          await diag.locator('summary').click();
          await diag.waitFor({ state: 'visible' });
          const diagText = await diag.innerText();
          assert.match(
            diagText,
            /550e8400-e29b-41d4-a716-446655440000/,
            'UUID preserved in diagnostics',
          );
          assert.match(diagText, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, 'ISO preserved in diagnostics');
          await diag.locator('summary').click();

          if (width === 390) {
            const overflow = await page.evaluate(
              () => document.documentElement.scrollWidth - window.innerWidth,
            );
            assert.equal(overflow, 0, `390px must have zero horizontal overflow, got ${overflow}`);
            for (const testid of ['usage-refresh-btn', 'usage-more-menu-btn']) {
              const box = await page.getByTestId(testid).boundingBox();
              assert.ok(box && box.height >= 44, `${testid} touch target >= 44px`);
            }
            const cardRefresh = page.getByTestId('quota-card-refresh').first();
            const refreshBox = await cardRefresh.boundingBox();
            assert.ok(
              refreshBox && refreshBox.width >= 44 && refreshBox.height >= 44,
              'mobile card refresh touch target is >= 44x44',
            );
            const expand = page.getByTestId('quota-windows-expand').first();
            const expandBox = await expand.boundingBox();
            assert.ok(expandBox && expandBox.height >= 44, 'expand target >= 44px');
            const agyBox = await agyCard.boundingBox();
            assert.ok(
              agyBox && agyBox.height <= 160,
              `390px 4-window card height must be <= 160px, got ${agyBox?.height}`,
            );
            const twoColMetrics = await agyCard.evaluate((card) => {
              const items = [...card.querySelectorAll('.pier-qw-list > li')];
              const r0 = items[0]?.getBoundingClientRect();
              const r1 = items[1]?.getBoundingClientRect();
              return {
                count: items.length,
                sideBySide: Boolean(
                  r0 && r1 && Math.abs(r0.top - r1.top) < 2 && r1.left > r0.right,
                ),
              };
            });
            assert.equal(twoColMetrics.count, 4);
            assert.equal(twoColMetrics.sideBySide, true, '4-window card renders 2-column grid');
          }

          await page.screenshot({
            path: resolve(qaDir, `${width}-${theme}.png`),
            fullPage: true,
          });
          assert.deepEqual(errors, [], `no page errors in ${width}-${theme}`);
        } finally {
          await context.close();
        }
      }

      // Interaction wiring on the mobile light page (fresh context).
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      try {
        await page.setContent(
          `<html style="color-scheme:light"><head><style>${css}</style></head>` +
            `<body style="margin:0;background:#f6f7f9"><div id="app"></div></body></html>`,
        );
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        await page.evaluate(() =>
          (
            window as unknown as {
              mountDashboard: (theme: string, locale: string) => void;
            }
          ).mountDashboard('light', 'zh'),
        );
        await page.getByTestId('pier-usage-dashboard').waitFor();
        await page.waitForTimeout(500);

        // Window cap: Codex has six windows -> four shown plus remainder.
        const codexCard = page
          .locator('[data-testid="pier-quota-card"]', { hasText: 'Codex' })
          .first();
        const expandBtn = codexCard.getByTestId('quota-windows-expand');
        await expandBtn.waitFor();
        assert.match(await expandBtn.innerText(), /展开其余 2 项/);
        assert.equal(await codexCard.getByRole('listitem').count(), 4);
        await expandBtn.click();
        assert.equal(await codexCard.getByRole('listitem').count(), 6);
        assert.match(await expandBtn.innerText(), /收起/);

        // Other channels disclosure expands into a compact actionable list.
        await page.getByTestId('quota-other-toggle').click();
        const otherRows = page.getByTestId('quota-other-row');
        await otherRows.first().waitFor();
        assert.equal(await otherRows.count(), 3);
        assert.match(await otherRows.first().innerText(), /Relay Gateway/);

        // Overflow menu exposes the three legacy actions.
        await page.getByTestId('usage-more-menu-btn').click();
        const menu = page.getByTestId('usage-more-menu');
        await menu.waitFor();
        assert.equal(await menu.getByRole('menuitem').count(), 3);
        await page.getByTestId('usage-rescan-btn').click();
        await page.waitForFunction(() =>
          (window as unknown as { __calls: Array<{ path: string }> }).__calls.some((call) =>
            call.path.includes('/rescan'),
          ),
        );

        await page.getByTestId('usage-more-menu-btn').click();
        await page.getByTestId('usage-export-csv-btn').click();
        await page.waitForFunction(() =>
          (window as unknown as { __calls: Array<{ path: string }> }).__calls.some(
            (call) => call.path.includes('/export') && call.path.includes('format=json'),
          ),
        );

        // Manual card refresh hits the quota refresh endpoint for an authorized key.
        const kimiChip = page
          .locator('[data-testid="quota-attention-item"]', { hasText: 'Kimi Code' })
          .first();
        const before = await page.evaluate(
          () =>
            (window as unknown as { __calls: Array<{ path: string }> }).__calls.filter((call) =>
              call.path.includes('/quota/refresh'),
            ).length,
        );
        await kimiChip.getByTestId('quota-card-refresh').click();
        await page.waitForFunction(
          (beforeCount) =>
            (window as unknown as { __calls: Array<{ path: string }> }).__calls.filter((call) =>
              call.path.includes('/quota/refresh'),
            ).length > beforeCount,
          before,
        );
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }

    for (const name of ['390-light.png', '390-dark.png', '1440-light.png', '1440-dark.png']) {
      const info = await stat(resolve(qaDir, name));
      assert.ok(info.size > 20_000, `${name} should be a real non-trivial screenshot`);
    }

    // Optional external QA mirror; the canonical artifacts stay under dist/.
    const scratchDir = process.env.USAGE_QA_SCRATCH_DIR;
    if (scratchDir) {
      await mkdir(scratchDir, { recursive: true });
      for (const name of ['390-light.png', '390-dark.png', '1440-light.png', '1440-dark.png']) {
        await copyFile(resolve(qaDir, name), resolve(scratchDir, name));
      }
      await writeFile(
        resolve(scratchDir, 'README.txt'),
        'Generated by tests/usage-ui-redesign-web.test.ts\n',
      );
    }
  },
);
