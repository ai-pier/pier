import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { createPierHub, type HubAuthPolicy } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { connection } from '../apps/daemon/src/device-wire.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import { editorRawValue } from './fixtures/editor.ts';
import {
  TerminalClient,
  createTerminalPlugin,
  type TerminalChunkEvent,
  type TerminalPluginOptions,
  type TerminalReadyEvent,
} from '../plugins/terminal/src/index.ts';

const run = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');
const terminalPluginEntry = resolve('plugins/terminal/src/index.ts');

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const WsClient = daemonRequire('ws') as new (
  address: string,
  options?: { headers?: Record<string, string> },
) => WsSocketLike;

interface WsSocketLike {
  readyState: number;
  send(data: string | Buffer | Uint8Array, options?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitFor(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  label = 'condition',
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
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
  options: {
    stateDir: string;
    port: number;
    env?: Record<string, string>;
  },
): Promise<{ child: ChildProcess; baseUrl: string; token: string }> {
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cliEntry, 'serve'], {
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
    20_000,
    `pier serve ready on ${baseUrl}`,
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
      /* unexpected-response already handles rejection status */
    });
  });
}

interface TerminalWsCollector {
  ws: WsSocketLike;
  ready: TerminalReadyEvent | undefined;
  controlMessages: Array<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
  text(): string;
  sendInput(text: string): void;
  sendControl(msg: Record<string, unknown>): void;
  close(): void;
}

async function openTerminalWs(
  url: string,
  headers?: Record<string, string>,
): Promise<TerminalWsCollector> {
  const ws = await new Promise<WsSocketLike>((resolveWs, reject) => {
    const sock = new WsClient(url, { headers });
    sock.once('open', () => resolveWs(sock));
    sock.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
      const code = res.statusCode ?? 0;
      res.resume();
      sock.terminate();
      reject(new Error(`Unexpected HTTP status ${code} for ${url}`));
    });
    sock.once('error', reject);
  });

  const chunks: Buffer[] = [];
  const controlMessages: Array<Record<string, unknown>> = [];
  let ready: TerminalReadyEvent | undefined;

  ws.on('message', (raw: Buffer | string, isBinary: boolean) => {
    if (isBinary) {
      chunks.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
      return;
    }
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      controlMessages.push(parsed);
      if (parsed.type === 'ready') {
        ready = parsed as unknown as TerminalReadyEvent;
      }
    } catch {
      /* ignore */
    }
  });

  const closed = new Promise<{ code: number; reason: string }>((resolveClose) => {
    ws.once('close', (code: number, reason: Buffer) => {
      resolveClose({ code, reason: reason?.toString('utf8') ?? '' });
    });
  });

  return {
    ws,
    get ready() {
      return ready;
    },
    controlMessages,
    closed,
    text() {
      return Buffer.concat(chunks).toString('utf8');
    },
    sendInput(text: string) {
      ws.send(Buffer.from(text, 'utf8'), { binary: true });
    },
    sendControl(msg: Record<string, unknown>) {
      ws.send(JSON.stringify(msg), { binary: false });
    },
    close() {
      ws.close(1000, 'test close');
    },
  };
}

/** Connect a simulated legacy DeviceNode that does NOT announce `plugins` or `capabilities`. */
async function connectLegacySimulatedNode(
  t: TestContext,
  hubOriginUrl: string,
  pairCode: string,
): Promise<{ deviceId: string; close(): void }> {
  const deviceId = randomUUID();
  const deviceToken = randomBytes(32).toString('base64url');
  const pairRes = await fetch(hubOriginUrl + '/api/device-pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: pairCode,
      deviceId,
      name: 'Legacy Node v0.10',
      token: deviceToken,
    }),
  });
  assert.equal(pairRes.status, 200);
  const { hubId } = (await pairRes.json()) as { hubId: string };

  const wsUrl = hubOriginUrl.replace(/^http/, 'ws') + '/api/device-link';
  let rpc: ReturnType<typeof connection> | undefined;
  let readyResolve!: () => void;
  let readyReject!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    readyReject = rejectReady;
  });

  const socket = new WsClient(wsUrl, {
    headers: {
      Authorization: 'Bearer ' + deviceToken,
      'X-Pier-Device': deviceId,
    },
  });
  socket.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
    const code = res.statusCode ?? 0;
    res.resume();
    socket.terminate();
    readyReject(new Error(`Legacy node unexpected HTTP ${code}`));
  });
  socket.once('error', (err: Error) => readyReject(err));
  socket.once('open', () => {
    rpc = connection(socket as never);
    rpc.onRequest('identity', async () => ({
      deviceId,
      hubId,
      version: 1,
      platform: 'linux/x64',
      nodeVersion: 'v22.0.0',
      historyWindows: true,
    }));
    rpc.onRequest('list', async () => ({ sessions: [], issues: [] }));
    rpc.onNotification('ready', () => readyResolve());
    rpc.listen();
  });

  const close = () => {
    rpc?.dispose();
    socket.terminate();
  };
  t.after(close);
  await Promise.race([
    readyPromise,
    delay(5_000).then(() => {
      throw new Error('Legacy node failed to reach ready state');
    }),
  ]);
  return { deviceId, close };
}

interface SseCollector {
  ready: TerminalReadyEvent | undefined;
  chunks: TerminalChunkEvent[];
  exited: { exitCode: number | null; signal: string | null } | undefined;
  text(): string;
  close(): void;
  done: Promise<void>;
}

function openTerminalSse(url: string, headers: Record<string, string>): SseCollector {
  const controller = new AbortController();
  const state: {
    ready?: TerminalReadyEvent;
    chunks: TerminalChunkEvent[];
    exited?: { exitCode: number | null; signal: string | null };
  } = { chunks: [] };

  const done = (async () => {
    const res = await fetch(url, {
      headers: { Accept: 'text/event-stream', ...headers },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`SSE HTTP ${res.status}`);
    }
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let eventName = 'message';
    let dataLines: string[] = [];
    const flush = () => {
      if (!dataLines.length) {
        eventName = 'message';
        return;
      }
      const raw = dataLines.join('\n');
      const ev = eventName;
      eventName = 'message';
      dataLines = [];
      if (ev === 'ready') state.ready = JSON.parse(raw) as TerminalReadyEvent;
      else if (ev === 'data') state.chunks.push(JSON.parse(raw) as TerminalChunkEvent);
      else if (ev === 'exit')
        state.exited = JSON.parse(raw) as { exitCode: number | null; signal: string | null };
    };
    try {
      while (!controller.signal.aborted) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n');
        while (idx >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line === '') flush();
          else if (!line.startsWith(':')) {
            const colon = line.indexOf(':');
            const field = colon >= 0 ? line.slice(0, colon) : line;
            const val = colon >= 0 ? line.slice(colon + 1).replace(/^ /, '') : '';
            if (field === 'event') eventName = val;
            else if (field === 'data') dataLines.push(val);
          }
          idx = buf.indexOf('\n');
        }
      }
      flush();
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }
  })();

  return {
    get ready() {
      return state.ready;
    },
    get chunks() {
      return state.chunks;
    },
    get exited() {
      return state.exited;
    },
    text() {
      return state.chunks.map((c) => c.data).join('');
    },
    close() {
      controller.abort();
    },
    done: done.catch(() => {}),
  };
}

