import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import test from 'node:test';
import { chromium } from 'playwright';

const filesDir = fileURLToPath(new URL('../plugins/files', import.meta.url));

interface FilesCallRecord {
  url: string;
  path: string;
  method: string;
  body: string | null;
  aborted: boolean;
  signal?: AbortSignal;
}

interface FilesHarnessState {
  calls: FilesCallRecord[];
  gates: Record<string, { resolve: () => void }>;
  defer: Record<string, boolean>;
  writeFails: boolean;
}

declare global {
  interface Window {
    __files: FilesHarnessState;
  }
}

// Real FilesPane mounted against a scripted plugin client. Two U7 regressions:
// 1. a failed save must not switch to the target file / drop the draft;
// 2. a stale in-flight read must not overwrite the file opened afterwards.
const harnessSource = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { FilesPane } from './src/web/FilesPane.tsx';

const TREE = [
  { kind: 'file', relPath: 'a.txt', name: 'a.txt', size: 6, mtimeMs: 1 },
  { kind: 'file', relPath: 'b.txt', name: 'b.txt', size: 5, mtimeMs: 1 },
];

window.__files = {
  calls: [],
  gates: {},
  defer: {},
  writeFails: true,
};

function payload(path, content) {
  return {
    relPath: path,
    name: path,
    absolutePath: '/ws/' + path,
    content,
    language: 'text',
    isBinary: false,
    size: content.length,
    mtimeMs: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    lineCount: content.split('\\n').length,
  };
}

const client = {
  async request(url, init) {
    const u = new URL(url, 'http://files.test');
    const path = u.searchParams.get('path') ?? '';
    const record = {
      url,
      path,
      method: init?.method ?? 'GET',
      body: init?.body ?? null,
      aborted: false,
      signal: init?.signal,
    };
    window.__files.calls.push(record);
    if (init?.signal) {
      init.signal.addEventListener('abort', () => {
        record.aborted = true;
      });
    }
    if (url.includes('/context')) {
      return { root: '/ws', canWrite: true, exists: true };
    }
    if (url.includes('/tree')) {
      return { entries: TREE };
    }
    if (url.includes('/write')) {
      if (window.__files.writeFails) {
        const err = new Error('simulated write failure');
        err.status = 500;
        err.code = 'internal_error';
        throw err;
      }
      return { size: 20, mtimeMs: 2, updatedAt: '2026-01-02T00:00:00.000Z', lineCount: 1 };
    }
    if (url.includes('/read')) {
      const content = path === 'a.txt' ? 'ALPHA\\n' : 'BETA\\n';
      if (window.__files.defer[path]) {
        return new Promise((resolve) => {
          window.__files.gates[path] = { resolve: () => resolve(payload(path, content)) };
        });
      }
      return payload(path, content);
    }
    throw new Error('unexpected request: ' + url);
  },
};

const ctx = {
  locale: 'zh',
  theme: 'light',
  sessionId: 'session-1',
  deviceId: undefined,
  cwd: '/ws',
  client,
  appendComposerContext: async () => undefined,
};

createRoot(document.getElementById('root')).render(createElement(FilesPane, { ctx }));
`;

async function startHarness() {
  const bundle = await build({
    stdin: {
      contents: harnessSource,
      sourcefile: 'u7-files-race.tsx',
      resolveDir: filesDir,
      loader: 'tsx',
    },
    outdir: 'out',
    entryNames: 'u7-files-race',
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
          '<script type="module" src="/u7-files-race.js"></script></body></html>',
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
  return { server, base: `http://127.0.0.1:${address.port}` };
}

