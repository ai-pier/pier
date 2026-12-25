import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { context } from 'esbuild';
import { chromium, type Page } from 'playwright';

const rootDir = resolve(import.meta.dirname, '..');

const reactEntry = `
import '@ai-pier/react/primitives.css';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  PierHudStrip,
  PierLeadQuickDock,
  PierQuotaPanel,
  PierSessionOverlay,
} from '@ai-pier/react';
import { deriveHudEntries, summarizeQuotaOverview } from '@ai-pier/sdk';

const now = Date.parse('2026-12-25T12:00:00.000Z');
const baseSessions = [
  {
    id: 's-wait',
    nativeId: 's-wait',
    title: '审批待拍板会话',
    cwd: '/work/a',
    updatedAt: '2026-12-25T11:59:00.000Z',
    agent: 'codex',
    activity: { state: 'waiting-approval', since: '2026-12-25T11:59:00.000Z' },
  },
  {
    id: 's-unread',
    nativeId: 's-unread',
    title: '已完成未读会话',
    cwd: '/work/b',
    updatedAt: '2026-12-25T11:58:00.000Z',
    lastCompletedAt: '2026-12-25T11:58:00.000Z',
    agent: 'codex',
    activity: { state: 'idle', since: '2026-12-25T11:58:00.000Z' },
  },
  {
    id: 's-cool',
    nativeId: 's-cool',
    title: '额度冷却会话',
    cwd: '/work/c',
    updatedAt: '2026-12-25T11:57:00.000Z',
    agent: 'codex',
    activity: { state: 'failed', since: '2026-12-25T11:57:00.000Z' },
    lastFailure: { kind: 'rate_limited', message: '429', resetsAt: '2026-12-25T12:15:00.000Z' },
  },
];

const quotaItems = [
  {
    deviceId: 'local-1',
    status: 'ok',
    views: [
      {
        target: {
          deviceId: 'local-1',
          sourceBindingId: 'b1',
          quotaScopeId: 's1',
          owner: { kind: 'runtime', agent: 'codex' },
        },
        freshness: 'fresh',
        connectivity: 'online',
        current: {
          kind: 'available',
          snapshot: {
            label: 'Codex Primary',
            plan: { label: 'Pro' },
            windows: [
              {
                id: '5h',
                label: '5小时窗口',
                metric: { kind: 'percent', remainingPercent: 0, usedPercent: 100 },
                resetsAt: '2026-12-25T12:15:00.000Z',
                state: 'exhausted',
              },
            ],
          },
        },
      },
    ],
  },
];

const mockEmbedClient = {
  read: async () => ({
    session: baseSessions[0],
    messages: [],
    access: { mode: 'read-only', reason: 'test' },
  }),
  readLive: async () => ({ messages: [], version: { cursor: 0 } }),
  readToolBody: async () => ({ kind: 'text', text: '' }),
  approvals: async () => [],
  decide: async () => ({ ok: true }),
  interrupt: async () => ({ requestId: 'r1' }),
  send: async () => ({ requestId: 'r2' }),
  subscribe: () => () => {},
  image: () => '',
  html: () => '',
};

const stack = [];
window.__dismissTopOverlay = () => {
  const top = stack[stack.length - 1];
  if (top) top();
};
window.__overlayStackSize = () => stack.length;

function App() {
  const [theme, setTheme] = useState('light');
  const [skinned, setSkinned] = useState(false);
  const [readCursors, setReadCursors] = useState({});
  const [openSession, setOpenSession] = useState('');
  const [selectedLog, setSelectedLog] = useState('');

  const entries = deriveHudEntries({
    sessions: baseSessions,
    readCursors,
    quotaItems,
    now,
    localDeviceId: 'local-1',
  });
  const counts = {
    waiting: entries.filter((e) => e.status === 'waiting').length,
    unread: entries.filter((e) => e.status === 'unread').length,
    working: entries.filter((e) => e.status === 'working').length,
    cooldown: entries.filter((e) => e.status === 'cooldown').length,
    idle: entries.filter((e) => e.status === 'idle').length,
    total: entries.length,
  };
  const quotaSnapshot = {
    ...summarizeQuotaOverview(quotaItems, now, 'zh'),
    phase: 'ready',
    items: quotaItems,
    paused: false,
    now,
  };

  const pushOverlayLayer = (onDismiss) => {
    stack.push(onDismiss);
    return () => {
      const idx = stack.indexOf(onDismiss);
      if (idx >= 0) stack.splice(idx, 1);
    };
  };

  const customSkin = skinned
    ? { '--pier-hud-surface-elevated': 'rgb(18, 52, 86)', '--pier-hud-accent': 'rgb(200, 40, 90)' }
    : undefined;

  return (
    <div
      id="host-root"
      data-theme={theme}
      style={{
        padding: 12,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        background: theme === 'dark' ? '#0f1218' : '#f7f7f9',
        minHeight: '100vh',
      }}
    >
      <div style={{ display: 'flex', gap: 8 }}>
        <button id="btn-theme" onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}>
          切换主题
        </button>
        <button id="btn-skin" onClick={() => setSkinned((s) => !s)}>
          切换皮肤
        </button>
        <span id="selected-log">{selectedLog}</span>
      </div>

      <PierHudStrip
        counts={counts}
        entries={entries}
        quota={quotaSnapshot}
        theme={theme}
        style={customSkin}
        leftSlot={<strong data-testid="strip-left">Workspace</strong>}
        rightSlot={<span data-testid="strip-right">Ready</span>}
        onSelectNextAttention={(id) => {
          setSelectedLog('next:' + id);
          setOpenSession(id);
        }}
      />

      <PierLeadQuickDock
        entries={entries}
        leadIds={['s-wait', 's-unread']}
        selectedSessionId={openSession}
        theme={theme}
        style={customSkin}
        onSelectSession={(id) => {
          setSelectedLog('dock:' + id);
          setOpenSession(id);
        }}
        onMarkAllRead={(ids) => {
          const next = { ...readCursors };
          for (const id of ids) next[id] = '2026-12-25T12:00:00.000Z';
          setReadCursors(next);
        }}
      />

      <PierQuotaPanel
        snapshot={quotaSnapshot}
        sessions={entries}
        localDeviceId="local-1"
        theme={theme}
        style={customSkin}
        onSelectSession={(id) => {
          setSelectedLog('quota:' + id);
          setOpenSession(id);
        }}
      />

      <PierSessionOverlay
        open={Boolean(openSession)}
        sessionId={openSession || 's-wait'}
        title={'会话 ' + openSession}
        client={mockEmbedClient}
        theme={theme}
        pushOverlayLayer={pushOverlayLayer}
        onClose={() => setOpenSession('')}
      />
    </div>
  );
}

createRoot(document.getElementById('app')).render(<App />);
`;

