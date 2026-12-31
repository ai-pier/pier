import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

// Wave-2 U4 (Vue bridge): a REAL Vue <PierSessionEmbed> mounted through the
// Veaury bridge, backed by a REAL HTTP `GET /api/sessions/:id` route. The host
// parent re-renders with fresh inline closures and flips theme / unrelated
// reactive state. The wrapper's own event-forwarding callbacks must keep stable
// identities so the React side never refetches, flashes the loading placeholder,
// or clears the transcript/footer.

const MARKER = 'U4-VUE-STABLE-MARKER-对话流保持可见';
const SESSION_ID = 's1';
const SESSION_PATH_RE = /^\/api\/sessions\/[^/]+$/;

const shellHtml = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/host.css">
<style>
  html, body { margin: 0; padding: 0; height: 100%; background: #fff; }
  #root { height: 100vh; }
  .host-bar { display: flex; gap: 8px; padding: 8px; }
  #embed-slot { height: calc(100vh - 52px); padding: 8px; box-sizing: border-box; }
</style></head>
<body>
<div id="root"></div>
<script type="module" src="/host.js"></script>
</body></html>`;

// Browser-side parent. Deliberately recreates inline host closures inside the
// Vue render function (the P0 cockpit shape) and flips both theme and an
// unrelated counter. The only thing under test is the wrapper boundary.
const harnessSource = `
import { createApp, defineComponent, h, ref } from 'vue';
import { PierSessionEmbed } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

window.__u4vue = {
  readFetches: [],
  hostErrors: [],
  sent: [],
  detailChanges: [],
  loadingAppearances: [],
};

const detail = {
  session: {
    id: '${SESSION_ID}', nativeId: '${SESSION_ID}', agent: 'codex', cwd: '/repo/demo',
    title: 'U4 Vue 回调稳定性会话', updatedAt: '2026-12-19T00:00:00Z',
    activity: { state: 'idle' },
  },
  access: { mode: 'reply', reason: '' },
  acceptsImages: false,
  messages: [
    { id: 'u1', turnId: 't1', role: 'user', text: '请验证 Vue 包装器回调稳定。' },
    { id: 'a1', turnId: 't1', role: 'assistant', phase: 'final_answer', text: '${MARKER}' },
  ],
  turns: [{ id: 't1', status: 'completed' }],
};

const client = {
  async read(id) {
    const res = await fetch('/api/sessions/' + encodeURIComponent(id) + '?recentTurns=10&toolBodies=on-demand');
    window.__u4vue.readFetches.push(id);
    return await res.json();
  },
  async readHistory() { return { sessionId: '${SESSION_ID}', messages: [], turns: [], history: {} }; },
  async readLive() { return { sessionId: '${SESSION_ID}', version: { epoch: 'e', sequence: 0 }, messages: [] }; },
  async approvals() { return []; },
  async send() { return { nativeId: 'sent-1' }; },
  subscribe() { return () => {}; },
  async runtimes() {
    return [{ id: 'codex', label: 'Codex', canCreate: true, supportedWireApis: ['openai-responses'] }];
  },
  async providers() {
    return [{ id: 'native', label: '原生（默认）', mode: 'native', hasCredentials: true }];
  },
};

const theme = ref('light');
const tick = ref(0);

const App = defineComponent({
  setup() {
    return () =>
      h('div', null, [
        h('div', { class: 'host-bar' }, [
          h('button', { 'data-testid': 'theme-toggle', onClick: () => { theme.value = theme.value === 'light' ? 'dark' : 'light'; } }, 'theme=' + theme.value),
          h('button', { 'data-testid': 'tick', onClick: () => { tick.value += 1; } }, 'tick'),
          h('span', { 'data-testid': 'tick-value' }, String(tick.value)),
        ]),
        h('div', { id: 'embed-slot' }, [
          h(PierSessionEmbed, {
            client,
            sessionId: '${SESSION_ID}',
            mode: 'auto',
            locale: 'zh',
            theme: theme.value,
            // Fresh inline closures on every parent render: the real P0 shape.
            onSent: (receipt) => { window.__u4vue.sent.push(receipt && receipt.nativeId); },
            onError: (error) => { window.__u4vue.hostErrors.push(String(error && error.message ? error.message : error)); },
            // Inline detail callback recreated on every render; the wrapper must
            // hand the React boundary a stable ref-indirect handler so this never
            // triggers a duplicate GET /api/sessions/:id.
            onDetailChange: (detail) => {
              window.__u4vue.detailChanges.push(detail && detail.session ? detail.session.id : null);
            },
          }),
        ]),
      ]);
  },
});

createApp(App).mount('#root');
`;

interface Harness {
  origin: string;
  reads: { count: number };
  close: () => Promise<void>;
}

async function serveHarness(t: { after: (fn: () => void) => void }): Promise<Harness> {
  const resolveDir = fileURLToPath(new URL('../packages/vue', import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), 'pier-u4-vue-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bundle = await build({
    stdin: { contents: harnessSource, sourcefile: 'u4-vue-host.ts', resolveDir, loader: 'ts' },
    outdir: join(directory, 'out'),
    entryNames: 'host',
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    bundle: true,
    logLevel: 'silent',
  });
  const assets = new Map<string, Buffer>();
  for (const file of bundle.outputFiles ?? []) {
    assets.set('/' + basename(file.path), Buffer.from(file.contents));
  }

  const reads = { count: 0 };
  const server: Server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]!;
    if (req.method === 'GET' && SESSION_PATH_RE.test(pathname)) {
      reads.count += 1;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          session: {
            id: SESSION_ID,
            nativeId: SESSION_ID,
            agent: 'codex',
            cwd: '/repo/demo',
            title: 'U4 Vue 回调稳定性会话',
            updatedAt: '2026-12-19T00:00:00Z',
            activity: { state: 'idle' },
          },
          access: { mode: 'reply', reason: '' },
          acceptsImages: false,
          messages: [
            { id: 'u1', turnId: 't1', role: 'user', text: '请验证 Vue 包装器回调稳定。' },
            { id: 'a1', turnId: 't1', role: 'assistant', phase: 'final_answer', text: MARKER },
          ],
          turns: [{ id: 't1', status: 'completed' }],
        }),
      );
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(shellHtml);
      return;
    }
    const asset = assets.get(pathname);
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader(
      'Content-Type',
      pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
    );
    res.end(asset);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  t.after(close);
  return { origin, reads, close };
}

async function launch(t: { after: (fn: () => void) => void }): Promise<Browser> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  return browser;
}

test(
  'U4 Vue wrapper: theme switch and unrelated re-renders keep transcript/footer, no loading flash, no extra session GET',
  { timeout: 120_000 },
  async (t) => {
    const harness = await serveHarness(t);
    const browser = await launch(t);
    const page: Page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    t.after(() => page.close());

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });

    // Count the real HTTP route from the browser side too.
    let sessionGetCount = 0;
    page.on('request', (request) => {
      try {
        const url = new URL(request.url());
        if (request.method() === 'GET' && SESSION_PATH_RE.test(url.pathname)) sessionGetCount += 1;
      } catch {
        /* ignore malformed urls */
      }
    });

    await page.goto(harness.origin + '/');

    // Initial load completes and the real transcript + composer footer render.
    await page.getByText(MARKER, { exact: false }).first().waitFor({ timeout: 20_000 });
    await page.locator('[data-testid="pier-embed-send-btn"]').first().waitFor({ timeout: 20_000 });
    await page.locator('[data-pier-embed="session"][data-pier-theme="light"]').waitFor({
      timeout: 10_000,
    });
    await page.waitForFunction(
      () =>
        (window as unknown as { __u4vue: { readFetches: string[] } }).__u4vue.readFetches.length >=
        1,
    );

    assert.equal(harness.reads.count, 1, 'server saw exactly one initial GET /api/sessions/s1');
    assert.equal(sessionGetCount, 1, 'browser issued exactly one initial session GET');

    // Record the loaded transcript and footer so we can prove they survive.
    const markerBefore = await page.getByText(MARKER, { exact: false }).first().textContent();
    assert.ok(markerBefore && markerBefore.includes(MARKER));
    const composerBefore = await page.locator('.dlg-embed-composer').count();
    assert.ok(composerBefore >= 1, 'composer footer present after load');
    const messageCountBefore = await page
      .locator('.dlg-embed [data-message-id], .dlg-embed [data-turn-id]')
      .count();

    // Watch for ANY reappearance of the loading placeholder after initial load.
    await page.evaluate(() => {
      const w = window as unknown as {
        __u4vue: { loadingAppearances: Array<{ at: number }> };
      };
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if (node.nodeType === 1 && node.textContent?.includes('正在加载会话内容')) {
              w.__u4vue.loadingAppearances.push({ at: Date.now() });
            }
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });

    // Light -> dark theme switch (real prop change into the bridge).
    await page.locator('[data-testid="theme-toggle"]').click();
    await page.locator('[data-pier-embed="session"][data-pier-theme="dark"]').waitFor({
      timeout: 10_000,
    });
    await page.waitForTimeout(250);
    assert.equal(await page.locator('.dlg-embed-loading').count(), 0, 'no loading node in dark');

    // Unrelated parent reactive updates with fresh inline host closures.
    for (let i = 0; i < 4; i += 1) {
      await page.locator('[data-testid="tick"]').click();
      await page.waitForTimeout(90);
      assert.equal(await page.locator('.dlg-embed-loading').count(), 0);
    }
    assert.equal(await page.locator('[data-testid="tick-value"]').textContent(), '4');

    // Dark -> light and more churn.
    await page.locator('[data-testid="theme-toggle"]').click();
    await page.locator('[data-pier-embed="session"][data-pier-theme="light"]').waitFor({
      timeout: 10_000,
    });
    for (let i = 0; i < 3; i += 1) {
      await page.locator('[data-testid="tick"]').click();
      await page.waitForTimeout(90);
    }
    await page.waitForTimeout(600);

    // ① Transcript and footer were not cleared.
    const markerAfter = await page.getByText(MARKER, { exact: false }).first().textContent();
    assert.ok(markerAfter && markerAfter.includes(MARKER), 'transcript marker survived toggles');
    assert.equal(await page.locator('.dlg-embed-composer').count(), composerBefore);
    const messageCountAfter = await page
      .locator('.dlg-embed [data-message-id], .dlg-embed [data-turn-id]')
      .count();
    assert.ok(
      messageCountAfter >= messageCountBefore && messageCountAfter > 0,
      `message nodes cleared: before=${messageCountBefore} after=${messageCountAfter}`,
    );

    // ② The loading placeholder never came back.
    const appearances = await page.evaluate(
      () =>
        (window as unknown as { __u4vue: { loadingAppearances: unknown[] } }).__u4vue
          .loadingAppearances,
    );
    assert.deepEqual(appearances, [], 'loading placeholder must not flash back');
    assert.equal(await page.locator('.dlg-embed-loading').count(), 0);

    // ③ No extra GET /api/sessions/:id.
    assert.equal(harness.reads.count, 1, 'no extra server-side session GET after re-renders');
    assert.equal(sessionGetCount, 1, 'no extra browser-side session GET after re-renders');
    const readFetches = await page.evaluate(
      () => (window as unknown as { __u4vue: { readFetches: string[] } }).__u4vue.readFetches,
    );
    assert.deepEqual(readFetches, [SESSION_ID], 'client.read must run exactly once');

    // The inline onDetailChange closure must still receive the loaded detail
    // (wired through the stable wrapper handler) while never causing a refetch.
    const detailChanges = await page.evaluate(
      () =>
        (window as unknown as { __u4vue: { detailChanges: Array<string | null> } }).__u4vue
          .detailChanges,
    );
    assert.ok(
      detailChanges.includes(SESSION_ID),
      `onDetailChange must fire with the loaded session, got ${JSON.stringify(detailChanges)}`,
    );
    assert.equal(harness.reads.count, 1, 'onDetailChange identity churn must not refetch');
    assert.equal(sessionGetCount, 1, 'onDetailChange churn must not issue a browser GET');

    const hostErrors = await page.evaluate(
      () => (window as unknown as { __u4vue: { hostErrors: string[] } }).__u4vue.hostErrors,
    );
    assert.deepEqual(hostErrors, [], 'wrapper must not surface host errors');
    assert.deepEqual(pageErrors, [], 'page errors: ' + pageErrors.join('\n'));
    assert.deepEqual(consoleErrors, [], 'console errors: ' + consoleErrors.join('\n'));
  },
);

// Identity probe: alias @ai-pier/react to a shim whose target components are
// spies returning null. This observes the EXACT function references the Vue
// wrappers hand to the Veaury/React boundary across repeated parent renders.
// The hoisted setup-scope handlers must be referentially stable; the old
// per-render closures fail this assertion.
const identityShellHtml = `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head>
<body><div id="root"></div><script type="module" src="/identity.js"></script></body></html>`;

const identityHarnessSource = `
import { createApp, defineComponent, h, ref } from 'vue';
import { PierSessionEmbed } from './src/SessionEmbed.ts';
import { PierDevicesPanel } from './src/primitives.ts';

globalThis.__spyProbe = { embed: [], devices: [] };
const theme = ref('light');
const tick = ref(0);
const App = defineComponent({
  setup() {
    return () =>
      h('div', null, [
        h('button', { 'data-testid': 'p-theme', onClick: () => { theme.value = theme.value === 'light' ? 'dark' : 'light'; } }, 'theme'),
        h('button', { 'data-testid': 'p-tick', onClick: () => { tick.value += 1; } }, 'tick'),
        h('span', { 'data-testid': 'p-tick-value' }, String(tick.value)),
        h(PierSessionEmbed, {
          sessionId: 's1',
          theme: theme.value,
          onSent: () => {},
          onError: () => {},
        }),
        h(PierDevicesPanel, {
          client: {},
          theme: theme.value,
          onPairCodeCreated: () => {},
          onRevoked: () => {},
          onSelectDevice: () => {},
          onError: () => {},
        }),
      ]);
  },
});
createApp(App).mount('#root');
`;

async function serveIdentityHarness(t: { after: (fn: () => void) => void }): Promise<string> {
  const resolveDir = fileURLToPath(new URL('../packages/vue', import.meta.url));
  const reactEntry = fileURLToPath(new URL('../packages/react/src/index.ts', import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), 'pier-u4-identity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const shimPath = join(directory, 'react-shim.mjs');
  await writeFile(
    shimPath,
    [
      `export * from ${JSON.stringify(reactEntry)};`,
      'function makeSpy(kind, keys) {',
      '  let last = null;',
      '  return function Spy(props) {',
      '    if (last) {',
      '      const cmp = {};',
      '      for (const k of keys) cmp[k] = last[k] === props[k];',
      '      globalThis.__spyProbe[kind].push(cmp);',
      '    }',
      '    last = {};',
      '    for (const k of keys) last[k] = props[k];',
      '    return null;',
      '  };',
      '}',
      "export const PierSessionEmbed = makeSpy('embed', ['onSent', 'onError', 'onTokenExpired', 'onDetailChange']);",
      "export const PierSessionPicker = makeSpy('picker', ['onSelect', 'onError']);",
      "export const PierDevicesPanel = makeSpy('devices', ['onPairCodeCreated', 'onRevoked', 'onSelectDevice', 'onError']);",
      '',
    ].join('\n'),
  );
  const bundle = await build({
    stdin: {
      contents: identityHarnessSource,
      sourcefile: 'u4-identity-host.ts',
      resolveDir,
      loader: 'ts',
    },
    outdir: join(directory, 'out'),
    entryNames: 'identity',
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    bundle: true,
    logLevel: 'silent',
    alias: { '@ai-pier/react': shimPath },
  });
  const assets = new Map<string, Buffer>();
  for (const file of bundle.outputFiles ?? [])
    assets.set('/' + basename(file.path), Buffer.from(file.contents));
  const server: Server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]!;
    if (pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(identityShellHtml);
      return;
    }
    const asset = assets.get(pathname);
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.end(asset);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${address.port}`;
}

