import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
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
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import { editorRawValue } from './fixtures/editor.ts';
import { testPackedPlugin } from './helpers/packed-plugin.ts';
import {
  createPreviewPlugin,
  parseProcNetTcp,
  PreviewClient,
  PreviewEngine,
  resolvePreviewTargetInput,
  validatePreviewUrl,
  type PreviewFrameResponse,
} from '../plugins/preview/src/index.ts';

const run = promisify(execFile);
const cli = resolve('apps/daemon/src/cli.ts');
const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const WsClient = daemonRequire('ws') as new (
  address: string,
  options?: { headers?: Record<string, string> },
) => WsSocketLike;

interface WsSocketLike {
  readyState: number;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitFor(check: () => Promise<boolean> | boolean, label: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error('Timeout waiting for: ' + label);
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolveExit) => child.once('exit', () => resolveExit(true))),
    delay(5_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  }
}

async function spawnPierServe(
  t: TestContext,
  options: { stateDir: string; port: number; env?: Record<string, string> },
): Promise<{ child: ChildProcess; baseUrl: string; token: string }> {
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cli, 'serve'], {
    env: {
      ...process.env,
      PIER_STATE_DIR: options.stateDir,
      PIER_PORT: String(options.port),
      PIER_HOST: '127.0.0.1',
      ...(options.env ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  t.after(async () => {
    await stopChild(child);
  });
  const baseUrl = `http://127.0.0.1:${options.port}`;
  await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(
          `pier serve exited early (${child.exitCode}): ${stderrChunks.join('').slice(-1500)}`,
        );
      }
      try {
        const res = await fetch(baseUrl + '/readyz');
        return res.ok;
      } catch {
        return false;
      }
    },
    `pier serve ready on ${baseUrl}`,
    20_000,
  );
  const journal = new SendJournal(options.stateDir);
  const token = journal.token;
  journal.close();
  return { child, baseUrl, token };
}

function connectWsExpectStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number }> {
  return new Promise((resolveStatus, reject) => {
    const ws = new WsClient(url, { headers });
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected HTTP rejection for ${url}, but WebSocket upgraded (101)`));
    });
    ws.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
      res.resume();
      ws.terminate();
      resolveStatus({ status: res.statusCode ?? 0 });
    });
    ws.once('error', () => {
      /* unexpected-response handles rejection status */
    });
  });
}

function connectWsOpen(url: string, headers?: Record<string, string>): Promise<WsSocketLike> {
  return new Promise((resolveWs, reject) => {
    const ws = new WsClient(url, { headers });
    ws.once('open', () => resolveWs(ws));
    ws.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
      const code = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      reject(new Error(`Unexpected HTTP status ${code} for ${url}`));
    });
    ws.once('error', reject);
  });
}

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
    if (reqUrl.pathname === '/oversized') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('A'.repeat(2_500_000));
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

async function listDescendantChromiumPids(rootPid: number): Promise<number[]> {
  try {
    const { stdout } = await run('ps', ['-eo', 'pid=,ppid=,args=']);
    const childrenByParent = new Map<number, Array<{ pid: number; args: string }>>();
    for (const line of stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const args = match[3];
      let list = childrenByParent.get(ppid);
      if (!list) {
        list = [];
        childrenByParent.set(ppid, list);
      }
      list.push({ pid, args });
    }
    const found: number[] = [];
    const queue = [rootPid];
    const seen = new Set<number>([rootPid]);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const child of childrenByParent.get(cur) ?? []) {
        if (seen.has(child.pid)) continue;
        seen.add(child.pid);
        queue.push(child.pid);
        if (/(?:chrome-headless-shell|chromium|chrome)\b/i.test(child.args)) {
          found.push(child.pid);
        }
      }
    }
    return found;
  } catch {
    return [];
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
      if (dir === 'apps/daemon/src' && file === 'bundled-plugins.ts') {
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
  const hub = await createPierHub({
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
  const guest = new PierClient({
    baseUrl,
    token: (await hub.issueSessionGrant('fixture')).token,
  });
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

    // Verify element inspection extracts exact CSS selector, tag, text & bounding rect
    const picked = await engine.inspectElement(session.id, { x: 0.5, y: 0.24 });
    assert.equal(picked.found, true);
    assert.equal(picked.tag, 'button');
    assert.equal(picked.selector, '#count-btn');
    assert.ok(picked.text?.includes('Clicks: 0'));
    assert.ok(picked.rect && picked.rect.width > 100 && picked.rect.height > 40);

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

testPackedPlugin(
  'preview',
  'CLI subcommands, MCP tools, and packed tarball ai-pier-plugin-preview-*.tgz work end-to-end',
  { timeout: 180_000 },
  async (t, archive) => {
    const sample = await startSampleDevServer(t);
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-preview-cli-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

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
    const hub = await createPierHub({ stateDir, plugins: loaded });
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
      assert.ok(toolNames.includes('pier_tools_search'));
      assert.ok(toolNames.includes('pier_tool_call'));
      const searchRes = await mcp.callTool({
        name: 'pier_tools_search',
        arguments: { prefix: 'preview_', limit: 20 },
      });
      const searchPayload = JSON.parse(
        (searchRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}',
      ) as { tools?: Array<{ name: string }> };
      const previewNames = (searchPayload.tools ?? []).map((item) => item.name);
      assert.ok(previewNames.includes('preview_targets'));
      assert.ok(previewNames.includes('preview_open'));
      assert.ok(previewNames.includes('preview_snapshot'));
      assert.ok(previewNames.includes('preview_close'));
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

    const hub = await createPierHub({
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

test(
  'Real dual-process Hub + remote DeviceNode: cross-device preview proxy RPC, SSRF & 2MiB cap, openDeviceStream frames, ACL isolation, and instant disconnect teardown (0 leaks)',
  { timeout: 120_000 },
  async (t) => {
    const sample = await startSampleDevServer(t);
    const workDir = await mkdtemp(join(tmpdir(), 'pier-preview-xdev-'));
    const hubStateDir = join(workDir, 'hub-state');
    const nodeStateDir = join(workDir, 'node-state');
    await mkdir(hubStateDir, { recursive: true, mode: 0o700 });
    await mkdir(nodeStateDir, { recursive: true, mode: 0o700 });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'Preview Hub',
      plugins: [createPreviewPlugin()],
      policy: {
        resolvePrincipal(req) {
          const user = req.headers['x-test-user'];
          if (typeof user === 'string' && user.trim()) {
            return { id: user.trim(), role: 'user' as const };
          }
          return undefined;
        },
        authorizeResource() {
          return false;
        },
      },
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const preview = new PreviewClient(hubApi);

    // Spawn a REAL remote DeviceNode (`pier serve`) with @ai-pier/plugin-preview loaded via plugins.json
    const nodePort = await freePort();
    await writeFile(
      join(nodeStateDir, 'plugins.json'),
      JSON.stringify([{ id: 'preview', module: resolve('plugins/preview/src/index.ts') }]),
    );
    const remoteProc = await spawnPierServe(t, {
      stateDir: nodeStateDir,
      port: nodePort,
    });
    const nodeLocalApi = new PierClient({ baseUrl: remoteProc.baseUrl, token: remoteProc.token });
    const pairAlice = await hub.issuePairCode({ ownerId: 'alice', origin: hubUrl });
    await nodeLocalApi.pairDeviceWithCode({
      origin: hubUrl,
      code: pairAlice.code,
      name: 'Remote DevBox',
    });
    const remoteDeviceId = (await nodeLocalApi.devices()).id;
    await waitFor(() => hub.hub.online(remoteDeviceId), 'remote DeviceNode online');

    // 1. Verify /devices exposes both Hub and paired remote DeviceNode with preview & stream support
    const devRes = await preview.devices();
    assert.equal(devRes.localDeviceId, hub.hubId);
    const remoteDev = devRes.devices.find((d) => d.id === remoteDeviceId);
    assert.ok(remoteDev && !remoteDev.local && remoteDev.online);
    assert.equal(remoteDev.name, 'Remote DevBox');
    assert.equal(remoteDev.previewSupported, true);
    assert.equal(remoteDev.streamsSupported, true);

    // 2. Verify cross-device target discovery excludes remote DeviceNode's own PIER_PORT and finds sample dev server
    const remoteTargets = await preview.targets({ deviceId: remoteDeviceId });
    assert.equal(remoteTargets.deviceId, remoteDeviceId);
    assert.equal(remoteTargets.deviceName, 'Remote DevBox');
    assert.equal(remoteTargets.local, false);
    assert.ok(
      remoteTargets.excludedPorts.includes(nodePort),
      'remote node must exclude its own PIER_PORT',
    );
    assert.ok(remoteTargets.targets.some((item) => item.port === sample.port));

    // 3. Verify controlled loopback HTTP proxy RPC across Hub -> remote DeviceNode
    const proxiedOk = await preview.proxy({
      deviceId: remoteDeviceId,
      port: sample.port,
      path: '/',
    });
    assert.equal(proxiedOk.status, 200);
    assert.equal(proxiedOk.deviceId, remoteDeviceId);
    assert.equal(proxiedOk.truncated, false);
    const proxiedHtml = Buffer.from(proxiedOk.bodyBase64, 'base64').toString('utf8');
    assert.ok(proxiedHtml.includes('Sample Dev App'));

    // 4. Verify remote proxy SSRF blocks (external, metadata, private, scheme, remote self-port, 302 redirect)
    for (const bad of [
      { deviceId: remoteDeviceId, url: 'http://169.254.169.254/latest/meta-data/' },
      { deviceId: remoteDeviceId, url: 'http://10.0.0.1:8080/' },
      { deviceId: remoteDeviceId, url: 'http://192.168.1.1:3000/' },
      { deviceId: remoteDeviceId, url: 'http://example.com:8080/' },
      { deviceId: remoteDeviceId, url: 'file:///etc/passwd' },
      { deviceId: remoteDeviceId, url: 'javascript:alert(1)' },
      { deviceId: remoteDeviceId, port: nodePort },
      { deviceId: remoteDeviceId, url: `http://127.0.0.1:${sample.port}/redirect-ssrf` },
    ]) {
      await assert.rejects(() => preview.proxy(bad), {
        status: 403,
        code: 'preview_target_forbidden',
      });
    }

    // 5. Verify proxy response size cap (2 MiB hard limit -> 413, and truncate mode works cleanly)
    await assert.rejects(
      () => preview.proxy({ deviceId: remoteDeviceId, port: sample.port, path: '/oversized' }),
      { status: 413, code: 'preview_response_too_large' },
    );
    const truncatedRes = await preview.proxy({
      deviceId: remoteDeviceId,
      port: sample.port,
      path: '/oversized',
      maxBytes: 1024,
      overflowMode: 'truncate',
    });
    assert.equal(truncatedRes.status, 200);
    assert.equal(truncatedRes.truncated, true);
    assert.equal(truncatedRes.byteLength, 1024);

    // 6. Multi-tenant ACL & Share token isolation on cross-device endpoints
    const aliceDevicesRes = await fetch(hubUrl + '/api/plugins/preview/devices', {
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(aliceDevicesRes.status, 200);
    const aliceDevices = (await aliceDevicesRes.json()) as { devices: Array<{ id: string }> };
    assert.deepEqual(
      aliceDevices.devices.map((d) => d.id),
      [remoteDeviceId],
    );
    const aliceOwnProxy = await fetch(hubUrl + '/api/plugins/preview/proxy', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ deviceId: remoteDeviceId, port: sample.port }),
    });
    assert.equal(aliceOwnProxy.status, 200);
    const aliceHubProxy = await fetch(hubUrl + '/api/plugins/preview/proxy', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ deviceId: hub.hubId, port: sample.port }),
    });
    assert.equal(aliceHubProxy.status, 403);
    const bobProxy = await fetch(hubUrl + '/api/plugins/preview/proxy', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'bob' },
      body: JSON.stringify({ deviceId: remoteDeviceId, port: sample.port }),
    });
    assert.equal(bobProxy.status, 403);

    const shareGrant = await hub.issueSessionGrant('fixture');
    const shareProxy = await fetch(hubUrl + '/api/plugins/preview/proxy', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shareGrant.token },
      body: JSON.stringify({ deviceId: remoteDeviceId, port: sample.port }),
    });
    assert.equal(shareProxy.status, 403);

    // 7. Cross-device headless preview session + openDeviceStream('frames') WS tunnel + Pick Element inspect + Click + Snapshot
    const remoteNodePid = remoteProc.child.pid!;
    assert.deepEqual(
      await listDescendantChromiumPids(remoteNodePid),
      [],
      'remote node should start with 0 Chromium processes',
    );
    const remoteSession = await preview.createSession({
      deviceId: remoteDeviceId,
      port: sample.port,
      viewport: 'desktop',
    });
    assert.equal(remoteSession.deviceId, remoteDeviceId);
    assert.equal(remoteSession.deviceName, 'Remote DevBox');
    assert.equal(remoteSession.local, false);
    assert.equal(remoteSession.title, 'Sample Dev App');
    const duringRemotePids = await listDescendantChromiumPids(remoteNodePid);
    assert.ok(
      duringRemotePids.length > 0,
      'expected headless Chromium process(es) spawned under remote DeviceNode',
    );

    // Connect live WS frame stream powered by `openDeviceStream('frames')`
    const ticket = await preview.issueStreamTicket(remoteSession.id);
    const wsUrl = hubUrl.replace(/^http/, 'ws') + ticket.wsPath + '?ticket=' + ticket.ticket;
    // Origin check blocks evil origin without burning ticket
    const evilRes = await connectWsExpectStatus(wsUrl, { Origin: 'https://evil.example' });
    assert.equal(evilRes.status, 403);

    const frameStartMs = performance.now();
    const ws = await connectWsOpen(wsUrl, { Origin: hubUrl });
    const firstFrameMsg = await new Promise<{ type: string; frame?: PreviewFrameResponse }>(
      (resolveMsg, rejectMsg) => {
        ws.once('message', (raw) => resolveMsg(JSON.parse(raw.toString('utf8'))));
        ws.once('error', rejectMsg);
      },
    );
    const firstFrameRttMs = performance.now() - frameStartMs;
    assert.equal(firstFrameMsg.type, 'frame');
    assert.equal(firstFrameMsg.frame?.deviceId, remoteDeviceId);
    assert.ok(firstFrameMsg.frame?.imageDataUrl?.startsWith('data:image/jpeg;base64,'));
    t.diagnostic(`[perf] remote preview WS first-frame RTT: ${firstFrameRttMs.toFixed(1)}ms`);

    // Replaying the exact same one-time ticket MUST be rejected with 401
    const replayRes = await connectWsExpectStatus(wsUrl, { Origin: hubUrl });
    assert.equal(replayRes.status, 401);

    // Cross-device element inspection (`session.inspect`)
    const picked = await preview.inspect(remoteSession.id, { x: 0.5, y: 0.24 });
    assert.equal(picked.found, true);
    assert.equal(picked.tag, 'button');
    assert.equal(picked.selector, '#count-btn');
    assert.equal(picked.deviceId, remoteDeviceId);
    assert.equal(picked.deviceName, 'Remote DevBox');

    // Cross-device click interaction
    const clickedFrame = await preview.interact(remoteSession.id, {
      type: 'click',
      x: 0.5,
      y: 0.24,
    });
    assert.equal(clickedFrame.title, 'Sample Dev App (1)');
    assert.equal(sample.getClicks(), 1);

    // Cross-device PNG snapshot
    const remoteSnap = await preview.snapshot(remoteSession.id);
    assert.equal(remoteSnap.deviceId, remoteDeviceId);
    assert.equal(remoteSnap.deviceName, 'Remote DevBox');
    assert.ok(
      remoteSnap.base64 &&
        Buffer.from(remoteSnap.base64, 'base64')
          .subarray(0, 4)
          .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    );

    // Close preview session gracefully -> verify 0 residual Chromium processes & 0 active streams
    ws.close();
    const closedRes = await preview.closeSession(remoteSession.id);
    assert.equal(closedRes.deleted, true);
    assert.equal(closedRes.activeSessions, 0);
    await waitFor(
      () => hub.hub.activeStreamCount(remoteDeviceId) === 0,
      'all remote device streams closed after graceful preview close',
    );
    await waitFor(
      async () => (await listDescendantChromiumPids(remoteNodePid)).length === 0,
      'remote DeviceNode cleaned up all Chromium descendant processes after closeSession',
      5_000,
    );
    assert.deepEqual(await listDescendantChromiumPids(remoteNodePid), []);

    // 8. Verify instant cascade cleanup when remote DeviceNode disconnects abruptly (SIGKILL)
    const remoteSession2 = await preview.createSession({
      deviceId: remoteDeviceId,
      port: sample.port,
      viewport: 'desktop',
    });
    const ticket2 = await preview.issueStreamTicket(remoteSession2.id);
    const ws2 = await connectWsOpen(
      hubUrl.replace(/^http/, 'ws') + ticket2.wsPath + '?ticket=' + ticket2.ticket,
      { Origin: hubUrl },
    );
    const ws2ClosedAt = new Promise<number>((resolveClose) =>
      ws2.once('close', () => resolveClose(performance.now())),
    );
    assert.equal((await preview.listSessions()).sessions.length, 1);

    const killStart = performance.now();
    remoteProc.child.kill('SIGKILL');
    const wsCloseMs = (await ws2ClosedAt) - killStart;
    assert.ok(
      wsCloseMs < 2000,
      `Remote disconnect WS teardown too slow: ${wsCloseMs.toFixed(1)}ms`,
    );
    await waitFor(
      async () => (await preview.listSessions()).sessions.length === 0,
      'Hub evicted remote sessions on disconnect',
      3000,
    );
    assert.equal(hub.hub.activeStreamCount(remoteDeviceId), 0);
    t.diagnostic(
      `[leak-check] remote preview SIGKILL teardown: wsClose=${wsCloseMs.toFixed(1)}ms activeSessions=0 activeStreams=0`,
    );
  },
);

