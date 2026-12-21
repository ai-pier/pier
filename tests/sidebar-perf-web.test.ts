import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Session } from '../packages/core/src/index.ts';
import type { PierWebPluginHost, PierWebState } from '../packages/core/src/plugin.ts';
import {
  getSessionSearchText,
  matchesSessionSearch,
} from '../packages/react/src/sidebar/search-index.ts';
import {
  catalogDeviceSignature,
  createCatalogDeviceRefreshController,
  createCatalogDeviceRefreshScheduler,
} from '../apps/web/src/workspace/device-queries.ts';
import { createSidebarScope } from '../plugins/matters/src/web/sidebar-scope.ts';

const reactDir = fileURLToPath(new URL('../packages/react', import.meta.url));

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    nativeId: overrides.nativeId ?? overrides.id,
    title: overrides.title ?? `Session ${overrides.id}`,
    cwd: overrides.cwd ?? '/workspace/demo',
    agent: overrides.agent ?? 'codex',
    updatedAt: overrides.updatedAt ?? '2026-12-21T12:00:00.000Z',
    activity: overrides.activity ?? { state: 'idle' },
    ...overrides,
  };
}

test('pre-built session search index matches all fields, caches per session, and avoids cross-field false positives', () => {
  const session = makeSession({
    id: 'local.codex.abc',
    nativeId: 'native-xyz-99',
    title: 'Fix Sidebar Rendering',
    cwd: '/repos/alpha-service',
    agent: 'codex',
    device: { id: 'dev-1', name: 'BuildBox', online: true },
  });

  const first = getSessionSearchText(session, '本机');
  const second = getSessionSearchText(session, '本机');
  assert.equal(first, second);
  assert.equal(matchesSessionSearch(session, 'sidebar', '本机'), true);
  assert.equal(matchesSessionSearch(session, 'alpha-service', '本机'), true);
  assert.equal(matchesSessionSearch(session, 'native-xyz-99', '本机'), true);
  assert.equal(matchesSessionSearch(session, 'buildbox', '本机'), true);
  assert.equal(matchesSessionSearch(session, 'codex', '本机'), true);
  assert.equal(matchesSessionSearch(session, 'matter-gamma', '本机', 'matter-gamma'), true);
  // NUL boundary prevents "rendering" + "/repos" from matching across fields.
  assert.equal(matchesSessionSearch(session, 'rendering/repos', '本机'), false);

  const localSession = makeSession({ id: 'local-1', title: 'Local Task' });
  assert.equal(matchesSessionSearch(localSession, '本机', '本机'), true);
  assert.equal(matchesSessionSearch(localSession, 'local', 'Local'), true);
  assert.equal(matchesSessionSearch(localSession, '本机', 'Local'), false);
});

test('catalog device refresh controller skips unchanged churn within 15s and refreshes immediately on device changes', () => {
  let clock = 100_000;
  const controller = createCatalogDeviceRefreshController({
    minIntervalMs: 15_000,
    now: () => clock,
  });
  const s1 = makeSession({ id: 's1', device: { id: 'd1', name: 'Node A', online: true } });
  const s2 = makeSession({
    id: 's2',
    title: 'Updated title',
    device: { id: 'd1', name: 'Node A', online: true },
  });
  const sOffline = makeSession({ id: 's1', device: { id: 'd1', name: 'Node A', online: false } });
  const sNewDevice = makeSession({ id: 's3', device: { id: 'd2', name: 'Node B', online: true } });

  assert.equal(catalogDeviceSignature([s1]), catalogDeviceSignature([s2]));
  assert.notEqual(catalogDeviceSignature([s1]), catalogDeviceSignature([sOffline]));

  // Initial baseline does not trigger an extra refetch.
  assert.equal(controller.shouldRefresh(1, [s1]), false);

  // Passive revisions with identical device signature within 15s trigger 0 refreshes.
  clock += 1_000;
  assert.equal(controller.shouldRefresh(2, [s2]), false);
  clock += 4_000;
  assert.equal(controller.shouldRefresh(3, [s2]), false);
  assert.equal(controller.shouldRefresh(3, [s2]), false);

  // Device status change triggers immediately (0ms delay).
  clock += 500;
  assert.equal(controller.shouldRefresh(4, [sOffline]), true);

  // Another unchanged revision 1s later stays throttled.
  clock += 1_000;
  assert.equal(controller.shouldRefresh(5, [sOffline]), false);

  // New device appearing triggers immediately.
  clock += 200;
  assert.equal(controller.shouldRefresh(6, [sOffline, sNewDevice]), true);

  // After >= 15s with unchanged signature, allow one periodic passive refresh.
  clock += 15_000;
  assert.equal(controller.shouldRefresh(7, [sOffline, sNewDevice]), true);
  clock += 1_000;
  assert.equal(controller.shouldRefresh(8, [sOffline, sNewDevice]), false);
});

