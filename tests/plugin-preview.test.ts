import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import {
  createPreviewPlugin,
  parseProcNetTcp,
  PreviewClient,
  PreviewEngine,
  resolvePreviewTargetInput,
  validatePreviewUrl,
} from '../plugins/preview/src/index.ts';

const run = promisify(execFile);
const cli = resolve('apps/daemon/src/cli.ts');

async function startSampleDevServer(t: TestContext) {
  let buttonClicks = 0;
  let lastTyped = '';
  const server: Server = createHttpServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/api/click' && req.method === 'POST') {
      buttonClicks += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ clicks: buttonClicks }));
      return;
    }
    if (reqUrl.pathname === '/api/typed' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        lastTyped = body;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (reqUrl.pathname === '/redirect-ssrf') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/details') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Sample Details</title></head>
        <body style="font-family:sans-serif;padding:24px;margin:0;background:#ffffff;color:#111827">
          <h1>Details Route</h1>
          <a href="/">Back Home</a>
        </body></html>`);
      return;
    }
    if (reqUrl.pathname === '/console-error') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Error Page</title></head>
        <body><h1>Error Telemetry</h1><script>console.error('sample-preview-boom');</script></body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Powered-By': 'SampleDev' });
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Sample Dev App</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px;
      font-family: -apple-system, BlinkMacSystemFont, sans-serif;
      background: #f8fafc;
      color: #0f172a;
    }
    .card {
      max-width: 720px;
      margin: 0 auto;
      padding: 24px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
    }
    h1 { margin: 0 0 10px; font-size: 24px; }
    p { margin: 0 0 18px; color: #475569; font-size: 15px; }
    #count-btn {
      display: block;
      width: 100%;
      height: 120px;
      border-radius: 12px;
      border: 2px solid #1d4ed8;
      background: #2563eb;
      color: #ffffff;
      font-size: 26px;
      font-weight: 700;
      cursor: pointer;
    }
    .row { display: flex; gap: 12px; margin-top: 16px; align-items: center; }
    #note-input {
      flex: 1;
      height: 40px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid #cbd5e1;
      font-size: 14px;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sample Dev App</h1>
    <p id="status">Interactive localhost target ready.</p>
    <button id="count-btn" type="button">Clicks: ${buttonClicks}</button>
    <div class="row">
      <input id="note-input" type="text" placeholder="Type here" />
      <a href="/details">Details</a>
    </div>
  </div>
  <script>
    let count = ${buttonClicks};
    const btn = document.getElementById('count-btn');
    btn.addEventListener('click', async () => {
      const r = await fetch('/api/click', { method: 'POST' });
      const data = await r.json();
      count = data.clicks;
      btn.textContent = 'Clicks: ' + count;
      document.title = 'Sample Dev App (' + count + ')';
    });
    const input = document.getElementById('note-input');
    input.addEventListener('input', () => {
      void fetch('/api/typed', { method: 'POST', body: input.value });
    });
  </script>
</body>
</html>`);
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}/`,
    getClicks: () => buttonClicks,
    getLastTyped: () => lastTyped,
  };
}

async function listChromiumPids(): Promise<Set<number>> {
  try {
    const { stdout } = await run('ps', ['-eo', 'pid=,ppid=,args=']);
    const pids = new Set<number>();
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!/(?:chrome-headless-shell|chromium|chrome)\b/i.test(trimmed)) continue;
      const match = /^(\d+)\s+/.exec(trimmed);
      if (match) pids.add(Number(match[1]));
    }
    return pids;
  } catch {
    return new Set<number>();
  }
}

test('core packages and apps remain strictly decoupled from plugin-preview', async () => {
  const roots = [
    'packages/core/src',
    'packages/sdk/src',
    'packages/hub/src',
    'apps/daemon/src',
    'apps/web/src',
    'packages/react/src',
    'packages/vue/src',
  ];
  for (const dir of roots) {
    for (const file of await readdir(dir, { recursive: true })) {
      if (!/\.(ts|tsx|css)$/.test(file) || file.startsWith('docs-site/')) continue;
      const path = join(dir, file);
      const source = await readFile(path, 'utf8');
      const lines = source
        .split('\n')
        .filter((line) =>
          /plugin-preview|\/plugins\/preview|PreviewEngine|PreviewClient/.test(line),
        );
      if (dir === 'apps/daemon/src' && file === 'plugins.ts') {
        assert.equal(lines.length, 1);
        assert.match(lines[0], /preview:\s*'@ai-pier\/plugin-preview'/);
      } else {
        assert.equal(lines.length, 0, path);
      }
    }
  }
});

test('SSRF security validator blocks external, private, metadata, scheme, encoded IP and self ports', () => {
  const policy = { blockedPorts: [4477, 19876] };
  // Valid loopback URLs
  assert.equal(
    validatePreviewUrl('http://127.0.0.1:5173/app?a=1', policy).url,
    'http://127.0.0.1:5173/app?a=1',
  );
  assert.equal(validatePreviewUrl('http://localhost:3000/', policy).url, 'http://localhost:3000/');
  assert.equal(
    validatePreviewUrl('http://[::1]:8080/health', policy).url,
    'http://[::1]:8080/health',
  );
  assert.equal(
    resolvePreviewTargetInput({ url: 'localhost:5173/test' }, policy).url,
    'http://localhost:5173/test',
  );
  assert.equal(
    resolvePreviewTargetInput({ port: 3000, path: '/home' }, policy).url,
    'http://127.0.0.1:3000/home',
  );

  // Forbidden targets -> 403 preview_target_forbidden
  const forbiddenUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.169.254:8080/',
    'http://10.0.0.1:3000/',
    'http://172.16.0.1:3000/',
    'http://192.168.1.1:3000/',
    'http://example.com:8080/',
    'https://localhost.evil.com:3000/',
    'http://127.0.0.2:3000/',
    'http://0.0.0.0:3000/',
    'http://2130706433:3000/',
    'http://0x7f000001:3000/',
    'http://0177.0.0.1:3000/',
    'http://127.1:3000/',
    'http://user:pass@127.0.0.1:3000/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://localhost/',
    'http://127.0.0.1:80/',
    'http://127.0.0.1:4477/',
    'http://localhost:19876/api/sessions',
  ];
  for (const bad of forbiddenUrls) {
    assert.throws(
      () => resolvePreviewTargetInput({ url: bad }, policy),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, 'preview_target_forbidden', `expected forbidden code for ${bad}`);
        assert.equal(e.status, 403, `expected 403 for ${bad}`);
        return true;
      },
      `expected ${bad} to be rejected`,
    );
  }

  // Linux /proc/net/tcp parser smoke check
  const sampleProc = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 12345',
    '   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 12346',
    '   2: 0100007F:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  0 0 12347',
    '   3: 0100007F:1436 0100007F:9999 01 00000000:00000000 00:00000000 00000000  1000 0 12348',
  ].join('\n');
  assert.deepEqual(
    parseProcNetTcp(sampleProc, false).sort((a, b) => a - b),
    [3000, 5173],
  );
});

test('HTTP routes enforce SSRF 403, self-port block, Share guest 403, user policy 403, and sandbox fallback', async (t) => {
  const sample = await startSampleDevServer(t);
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-preview-sec-'));
  const hub = createPierHub({
    stateDir,
    plugins: [createPreviewPlugin({ disableHeadless: true })],
    policy: {
      resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer user-token') {
          return { id: 'user-a', role: 'user' };
        }
        return undefined;
      },
      // Fail-closed: do not grant user-a preview permissions
      authorizeResource() {
        return false;
      },
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const baseUrl = await hub.listen();
  const pierPort = Number(new URL(baseUrl).port);
  const adminApi = new PierClient({ baseUrl, token: hub.masterToken });
  const preview = new PreviewClient(adminApi);

  // 1. Unauthenticated -> 401
  assert.equal((await fetch(baseUrl + '/api/plugins/preview/targets')).status, 401);

  // 2. External Share guest -> 403 on all preview endpoints
  const guest = new PierClient({ baseUrl, token: hub.issueSessionGrant('fixture').token });
  const guestPreview = new PreviewClient(guest);
  await assert.rejects(() => guestPreview.targets(), { status: 403 });
  await assert.rejects(() => guestPreview.createSession({ port: sample.port }), { status: 403 });
  await assert.rejects(() => guestPreview.listSessions(), { status: 403 });

  // 3. Unauthorized multi-tenant user -> 403 via host.authorizeResource
  const userClient = new PierClient({ baseUrl, token: 'user-token' });
  const userPreview = new PreviewClient(userClient);
  await assert.rejects(() => userPreview.targets(), { status: 403, code: 'preview_access_denied' });
  await assert.rejects(() => userPreview.createSession({ port: sample.port }), {
    status: 403,
    code: 'preview_access_denied',
  });

  // 4. Admin targets discovery excludes Pier's own port and detects sample server
  const targets = await preview.targets();
  assert.equal(targets.mode, 'sandbox');
  assert.equal(targets.headlessAvailable, false);
  assert.ok(targets.excludedPorts.includes(pierPort));
  assert.ok(!targets.targets.some((item) => item.port === pierPort));
  assert.ok(targets.targets.some((item) => item.port === sample.port));

  // 5. SSRF targets & Pier own port -> 403 preview_target_forbidden
  for (const payload of [
    { url: 'http://169.254.169.254/latest/meta-data/' },
    { url: 'http://10.0.0.1:8080/' },
    { url: 'http://example.com:8080/' },
    { url: 'file:///etc/passwd' },
    { url: 'javascript:alert(1)' },
    { port: pierPort },
    { url: `http://127.0.0.1:${pierPort}/api/sessions` },
    { url: `http://127.0.0.1:${sample.port}/redirect-ssrf` },
  ]) {
    await assert.rejects(() => preview.createSession(payload), {
      status: 403,
      code: 'preview_target_forbidden',
    });
  }

  // 6. Sandbox fallback mode loads sample server safely without crashing
  const session = await preview.createSession({ port: sample.port, viewport: 'desktop' });
  assert.equal(session.mode, 'sandbox');
  assert.equal(session.title, 'Sample Dev App');
  const frame = await preview.frame(session.id);
  assert.equal(frame.mode, 'sandbox');
  assert.ok(frame.sandbox?.html.includes('Sample Dev App'));
  assert.equal(frame.sandbox?.html.includes('<script>'), false, 'scripts stripped in sandbox');
  assert.ok(frame.sandbox?.html.includes("default-src 'none'"), 'strict CSP injected');

  // Navigation to SSRF target inside interact -> 403
  await assert.rejects(
    () => preview.interact(session.id, { type: 'navigate', url: 'http://169.254.169.254:8080/' }),
    { status: 403, code: 'preview_target_forbidden' },
  );

  // Navigate to /details and back
  const detailsFrame = await preview.interact(session.id, {
    type: 'navigate',
    url: `http://127.0.0.1:${sample.port}/details`,
  });
  assert.equal(detailsFrame.title, 'Sample Details');
  assert.equal(detailsFrame.canGoBack, true);
  const backFrame = await preview.interact(session.id, { type: 'back' });
  assert.equal(backFrame.title, 'Sample Dev App');

  // Snapshot in sandbox mode does not crash and returns contextSnippet
  const snap = await preview.snapshot(session.id);
  assert.equal(snap.mode, 'sandbox');
  assert.ok(snap.contextSnippet.includes('Sample Dev App'));

  const deleted = await preview.closeSession(session.id);
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.activeSessions, 0);
});

