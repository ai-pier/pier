import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
import { loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import {
  TerminalClient,
  createTerminalPlugin,
  type TerminalChunkEvent,
  type TerminalPluginOptions,
  type TerminalReadyEvent,
} from '../plugins/terminal/src/index.ts';
import { AnsiScreenBuffer } from '../plugins/terminal/src/web/ansi.ts';

const run = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');

async function waitFor(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  label = 'condition',
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await delay(40);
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
      return { nativeId: session.nativeId };
    },
  };
  return { session, adapter, filesDir };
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

test('AnsiScreenBuffer parses 16/256/24-bit colors, split escapes, CR overwrite, and screen clear', () => {
  const screen = new AnsiScreenBuffer(100);
  screen.write('\x1b]0;my-shell\x07');
  assert.equal(screen.windowTitle, 'my-shell');
  screen.write('\x1b[1;32mOK\x1b[0m \x1b[38;5;208mORANGE\x1b[0m \x1b[38;2;12;34;56mRGB\x1b[0m\r\n');
  // Split escape across chunks
  screen.write('prog 10%\r');
  screen.write('\x1b[3');
  screen.write('6mprog 100%\x1b[0m');
  const lines = screen.snapshot();
  assert.equal(lines.length, 2);
  assert.equal(lines[0].spans[0].text, 'OK');
  assert.equal(lines[0].spans[0].style.bold, true);
  assert.deepEqual(lines[0].spans[0].style.fg, { kind: 'ansi', index: 2 });
  assert.equal(lines[0].spans[2].text, 'ORANGE');
  assert.deepEqual(lines[0].spans[2].style.fg, { kind: 'rgb', css: 'rgb(255, 135, 0)' });
  assert.equal(lines[0].spans[4].text, 'RGB');
  assert.deepEqual(lines[0].spans[4].style.fg, { kind: 'rgb', css: 'rgb(12, 34, 56)' });
  assert.equal(lines[1].spans.map((s) => s.text).join(''), 'prog 100%');
  screen.write('\x1b[2J\x1b[Hfresh');
  assert.equal(screen.plainText(), 'fresh');
});

