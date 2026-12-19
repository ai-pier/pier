import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page, type Response } from 'playwright';
import { createPierHub } from '../packages/hub/src/index.ts';

// Regression for the B04 multi-tenant regression: non-admin users mounting the
// sidebar (with a sidebar.top slot), session picker, devices panel or new
// session dialog triggered Hub-local admin probes (/api/runtimes,
// /api/directories, ...) and painted a permanent red admin-only error. The
// role discovery contract (/api/access) gates those probes at the source.

interface ApiCall {
  path: string;
  query: string;
  status: number | null;
}

const PROBE_PATHS = new Set([
  '/api/runtimes',
  '/api/directories',
  '/api/providers',
  '/api/permission-modes',
  '/api/sources/codex/permission-modes',
  '/api/sources/codex/models',
  '/api/create-models',
]);

function entrySource(): string {
  return `
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { PierClient, createSharedEventStream, createPierWebPluginHost } from '@ai-pier/sdk';
import {
  PierPluginHost,
  PierSessionSidebar,
  PierSessionPicker,
  PierDevicesPanel,
  PierNewSessionDialog,
} from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const params = new URLSearchParams(location.search);
const token = params.get('token') || '';
const client = new PierClient({ baseUrl: '', token });
const eventStream = createSharedEventStream(client);

// A generic built-in web plugin owns the sidebar.top slot. The sidebar only
// enables its runtime inventory resource when such a tree slot exists.
const slotPlugin = {
  id: 'tenant-slot-probe',
  register(host) {
    return host.registerSlot('sidebar.top', (container) => {
      const el = document.createElement('div');
      el.setAttribute('data-testid', 'tenant-sidebar-top-slot');
      el.textContent = 'tenant-slot';
      container.appendChild(el);
      return { dispose() { el.remove(); } };
    });
  },
};

const host = createPierWebPluginHost(client, { eventStream, builtinPlugins: [slotPlugin] });

function App() {
  return h(
    PierPluginHost,
    { host, client, eventStream },
    h(
      'div',
      { className: 'tenant-app', style: { display: 'flex', gap: '16px', alignItems: 'flex-start', padding: '12px' } },
      h('div', { style: { width: '320px', height: '720px', flex: '0 0 auto' } },
        h(PierSessionSidebar, {
          client, host, eventStream, locale: 'zh', selectedSessionId: '',
          onSelectSession() {}, onNewSession() {},
        }),
      ),
      h('div', { style: { width: '340px', flex: '0 0 auto' } },
        h(PierSessionPicker, { client, live: false }),
      ),
      h('div', { style: { width: '340px', flex: '0 0 auto' } },
        h(PierDevicesPanel, { client, live: false, locale: 'zh' }),
      ),
      h('div', { style: { width: '420px', flex: '0 0 auto' } },
        h(PierNewSessionDialog, { client, open: true, inline: true, locale: 'zh' }),
      ),
    ),
  );
}

createRoot(document.getElementById('app')).render(h(App));
`;
}

async function bundleApp(webRoot: string): Promise<void> {
  await build({
    stdin: {
      resolveDir: resolve('packages/react'),
      contents: entrySource(),
      sourcefile: 'multi-host.tsx',
      loader: 'tsx',
    },
    outfile: join(webRoot, 'multi.js'),
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await writeFile(
    join(webRoot, 'multi.html'),
    `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<link rel="stylesheet" href="/multi.css">
<style>html,body{margin:0;background:#fff}</style></head>
<body><div id="app"></div><script type="module" src="/multi.js"></script></body></html>`,
  );
}

function attachCalls(page: Page): ApiCall[] {
  const calls: ApiCall[] = [];
  const pending = new Map<unknown, ApiCall>();
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (!url.pathname.startsWith('/api/')) return;
    const call: ApiCall = { path: url.pathname, query: url.search, status: null };
    calls.push(call);
    pending.set(req, call);
  });
  page.on('response', (res: Response) => {
    const call = pending.get(res.request());
    if (call) call.status = res.status();
  });
  return calls;
}

function probeCalls(calls: ApiCall[]): ApiCall[] {
  return calls.filter((c) => PROBE_PATHS.has(c.path) || c.path.startsWith('/api/sources/'));
}

async function openDirectoryPicker(page: Page): Promise<void> {
  await page.locator('[data-testid="pier-dir-input"]').first().click();
  await page.waitForSelector('[data-testid="pier-dir-popover"]', { timeout: 10_000 });
  await page.waitForTimeout(900);
  await page.keyboard.press('Escape');
}

