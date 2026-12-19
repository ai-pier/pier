import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import test from 'node:test';
import { chromium } from 'playwright';

const screenDir = fileURLToPath(new URL('../plugins/screen', import.meta.url));

interface ScreenCallRecord {
  url: string;
  aborted: boolean;
  signal?: AbortSignal;
}

interface ScreenHarnessState {
  calls: ScreenCallRecord[];
  gates: Record<string, { resolve: () => void }>;
}

declare global {
  interface Window {
    __screen: ScreenHarnessState;
  }
}

// Real ScreenPane with a scripted target probe. Reproduces U11: leaving the
// tab must abort the in-flight probe and clear the one-shot marker/loading, so
// returning to the tab probes again instead of hanging on "probing loopback".
const harnessSource = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ScreenPane } from './src/web/ScreenPane.tsx';

window.__screen = { calls: [], gates: {} };

const client = {
  request(url, init) {
    const record = { url, aborted: false, signal: init?.signal };
    window.__screen.calls.push(record);
    init?.signal?.addEventListener('abort', () => {
      record.aborted = true;
    });
    if (url.includes('/targets')) {
      const targetCalls = window.__screen.calls.filter((c) => c.url.includes('/targets'));
      if (targetCalls.length === 1) {
        return new Promise((resolve) => {
          window.__screen.gates.first = {
            resolve: () => resolve({ targets: [], online: true, pluginAvailable: true }),
          };
        });
      }
      return Promise.resolve({ targets: [], online: true, pluginAvailable: true });
    }
    return Promise.resolve({});
  },
};

function App() {
  const [active, setActive] = useState(true);
  const ctx = {
    locale: 'zh',
    theme: 'light',
    sessionId: 'session-1',
    deviceId: undefined,
    isActive: active,
    client,
    appendComposerContext: async () => undefined,
  };
  return createElement(
    'div',
    null,
    createElement(
      'button',
      { 'data-testid': 'toggle-active', onClick: () => setActive((a) => !a) },
      'toggle-active',
    ),
    createElement(ScreenPane, {
      ctx,
      wsUrlFor: (ticket) => 'ws://127.0.0.1:4477/ws?ticket=' + encodeURIComponent(ticket),
    }),
  );
}

createRoot(document.getElementById('root')).render(createElement(App));
`;

test(
  'U11: leaving and returning to the screen tab resets the probe marker and re-probes',
  { timeout: 90000 },
  async () => {
    const bundle = await build({
      stdin: {
        contents: harnessSource,
        sourcefile: 'u11-screen-probe.tsx',
        resolveDir: screenDir,
        loader: 'tsx',
      },
      outdir: 'out',
      entryNames: 'u11-screen-probe',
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
          '<!doctype html><html><head><meta charset="utf-8"></head>' +
            '<body style="margin:0"><div id="root"></div>' +
            '<script type="module" src="/u11-screen-probe.js"></script></body></html>',
        );
        return;
      }
      const file = assets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', 'text/javascript');
      res.end(file);
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(15000);
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.goto(base + '/');

      // First probe is pending: the pane must show the loopback probing label.
      await page.getByText('正在探测环回 VNC 端点…').waitFor();
      await page.waitForFunction(
        () => window.__screen.calls.filter((c) => c.url.includes('/targets')).length === 1,
        null,
        { timeout: 10000 },
      );

      // Switch the tab away: cleanup aborts the probe and clears loading.
      await page.locator('[data-testid="toggle-active"]').click();
      await page.waitForFunction(() => window.__screen.calls[0]?.aborted === true, null, {
        timeout: 10000,
      });
      await page.waitForFunction(
        () => !document.body.textContent?.includes('正在探测环回 VNC 端点…'),
        null,
        { timeout: 10000 },
      );

      // Switch back: the one-shot marker must be reset, so a fresh probe fires
      // and settles instead of short-circuiting forever.
      await page.locator('[data-testid="toggle-active"]').click();
      await page.waitForFunction(
        () => window.__screen.calls.filter((c) => c.url.includes('/targets')).length === 2,
        null,
        { timeout: 10000 },
      );
      await page.waitForFunction(
        () => !document.body.textContent?.includes('正在探测环回 VNC 端点…'),
        null,
        { timeout: 10000 },
      );

      const calls = await page.evaluate(() =>
        window.__screen.calls.filter((c) => c.url.includes('/targets')),
      );
      assert.equal(calls.length, 2, 'returning to the tab must start a new probe');
      assert.equal(calls[0].aborted, true, 'the stale probe was aborted on leave');
      assert.deepEqual(pageErrors, []);

      // Release the deferred first probe so the page has no dangling state.
      await page.evaluate(() => window.__screen.gates.first?.resolve());
    } finally {
      await browser?.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  },
);
