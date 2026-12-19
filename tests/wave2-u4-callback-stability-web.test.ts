import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import test from 'node:test';
import { chromium } from 'playwright';

const reactDir = fileURLToPath(new URL('../packages/react', import.meta.url));

interface U4HarnessState {
  reads: number;
  subscribes: number;
  unsubscribes: number;
  authCalls: number;
  lastError: string | null;
}

declare global {
  interface Window {
    __u4: U4HarnessState;
  }
}

// Harness: a parent that passes fresh inline closures on every render (the U4
// failure shape). The stable fake client counts reads and SSE subscriptions.
const harnessSource = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useEmbedSession } from './src/useEmbedSession.ts';

window.__u4 = { reads: 0, subscribes: 0, unsubscribes: 0, authCalls: 0, lastError: null };

const fakeDetail = {
  session: { id: 's1', activity: { state: 'idle' } },
  messages: [],
  turns: [],
  canReview: false,
};

const client = {
  async read() {
    window.__u4.reads += 1;
    return fakeDetail;
  },
  subscribe() {
    window.__u4.subscribes += 1;
    return () => {
      window.__u4.unsubscribes += 1;
    };
  },
  async readLive() {
    return { sessionId: 's1', version: { epoch: 1, sequence: 0 }, messages: [] };
  },
};

function Child(props) {
  const api = useEmbedSession({
    client,
    sessionId: 's1',
    onError: props.onError,
    onTokenExpired: props.onTokenExpired,
  });
  return createElement(
    'div',
    { 'data-testid': 'embed', 'data-loading': String(api.loading) },
    'detail=' + (api.detail ? api.detail.session.id : 'null'),
  );
}

function App() {
  const [tick, setTick] = useState(0);
  return createElement(
    'div',
    null,
    createElement(
      'button',
      { 'data-testid': 'rerender', onClick: () => setTick((t) => t + 1) },
      'rerender-' + tick,
    ),
    createElement(Child, {
      onError: (err) => {
        window.__u4.lastError = String(err && err.message ? err.message : err);
      },
      onTokenExpired: async () => {
        window.__u4.authCalls += 1;
        return 'refreshed-token';
      },
    }),
  );
}

createRoot(document.getElementById('root')).render(createElement(App));
`;

test(
  'U4: changing inline onError/onTokenExpired identities does not refetch detail or rebuild SSE',
  { timeout: 90000 },
  async () => {
    const bundle = await build({
      stdin: {
        contents: harnessSource,
        sourcefile: 'u4-callback-stability.tsx',
        resolveDir: reactDir,
        loader: 'tsx',
      },
      outdir: 'out',
      entryNames: 'u4-callback-stability',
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
            '<script type="module" src="/u4-callback-stability.js"></script></body></html>',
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

      await page.waitForFunction(
        () => document.querySelector('[data-testid="embed"]')?.textContent === 'detail=s1',
        null,
        { timeout: 15000 },
      );
      await page.waitForFunction(
        () => (window as unknown as { __u4: { subscribes: number } }).__u4.subscribes === 1,
        null,
        { timeout: 15000 },
      );

      const before = await page.evaluate(() => ({ ...window.__u4 }));
      assert.equal(before.reads, 1, 'initial detail read');
      assert.equal(before.subscribes, 1, 'initial SSE subscription');
      assert.equal(before.unsubscribes, 0);

      // Three parent re-renders with brand-new inline closure identities.
      for (let i = 0; i < 3; i += 1) {
        await page.locator('[data-testid="rerender"]').click();
        await page.waitForTimeout(120);
      }
      await page.waitForTimeout(400);

      const after = await page.evaluate(() => ({ ...window.__u4 }));
      assert.equal(after.reads, 1, 'callback identity change must not refetch detail');
      assert.equal(after.subscribes, 1, 'callback identity change must not rebuild SSE');
      assert.equal(after.unsubscribes, 0, 'SSE must not be torn down on parent re-render');
      const embedText = await page.locator('[data-testid="embed"]').textContent();
      assert.equal(embedText, 'detail=s1', 'detail must not flash back to null');
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  },
);