test(
  'Headless Chromium engine verifies redirect SSRF block, real clicks, snapshots, and 0 residual Chromium processes',
  { timeout: 60_000 },
  async (t) => {
    const sample = await startSampleDevServer(t);
    const engine = new PreviewEngine();
    t.after(async () => {
      await engine.close();
    });

    const avail = await engine.checkHeadlessAvailability();
    assert.equal(avail.available, true, avail.reason);

    // 302 redirect to metadata IP inside Chromium must be blocked with 403
    await assert.rejects(
      () => engine.createSession({ url: `http://127.0.0.1:${sample.port}/redirect-ssrf` }, {}),
      { status: 403, code: 'preview_target_forbidden' },
    );
    assert.equal(engine.activeSessionCount, 0);

    // Snapshot Chromium PIDs before launch
    const beforePids = await listChromiumPids();

    // Open sample app
    const session = await engine.createSession({ port: sample.port, viewport: 'desktop' }, {});
    assert.equal(engine.hasActiveBrowser, true);
    const duringPids = await listChromiumPids();
    const spawnedPids = [...duringPids].filter((pid) => !beforePids.has(pid));
    assert.ok(spawnedPids.length > 0, 'expected headless Chromium child process(es) to spawn');

    // Open /console-error to verify console error counter
    const errFrame = await engine.interact(
      session.id,
      { type: 'navigate', url: `http://127.0.0.1:${sample.port}/console-error` },
      {},
    );
    assert.ok(errFrame.consoleErrorCount >= 1);
    assert.ok(errFrame.consoleErrors.some((e) => e.text.includes('sample-preview-boom')));

    // Capture real PNG snapshot
    const snap = await engine.captureSnapshot(session.id);
    assert.equal(snap.mode, 'headless');
    assert.equal(snap.mimeType, 'image/png');
    assert.ok(
      snap.base64 &&
        Buffer.from(snap.base64, 'base64')
          .subarray(0, 4)
          .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    );

    // Close last session -> Chromium exits immediately with 0 residual process
    await engine.closeSession(session.id);
    assert.equal(engine.activeSessionCount, 0);
    assert.equal(engine.hasActiveBrowser, false);
    await delay(400);
    const afterPids = await listChromiumPids();
    const leaked = spawnedPids.filter((pid) => afterPids.has(pid));
    assert.deepEqual(leaked, [], `expected 0 residual Chromium processes, found leaked: ${leaked}`);
  },
);