test(
  'Real Playwright E2E: Pick Element & Send Screenshot appendComposerContext (send=0) + Desktop 1440x900 & Mobile 390x844 Light/Dark layout verification',
  { timeout: 120_000 },
  async (t) => {
    const sample = await startSampleDevServer(t);
    const workDir = await mkdtemp(join(tmpdir(), 'pier-preview-composer-e2e-'));
    const stateDir = join(workDir, 'state');
    const projectDir = join(workDir, 'project');
    await mkdir(projectDir, { recursive: true });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    let sendCount = 0;
    const nativeId = 'preview-composer-session';
    const stubSession: NativeSession = {
      nativeId,
      title: 'UI Preview & Composer Bridge',
      cwd: projectDir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    const stubAdapter: Adapter = {
      agent: 'codex',
      supportsImageInput: true,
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
              text: 'Dev server is live. Use Browser side pane to pick elements or attach a screenshot to the composer draft.',
            },
          ],
        };
      },
      async send() {
        sendCount += 1;
        return { nativeId };
      },
    };

    const hub = await createPierHub({
      stateDir,
      name: 'Local DevBox',
      bindings: [{ source: 'preview-composer', adapter: stubAdapter }],
      plugins: [createPreviewPlugin()],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();

    const screenshotDir = process.env.PIER_PREVIEW_SCREENSHOT_DIR;
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(hub.masterToken));
    await page.getByText('UI Preview & Composer Bridge').first().click();
    await page.waitForSelector('[data-testid="reply-input"]');

    // Open Browser SidePane
    const trigger = page.locator('[data-testid="plugin-sidepane-trigger"][data-plugin="preview"]');
    await trigger.waitFor();
    await trigger.click();

    const workbench = page.getByTestId('preview-workbench');
    await workbench.waitFor();
    await workbench.getByTestId('preview-device-select').waitFor();

    // Open sample dev server
    const openPortBtn = workbench.getByTestId(`preview-open-port-${sample.port}`);
    await openPortBtn.waitFor({ timeout: 10_000 });
    await openPortBtn.click();

    const frameImg = workbench.getByTestId('preview-frame-img');
    await frameImg.waitFor({ timeout: 15_000 });
    await workbench.getByText('Sample Dev App').waitFor();

    // 1. Test Pick Element: activate pick mode, hover to see highlight overlay, click to append selector to Composer!
    await workbench.getByTestId('preview-pick-element-btn').click();
    await workbench.getByTestId('preview-pick-banner').waitFor();

    const imgBox = await frameImg.boundingBox();
    assert.ok(imgBox && imgBox.width > 200 && imgBox.height > 100);
    const btnX = imgBox.x + imgBox.width * 0.5;
    const btnY = imgBox.y + imgBox.height * 0.24;

    await page.mouse.move(btnX, btnY);
    const highlight = workbench.getByTestId('preview-pick-highlight');
    await highlight.waitFor({ timeout: 10_000 });
    assert.ok((await highlight.textContent())?.includes('#count-btn'));

    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-light-pick-hover.png') });
    }

    await page.mouse.click(btnX, btnY);
    const textarea = page.locator('[data-testid="reply-input"]');
    await waitFor(
      async () => (await editorRawValue(textarea)).includes('#count-btn'),
      'composer received picked element selector',
      10_000,
    );
    const draftAfterPick = await editorRawValue(textarea);
    assert.ok(draftAfterPick.includes('<button>'), 'picked markdown includes element tag');
    assert.ok(draftAfterPick.includes('#count-btn'), 'picked markdown includes CSS selector');
    assert.ok(draftAfterPick.includes('Clicks: 0'), 'picked markdown includes text snippet');
    assert.ok(draftAfterPick.includes('Position:'), 'picked markdown includes bounding rect');
    assert.equal(sample.getClicks(), 0, 'clicking in Pick Mode must NOT trigger page click');
    assert.equal(sendCount, 0, 'Pick Element must NEVER auto-send');

    // 2. Test Send Screenshot to Composer: click attach button -> verifies PNG attachment + markdown + send === 0!
    await workbench.getByTestId('preview-send-screenshot-btn').click();
    await page.waitForSelector('.draft-photos img', { timeout: 10_000 });
    assert.equal(await page.locator('.draft-photos img').count(), 1);
    const draftAfterShot = await editorRawValue(textarea);
    assert.ok(draftAfterShot.includes('Preview Screenshot'));
    assert.ok(draftAfterShot.includes(`127.0.0.1:${sample.port}`));
    const isFocused = await page.evaluate(
      () => document.activeElement?.getAttribute('data-testid') === 'reply-input',
    );
    assert.equal(isFocused, true, 'Composer textarea must be focused after appendComposerContext');
    assert.equal(sendCount, 0, 'Send Screenshot must NEVER auto-send');

    // Verify no horizontal overflow in Preview workbench on Desktop 1440x900
    const desktopOverflow = await workbench.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    assert.ok(
      desktopOverflow.scrollWidth <= desktopOverflow.clientWidth + 1,
      `Desktop preview overflow: ${desktopOverflow.scrollWidth} > ${desktopOverflow.clientWidth}`,
    );

    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-light-composer.png') });
    }

    // 3. Toggle Dark Theme via real UI button while session is active, wait for CSS transitions, and capture Desktop 1440x900 Dark
    const themeToggle = page.locator(
      'button.rail-btn[aria-label*="深色"], button.rail-btn[aria-label*="dark" i]',
    );
    assert.ok((await themeToggle.count()) > 0, 'theme toggle button must be available');
    await themeToggle.first().click();
    await waitFor(
      async () => (await workbench.getAttribute('data-preview-theme')) === 'dark',
      'preview switched to dark theme',
      5_000,
    );
    await delay(250);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-dark-composer.png') });
    }

    // 4. Switch to Mobile 390x844 Dark, ensure preview page is open, and verify zero horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(250);
    if ((await workbench.getByTestId('preview-frame-img').count()) === 0) {
      const mobileOpenBtn = workbench.getByTestId(`preview-open-port-${sample.port}`);
      await mobileOpenBtn.waitFor({ timeout: 10_000 });
      await mobileOpenBtn.click();
      await workbench.getByTestId('preview-frame-img').waitFor({ timeout: 15_000 });
    }
    const mobileDarkOverflow = await workbench.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    assert.ok(
      mobileDarkOverflow.scrollWidth <= mobileDarkOverflow.clientWidth + 1,
      `Mobile dark preview overflow: ${mobileDarkOverflow.scrollWidth} > ${mobileDarkOverflow.clientWidth}`,
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-dark-preview.png') });
    }

    // 5. Return to Desktop to toggle Light Theme cleanly, then capture Mobile 390x844 Light with active preview
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(200);
    const lightToggle = page.locator(
      'button.rail-btn[aria-label*="浅色"], button.rail-btn[aria-label*="light" i]',
    );
    assert.ok((await lightToggle.count()) > 0, 'light theme toggle button must be available');
    await lightToggle.first().click();
    await waitFor(
      async () => (await workbench.getAttribute('data-preview-theme')) === 'light',
      'preview switched back to light theme',
      5_000,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(250);
    if ((await workbench.getByTestId('preview-frame-img').count()) === 0) {
      const mobileOpenBtn = workbench.getByTestId(`preview-open-port-${sample.port}`);
      await mobileOpenBtn.waitFor({ timeout: 10_000 });
      await mobileOpenBtn.click();
      await workbench.getByTestId('preview-frame-img').waitFor({ timeout: 15_000 });
    }
    const mobileLightOverflow = await workbench.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    assert.ok(
      mobileLightOverflow.scrollWidth <= mobileLightOverflow.clientWidth + 1,
      `Mobile light preview overflow: ${mobileLightOverflow.scrollWidth} > ${mobileLightOverflow.clientWidth}`,
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-light-preview.png') });
    }

    assert.equal(sendCount, 0, 'Zero messages may ever be auto-sent');
    assert.deepEqual(pageErrors, [], 'Zero browser page errors allowed');
  },
);