test('catalog device refresh scheduler schedules a single trailing refresh inside cooldown and cancels on immediate refresh or dispose', async () => {
  const s1 = makeSession({ id: 's1', device: { id: 'd1', name: 'Node A', online: true } });
  const s2 = makeSession({ id: 's2', device: { id: 'd1', name: 'Node A', online: true } });
  const sOffline = makeSession({ id: 's1', device: { id: 'd1', name: 'Node A', online: false } });

  let refreshes = 0;
  const scheduler = createCatalogDeviceRefreshScheduler({
    minIntervalMs: 80,
    onRefresh: () => {
      refreshes += 1;
    },
  });
  try {
    // Baseline capture triggers neither immediate nor trailing refresh
    scheduler.observe(1, [s1]);
    assert.equal(refreshes, 0);
    assert.equal(scheduler.hasPendingTrailing(), false);

    // Unchanged signature revisions within cooldown coalesce into a single trailing refresh
    scheduler.observe(2, [s2]);
    scheduler.observe(3, [s2]);
    scheduler.observe(4, [s2]);
    assert.equal(refreshes, 0, 'inside cooldown must defer instead of immediately refetching');
    assert.equal(scheduler.hasPendingTrailing(), true);

    await delay(110);
    assert.equal(
      refreshes,
      1,
      'trailing timer must fire once to capture sessionless device updates',
    );
    assert.equal(scheduler.hasPendingTrailing(), false);

    // Signature change while a trailing timer is armed fires immediately and cancels redundant trailing refresh
    scheduler.observe(5, [s2]);
    assert.equal(scheduler.hasPendingTrailing(), true);
    scheduler.observe(6, [sOffline]);
    assert.equal(refreshes, 2, 'device signature change fires immediately');
    assert.equal(scheduler.hasPendingTrailing(), false, 'immediate refresh cancels trailing timer');
    await delay(110);
    assert.equal(refreshes, 2, 'no duplicate trailing refresh after immediate refresh');

    // dispose() cleans up any armed trailing timer
    scheduler.observe(7, [sOffline]);
    assert.equal(refreshes, 3, 'revision after cooldown elapsed fires immediately');
    scheduler.observe(8, [sOffline]);
    assert.equal(scheduler.hasPendingTrailing(), true);
    scheduler.dispose();
    assert.equal(scheduler.hasPendingTrailing(), false);
    await delay(110);
    assert.equal(refreshes, 3, 'disposed scheduler must not fire trailing refresh');
  } finally {
    scheduler.dispose();
  }
});

test('matters sidebar-scope coalesces passive catalogRevision bursts and fires immediately on manualRefreshEpoch', async () => {
  let state: PierWebState = {
    sessions: [],
    devices: [],
    runtimes: [],
    catalogRevision: 10,
    manualRefreshEpoch: 0,
  };
  const listeners = new Set<() => void>();
  const host = {
    getState: () => state,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    invalidate() {},
    selectSession() {},
  } as unknown as PierWebPluginHost;

  let refreshes = 0;
  const scope = createSidebarScope(
    host,
    () => undefined,
    () => {
      refreshes += 1;
    },
    { cooldownMs: 80 },
  );

  const publish = (patch: Partial<PierWebState>) => {
    state = { ...state, ...patch };
    for (const fn of listeners) fn();
  };

  try {
    // 1. First revision advance after quiet period fires immediately (leading edge).
    publish({ catalogRevision: 11 });
    assert.equal(refreshes, 1);

    // 2. Burst of 7 more passive catalogRevision updates inside cooldown coalesces to 1 trailing refresh.
    for (let rev = 12; rev <= 18; rev += 1) {
      publish({ catalogRevision: rev });
    }
    assert.equal(refreshes, 1, 'burst within cooldown must not fire extra immediate refreshes');

    await delay(110);
    assert.equal(refreshes, 2, 'trailing coalesced refresh preserves final consistency');

    // 3. Explicit manualRefreshEpoch bypasses cooldown immediately (even right after trailing refresh).
    publish({ catalogRevision: 19 });
    assert.equal(refreshes, 2, 'passive revision inside post-trailing cooldown is deferred');
    publish({ manualRefreshEpoch: 1, catalogRevision: 20 });
    assert.equal(refreshes, 3, 'manualRefreshEpoch must refresh immediately');

    // Pending trailing timer was cleared by the manual refresh.
    await delay(110);
    assert.equal(refreshes, 3);

    // 4. markRefreshed cancels pending passive timer.
    publish({ catalogRevision: 21 });
    assert.equal(refreshes, 4, 'revision after cooldown fires immediately on leading edge');
    publish({ catalogRevision: 22 });
    scope.markRefreshed();
    await delay(110);
    assert.equal(refreshes, 4);
  } finally {
    scope.dispose();
  }
});