test(
  'CLI subcommands, MCP tools, and packed tarball ai-pier-plugin-preview-*.tgz work end-to-end',
  { timeout: 180_000 },
  async (t) => {
    const sample = await startSampleDevServer(t);
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-preview-cli-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

    const archive = resolve(
      'dist/packages/ai-pier-plugin-preview-' +
        (process.env.PIER_PACKAGE_VERSION ?? '0.1.0') +
        '.tgz',
    );
    if (!existsSync(archive)) {
      await run(process.execPath, [resolve('scripts/build-distributions.mjs')], {
        signal: t.signal,
      });
    }
    assert.equal(existsSync(archive), true, `expected tarball at ${archive}`);

    const baseEnv = {
      ...process.env,
      HOME: join(stateDir, 'home'),
      PIER_STATE_DIR: stateDir,
    };
    const runCli = async (extraEnv: Record<string, string>, ...args: string[]) =>
      (await run(process.execPath, [cli, ...args], { env: { ...baseEnv, ...extraEnv } })).stdout;

    // Install packed tarball via `pier plugin add`
    await runCli({}, 'plugin', 'add', archive);
    const loaded = await loadServerPlugins(stateDir, baseEnv);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'preview');

    // Verify CLI help & skill snippet
    assert.match(await runCli({}, 'preview', '--help'), /targets[\s\S]*open[\s\S]*close/);
    assert.match(await runCli({}, 'skill', 'print'), /pier preview targets/);

    // Launch live Hub with installed tarball plugin
    const hub = createPierHub({ stateDir, plugins: loaded });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();
    const portEnv = { PIER_PORT: new URL(baseUrl).port };

    // Verify `pier preview targets`, `open --snapshot`, `close`
    const targetsOut = JSON.parse(await runCli(portEnv, 'preview', 'targets'));
    assert.ok(targetsOut.targets.some((item: { port: number }) => item.port === sample.port));

    const shotFile = join(stateDir, 'cli-shot.png');
    const opened = JSON.parse(
      await runCli(portEnv, 'preview', 'open', String(sample.port), '--snapshot', shotFile),
    );
    assert.equal(opened.session.title, 'Sample Dev App');
    assert.equal(opened.snapshot.savedTo, shotFile);
    const pngBytes = await readFile(shotFile);
    assert.ok(pngBytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));

    const closed = JSON.parse(await runCli(portEnv, 'preview', 'close', opened.session.id));
    assert.equal(closed.deleted, true);
    assert.equal(closed.activeSessions, 0);

    // Verify dynamic MCP tool discovery
    const mcp = new Client({ name: 'preview-mcp-test', version: '1' });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'mcp', '--access', 'read-write'],
        env: { HOME: join(stateDir, 'home'), PIER_STATE_DIR: stateDir, ...portEnv },
        stderr: 'pipe',
      }),
    );
    try {
      const toolNames = (await mcp.listTools()).tools.map((item) => item.name);
      assert.ok(toolNames.includes('preview_targets'));
      assert.ok(toolNames.includes('preview_open'));
      assert.ok(toolNames.includes('preview_snapshot'));
      assert.ok(toolNames.includes('preview_close'));
    } finally {
      await mcp.close();
    }
  },
);