test(
  'U7: failed save on Save & Switch keeps the draft and never opens the target file',
  { timeout: 90000 },
  async () => {
    const harness = await startHarness();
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
      await page.goto(harness.base + '/');

      await page.locator('[data-testid="files-tree-file-a.txt"]').waitFor();
      await page.locator('[data-testid="files-tree-file-a.txt"]').click();
      await page.locator('[data-testid="files-mode-edit"]').click();
      await page.locator('[data-testid="files-editor-textarea"]').waitFor();
      await page.fill('[data-testid="files-editor-textarea"]', 'ALPHA-edited');

      // Dirty switch opens the unsaved prompt.
      await page.locator('[data-testid="files-tree-file-b.txt"]').click();
      await page.locator('[data-testid="files-unsaved-banner"]').waitFor();

      await page.getByRole('button', { name: '保存并切换' }).click();

      // Wait for the failed write to land.
      await page.waitForFunction(
        () => window.__files.calls.some((c) => c.url.includes('/write')),
        null,
        { timeout: 10000 },
      );
      await page.waitForTimeout(400);

      const state = await page.evaluate(() => {
        const reads = window.__files.calls.filter((c) => c.url.includes('/read'));
        const writes = window.__files.calls.filter((c) => c.url.includes('/write'));
        return {
          readPaths: reads.map((c) => c.path),
          writeBodies: writes.map((c) => c.body),
          banner: Boolean(document.querySelector('[data-testid="files-unsaved-banner"]')),
          title: document.querySelector('[data-testid="files-editor-bar"] .pf-file-title')
            ?.textContent,
        };
      });
      assert.ok(state.writeBodies.length >= 1, 'save was attempted');
      assert.ok(
        state.writeBodies.some((body) => typeof body === 'string' && body.includes('ALPHA-edited')),
        'write carried the edited draft',
      );
      assert.ok(
        !state.readPaths.includes('b.txt'),
        `target must not be opened after failed save; reads=${state.readPaths.join(',')}`,
      );
      assert.equal(state.banner, true, 'unsaved prompt remains so the user can retry');
      assert.equal(state.title, 'a.txt', 'active file stays the saved-failure source file');
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close();
      await new Promise<void>((resolveClose) => harness.server.close(() => resolveClose()));
    }
  },
);

test(
  'U7: late stale read response cannot overwrite the newer file and its request is aborted',
  { timeout: 90000 },
  async () => {
    const harness = await startHarness();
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
      await page.goto(harness.base + '/');

      await page.locator('[data-testid="files-tree-file-a.txt"]').waitFor();
      await page.evaluate(() => {
        window.__files.defer['a.txt'] = true;
      });

      // Open A (pending), then immediately B: B's open supersedes A.
      await page.locator('[data-testid="files-tree-file-a.txt"]').click();
      await page.waitForFunction(() => Boolean(window.__files.gates['a.txt']), null, {
        timeout: 10000,
      });
      await page.locator('[data-testid="files-tree-file-b.txt"]').click();
      await page.locator('[data-testid="files-mode-edit"]').click();
      await page.locator('[data-testid="files-editor-textarea"]').waitFor();
      assert.equal(await page.inputValue('[data-testid="files-editor-textarea"]'), 'BETA\n');

      // Resolve A's stale read after B is displayed.
      await page.evaluate(() => window.__files.gates['a.txt'].resolve());
      await page.waitForTimeout(400);

      const state = await page.evaluate(() => {
        const aCall = window.__files.calls.find(
          (c) => c.path === 'a.txt' && c.url.includes('/read'),
        );
        return {
          aAborted: aCall?.aborted === true,
          title: document.querySelector('[data-testid="files-editor-bar"] .pf-file-title')
            ?.textContent,
          value: (
            document.querySelector(
              '[data-testid="files-editor-textarea"]',
            ) as HTMLTextAreaElement | null
          )?.value,
        };
      });
      assert.equal(state.aAborted, true, 'stale open request was aborted');
      assert.equal(state.title, 'b.txt', 'active file remains the newest selection');
      assert.equal(state.value, 'BETA\n', 'stale A response must not overwrite B content');
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close();
      await new Promise<void>((resolveClose) => harness.server.close(() => resolveClose()));
    }
  },
);