const vueEntry = `
import '@ai-pier/vue/primitives.css';
import { createApp, defineComponent, h, ref } from 'vue';
import {
  PierHudStrip,
  PierLeadQuickDock,
  PierQuotaPanel,
  PierSessionOverlay,
} from '@ai-pier/vue';
import { deriveHudEntries, summarizeQuotaOverview } from '@ai-pier/sdk';

const now = Date.parse('2026-12-25T12:00:00.000Z');
const entries = deriveHudEntries({
  sessions: [
    {
      id: 'v-wait',
      nativeId: 'v-wait',
      title: 'Vue 待拍板',
      cwd: '/work/v',
      updatedAt: '2026-12-25T11:59:00.000Z',
      agent: 'codex',
      activity: { state: 'waiting-approval', since: '2026-12-25T11:59:00.000Z' },
    },
    {
      id: 'v-unread',
      nativeId: 'v-unread',
      title: 'Vue 已完成未读',
      cwd: '/work/v',
      updatedAt: '2026-12-25T11:58:00.000Z',
      lastCompletedAt: '2026-12-25T11:58:00.000Z',
      agent: 'codex',
      activity: { state: 'idle', since: '2026-12-25T11:58:00.000Z' },
    },
  ],
  readCursors: {},
  quotaItems: [],
  now,
});
const counts = { waiting: 1, unread: 1, working: 0, cooldown: 0, idle: 0, total: 2 };
const quotaSnapshot = {
  ...summarizeQuotaOverview([], now, 'zh'),
  phase: 'ready',
  items: [],
  paused: false,
  now,
};

const App = defineComponent({
  setup() {
    const open = ref(false);
    const selected = ref('');
    return () =>
      h('div', { 'data-theme': 'dark', style: { padding: '12px', background: '#0f1218', minHeight: '100vh' } }, [
        h('span', { id: 'vue-selected' }, selected.value),
        h(
          PierHudStrip,
          { counts, entries, theme: 'dark' },
          {
            left: () => h('strong', { 'data-testid': 'vue-left' }, 'VueHost'),
            right: () => h('span', { 'data-testid': 'vue-right' }, 'OK'),
          },
        ),
        h(PierLeadQuickDock, {
          entries,
          theme: 'dark',
          onSelectSession: (id) => {
            selected.value = id;
            open.value = true;
          },
        }),
        h(PierQuotaPanel, { snapshot: quotaSnapshot, theme: 'dark' }),
        h(PierSessionOverlay, {
          open: open.value,
          sessionId: selected.value || 'v-wait',
          title: 'Vue Overlay',
          theme: 'dark',
          onClose: () => {
            open.value = false;
          },
        }),
      ]);
  },
});

createApp(App).mount('#app');
`;