function createFixtureAdapter(cwd: string, filesDir: string, htmlFile: string) {
  let sendCount = 0;
  const session: NativeSession = {
    nativeId: 'term-main-1',
    cwd,
    title: '终端与产物联调会话',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== session.nativeId) throw new PierError('session_not_found', 'Not found', 404);
      return session;
    },
    async read() {
      return {
        session,
        access: { mode: 'reply' },
        messages: [
          { id: 'm1', turnId: 't1', role: 'user', text: '生成预览页面并准备终端验证' },
          {
            id: 'm2',
            turnId: 't1',
            role: 'assistant',
            text: `已输出产物：[demo.html](${pathToFileURL(htmlFile).href})，工作目录已就绪。`,
          },
        ],
      };
    },
    async send() {
      sendCount += 1;
      return { nativeId: session.nativeId };
    },
  };
  return {
    session,
    adapter,
    filesDir,
    getSendCount: () => sendCount,
  };
}

test('base packages keep zero terminal-plugin coupling (only builtinPluginAliases in plugins.ts)', async () => {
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
          /plugin-terminal|\/plugins\/terminal|createTerminalPlugin|TerminalManager/i.test(line),
        );
      if (dir === 'apps/daemon/src' && file === 'plugins.ts') {
        assert.deepEqual(
          lines.map((line) => line.trim()),
          ["terminal: '@ai-pier/plugin-terminal',"],
        );
      } else {
        assert.equal(lines.length, 0, path);
      }
    }
  }
});