test(
  'U4 Vue wrappers hand referentially stable on* handlers to the React bridge across re-renders',
  { timeout: 120_000 },
  async (t) => {
    const origin = await serveIdentityHarness(t);
    const browser = await launch(t);
    const page = await browser.newPage();
    t.after(() => page.close());
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(origin + '/');
    await page.locator('[data-testid="p-tick"]').waitFor({ timeout: 20_000 });

    for (let i = 0; i < 4; i += 1) await page.locator('[data-testid="p-tick"]').click();
    await page.locator('[data-testid="p-theme"]').click();
    await page.waitForTimeout(150);
    await page.locator('[data-testid="p-theme"]').click();
    for (let i = 0; i < 2; i += 1) await page.locator('[data-testid="p-tick"]').click();
    await page.waitForTimeout(300);

    const probe = await page.evaluate(
      () =>
        (
          globalThis as unknown as {
            __spyProbe: {
              embed: Array<Record<string, boolean>>;
              devices: Array<Record<string, boolean>>;
            };
          }
        ).__spyProbe,
    );
    assert.ok(probe.embed.length >= 1, 'embed spy must compare across re-renders');
    assert.ok(probe.devices.length >= 1, 'devices spy must compare across re-renders');
    for (const [name, checks] of [
      ['embed', probe.embed],
      ['devices', probe.devices],
    ] as const) {
      for (const check of checks) {
        const changed = Object.entries(check)
          .filter(([, same]) => !same)
          .map(([key]) => key);
        assert.deepEqual(
          changed,
          [],
          `${name} callback identity changed across renders: ${changed.join(',')}`,
        );
      }
    }
    assert.deepEqual(pageErrors, [], 'page errors: ' + pageErrors.join('\n'));
  },
);
