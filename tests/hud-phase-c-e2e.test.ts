import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { context } from 'esbuild';
import { chromium } from 'playwright';

const rootDir = resolve(import.meta.dirname, '..');

const phaseCReactEntry = `
import '@ai-pier/react/primitives.css';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PierLeadQuickDock, PierQuotaPanel } from '@ai-pier/react';
import { deriveHudEntries } from '@ai-pier/sdk';

const now = Date.parse('2026-12-25T12:00:00.000Z');
const sessions = [
  {
    id: 's-lead',
    nativeId: 's-lead',
    title: '主控会话',
    cwd: '/work/a',
    updatedAt: '2026-12-25T11:59:00.000Z',
    agent: 'codex',
    activity: { state: 'waiting-approval', since: '2026-12-25T11:59:00.000Z' },
  },
  {
    id: 's-work',
    nativeId: 's-work',
    title: '构建会话',
    cwd: '/work/b',
    updatedAt: '2026-12-25T11:58:00.000Z',
    agent: 'codex',
    activity: { state: 'running', since: '2026-12-25T11:58:00.000Z', activeTool: 'edit_file' },
  },
];

const entriesWithTopology = deriveHudEntries({
  sessions,
  readCursors: {},
  quotaItems: [],
  topology: {
    's-lead': { groupId: 'g1', groupTitle: 'Core', role: 'lead', badge: 'Lead' },
    's-work': { groupId: 'g1', role: 'managed_child', isManagedChild: true },
  },
  now,
});

function App() {
  const [theme, setTheme] = useState('light');
  const [collapsed, setCollapsed] = useState(true);
  const [quotaReason, setQuotaReason] = useState('no_provider');

  return (
    <div
      data-theme={theme}
      data-pier-theme={theme}
      style={{
        minHeight: '100vh',
        padding: 12,
        background: theme === 'dark' ? '#0f131a' : '#f7f8fa',
        display: 'grid',
        gap: 12,
      }}
    >
      <div style={{ display: 'flex', gap: 8 }}>
        <button id="toggle-theme" type="button" onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}>
          Theme
        </button>
        <button
          id="switch-quota-reason"
          type="button"
          onClick={() =>
            setQuotaReason((r) => (r === 'no_provider' ? 'no_supported_channel' : 'no_provider'))
          }
        >
          QuotaReason
        </button>
      </div>

      {/* Collapsible dock with active topology */}
      <div data-testid="dock-collapsible">
        <PierLeadQuickDock
          entries={entriesWithTopology}
          topologyHasProvider={true}
          collapsible
          collapsed={collapsed}
          onCollapsedChange={setCollapsed}
          theme={theme}
          locale="zh"
        />
      </div>

      {/* Basic-mode dock without topology provider + empty state */}
      <div data-testid="dock-no-provider">
        <PierLeadQuickDock
          entries={[]}
          topologyHasProvider={false}
          topologyEmptyReason="no_provider"
          theme={theme}
          locale="zh"
        />
      </div>

      {/* Quota panel without provider / without supported channel */}
      <div data-testid="quota-empty-default">
        <PierQuotaPanel
          snapshot={{
            phase: 'ready',
            items: [],
            accounts: [],
            exhaustedCount: 0,
            quotaAvailable: false,
            quotaHasProvider: quotaReason !== 'no_provider',
            supportedChannelCount: 0,
            emptyReason: quotaReason,
            paused: false,
            now,
          }}
          theme={theme}
          locale="zh"
        />
      </div>

      {/* Custom renderEmpty receives structured reason */}
      <div data-testid="quota-empty-custom">
        <PierQuotaPanel
          snapshot={{
            phase: 'ready',
            items: [],
            accounts: [],
            exhaustedCount: 0,
            quotaAvailable: false,
            quotaHasProvider: false,
            supportedChannelCount: 0,
            emptyReason: 'no_provider',
            paused: false,
            now,
          }}
          renderEmpty={(reason) => <div data-testid="custom-empty-reason">{reason}</div>}
          theme={theme}
          locale="zh"
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById('app')).render(<App />);
`;