interface SidebarPerfHarness {
  rowRenders: Record<string, number>;
  slotUpdates: number;
  resetCounts(): void;
  setSelected(id: string): void;
  setTheme(theme: 'light' | 'dark'): void;
}

const harnessSource = `
import { createElement, useCallback, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PierPluginHost } from './src/PierPluginHost.tsx';
import { PierSessionSidebar } from './src/sidebar/PierSessionSidebar.tsx';
import './src/sidebar/sidebar.css';
import './src/primitives-theme.css';

const rowRenders = Object.create(null);
let slotUpdates = 0;

const sessions = Array.from({ length: 20 }, (_, i) => ({
  id: 'sess-' + i,
  nativeId: 'native-' + i,
  title: 'Workspace Session ' + i,
  cwd: '/projects/service-' + i,
  agent: 'codex',
  updatedAt: '2026-12-21T12:00:00.000Z',
  activity: { state: 'idle' },
}));

const client = {
  baseUrl: '',
  withBaseUrl() { return this; },
  async plugins() { return []; },
  async requestJson() { return {}; },
  async readArtifact() { return {}; },
  async list() { return { sessions, issues: [] }; },
  async renameSession() {},
  async setSessionArchived() {},
};

const builtinPlugins = [
  {
    id: 'perf-slot-spy',
    register(host) {
      host.registerSlot('sidebar.top', (container) => {
        container.dataset.slotMounted = '1';
        slotUpdates += 1;
        return {
          update() {
            slotUpdates += 1;
          },
          dispose() {},
        };
      });
    },
  },
];

const emptyDismissals = {};
const emptyDevices = [];

function App() {
  const [selected, setSelected] = useState('sess-0');
  const [theme, setTheme] = useState('light');
  window.__perf = {
    rowRenders,
    get slotUpdates() { return slotUpdates; },
    resetCounts() {
      for (const k of Object.keys(rowRenders)) rowRenders[k] = 0;
      slotUpdates = 0;
    },
    setSelected,
    setTheme,
  };
  const renderSessionExtra = useCallback((session) => {
    rowRenders[session.id] = (rowRenders[session.id] || 0) + 1;
    return null;
  }, []);
  const actions = useMemo(
    () => ({
      getState: () => ({
        sessions,
        selectedSessionId: selected,
        devices: emptyDevices,
        runtimes: [],
        dismissals: emptyDismissals,
        catalogRevision: 1,
      }),
      selectSession: setSelected,
    }),
    [selected],
  );
  return createElement(
    PierPluginHost,
    { client, builtinPlugins, actions, theme },
    createElement(PierSessionSidebar, {
      client,
      sessions,
      devices: emptyDevices,
      dismissals: emptyDismissals,
      selectedSessionId: selected,
      theme,
      locale: 'zh',
      onSelectSession: setSelected,
      renderSessionExtra,
    }),
  );
}

createRoot(document.getElementById('root')).render(createElement(App));
`;