test(
  'non-admin users emit zero Hub-local admin probes and no red admin bar; admins keep runtimes',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-multi-tenant-'));
    const webRoot = join(dir, 'web');
    await mkdir(webRoot, { recursive: true });
    await writeFile(join(webRoot, 'index.html'), '<!doctype html>');
    t.after(() => rm(dir, { recursive: true, force: true }));

    const now = new Date().toISOString();
    const hub = await createPierHub({
      webRoot,
      stateDir: join(dir, 'state'),
      env: {},
      policy: {
        resolvePrincipal(req: { headers: Record<string, unknown> }) {
          if (req.headers.authorization === 'Bearer user-tok') {
            return { id: 'alice', role: 'user' as const };
          }
          return undefined;
        },
      },
      bindings: [
        {
          source: 'sidebar',
          adapter: {
            agent: 'codex',
            async list() {
              return [
                {
                  nativeId: 'lead',
                  title: 'User workspace session',
                  cwd: join(dir, 'repo'),
                  updatedAt: now,
                  activity: { state: 'idle' },
                },
              ];
            },
            async lookup(id: string) {
              return {
                nativeId: 'lead',
                title: 'User workspace session',
                cwd: join(dir, 'repo'),
                updatedAt: now,
                activity: { state: 'idle' },
              };
            },
            async read() {
              return {
                session: {
                  id: 'lead',
                  nativeId: 'lead',
                  agent: 'codex',
                  cwd: join(dir, 'repo'),
                  title: 'User workspace session',
                  updatedAt: now,
                  activity: { state: 'idle' },
                },
                access: { mode: 'reply' },
                messages: [],
              };
            },
            async send() {
              throw new Error('Unexpected write');
            },
          },
        },
      ],
    });
    const base = await hub.listen();
    t.after(() => hub.close());
    await bundleApp(webRoot);

    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    // ---- Ordinary workspace user -------------------------------------------
    const userPage = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const userErrors: string[] = [];
    const userConsole: string[] = [];
    userPage.on('pageerror', (e) => userErrors.push('pageerror: ' + (e.stack ?? e.message)));
    userPage.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning')
        userConsole.push(m.type() + ': ' + m.text());
    });
    const userCalls = attachCalls(userPage);
    await userPage.goto(`${base}/multi.html?token=user-tok`);
    try {
      await userPage.waitForSelector('[data-testid="tenant-sidebar-top-slot"]', {
        timeout: 20_000,
      });
    } catch (cause) {
      const body = await userPage.evaluate(() => document.body.innerText.slice(0, 800));
      throw new Error(
        `slot missing: ${String(cause)}\nERRORS: ${userErrors.join(' | ')}\nCONSOLE: ${userConsole
          .slice(-15)
          .join(' | ')}\nBODY: ${body}`,
      );
    }
    await userPage.waitForSelector('.pier-session-sidebar', { timeout: 10_000 });
    // Let /api/access resolve and every mount-time resource settle.
    await userPage.waitForTimeout(2500);
    await openDirectoryPicker(userPage);
    await userPage.waitForTimeout(800);

    const runtimesCalls = userCalls.filter((c) => c.path === '/api/runtimes');
    assert.equal(
      runtimesCalls.length,
      0,
      `non-admin must not call device-less /api/runtimes: ${JSON.stringify(runtimesCalls)}`,
    );
    const directoriesCalls = userCalls.filter((c) => c.path === '/api/directories');
    assert.equal(
      directoriesCalls.length,
      0,
      `non-admin must not call /api/directories even after opening the picker: ${JSON.stringify(
        directoriesCalls,
      )}`,
    );
    const forbiddenProbes = probeCalls(userCalls).filter((c) => c.status === 403);
    assert.deepEqual(
      forbiddenProbes,
      [],
      `admin probes must never 403 for a gated user: ${JSON.stringify(forbiddenProbes)}`,
    );
    const allForbidden = userCalls.filter((c) => c.status === 403);
    assert.deepEqual(allForbidden, [], `unexpected 403 responses: ${JSON.stringify(allForbidden)}`);

    const problemBars = await userPage.locator('.pier-session-sidebar p.problem').count();
    assert.equal(problemBars, 0, 'sidebar must not show a red admin-only error bar');
    const adminText = await userPage.locator('body').innerText();
    assert.ok(
      !adminText.includes('此操作仅限工作区管理员执行'),
      'admin-only denial text must not be visible',
    );
    assert.deepEqual(userErrors, [], userErrors.join('\n'));
    await userPage.close();

    // ---- Workspace admin (master token) ------------------------------------
    const adminPage = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const adminErrors: string[] = [];
    adminPage.on('pageerror', (e) => adminErrors.push('pageerror: ' + e.message));
    const adminCalls = attachCalls(adminPage);
    await adminPage.goto(`${base}/multi.html?token=${encodeURIComponent(hub.masterToken)}`);
    await adminPage.waitForSelector('[data-testid="tenant-sidebar-top-slot"]', {
      timeout: 20_000,
    });
    // Admin DevicesPanel renders the local codex runtime pill from /api/runtimes.
    const runtimeGroup = adminPage.locator('[aria-label="本机运行时"]').first();
    await runtimeGroup.waitFor({ state: 'visible', timeout: 20_000 });
    await runtimeGroup.locator('.pier-pill').first().waitFor({ timeout: 10_000 });
    await adminPage.waitForTimeout(1200);

    const adminRuntimes = adminCalls.filter((c) => c.path === '/api/runtimes');
    assert.ok(adminRuntimes.length >= 1, 'admin must issue /api/runtimes');
    assert.ok(
      adminRuntimes.every((c) => c.status === 200),
      `admin /api/runtimes must succeed: ${JSON.stringify(adminRuntimes)}`,
    );
    const pillText = (await runtimeGroup.innerText()).trim();
    assert.match(pillText, /codex|Codex/i, `expected codex runtime pill, got ${pillText}`);
    assert.deepEqual(adminErrors, [], adminErrors.join('\n'));
    await adminPage.close();
  },
);