test(
  'terminal plugin server E2E: local isomorphic node() PTY pwd/echo, Ctrl+C SIGINT, resize, scrollback replay, process reaping, limits, idle timeout, and multi-tenant/Share 403 isolation',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-term-e2e-'));
    const stateDir = join(root, 'state');
    const workDir = join(root, 'workspace');
    const subDir = join(workDir, 'sub');
    const outsideDir = join(root, 'outside');
    const htmlFile = join(workDir, 'demo.html');
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(subDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ]);
    await writeFile(htmlFile, '<h1>Demo</h1>');
    const realWorkDir = await realpath(workDir);
    t.after(() => rm(root, { recursive: true, force: true }));

    let allowBobManageAlice = false;
    const policy: HubAuthPolicy = {
      async resolvePrincipal(req) {
        const auth = req.headers.authorization;
        if (auth === 'Bearer alice-token') return { id: 'alice', role: 'user' };
        if (auth === 'Bearer bob-token') return { id: 'bob', role: 'user' };
        return undefined;
      },
      async authorizeResource(principal, action, ctx) {
        // This fixture models a policy that admits alice/bob to the hub's own
        // device; terminal RESOURCE ownership is still isolated below. The
        // device-level deny case lives in terminal-device-acl.test.ts.
        if (ctx.resourceType === 'device' && action === 'write') {
          return principal.id === 'alice' || principal.id === 'bob';
        }
        return (
          allowBobManageAlice &&
          principal.id === 'bob' &&
          action === 'manage' &&
          ctx.pluginId === 'terminal' &&
          ctx.resourceType === 'terminal' &&
          ctx.ownerId === 'alice'
        );
      },
    };

    const { adapter } = createFixtureAdapter(workDir, workDir, htmlFile);
    const pluginOpts: TerminalPluginOptions = {
      maxSessionsPerUser: 2,
      allowedRoots: [workDir],
      shell: '/bin/sh',
    };
    const hub = await createPierHub({
      stateDir,
      policy,
      bindings: [{ source: 'fixture', adapter }],
      plugins: [createTerminalPlugin(pluginOpts)],
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();

    const admin = new PierClient({ baseUrl, token: hub.masterToken });
    const adminTerm = new TerminalClient(admin);
    const alice = new TerminalClient(new PierClient({ baseUrl, token: 'alice-token' }));
    const bob = new TerminalClient(new PierClient({ baseUrl, token: 'bob-token' }));

    const listedSessions = await admin.list();
    const sessionId = listedSessions.sessions[0]!.id;

    // 0. Devices & shells discovery via node()
    const devices = await adminTerm.listDevices();
    const localDevice = devices.find((d) => d.local);
    assert.ok(localDevice);
    assert.equal(localDevice.online, true);
    assert.equal(localDevice.hasTerminalPlugin, true);
    assert.ok(localDevice.methods.includes('listShells'));
    assert.ok(localDevice.methods.includes('createPty'));
    assert.ok(localDevice.methods.includes('resizePty'));
    assert.ok(localDevice.methods.includes('closePty'));
    assert.ok(localDevice.streams.includes('terminal-pty'));

    const shellsInfo = await adminTerm.listShells();
    assert.equal(shellsInfo.deviceId, localDevice.id);
    assert.equal(shellsInfo.defaultShell, '/bin/sh');
    assert.ok(shellsInfo.shells.length >= 1);

    // 1. Validate directory and session boundaries
    await assert.rejects(() => adminTerm.createSession({ cwd: join(workDir, 'does-not-exist') }), {
      status: 400,
    });
    await assert.rejects(() => adminTerm.createSession({ cwd: htmlFile }), { status: 400 });
    await assert.rejects(() => adminTerm.createSession({ cwd: outsideDir }), { status: 403 });
    await assert.rejects(() => adminTerm.createSession({ sessionId: 'missing-session-id' }), {
      status: 404,
    });

    // 2. Start terminal bound to sessionId & verify reuse + wsTicket
    const created = await adminTerm.createSession({ sessionId, cols: 90, rows: 24 });
    assert.equal(created.reused, false);
    assert.equal(created.terminal.cwd, realWorkDir);
    assert.equal(created.terminal.deviceId, localDevice.id);
    assert.equal(created.terminal.status, 'running');
    assert.ok(created.streamToken.length > 20);
    assert.ok(created.wsTicket && created.wsTicket.length > 20);
    const termId = created.terminal.id;

    const reused = await adminTerm.createSession({ sessionId });
    assert.equal(reused.reused, true);
    assert.equal(reused.terminal.id, termId);

    // 3. Open SSE stream (via streamToken), execute pwd + echo + resize + Ctrl+C on sleep 30
    const sse = openTerminalSse(
      `${baseUrl}/api/plugins/terminal/sessions/${encodeURIComponent(termId)}/stream`,
      { Authorization: `Bearer ${created.streamToken}` },
    );
    t.after(() => sse.close());
    await waitFor(() => Boolean(sse.ready), 5000, 'SSE ready');
    assert.equal(sse.ready!.termId, termId);

    await adminTerm.sendInput(termId, 'pwd\r');
    await waitFor(() => sse.text().includes(realWorkDir), 5000, 'pwd output');

    await adminTerm.sendInput(termId, 'echo PIER_TERM_OK_123\r');
    await waitFor(() => sse.text().includes('PIER_TERM_OK_123'), 5000, 'echo output');

    // Capture shell PID for later process-reaping verification
    await adminTerm.sendInput(termId, 'echo "SHPID=$$"\r');
    await waitFor(() => /SHPID=\d+/.test(sse.text()), 5000, 'shell pid');
    const shPidMatch = sse.text().match(/SHPID=(\d+)/);
    assert.ok(shPidMatch);
    const shellPid = Number(shPidMatch[1]);
    assert.equal(isPidAlive(shellPid), true);

    // Resize PTY and verify kernel TTY winsize updates when using python-pty
    const resized = await adminTerm.resize(termId, 118, 34);
    assert.deepEqual(resized, { ok: true, cols: 118, rows: 34 });
    if (created.terminal.backend === 'python-pty') {
      await adminTerm.sendInput(termId, 'stty size\r');
      await waitFor(() => sse.text().includes('34 118'), 5000, 'stty resized winsize');
    }

    // Run sleep 30 and interrupt via Ctrl+C (\x03)
    const ctrlCStart = Date.now();
    await adminTerm.sendInput(termId, 'sleep 30\r');
    await delay(200);
    await adminTerm.sendInput(termId, '\x03');
    await delay(150);
    await adminTerm.sendInput(termId, 'echo AFTER_CTRL_C_OK\r');
    await waitFor(() => sse.text().includes('AFTER_CTRL_C_OK'), 5000, 'Ctrl+C recovery');
    assert.ok(
      Date.now() - ctrlCStart < 10_000,
      'sleep 30 must be interrupted immediately by Ctrl+C',
    );

    // Verify scrollback replay on a fresh SSE subscriber (authenticated via admin Bearer token)
    const replaySse = openTerminalSse(
      `${baseUrl}/api/plugins/terminal/sessions/${encodeURIComponent(termId)}/stream`,
      { Authorization: `Bearer ${hub.masterToken}` },
    );
    t.after(() => replaySse.close());
    await waitFor(() => replaySse.text().includes('PIER_TERM_OK_123'), 5000, 'scrollback replay');
    replaySse.close();

    // Verify streamToken CANNOT be used on write/delete endpoints
    const streamTokenClient = new PierClient({ baseUrl, token: created.streamToken });
    await assert.rejects(
      () =>
        streamTokenClient.requestJson(`/api/plugins/terminal/sessions/${termId}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: 'id\r' }),
        }),
      { status: 401 },
    );
    await assert.rejects(
      () =>
        streamTokenClient.requestJson(`/api/plugins/terminal/sessions/${termId}`, {
          method: 'DELETE',
        }),
      { status: 401 },
    );

    // 4. External password Share & SessionGrant (both read-only and reply) MUST be hard-rejected with 403
    const share = await admin.createSessionShare(sessionId, {
      password: 'share-secret-pass',
      mode: 'reply',
    });
    const shareLoginRes = await fetch(`${baseUrl}/api/shares/${share.id}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ password: 'share-secret-pass' }),
    });
    assert.equal(shareLoginRes.status, 200);
    const shareToken = ((await shareLoginRes.json()) as { token: string }).token;
    const roGrant = await hub.issueSessionGrant(sessionId, { mode: 'read-only' });
    const rwGrant = await hub.issueSessionGrant(sessionId, { mode: 'reply' });

    const wsBase = baseUrl.replace(/^http/, 'ws') + '/api/plugins/terminal/ws';
    for (const guestToken of [shareToken, roGrant.token, rwGrant.token]) {
      const guest = new PierClient({ baseUrl, token: guestToken });
      await assert.rejects(() => guest.requestJson('/api/plugins/terminal/devices'), {
        status: 403,
      });
      await assert.rejects(() => guest.requestJson('/api/plugins/terminal/shells'), {
        status: 403,
      });
      await assert.rejects(() => guest.requestJson('/api/plugins/terminal/sessions'), {
        status: 403,
      });
      await assert.rejects(
        () =>
          guest.requestJson('/api/plugins/terminal/sessions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cwd: workDir }),
          }),
        { status: 403 },
      );
      await assert.rejects(
        () =>
          guest.requestJson(`/api/plugins/terminal/sessions/${termId}/ws-ticket`, {
            method: 'POST',
          }),
        { status: 403 },
      );
      await assert.rejects(
        () =>
          guest.requestJson(`/api/plugins/terminal/sessions/${termId}/input`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: 'echo nope\r' }),
          }),
        { status: 403 },
      );
      await assert.rejects(
        () =>
          guest.requestJson(`/api/plugins/terminal/sessions/${termId}/resize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cols: 80, rows: 24 }),
          }),
        { status: 403 },
      );
      await assert.rejects(
        () => guest.requestJson(`/api/plugins/terminal/sessions/${termId}`, { method: 'DELETE' }),
        { status: 403 },
      );
      const streamRes = await fetch(
        `${baseUrl}/api/plugins/terminal/sessions/${encodeURIComponent(termId)}/stream`,
        { headers: { Authorization: `Bearer ${guestToken}` } },
      );
      assert.equal(streamRes.status, 403);
      const wsGuest = await connectWsExpectStatus(`${wsBase}?ticket=${created.wsTicket}`, {
        Origin: baseUrl,
        Authorization: `Bearer ${guestToken}`,
      });
      assert.equal(wsGuest.status, 403);
    }

    // Unauthenticated call returns 401
    const unauthRes = await fetch(`${baseUrl}/api/plugins/terminal/sessions`);
    assert.equal(unauthRes.status, 401);

    // 5. Multi-tenant isolation: alice vs bob
    const aliceCreated = await alice.createSession({ cwd: subDir, reuse: false });
    assert.equal(aliceCreated.terminal.ownerId, 'alice');
    assert.equal((await alice.listSessions()).length, 1);

    // Bob cannot see, stream, input, resize, mint ticket, delete Alice's terminal, nor spoof ownerId
    assert.deepEqual(await bob.listSessions(), []);
    await assert.rejects(() => bob.getSession(aliceCreated.terminal.id), { status: 403 });
    await assert.rejects(() => bob.sendInput(aliceCreated.terminal.id, 'id\r'), { status: 403 });
    await assert.rejects(() => bob.resize(aliceCreated.terminal.id, 80, 24), { status: 403 });
    await assert.rejects(() => bob.closeSession(aliceCreated.terminal.id), { status: 403 });
    await assert.rejects(() => bob.issueStreamToken(aliceCreated.terminal.id), { status: 403 });
    await assert.rejects(() => bob.issueWsTicket(aliceCreated.terminal.id), { status: 403 });
    await assert.rejects(() => bob.createSession({ cwd: subDir, ownerId: 'alice' }), {
      status: 403,
    });
    const bobStreamRes = await fetch(
      `${baseUrl}/api/plugins/terminal/sessions/${encodeURIComponent(aliceCreated.terminal.id)}/stream`,
      { headers: { Authorization: 'Bearer bob-token' } },
    );
    assert.equal(bobStreamRes.status, 403);

    // When Hub authorizeResource grants Bob manage access, Bob can inspect Alice's terminal
    allowBobManageAlice = true;
    const bobVisible = await bob.listSessions();
    assert.equal(bobVisible.length, 1);
    assert.equal(bobVisible[0]!.id, aliceCreated.terminal.id);
    allowBobManageAlice = false;

    // 6. Per-user concurrency limit (maxSessionsPerUser = 2)
    const aliceSecond = await alice.createSession({ cwd: subDir, reuse: false });
    await assert.rejects(() => alice.createSession({ cwd: subDir, reuse: false }), { status: 429 });
    await alice.closeSession(aliceCreated.terminal.id);
    await alice.closeSession(aliceSecond.terminal.id);

    // 7. Spawn a blocking child sleep inside admin's terminal, then DELETE and assert ZERO survivor processes (< 1s)
    await adminTerm.sendInput(termId, 'sleep 30 & echo "CHILDPID=$!"; wait\r');
    await waitFor(() => /CHILDPID=\d+/.test(sse.text()), 5000, 'child sleep pid');
    const childPid = Number(sse.text().match(/CHILDPID=(\d+)/)![1]);
    assert.equal(isPidAlive(childPid), true);

    const closeStart = performance.now();
    const closed = await adminTerm.closeSession(termId);
    assert.deepEqual(closed, { closed: true, termId });
    sse.close();

    await waitFor(
      () => !isPidAlive(shellPid) && !isPidAlive(childPid),
      1000,
      'process group reaped within 1s',
    );
    t.diagnostic(
      `[reap] local closeSession reaped shell+child in ${(performance.now() - closeStart).toFixed(1)}ms`,
    );
    assert.equal(isPidAlive(shellPid), false, 'shell process must be reaped');
    assert.equal(isPidAlive(childPid), false, 'child sleep process must be reaped');

    // 8. Verify idle timeout reclamation in an isolated Hub
    const idleState = join(root, 'idle-state');
    await mkdir(idleState, { recursive: true, mode: 0o700 });
    const idleHub = await createPierHub({
      stateDir: idleState,
      plugins: [createTerminalPlugin({ idleTimeoutMs: 300, shell: '/bin/sh' })],
    });
    t.after(() => idleHub.close());
    const idleUrl = await idleHub.listen();
    const idleClient = new TerminalClient(
      new PierClient({ baseUrl: idleUrl, token: idleHub.masterToken }),
    );
    const idleTerm = await idleClient.createSession({ cwd: workDir, reuse: false });
    await waitFor(
      async () => (await idleClient.listSessions()).length === 0,
      5000,
      'idle terminal reaped',
    );
    if (idleTerm.terminal.pid) {
      await waitFor(() => !isPidAlive(idleTerm.terminal.pid!), 2000, 'idle bridge pid reaped');
    }
  },
);

test(
  'dual-process cross-device E2E (Hub + real remote DeviceNode): node() RPC, openDeviceStream terminal-pty WS bridge, resize, one-time ticket anti-replay, WS-close & node-disconnect <1s 0-orphan cleanup',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-term-xdev-'));
    const hubStateDir = join(root, 'hub-state');
    const nodeStateDir = join(root, 'node-state');
    const remoteWorkDir = join(root, 'remote-workspace');
    const remoteOutsideDir = join(root, 'remote-outside');
    await Promise.all([
      mkdir(hubStateDir, { recursive: true, mode: 0o700 }),
      mkdir(nodeStateDir, { recursive: true, mode: 0o700 }),
      mkdir(remoteWorkDir, { recursive: true }),
      mkdir(remoteOutsideDir, { recursive: true }),
    ]);
    const realRemoteWorkDir = await realpath(remoteWorkDir);
    t.after(() => rm(root, { recursive: true, force: true }));

    // Configure the remote DeviceNode to load @ai-pier/plugin-terminal via plugins.json
    await writeFile(
      join(nodeStateDir, 'plugins.json'),
      JSON.stringify([
        {
          id: 'terminal',
          module: terminalPluginEntry,
          options: { shell: '/bin/sh', allowedRoots: [remoteWorkDir] },
        },
      ]),
    );

    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'Central Hub',
      plugins: [createTerminalPlugin({ shell: '/bin/sh' })],
      policy: {
        resolvePrincipal(req) {
          const user = req.headers['x-test-user'];
          if (typeof user === 'string' && user.trim()) {
            return { id: user.trim(), role: 'user' as const };
          }
          return undefined;
        },
      },
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const adminTerm = new TerminalClient(hubApi);

    // 1. Start a REAL second OS process (`pier serve`) and pair it as a remote DeviceNode owned by 'alice'.
    const nodePort = await freePort();
    const remoteProc = await spawnPierServe(t, {
      stateDir: nodeStateDir,
      port: nodePort,
    });
    const nodeLocalApi = new PierClient({ baseUrl: remoteProc.baseUrl, token: remoteProc.token });
    const pairAlice = await hub.issuePairCode({ ownerId: 'alice', origin: hubUrl });
    await nodeLocalApi.pairDeviceWithCode({
      origin: hubUrl,
      code: pairAlice.code,
      name: 'Remote Linux Devbox',
    });
    const remoteDeviceId = (await nodeLocalApi.devices()).id;
    await waitFor(() => hub.hub.online(remoteDeviceId), 15_000, 'remote DeviceNode online');

    // 2. Connect a simulated legacy DeviceNode without plugins/capabilities.
    const legacyPair = await hub.issuePairCode({ ownerId: 'bob', origin: hubUrl });
    const legacyNode = await connectLegacySimulatedNode(t, hubUrl, legacyPair.code);
    await waitFor(() => hub.hub.online(legacyNode.deviceId), 10_000, 'legacy node online');

    // 3. Verify devices & shells discovery across local Hub, remote DeviceNode, and legacy node.
    const devices = await adminTerm.listDevices();
    const localDev = devices.find((d) => d.id === hub.hubId);
    const remoteDev = devices.find((d) => d.id === remoteDeviceId);
    const legacyDev = devices.find((d) => d.id === legacyNode.deviceId);
    assert.ok(localDev?.local && localDev.online && localDev.hasTerminalPlugin);
    assert.ok(remoteDev && !remoteDev.local && remoteDev.online && remoteDev.hasTerminalPlugin);
    assert.equal(remoteDev.name, 'Remote Linux Devbox');
    assert.ok(legacyDev && !legacyDev.local && legacyDev.online && !legacyDev.hasTerminalPlugin);

    const remoteShells = await adminTerm.listShells({ deviceId: remoteDeviceId });
    assert.equal(remoteShells.deviceId, remoteDeviceId);
    assert.equal(remoteShells.defaultShell, '/bin/sh');
    assert.equal(remoteShells.defaultCwd, realRemoteWorkDir);

    // Legacy device returns structured 501 without crashing.
    await assert.rejects(() => adminTerm.listShells({ deviceId: legacyNode.deviceId }), {
      status: 501,
    });
    assert.equal(hub.hub.online(legacyNode.deviceId), true);

    // Remote allowedRoots enforced on remote Node.
    await assert.rejects(
      () =>
        adminTerm.createSession({
          deviceId: remoteDeviceId,
          cwd: remoteOutsideDir,
          reuse: false,
        }),
      { status: 403 },
    );

    // Multi-tenant cross-device isolation: bob CANNOT touch alice's remote device.
    const bobRes = await fetch(hubUrl + '/api/plugins/terminal/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'bob' },
      body: JSON.stringify({ deviceId: remoteDeviceId, cwd: remoteWorkDir }),
    });
    assert.equal(bobRes.status, 403);

    // 4. Create a remote PTY on the remote DeviceNode & test all WS security gates + anti-replay!
    const created = await adminTerm.createSession({
      deviceId: remoteDeviceId,
      cwd: remoteWorkDir,
      cols: 92,
      rows: 26,
      reuse: false,
    });
    assert.equal(created.terminal.deviceId, remoteDeviceId);
    assert.equal(created.terminal.cwd, realRemoteWorkDir);
    assert.equal(created.terminal.status, 'running');
    assert.ok(created.wsTicket && created.wsTicket.length > 20);

    const wsBase = hubUrl.replace(/^http/, 'ws') + '/api/plugins/terminal/ws';
    const shareGrant = await hub.issueSessionGrant('codex.000000000000000000000001.demo', {
      mode: 'reply',
    });

    // Malicious Origin -> 403 (does not consume ticket)
    const evilOrigin = await connectWsExpectStatus(`${wsBase}?ticket=${created.wsTicket}`, {
      Origin: 'https://evil.example',
    });
    assert.equal(evilOrigin.status, 403);

    // Origin: null -> 403 (does not consume ticket)
    const nullOrigin = await connectWsExpectStatus(`${wsBase}?ticket=${created.wsTicket}`, {
      Origin: 'null',
    });
    assert.equal(nullOrigin.status, 403);

    // Long-lived token in URL query -> 401
    const queryToken = await connectWsExpectStatus(
      `${wsBase}?token=${encodeURIComponent(hub.masterToken)}`,
      { Origin: hubUrl },
    );
    assert.equal(queryToken.status, 401);

    // External Share Token -> 403
    const shareWs = await connectWsExpectStatus(`${wsBase}?ticket=${created.wsTicket}`, {
      Origin: hubUrl,
      Authorization: 'Bearer ' + shareGrant.token,
    });
    assert.equal(shareWs.status, 403);

    // Missing ticket -> 401
    const noTicket = await connectWsExpectStatus(wsBase, { Origin: hubUrl });
    assert.equal(noTicket.status, 401);

    // Valid one-time ticket succeeds once!
    const termWs = await openTerminalWs(`${wsBase}?ticket=${created.wsTicket}`, {
      Origin: hubUrl,
    });
    await waitFor(() => Boolean(termWs.ready), 8_000, 'remote WS ready frame');
    assert.equal(termWs.ready!.termId, created.terminal.id);
    assert.equal(termWs.ready!.deviceId, remoteDeviceId);
    assert.equal(hub.hub.activeStreamCount(remoteDeviceId), 1);

    // Replaying the EXACT same one-time ticket MUST be rejected with 401!
    const replay = await connectWsExpectStatus(`${wsBase}?ticket=${created.wsTicket}`, {
      Origin: hubUrl,
    });
    assert.equal(replay.status, 401);

    // 5. Execute commands over binary WS frames -> measure WS echo RTT & verify resize + child PID!
    termWs.sendInput('pwd\r');
    await waitFor(() => termWs.text().includes(realRemoteWorkDir), 8_000, 'remote pwd');

    const rttStart = performance.now();
    termWs.sendInput('echo XDEV_RTT_OK_99\r');
    await waitFor(() => termWs.text().includes('XDEV_RTT_OK_99'), 8_000, 'remote echo');
    const wsEchoRttMs = performance.now() - rttStart;
    t.diagnostic(`[perf] remote cross-device WS echo RTT: ${wsEchoRttMs.toFixed(2)} ms`);

    // Resize via WS control frame and verify remote kernel PTY winsize updates!
    termWs.sendControl({ type: 'resize', cols: 124, rows: 36 });
    if (created.terminal.backend === 'python-pty') {
      await delay(80);
      termWs.sendInput('stty size\r');
      await waitFor(() => termWs.text().includes('36 124'), 8_000, 'remote stty resized winsize');
    }

    // Capture remote shell PID and a blocking child process (`sleep 30 &`)
    termWs.sendInput('sleep 30 & echo "RPID=$$ RCHILD=$!"\r');
    await waitFor(() => /RPID=\d+ RCHILD=\d+/.test(termWs.text()), 8_000, 'remote pids');
    const pidMatch = termWs.text().match(/RPID=(\d+) RCHILD=(\d+)/);
    assert.ok(pidMatch);
    const remoteShellPid = Number(pidMatch[1]);
    const remoteChildPid = Number(pidMatch[2]);
    assert.equal(isPidAlive(remoteShellPid), true);
    assert.equal(isPidAlive(remoteChildPid), true);

    // 6. Close client WS -> verify remote PTY & child process reaped in < 1s + 0 active streams + 0 sessions!
    const wsCloseStart = performance.now();
    termWs.close();
    await termWs.closed;
    await waitFor(
      () =>
        !isPidAlive(remoteShellPid) &&
        !isPidAlive(remoteChildPid) &&
        hub.hub.activeStreamCount(remoteDeviceId) === 0,
      1_000,
      'remote PTY reaped within 1s on WS close',
    );
    const wsCleanupMs = performance.now() - wsCloseStart;
    t.diagnostic(`[reap] remote WS close reaped shell+child in ${wsCleanupMs.toFixed(1)} ms`);
    assert.deepEqual(await adminTerm.listSessions(), []);

    // 7. Start a second remote PTY over WS, then abruptly SIGKILL the remote DeviceNode process ->
    //    verify Hub WS teardown + remote PTY & child process 0-orphan cleanup in < 1s!
    const created2 = await adminTerm.createSession({
      deviceId: remoteDeviceId,
      cwd: remoteWorkDir,
      reuse: false,
    });
    const ticket2 = await adminTerm.issueWsTicket(created2.terminal.id);
    assert.ok(ticket2.ttlMs <= 30_000);
    const termWs2 = await openTerminalWs(`${wsBase}?ticket=${ticket2.ticket}`, {
      Origin: hubUrl,
    });
    await waitFor(() => Boolean(termWs2.ready), 8_000, 'second remote WS ready');
    termWs2.sendInput('sleep 30 & echo "RPID2=$$ RCHILD2=$!"\r');
    await waitFor(() => /RPID2=\d+ RCHILD2=\d+/.test(termWs2.text()), 8_000, 'second remote pids');
    const pidMatch2 = termWs2.text().match(/RPID2=(\d+) RCHILD2=(\d+)/);
    assert.ok(pidMatch2);
    const remoteShellPid2 = Number(pidMatch2[1]);
    const remoteChildPid2 = Number(pidMatch2[2]);
    assert.equal(isPidAlive(remoteShellPid2), true);
    assert.equal(isPidAlive(remoteChildPid2), true);

    const killStart = performance.now();
    remoteProc.child.kill('SIGKILL');
    await Promise.race([
      termWs2.closed,
      delay(1_000).then(() => {
        throw new Error('Hub WS did not close within 1s after remote DeviceNode SIGKILL');
      }),
    ]);
    await waitFor(
      () =>
        !isPidAlive(remoteShellPid2) &&
        !isPidAlive(remoteChildPid2) &&
        hub.hub.activeStreamCount(remoteDeviceId) === 0 &&
        hub.hub.pendingStreamCount(remoteDeviceId) === 0,
      1_000,
      'remote PTY reaped within 1s on DeviceNode disconnect/SIGKILL',
    );
    const disconnectCleanupMs = performance.now() - killStart;
    t.diagnostic(
      `[reap] remote SIGKILL teardown: ws+tunnel+shell+child reaped in ${disconnectCleanupMs.toFixed(1)} ms`,
    );
    assert.deepEqual(await adminTerm.listSessions(), []);
  },
);

test(
  'CLI (pier terminal devices|shells|list|close), Skill print, and packed tarball install work end-to-end',
  { timeout: 180_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-term-cli-'));
    const stateDir = join(root, 'state');
    const workDir = join(root, 'work');
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(workDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const version = process.env.PIER_PACKAGE_VERSION ?? '0.1.0';
    const archive = resolve(`dist/packages/ai-pier-plugin-terminal-${version}.tgz`);
    if (!existsSync(archive)) {
      await run(process.execPath, [resolve('scripts/build-distributions.mjs')], {
        signal: t.signal,
      });
    }
    assert.equal(existsSync(archive), true, `Expected packed tarball at ${archive}`);

    const baseEnv = {
      ...process.env,
      HOME: join(root, 'home'),
      PIER_STATE_DIR: stateDir,
    };
    const pier = async (args: string[], extraEnv: Record<string, string> = {}) =>
      (await run(process.execPath, [cliEntry, ...args], { env: { ...baseEnv, ...extraEnv } }))
        .stdout;

    await pier(['plugin', 'add', archive]);
    const plugins = await loadServerPlugins(stateDir, baseEnv);
    assert.equal(plugins.length, 1);
    assert.equal(plugins[0]!.id, 'terminal');
    assert.equal(typeof plugins[0]!.node, 'function');
    assert.match(await pier(['skill', 'print']), /pier terminal list/);
    assert.match(await pier(['terminal', '--help']), /devices[\s\S]*shells[\s\S]*list[\s\S]*close/);

    const hub = await createPierHub({ stateDir, plugins });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();
    const port = new URL(baseUrl).port;

    const devicesOut = JSON.parse(await pier(['terminal', 'devices'], { PIER_PORT: port })) as {
      devices: Array<{ id: string; local: boolean; hasTerminalPlugin: boolean }>;
    };
    assert.equal(devicesOut.devices.length, 1);
    assert.equal(devicesOut.devices[0]!.hasTerminalPlugin, true);

    const shellsOut = JSON.parse(await pier(['terminal', 'shells'], { PIER_PORT: port })) as {
      shells: Array<{ path: string }>;
    };
    assert.ok(shellsOut.shells.length >= 1);

    const api = new TerminalClient(new PierClient({ baseUrl, token: hub.masterToken }));
    const created = await api.createSession({ cwd: workDir, reuse: false });

    const listed = JSON.parse(await pier(['terminal', 'list'], { PIER_PORT: port })) as {
      terminals: Array<{ id: string; cwd: string }>;
    };
    assert.equal(listed.terminals.length, 1);
    assert.equal(listed.terminals[0]!.id, created.terminal.id);

    const closed = JSON.parse(
      await pier(['terminal', 'close', created.terminal.id], { PIER_PORT: port }),
    ) as { closed: boolean; termId: string };
    assert.deepEqual(closed, { closed: true, termId: created.terminal.id });

    const afterClose = JSON.parse(await pier(['terminal', 'list'], { PIER_PORT: port })) as {
      terminals: unknown[];
    };
    assert.deepEqual(afterClose.terminals, []);

    await pier(['plugin', 'remove', archive]);
  },
);

test(
  'Playwright E2E: xterm.js + FitAddon WS terminal renders colors, sends output to composer draft without auto-sending, keeps live shell across preview switch (keepMounted), and renders 390px mobile quick keys cleanly in light/dark',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-term-web-'));
    const stateDir = join(root, 'state');
    const workDir = join(root, 'project');
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(workDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const htmlFile = join(workDir, 'demo.html');
    await writeFile(
      htmlFile,
      '<!doctype html><html><body style="font-family:sans-serif;padding:16px"><h1>Artifact Preview OK</h1></body></html>',
    );
    const realWorkDir = await realpath(workDir);

    const fixture = createFixtureAdapter(workDir, workDir, htmlFile);
    const hub = await createPierHub({
      stateDir,
      name: 'MacBook Pro Hub',
      bindings: [{ source: 'fixture', adapter: fixture.adapter }],
      plugins: [createTerminalPlugin({ shell: '/bin/sh' })],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();

    const screenshotDir = process.env.PIER_TERM_SCREENSHOTS_DIR;
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(hub.masterToken));
    await page.locator('[data-testid="session-row"]', { hasText: '终端与产物联调会话' }).click();
    await page.getByTestId('thread-title').getByText('终端与产物联调会话').waitFor();

    // 1. Open Terminal tab via workbench.sidePane plugin trigger and measure first-open latency!
    const trigger = page.locator(
      '[data-testid="plugin-sidepane-trigger"][data-sidepane-tab="terminal"]',
    );
    await trigger.waitFor();
    const openStart = performance.now();
    await trigger.click();

    const sidePane = page.getByTestId('pier-side-pane');
    const termPane = sidePane.getByTestId('pier-terminal-pane');
    await termPane.waitFor();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="pier-terminal-pane"]')
          ?.getAttribute('data-status') === 'running' &&
        Boolean(
          document.querySelector('[data-testid="terminal-output"] .xterm-screen .xterm-rows'),
        ),
    );
    const firstOpenMs = performance.now() - openStart;
    t.diagnostic(
      `[perf] Playwright terminal first-open to running xterm WS: ${firstOpenMs.toFixed(1)} ms`,
    );

    assert.equal(await termPane.getAttribute('data-xterm'), 'true');
    assert.equal(await termPane.getAttribute('data-transport'), 'ws');
    const initialTermId = await termPane.getAttribute('data-term-id');
    assert.ok(initialTermId && initialTermId.startsWith('term-'));

    // Device selector shows local Hub device
    const deviceSelect = sidePane.getByTestId('terminal-device-select');
    await deviceSelect.waitFor();
    assert.match(await deviceSelect.innerText(), /MacBook Pro Hub/);

    // 2. Focus real xterm.js canvas and type interactive commands (pwd, env var, 16/256/truecolor ANSI)
    const xtermArea = sidePane.getByTestId('terminal-output');
    await xtermArea.click();
    await page.keyboard.type('pwd');
    await page.keyboard.press('Enter');
    await delay(200);
    await page.keyboard.type('export PIER_KEEP=STILL_MOUNTED_777 && echo PIER_XTERM_OK_123');
    await page.keyboard.press('Enter');
    await delay(200);
    await page.keyboard.type(
      "printf '\\033[1;32mANSI_GREEN\\033[0m \\033[38;5;208mANSI_256\\033[0m \\033[38;2;56;189;248mTRUECOLOR\\033[0m\\n'",
    );
    await page.keyboard.press('Enter');
    await delay(250);

    // 3. Click "发送到输入框" -> verify composer draft receives rendered terminal output & NEVER auto-sends!
    const sendToComposerBtn = sidePane.getByTestId('terminal-send-to-composer');
    await sendToComposerBtn.click();
    const replyInput = page.getByTestId('reply-input');
    await waitFor(
      async () => {
        const val = await editorRawValue(replyInput);
        return (
          val.includes(realWorkDir) &&
          val.includes('PIER_XTERM_OK_123') &&
          val.includes('ANSI_GREEN') &&
          val.includes('ANSI_256') &&
          val.includes('TRUECOLOR')
        );
      },
      8_000,
      'composer draft contains xterm output',
    );
    assert.equal(fixture.getSendCount(), 0, 'appendComposerContext MUST NEVER auto-send');

    // Verify Copy button works cleanly
    await sidePane.getByTestId('terminal-copy').click();

    // Verify Desktop Light layout has zero horizontal overflow
    const desktopMetrics = await page.evaluate(() => {
      const pane = document.querySelector('[data-testid="pier-terminal-pane"]') as HTMLElement;
      return {
        paneScrollW: pane.scrollWidth,
        paneClientW: pane.clientWidth,
        docScrollW: document.documentElement.scrollWidth,
        docClientW: document.documentElement.clientWidth,
      };
    });
    assert.ok(
      desktopMetrics.paneScrollW <= desktopMetrics.paneClientW + 1,
      `Desktop terminal horizontal overflow: ${JSON.stringify(desktopMetrics)}`,
    );

    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-light.png') });
    }

    // Toggle Dark theme -> verify live theme sync on terminal pane & capture Desktop Dark
    const darkToggle = page.locator(
      'button.rail-btn[aria-label*="深色"], button.rail-btn[aria-label*="dark" i]',
    );
    await darkToggle.click();
    await waitFor(
      async () => (await termPane.getAttribute('data-pier-theme')) === 'dark',
      5_000,
      'terminal switched to dark theme',
    );
    await delay(150);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-dark.png') });
    }

    // Switch back to Light theme before testing keepMounted tab switch on desktop
    const lightToggle = page.locator(
      'button.rail-btn[aria-label*="浅色"], button.rail-btn[aria-label*="light" i]',
    );
    await lightToggle.click();
    await waitFor(
      async () => (await termPane.getAttribute('data-pier-theme')) === 'light',
      5_000,
      'terminal switched back to light theme',
    );

    // 4. Click file:// artifact chip -> switches side pane to demo.html preview while keeping Terminal keepMounted!
    await page.getByTestId('file-link-chip').filter({ hasText: 'demo.html' }).click();
    await sidePane
      .frameLocator('[data-testid="artifact-html-iframe"]')
      .getByRole('heading', { name: 'Artifact Preview OK' })
      .waitFor();

    const hiddenTermPanel = sidePane.locator(
      '[data-testid="side-pane-panel"][data-keep-mounted="true"]',
    );
    assert.equal(await hiddenTermPanel.count(), 1);
    assert.equal(await hiddenTermPanel.isHidden(), true);

    // 5. Switch back to Terminal tab -> verify same termId & live shell variable preserved!
    await sidePane
      .getByTestId('side-pane-tab')
      .filter({ hasText: /终端|Terminal/ })
      .getByRole('tab')
      .click();
    await termPane.waitFor({ state: 'visible' });
    assert.equal(await termPane.getAttribute('data-term-id'), initialTermId);

    await xtermArea.click();
    await page.keyboard.type('echo "VAR=$PIER_KEEP"');
    await page.keyboard.press('Enter');
    await delay(200);
    await sendToComposerBtn.click();
    await waitFor(
      async () => (await editorRawValue(replyInput)).includes('VAR=STILL_MOUNTED_777'),
      6_000,
      'live shell variable preserved after keepMounted tab switch',
    );
    assert.equal(fixture.getSendCount(), 0);

    // 6. Test Ctrl+C button on sleep 30
    await xtermArea.click();
    await page.keyboard.type('sleep 30');
    await page.keyboard.press('Enter');
    await delay(200);
    await sidePane.getByTestId('terminal-ctrl-c').click();
    await delay(150);
    await xtermArea.click();
    await page.keyboard.type('echo UI_CTRL_C_DONE');
    await page.keyboard.press('Enter');
    await delay(200);
    await sendToComposerBtn.click();
    await waitFor(
      async () => (await editorRawValue(replyInput)).includes('UI_CTRL_C_DONE'),
      6_000,
      'Ctrl+C recovered shell',
    );

    // 7. Test Clear button & Restart button
    await sidePane.getByTestId('terminal-clear').click();
    await sidePane.getByTestId('terminal-restart').click();
    await page.waitForFunction((prev) => {
      const el = document.querySelector('[data-testid="pier-terminal-pane"]');
      return (
        el?.getAttribute('data-status') === 'running' &&
        Boolean(el?.getAttribute('data-term-id')) &&
        el?.getAttribute('data-term-id') !== prev
      );
    }, initialTermId);

    // 8. Switch to Mobile 390x844 (Light & Dark) -> verify mobile quick control keybar, colored xterm output & zero overflow!
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="pier-terminal-pane"]')
          ?.getAttribute('data-status') === 'running' &&
        Boolean(
          document.querySelector('[data-testid="terminal-output"] .xterm-screen .xterm-rows'),
        ),
    );
    const mobileKeybar = sidePane.getByTestId('terminal-mobile-keys');
    await mobileKeybar.waitFor({ state: 'visible' });
    for (const keyId of ['ctrl-c', 'tab', 'esc', 'up', 'down']) {
      assert.equal(
        await sidePane.getByTestId(`terminal-key-${keyId}`).isVisible(),
        true,
        `Mobile key ${keyId} must be visible at 390px`,
      );
    }

    await sidePane.getByTestId('terminal-output').click();
    await page.keyboard.type(
      "printf '\\033[1;32mMOBILE_OK\\033[0m \\033[38;5;208m390PX\\033[0m\\n'",
    );
    await page.keyboard.press('Enter');
    await delay(200);
    // Tap Up arrow and Enter via mobile quick keybar to verify real keybar dispatch
    await sidePane.getByTestId('terminal-key-up').click();
    await sidePane.getByTestId('terminal-key-enter').click();
    await delay(200);

    const mobileMetrics = await page.evaluate(() => {
      const pane = document.querySelector('[data-testid="pier-terminal-pane"]') as HTMLElement;
      const keybar = document.querySelector('[data-testid="terminal-mobile-keys"]') as HTMLElement;
      return {
        paneScrollW: pane.scrollWidth,
        paneClientW: pane.clientWidth,
        keybarScrollW: keybar.scrollWidth,
        keybarClientW: keybar.clientWidth,
      };
    });
    assert.ok(
      mobileMetrics.paneScrollW <= mobileMetrics.paneClientW + 1,
      `Mobile terminal horizontal overflow: ${JSON.stringify(mobileMetrics)}`,
    );
    assert.ok(
      mobileMetrics.keybarScrollW <= mobileMetrics.keybarClientW + 1,
      `Mobile keybar horizontal overflow: ${JSON.stringify(mobileMetrics)}`,
    );

    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-light.png') });
      await page.setViewportSize({ width: 1440, height: 900 });
      await darkToggle.click();
      await waitFor(
        async () => (await termPane.getAttribute('data-pier-theme')) === 'dark',
        5_000,
        'dark theme before mobile-dark capture',
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="pier-terminal-pane"]')
            ?.getAttribute('data-status') === 'running' &&
          document
            .querySelector('[data-testid="pier-terminal-pane"]')
            ?.getAttribute('data-pier-theme') === 'dark',
      );
      await sidePane.getByTestId('terminal-output').click();
      await page.keyboard.type(
        "printf '\\033[1;32mMOBILE_DARK\\033[0m \\033[38;2;56;189;248mXTERM\\033[0m\\n'",
      );
      await page.keyboard.press('Enter');
      await delay(220);
      await page.screenshot({ path: join(screenshotDir, 'mobile-dark.png') });
    }

    // 9. Test Close button -> terminates session and cleans up PTY cleanly
    await sidePane.getByTestId('terminal-close').click();
    await termPane.waitFor({ state: 'detached' });

    const api = new TerminalClient(new PierClient({ baseUrl, token: hub.masterToken }));
    await waitFor(async () => (await api.listSessions()).length === 0, 2_000, '0 sessions left');
    assert.equal(fixture.getSendCount(), 0, 'Total messages auto-sent must remain 0');
    assert.deepEqual(pageErrors, []);
  },
);