test(
  'PierSessionSidebar re-renders only affected rows on selection/menu toggle and applies content-visibility safely across themes & mobile',
  { timeout: 60_000 },
  async (t) => {
    const bundle = await build({
      stdin: {
        contents: harnessSource,
        sourcefile: 'sidebar-perf-harness.tsx',
        resolveDir: reactDir,
        loader: 'tsx',
      },
      outdir: 'out',
      entryNames: 'sidebar-perf-harness',
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      write: false,
      bundle: true,
      logLevel: 'silent',
    });
    const assets = new Map(bundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]));
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          '<!doctype html><html><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width,initial-scale=1">' +
            '<link rel="stylesheet" href="/sidebar-perf-harness.css">' +
            '<style>body{margin:0}#root{display:flex;height:100dvh}</style>' +
            '</head><body><div id="root"></div>' +
            '<script type="module" src="/sidebar-perf-harness.js"></script></body></html>',
        );
        return;
      }
      const file = assets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader(
        'Content-Type',
        req.url?.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
      );
      res.end(file);
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(base + '/');
    await page.locator('[data-session-id="sess-19"]').waitFor();
    await page.locator('[data-slot-mounted="1"]').waitFor({ state: 'attached' });

    // Verify CSS offscreen optimization is active on .session-row.
    const cvStyle = await page
      .locator('[data-session-id="sess-0"]')
      .evaluate((el) => getComputedStyle(el).contentVisibility);
    assert.equal(cvStyle, 'auto');

    // 1. Switch selectedSessionId from sess-0 -> sess-5: ONLY sess-0 and sess-5 may re-render.
    await page.evaluate(() =>
      (window as unknown as { __perf: SidebarPerfHarness }).__perf.resetCounts(),
    );
    await page.locator('[data-session-id="sess-5"]').click();
    await page.locator('[data-session-id="sess-5"][aria-current="true"]').waitFor();
    const afterSelect = await page.evaluate(() => ({
      ...(window as unknown as { __perf: SidebarPerfHarness }).__perf.rowRenders,
    }));
    assert.equal(afterSelect['sess-0'], 1, 'previous selected row must re-render once');
    assert.equal(afterSelect['sess-5'], 1, 'new selected row must re-render once');
    for (let i = 0; i < 20; i += 1) {
      if (i === 0 || i === 5) continue;
      assert.equal(
        afterSelect[`sess-${i}`],
        0,
        `unchanged row sess-${i} must have 0 re-renders on selection change`,
      );
    }

    // 2. Open menu on sess-5: ONLY sess-5 may re-render, and sidebar.top slot must NOT update.
    await page.evaluate(() =>
      (window as unknown as { __perf: SidebarPerfHarness }).__perf.resetCounts(),
    );
    const item5 = page.locator('.session-item', {
      has: page.locator('[data-session-id="sess-5"]'),
    });
    await item5.hover();
    await item5.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-context-menu').waitFor();
    const afterMenuOpen = await page.evaluate(() => {
      const perf = (window as unknown as { __perf: SidebarPerfHarness }).__perf;
      return { renders: { ...perf.rowRenders }, slotUpdates: perf.slotUpdates };
    });
    assert.equal(afterMenuOpen.renders['sess-5'], 1, 'row opening menu must re-render once');
    for (let i = 0; i < 20; i += 1) {
      if (i === 5) continue;
      assert.equal(
        afterMenuOpen.renders[`sess-${i}`],
        0,
        `unrelated row sess-${i} must have 0 re-renders when opening another row menu`,
      );
    }
    assert.equal(
      afterMenuOpen.slotUpdates,
      0,
      'SidebarTree context useMemo must not bust when opening a row menu',
    );

    // Menu must remain inside viewport bounds.
    const menuBox = await page.getByTestId('session-context-menu').boundingBox();
    assert.ok(menuBox && menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 1280);

    // 3. Close menu via Escape: ONLY sess-5 may re-render.
    await page.evaluate(() =>
      (window as unknown as { __perf: SidebarPerfHarness }).__perf.resetCounts(),
    );
    await page.keyboard.press('Escape');
    await page.getByTestId('session-context-menu').waitFor({ state: 'detached' });
    const afterMenuClose = await page.evaluate(() => ({
      ...(window as unknown as { __perf: SidebarPerfHarness }).__perf.rowRenders,
    }));
    assert.equal(afterMenuClose['sess-5'], 1, 'row closing menu must re-render once');
    for (let i = 0; i < 20; i += 1) {
      if (i === 5) continue;
      assert.equal(
        afterMenuClose[`sess-${i}`],
        0,
        `unrelated row sess-${i} must have 0 re-renders when closing menu`,
      );
    }

    // 4. Deferred search filtering works accurately on title / cwd / id.
    const searchInput = page.getByRole('searchbox', { name: '搜索会话' });
    await searchInput.fill('service-14');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="session-row"]').length === 1,
    );
    assert.equal(
      await page.getByTestId('session-row').first().getAttribute('data-session-id'),
      'sess-14',
    );
    await searchInput.fill('');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="session-row"]').length === 20,
    );

    // 5. Verify light & dark theme + narrow mobile viewport (390x844) have zero horizontal overflow.
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate(
        (next) => (window as unknown as { __perf: SidebarPerfHarness }).__perf.setTheme(next),
        theme,
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator(`.pier-session-sidebar[data-pier-theme="${theme}"]`).waitFor();
      const overflow = await page.evaluate(() => {
        const sidebar = document.querySelector<HTMLElement>('.pier-session-sidebar')!;
        const scroll = sidebar.querySelector<HTMLElement>('.side-scroll')!;
        return [document.documentElement, sidebar, scroll]
          .filter((el) => el.scrollWidth > el.clientWidth)
          .map((el) => el.className || el.tagName);
      });
      assert.deepEqual(overflow, [], `expected zero horizontal overflow in ${theme} mobile`);
    }

    assert.deepEqual(pageErrors, []);
    await page.close();
  },
);