test(
  'terminal plugin server E2E: PTY pwd/echo, Ctrl+C SIGINT, resize, scrollback replay, process reaping, limits, idle timeout, and multi-tenant/Share 403 isolation',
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
    const hub = createPierHub({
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

    // 1. Validate directory and session boundaries
    await assert.rejects(() => adminTerm.createSession({ cwd: join(workDir, 'does-not-exist') }), {
      status: 400,
    });
    await assert.rejects(() => adminTerm.createSession({ cwd: htmlFile }), { status: 400 });
    await assert.rejects(() => adminTerm.createSession({ cwd: outsideDir }), { status: 403 });
    await assert.rejects(() => adminTerm.createSession({ sessionId: 'missing-session-id' }), {
      status: 404,
    });

    // 2. Start terminal bound to sessionId & verify reuse
    const created = await adminTerm.createSession({ sessionId, cols: 90, rows: 24 });
    assert.equal(created.reused, false);
    assert.equal(created.terminal.cwd, realWorkDir);
    assert.equal(created.terminal.status, 'running');
    assert.ok(created.streamToken.length > 20);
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
    const roGrant = hub.issueSessionGrant(sessionId, { mode: 'read-only' });
    const rwGrant = hub.issueSessionGrant(sessionId, { mode: 'reply' });

    for (const guestToken of [shareToken, roGrant.token, rwGrant.token]) {
      const guest = new PierClient({ baseUrl, token: guestToken });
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
    }

    // Unauthenticated call returns 401
    const unauthRes = await fetch(`${baseUrl}/api/plugins/terminal/sessions`);
    assert.equal(unauthRes.status, 401);

    // 5. Multi-tenant isolation: alice vs bob
    const aliceCreated = await alice.createSession({ cwd: subDir, reuse: false });
    assert.equal(aliceCreated.terminal.ownerId, 'alice');
    assert.equal((await alice.listSessions()).length, 1);

    // Bob cannot see, stream, input, resize, delete Alice's terminal, nor spoof ownerId
    assert.deepEqual(await bob.listSessions(), []);
    await assert.rejects(() => bob.getSession(aliceCreated.terminal.id), { status: 403 });
    await assert.rejects(() => bob.sendInput(aliceCreated.terminal.id, 'id\r'), { status: 403 });
    await assert.rejects(() => bob.resize(aliceCreated.terminal.id, 80, 24), { status: 403 });
    await assert.rejects(() => bob.closeSession(aliceCreated.terminal.id), { status: 403 });
    await assert.rejects(() => bob.issueStreamToken(aliceCreated.terminal.id), { status: 403 });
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

    // 7. Spawn a blocking child sleep inside admin's terminal, then DELETE and assert ZERO survivor processes
    await adminTerm.sendInput(termId, 'sleep 30 & echo "CHILDPID=$!"; wait\r');
    await waitFor(() => /CHILDPID=\d+/.test(sse.text()), 5000, 'child sleep pid');
    const childPid = Number(sse.text().match(/CHILDPID=(\d+)/)![1]);
    assert.equal(isPidAlive(childPid), true);

    const closed = await adminTerm.closeSession(termId);
    assert.deepEqual(closed, { closed: true, termId });
    sse.close();

    await waitFor(
      () => !isPidAlive(shellPid) && !isPidAlive(childPid),
      5000,
      'process group reaped',
    );
    assert.equal(isPidAlive(shellPid), false, 'shell process must be reaped');
    assert.equal(isPidAlive(childPid), false, 'child sleep process must be reaped');

    // 8. Verify idle timeout reclamation in an isolated Hub
    const idleState = join(root, 'idle-state');
    await mkdir(idleState, { recursive: true, mode: 0o700 });
    const idleHub = createPierHub({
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
      await waitFor(() => !isPidAlive(idleTerm.terminal.pid!), 5000, 'idle bridge pid reaped');
    }
  },
);

test(
  'CLI (pier terminal list|close), Skill print, and packed tarball install work end-to-end',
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
    assert.match(await pier(['skill', 'print']), /pier terminal list/);
    assert.match(await pier(['terminal', '--help']), /list[\s\S]*close/);

    const hub = createPierHub({ stateDir, plugins });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();
    const port = new URL(baseUrl).port;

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
  'Playwright E2E: workbench.sidePane Terminal tab executes commands, keeps live shell & output across file:// preview switch (keepMounted), and supports Ctrl+C/Clear/Restart/Close',
  { timeout: 90_000 },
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

    const { adapter } = createFixtureAdapter(workDir, workDir, htmlFile);
    const hub = createPierHub({
      stateDir,
      bindings: [{ source: 'fixture', adapter }],
      plugins: [createTerminalPlugin({ shell: '/bin/sh' })],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    page.setDefaultTimeout(12_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(hub.masterToken));
    await page.getByTestId('thread-title').getByText('终端与产物联调会话').waitFor();

    // 1. Open Terminal tab via workbench.sidePane plugin trigger
    const trigger = page.locator(
      '[data-testid="plugin-sidepane-trigger"][data-sidepane-tab="terminal"]',
    );
    await trigger.waitFor();
    await trigger.click();

    const sidePane = page.getByTestId('pier-side-pane');
    const termPane = sidePane.getByTestId('pier-terminal-pane');
    await termPane.waitFor();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="pier-terminal-pane"]')
          ?.getAttribute('data-status') === 'running',
    );
    const initialTermId = await termPane.getAttribute('data-term-id');
    assert.ok(initialTermId && initialTermId.startsWith('term-'));

    // 2. Execute commands (pwd, echo, ANSI color, shell variable)
    const cmdInput = sidePane.getByTestId('terminal-command-input');
    const output = sidePane.getByTestId('terminal-output');

    await cmdInput.fill('pwd');
    await cmdInput.press('Enter');
    await output.getByText(realWorkDir, { exact: true }).waitFor();

    await cmdInput.fill('export PIER_KEEP=STILL_MOUNTED_777 && echo PIER_TERM_OK_123');
    await cmdInput.press('Enter');
    await output.getByText('PIER_TERM_OK_123', { exact: true }).waitFor();

    await cmdInput.fill(
      "printf '\\033[1;32mANSI_GREEN\\033[0m \\033[38;5;208mANSI_256\\033[0m\\n'",
    );
    await cmdInput.press('Enter');
    await output.getByText('ANSI_GREEN', { exact: true }).waitFor();
    await output.getByText('ANSI_256', { exact: true }).waitFor();

    // 3. Click file:// artifact chip -> switches side pane to demo.html preview
    await page.getByTestId('file-link-chip').filter({ hasText: 'demo.html' }).click();
    await sidePane
      .frameLocator('[data-testid="artifact-html-iframe"]')
      .getByRole('heading', { name: 'Artifact Preview OK' })
      .waitFor();

    // Verify Terminal panel remains keepMounted in DOM (hidden)
    const hiddenTermPanel = sidePane.locator(
      '[data-testid="side-pane-panel"][data-keep-mounted="true"]',
    );
    assert.equal(await hiddenTermPanel.count(), 1);
    assert.equal(await hiddenTermPanel.isHidden(), true);

    // 4. Switch back to Terminal tab -> verify output + same termId + live shell variable preserved!
    await sidePane
      .getByTestId('side-pane-tab')
      .filter({ hasText: /终端|Terminal/ })
      .getByRole('tab')
      .click();
    await termPane.waitFor({ state: 'visible' });
    assert.equal(await termPane.getAttribute('data-term-id'), initialTermId);
    await output.getByText('PIER_TERM_OK_123', { exact: true }).waitFor();

    await cmdInput.fill('echo "VAR=$PIER_KEEP"');
    await cmdInput.press('Enter');
    await output.getByText('VAR=STILL_MOUNTED_777', { exact: true }).waitFor();

    // 5. Test Ctrl+C button on sleep 30
    await cmdInput.fill('sleep 30');
    await cmdInput.press('Enter');
    await delay(200);
    await sidePane.getByTestId('terminal-ctrl-c').click();
    await delay(150);
    await cmdInput.fill('echo UI_CTRL_C_DONE');
    await cmdInput.press('Enter');
    await output.getByText('UI_CTRL_C_DONE', { exact: true }).waitFor();

    // 6. Test Clear button
    await sidePane.getByTestId('terminal-clear').click();
    assert.equal((await output.innerText()).includes('PIER_TERM_OK_123'), false);

    // 7. Test Restart button -> gets a new termId and running shell
    await sidePane.getByTestId('terminal-restart').click();
    await page.waitForFunction((prev) => {
      const el = document.querySelector('[data-testid="pier-terminal-pane"]');
      return (
        el?.getAttribute('data-status') === 'running' &&
        Boolean(el?.getAttribute('data-term-id')) &&
        el?.getAttribute('data-term-id') !== prev
      );
    }, initialTermId);

    // 8. Test Close button -> terminates session and closes Terminal tab
    await sidePane.getByTestId('terminal-close').click();
    await termPane.waitFor({ state: 'detached' });

    const api = new TerminalClient(new PierClient({ baseUrl, token: hub.masterToken }));
    assert.deepEqual(await api.listSessions(), []);
    assert.deepEqual(pageErrors, []);
  },
);