async function serveBundle(
  dir: string,
  loader: 'tsx' | 'ts',
  resolveDir: string,
  entryCode: string,
) {
  await writeFile(
    join(dir, 'index.html'),
    '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;}</style><link rel="stylesheet" href="/app.css"><main id="app"></main><script type="module" src="/app.js"></script></html>',
  );
  const ctx = await context({
    stdin: {
      contents: entryCode,
      resolveDir,
      loader,
    },
    outfile: join(dir, 'app.js'),
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
  });
  const { port } = await ctx.serve({ host: '127.0.0.1', port: 0, servedir: dir });
  return { origin: `http://127.0.0.1:${port}`, close: () => ctx.dispose() };
}

async function assertNoHorizontalOverflow(page: Page) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth,
    `Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  );
}

test(
  'React HUD primitives pass 1440px/390px light & dark mode, custom CSS skinning, mark-all-read, quota jump, and overlay back-stack',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-hud-react-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const server = await serveBundle(dir, 'tsx', join(rootDir, 'apps/web/src'), reactEntry);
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
    await page.getByTestId('strip-left').waitFor();
    await assertNoHorizontalOverflow(page);

    // 1. Custom CSS variable skinning overrides surface background
    await page.locator('#btn-skin').click();
    const skinnedBg = await page
      .locator('.pier-hud-strip')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(skinnedBg, 'rgb(18, 52, 86)');
    await page.locator('#btn-skin').click();

    // 2. Dark mode has zero white surfaces
    await page.locator('#btn-theme').click();
    const darkBgs = await page.evaluate(() => {
      const els = [
        ...document.querySelectorAll('.pier-hud-strip, .pier-hud-dock, .pier-hud-qpanel'),
      ];
      return els.map((el) => getComputedStyle(el).backgroundColor);
    });
    for (const bg of darkBgs) {
      assert.notEqual(bg, 'rgb(255, 255, 255)', `Found white surface in dark mode: ${bg}`);
    }

    // 3. Only-leads toggle filters out non-lead cooldown session
    assert.equal(await page.locator('.pier-hud-dock-item').count(), 3);
    await page.getByRole('button', { name: '仅看主控' }).click();
    assert.equal(await page.locator('.pier-hud-dock-item').count(), 2);
    await page.getByRole('button', { name: '仅看主控' }).click();

    // 4. Mark-all-read disables button once unread becomes 0
    const markAllBtn = page.getByRole('button', { name: '全部已读' });
    assert.equal(await markAllBtn.isDisabled(), false);
    await markAllBtn.click();
    assert.equal(await markAllBtn.isDisabled(), true);

    // 5. Quota panel jump opens overlay and registers pushOverlayLayer stack
    await page.locator('.pier-hud-qpanel-sessions button', { hasText: '额度冷却会话' }).click();
    await page.getByRole('dialog').waitFor();
    assert.equal(await page.locator('#selected-log').textContent(), 'quota:s-cool');
    assert.equal(
      await page.evaluate(() =>
        (window as unknown as { __overlayStackSize: () => number }).__overlayStackSize(),
      ),
      1,
    );

    // Fullscreen toggle works
    await page.getByRole('button', { name: '全屏' }).click();
    assert.equal(
      await page.locator('.pier-hud-overlay-backdrop').getAttribute('data-fullscreen'),
      'true',
    );

    // Host back-stack dismisses overlay and pops layer
    await page.evaluate(() =>
      (window as unknown as { __dismissTopOverlay: () => void }).__dismissTopOverlay(),
    );
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(
      await page.evaluate(() =>
        (window as unknown as { __overlayStackSize: () => number }).__overlayStackSize(),
      ),
      0,
    );

    // 6. Narrow mobile 390px viewport: zero horizontal overflow in dark mode
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page);

    assert.deepEqual(errors, []);
  },
);

test(
  'Vue 3 HUD components render slots, dark mode, and overlay interaction cleanly',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-hud-vue-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const server = await serveBundle(
      dir,
      'ts',
      join(rootDir, 'packages/vue/test/fixtures'),
      vueEntry,
    );
    t.after(() => server.close());

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(server.origin);
    await page.getByTestId('vue-left').waitFor();
    assert.equal(await page.getByTestId('vue-left').textContent(), 'VueHost');
    assert.equal(await page.getByTestId('vue-right').textContent(), 'OK');
    await assertNoHorizontalOverflow(page);

    // Dark mode surface check on Vue host
    const stripBg = await page
      .locator('.pier-hud-strip')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.notEqual(stripBg, 'rgb(255, 255, 255)');

    // Clicking dock item opens overlay; Escape closes it
    await page.locator('.pier-hud-dock-item').first().click();
    await page.getByRole('dialog').waitFor();
    assert.equal(await page.locator('#vue-selected').textContent(), 'v-wait');
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('dialog').count(), 0);

    assert.deepEqual(errors, []);
  },
);

const reactLifecycleAndEscapeEntry = `
import '@ai-pier/react/primitives.css';
import React, { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  PierSessionOverlay,
  usePierQuotaOverview,
  usePierSessionHudState,
} from '@ai-pier/react';