test(
  'SessionRow still exposes host sessionMenuItems when a plugin row passes menuItems: []',
  { timeout: 60_000 },
  async (t) => {
    const pluginMenuHarness = `
import { createElement, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PierPluginHost } from './src/PierPluginHost.tsx';
import { PierSessionSidebar } from './src/sidebar/PierSessionSidebar.tsx';
import './src/sidebar/sidebar.css';
import './src/primitives-theme.css';

const sessions = [{
  id: 'sess-plugin-row',
  nativeId: 'native-plugin-row',
  title: 'Plugin Rendered Session',
  cwd: '/projects/plugin-row',
  agent: 'codex',
  updatedAt: '2026-12-21T12:00:00.000Z',
  activity: { state: 'idle' },
}];

const client = {
  baseUrl: '',
  withBaseUrl() { return this; },
  async plugins() { return []; },
  async requestJson() { return {}; },
  async readArtifact() { return {}; },
  async list() { return { sessions, issues: [] }; },
};

const builtinPlugins = [{
  id: 'empty-menu-plugin',
  register(host) {
    host.registerSidebarView({
      id: 'plugin-view',
      label: 'Plugin View',
      render(container, ctx) {
        const list = document.createElement('ul');
        container.appendChild(list);
        const li = document.createElement('li');
        list.appendChild(li);
        ctx.renderSessionRow(li, { session: sessions[0], menuItems: [] });
        return { update() {}, dispose() { container.innerHTML = ''; } };
      },
    });
  },
}];

window.__hostMenuClicked = false;

function App() {
  const [selected, setSelected] = useState('sess-plugin-row');
  const actions = useMemo(() => ({
    getState: () => ({ sessions, selectedSessionId: selected, devices: [], runtimes: [], dismissals: {}, catalogRevision: 1 }),
    selectSession: setSelected,
  }), [selected]);
  return createElement(
    PierPluginHost,
    { client, builtinPlugins, actions, theme: 'light' },
    createElement(PierSessionSidebar, {
      client,
      sessions,
      devices: [],
      dismissals: {},
      selectedSessionId: selected,
      theme: 'light',
      locale: 'zh',
      onSelectSession: setSelected,
      sessionMenuItems: (s) => [{
        id: 'host-custom-action',
        label: '宿主自定义菜单项',
        onSelect: () => { window.__hostMenuClicked = s.id; },
      }],
    }),
  );
}

createRoot(document.getElementById('root')).render(createElement(App));
`;

    const bundle = await build({
      stdin: {
        contents: pluginMenuHarness,
        sourcefile: 'session-row-menu-harness.tsx',
        resolveDir: reactDir,
        loader: 'tsx',
      },
      outdir: 'out',
      entryNames: 'session-row-menu-harness',
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      write: false,
      bundle: true,
      logLevel: 'silent',
    });
    const assets = new Map(bundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]));
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          '<!doctype html><html><head><meta charset="utf-8">' +
            '<link rel="stylesheet" href="/session-row-menu-harness.css">' +
            '<style>body{margin:0}#root{display:flex;height:100dvh}</style>' +
            '</head><body><div id="root"></div>' +
            '<script type="module" src="/session-row-menu-harness.js"></script></body></html>',
        );
        return;
      }
      const file = assets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader(
        'Content-Type',
        req.url?.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
      );
      res.end(file);
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1024, height: 720 } });
    page.setDefaultTimeout(10_000);
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.locator('[data-session-id="sess-plugin-row"]').waitFor();
    const item = page.locator('.session-item', {
      has: page.locator('[data-session-id="sess-plugin-row"]'),
    });
    await item.hover();
    const menuBtn = item.getByTestId('session-menu-btn');
    await menuBtn.waitFor();
    await menuBtn.click();
    const menu = page.getByTestId('session-context-menu');
    await menu.waitFor();
    await menu.getByText('宿主自定义菜单项').click();
    assert.equal(
      await page.evaluate(
        () => (window as unknown as { __hostMenuClicked: unknown }).__hostMenuClicked,
      ),
      'sess-plugin-row',
    );
    await page.close();
  },
);