test(
  'Real Playwright E2E in PierSidePane: open localhost app, click real button, switch mobile 390x844, snapshot, keepMounted across tabs & zero leak',
  { timeout: 90_000 },
  async (t) => {
    const sample = await startSampleDevServer(t);
    const workDir = await mkdtemp(join(tmpdir(), 'pier-preview-web-e2e-'));
    const stateDir = join(workDir, 'state');
    const filesDir = join(workDir, 'files');
    await mkdir(filesDir, { recursive: true });
    const noteFile = join(filesDir, 'notes.md');
    await writeFile(noteFile, '# Dev Notes\n\nPreview side-pane keepMounted test.\n');
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const nativeId = 'preview-e2e-session';
    const stubSession: NativeSession = {
      nativeId,
      title: 'Frontend Preview Session',
      cwd: filesDir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    const stubAdapter: Adapter = {
      agent: 'codex',
      async list() {
        return [stubSession];
      },
      async lookup() {
        return stubSession;
      },
      async read(id) {
        assert.equal(id, nativeId);
        return {
          session: stubSession,
          access: { mode: 'reply' },
          messages: [
            {
              id: 'm1',
              turnId: 't1',
              role: 'assistant',
              text: `Local dev server running. Review [notes.md](${pathToFileURL(noteFile).href}).`,
            },
          ],
        };
      },
      async send() {
        return { nativeId };
      },
    };

    const hub = createPierHub({
      stateDir,
      bindings: [{ source: 'preview-e2e', adapter: stubAdapter }],
      plugins: [createPreviewPlugin()],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();
    const api = new PierClient({ baseUrl, token: hub.masterToken });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(hub.masterToken));
    await page.getByText('Frontend Preview Session').first().click();

    // 1. Click Browser sidePane trigger registered by @ai-pier/plugin-preview
    const trigger = page.locator('[data-testid="plugin-sidepane-trigger"][data-plugin="preview"]');
    await trigger.waitFor();
    await trigger.click();

    const sidePane = page.getByTestId('pier-side-pane');
    await sidePane.waitFor();
    const workbench = sidePane.getByTestId('preview-workbench');
    await workbench.waitFor();

    // 2. Detected sample dev server port appears in target list; click to open it
    const openPortBtn = workbench.getByTestId(`preview-open-port-${sample.port}`);
    await openPortBtn.waitFor({ timeout: 10_000 });
    await openPortBtn.click();

    const frameImg = workbench.getByTestId('preview-frame-img');
    await frameImg.waitFor({ timeout: 15_000 });
    await workbench.getByText('Sample Dev App').waitFor();
    assert.equal(
      await workbench.getByTestId('preview-canvas').getAttribute('data-viewport'),
      'desktop',
    );

    // 3. Click real interactive button rendered inside remote headless Chromium page
    // Button is centered horizontally and ~160-280px down in 1280x800 (normalized y ~ 0.24)
    const imgBox = await frameImg.boundingBox();
    assert.ok(imgBox && imgBox.width > 200 && imgBox.height > 100);
    await page.mouse.click(imgBox.x + imgBox.width * 0.5, imgBox.y + imgBox.height * 0.24);
    await workbench.getByText('Sample Dev App (1)').waitFor({ timeout: 10_000 });
    assert.equal(sample.getClicks(), 1);

    // 4. Switch to mobile 390x844 viewport and verify dimensions & phone shell
    await workbench.getByTestId('preview-viewport-mobile').click();
    await workbench.getByText('390×844').waitFor({ timeout: 10_000 });
    assert.equal(
      await workbench.getByTestId('preview-canvas').getAttribute('data-viewport'),
      'mobile',
    );

    // 5. Capture PNG snapshot and verify snapshot card
    await workbench.getByTestId('preview-snapshot-btn').click();
    const snapCard = workbench.getByTestId('preview-snapshot-card');
    await snapCard.waitFor({ timeout: 10_000 });
    const snapSrc = await snapCard.getByTestId('preview-snapshot-img').getAttribute('src');
    assert.ok(snapSrc?.startsWith('data:image/png;base64,'));

    // 6. Test SSRF block directly from the address bar -> clear 403 alert without losing session
    const addrInput = workbench.getByTestId('preview-address-input');
    await addrInput.fill('http://169.254.169.254/latest/meta-data/');
    await workbench.getByTestId('preview-go-btn').click();
    const errBanner = workbench.getByTestId('preview-error');
    await errBanner.waitFor({ timeout: 10_000 });
    assert.equal(await errBanner.getAttribute('data-error-code'), 'preview_target_forbidden');
    assert.equal(await errBanner.getAttribute('data-error-status'), '403');

    // 7. Open a second SidePane tab (notes.md artifact), verify Browser stays mounted & hidden,
    //    then switch back and verify state (Sample Dev App (1) + mobile 390x844) survived!
    await page.getByText('notes.md').first().click();
    await sidePane.getByTestId('artifact-markdown-preview').waitFor();
    const hiddenPreviewPanel = sidePane.locator(
      '[data-testid="side-pane-panel"][data-keep-mounted="true"]',
    );
    assert.equal(await hiddenPreviewPanel.count(), 1);
    assert.equal(await hiddenPreviewPanel.isHidden(), true);

    await sidePane
      .getByTestId('side-pane-tab')
      .filter({ hasText: /浏览器|Browser/ })
      .getByRole('tab')
      .click();
    await workbench.getByTestId('preview-canvas').getByText('Sample Dev App (1)').waitFor();
    assert.equal(
      await workbench.getByTestId('preview-canvas').getAttribute('data-viewport'),
      'mobile',
    );

    // 8. Close Browser tab -> session is destroyed cleanly on server
    await sidePane
      .getByTestId('side-pane-tab')
      .filter({ hasText: /浏览器|Browser/ })
      .locator('button[aria-label]')
      .last()
      .click();
    const previewClient = new PreviewClient(api);
    let remaining = 1;
    for (let i = 0; i < 20; i++) {
      remaining = (await previewClient.listSessions()).sessions.length;
      if (remaining === 0) break;
      await delay(100);
    }
    assert.equal(remaining, 0, 'closing Browser tab should destroy active preview session');
    assert.deepEqual(consoleErrors, [], 'Pier Web UI should have zero page errors');
  },
);