let listCalls = 0;
let subscribeCalls = 0;
let quotaCalls = 0;
const hudClient = {
  list: async () => {
    listCalls += 1;
    return {
      sessions: [
        {
          id: 'sm-1',
          nativeId: 'sm-1',
          title: 'StrictMode Session',
          cwd: '/work/sm',
          updatedAt: '2026-12-24T11:00:00.000Z',
          agent: 'codex',
          activity: { state: 'idle', since: '2026-12-24T11:00:00.000Z' },
        },
      ],
      issues: [],
    };
  },
  readSessionReadCursors: async () => ({}),
  markSessionsRead: async () => ({ cursors: {}, updated: {} }),
  subscribe: () => {
    subscribeCalls += 1;
    return () => {};
  },
};
const quotaClient = {
  readQuotaOverview: async () => {
    quotaCalls += 1;
    return { items: [] };
  },
};
const mockEmbedClient = {
  read: async () => ({
    session: {
      id: 'ov',
      nativeId: 'ov',
      title: 'Overlay',
      cwd: '/w',
      updatedAt: '2026-12-24T11:00:00.000Z',
      agent: 'codex',
      activity: { state: 'idle', since: '2026-12-24T11:00:00.000Z' },
    },
    messages: [],
    access: { mode: 'read-only', reason: 'test' },
  }),
  readLive: async () => ({ messages: [], version: { cursor: 0 } }),
  readToolBody: async () => ({ kind: 'text', text: '' }),
  approvals: async () => [],
  decide: async () => ({ ok: true }),
  interrupt: async () => ({ requestId: 'r1' }),
  send: async () => ({ requestId: 'r2' }),
  subscribe: () => () => {},
  image: () => '',
  html: () => '',
};

window.__hudStats = () => ({ listCalls, subscribeCalls, quotaCalls });
window.__controllerRefs = [];