async function serveBundle(dir: string, code: string) {
  await writeFile(
    join(dir, 'index.html'),
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><style>html,body{margin:0;padding:0;}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>',
  );
  const ctx = await context({
    stdin: {
      contents: code,
      resolveDir: join(rootDir, 'apps/web/src'),
      loader: 'tsx',
    },
    outfile: join(dir, 'app.js'),
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const srv = await ctx.serve({ servedir: dir, host: '127.0.0.1', port: 0 });
  return {
    origin: `http://127.0.0.1:${srv.port}`,
    close: () => ctx.dispose(),
  };
}

test(
  'Phase C: Collapsible Dock and capability-aware empty states across 1440px/390px and light/dark themes',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-hud-phase-c-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const server = await serveBundle(dir, phaseCReactEntry);
    t.after(() => server.close());

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(server.origin);

    // 1) Dock starts collapsed in single-line summary bar
    const dockSection = page.locator('[data-testid="dock-collapsible"] .pier-hud-dock');
    await dockSection.waitFor();
    assert.equal(await dockSection.getAttribute('data-collapsed'), 'true');
    assert.equal(await dockSection.locator('.pier-hud-dock-list').count(), 0);
    const expandBtn = dockSection.getByRole('button', { name: '展开' });
    assert.equal(await expandBtn.getAttribute('aria-expanded'), 'false');

    // Expand -> list appears and Collapse button is visible
    await expandBtn.click();
    assert.equal(await dockSection.getAttribute('data-collapsed'), 'false');
    assert.equal(await dockSection.locator('.pier-hud-dock-item').count(), 2);
    await dockSection.getByRole('button', { name: '收起' }).click();
    assert.equal(await dockSection.getAttribute('data-collapsed'), 'true');

    // 2) Basic-mode dock without topology provider hides "仅看主控" and shows guidance
    const noProvDock = page.locator('[data-testid="dock-no-provider"] .pier-hud-dock');
    assert.equal(await noProvDock.getByRole('button', { name: '仅看主控' }).count(), 0);
    assert.equal(await noProvDock.locator('[data-empty-reason="no_provider"]').count(), 1);

    // 3) Quota panel shows human-friendly guidance with zero fake 0% bars
    const quotaDefault = page.locator('[data-testid="quota-empty-default"]');
    assert.equal(await quotaDefault.locator('.pier-hud-qpanel-bar').count(), 0);
    assert.equal(await quotaDefault.locator('[data-empty-reason="no_provider"]').count(), 1);
    await page.locator('#switch-quota-reason').click();
    assert.equal(
      await quotaDefault.locator('[data-empty-reason="no_supported_channel"]').count(),
      1,
    );
    assert.equal(await page.getByTestId('custom-empty-reason').textContent(), 'no_provider');

    // 4) Check 390px narrow screen & dark mode: zero horizontal overflow, dark dock background (no white bar)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#toggle-theme').click();
    const layoutCheck = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      const dock = document.querySelector('[data-testid="dock-collapsible"] .pier-hud-dock');
      const bg = dock ? getComputedStyle(dock).backgroundColor : '';
      return { overflow, bg };
    });
    assert.ok(layoutCheck.overflow <= 1, `Horizontal overflow at 390px: ${layoutCheck.overflow}px`);
    assert.notEqual(
      layoutCheck.bg,
      'rgb(255, 255, 255)',
      'Dark mode dock must not render white bar',
    );

    // Also verify expanded state at 390px dark mode has zero overflow
    await dockSection.getByRole('button', { name: '展开' }).click();
    const expandedOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(expandedOverflow <= 1, `Expanded overflow at 390px: ${expandedOverflow}px`);

    assert.deepEqual(errors, []);
  },
);