function LifecycleApp() {
  const [enabled, setEnabled] = useState(true);
  const [tick, setTick] = useState(0);
  const [ov1, setOv1] = useState(false);
  const [ov2, setOv2] = useState(false);

  const hud = usePierSessionHudState({
    client: hudClient,
    enabled,
    pollIntervalMs: 0,
    onError: () => {},
  });
  const quota = usePierQuotaOverview({
    client: quotaClient,
    enabled,
    pollIntervalMs: 0,
    onError: () => {},
  });

  if (window.__controllerRefs[window.__controllerRefs.length - 1] !== hud.controller) {
    window.__controllerRefs.push(hud.controller);
  }

  return (
    <div>
      <span data-testid="hud-phase">{hud.phase}</span>
      <span data-testid="hud-count">{hud.entries.length}</span>
      <span data-testid="quota-phase">{quota.phase}</span>
      <span data-testid="tick">{tick}</span>
      <button id="btn-rerender" onClick={() => setTick((n) => n + 1)}>rerender</button>
      <button id="btn-toggle-enabled" onClick={() => setEnabled((v) => !v)}>toggle-enabled</button>
      <button id="btn-open-both" onClick={() => { setOv1(true); setOv2(true); }}>open-both</button>
      <PierSessionOverlay
        open={ov1}
        sessionId="ov-1"
        title="Layer 1"
        client={mockEmbedClient}
        onClose={() => setOv1(false)}
      />
      <PierSessionOverlay
        open={ov2}
        sessionId="ov-2"
        title="Layer 2"
        client={mockEmbedClient}
        onClose={() => setOv2(false)}
      />
    </div>
  );
}

createRoot(document.getElementById('app')).render(
  <StrictMode>
    <LifecycleApp />
  </StrictMode>,
);
`;

test(
  'React StrictMode double-mount, enabled toggle, inline onError stability, and standalone multi-layer Escape/IME stack',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-hud-strict-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const server = await serveBundle(
      dir,
      'tsx',
      join(rootDir, 'apps/web/src'),
      reactLifecycleAndEscapeEntry,
    );
    t.after(() => server.close());

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(server.origin);
    // StrictMode double-mount must leave controller alive and ready
    await page.getByTestId('hud-phase').filter({ hasText: 'ready' }).waitFor();
    await page.getByTestId('quota-phase').filter({ hasText: 'ready' }).waitFor();
    assert.equal(await page.getByTestId('hud-count').textContent(), '1');

    // Parent re-renders with new inline onError must NOT recreate controller or re-subscribe SSE
    const beforeStats = await page.evaluate(() =>
      (
        window as unknown as { __hudStats: () => { listCalls: number; subscribeCalls: number } }
      ).__hudStats(),
    );
    const refsBefore = await page.evaluate(
      () => (window as unknown as { __controllerRefs: unknown[] }).__controllerRefs.length,
    );
    await page.locator('#btn-rerender').click();
    await page.locator('#btn-rerender').click();
    await page.getByTestId('tick').filter({ hasText: '2' }).waitFor();
    const afterRerenderStats = await page.evaluate(() =>
      (
        window as unknown as { __hudStats: () => { listCalls: number; subscribeCalls: number } }
      ).__hudStats(),
    );
    const refsAfter = await page.evaluate(
      () => (window as unknown as { __controllerRefs: unknown[] }).__controllerRefs.length,
    );
    assert.equal(afterRerenderStats.subscribeCalls, beforeStats.subscribeCalls);
    assert.equal(refsAfter, refsBefore);

    // Toggling enabled true -> false -> true cleanly restarts fetching & SSE
    await page.locator('#btn-toggle-enabled').click();
    await page.locator('#btn-toggle-enabled').click();
    await page.waitForFunction(
      (prevSubs) =>
        (window as unknown as { __hudStats: () => { subscribeCalls: number } }).__hudStats()
          .subscribeCalls > prevSubs,
      afterRerenderStats.subscribeCalls,
    );

    // Standalone multi-layer overlay Escape LIFO & IME composition guard
    await page.locator('#btn-open-both').click();
    assert.equal(await page.getByRole('dialog').count(), 2);

    // IME composing Escape must NOT close any layer
    await page.evaluate(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
      );
    });
    assert.equal(await page.getByRole('dialog').count(), 2);

    // First real Escape closes ONLY top layer (Layer 2)
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1);
    assert.equal(await page.getByRole('dialog', { name: 'Layer 1' }).count(), 1);
    assert.equal(await page.getByRole('dialog', { name: 'Layer 2' }).count(), 0);

    // Second real Escape closes Layer 1
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0);

    assert.deepEqual(errors, []);
  },
);
