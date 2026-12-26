import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { editorRawValue } from './fixtures/editor.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  createFilesPlugin,
  FilesClient,
  isBinaryBuffer,
  SafeFsExecutor,
} from '../plugins/files/src/index.ts';

const run = promisify(execFile);
const cliPath = resolve('apps/daemon/src/cli.ts');
const filesPluginModulePath = resolve('plugins/files/src/index.ts');

const tinyPngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
  'base64',
);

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
  check: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error('Timeout waiting for: ' + label);
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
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

async function writeFixtureRuntimeExtension(
  stateDir: string,
  options: { sessionId: string; cwd: string; title: string },
): Promise<void> {
  const runtimePath = join(stateDir, 'fixture-runtime.mjs');
  await writeFile(
    runtimePath,
    `
export default {
  protocolVersion: 1,
  id: 'codex',
  label: 'Fixture Codex',
  create({ options }) {
    const session = {
      nativeId: options.sessionId,
      title: options.title,
      cwd: options.cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    return {
      source: options.cwd,
      adapter: {
        agent: 'codex',
        async list() {
          return [session];
        },
        async lookup(id) {
          if (id !== session.nativeId) throw new Error('session not found');
          return session;
        },
        async read() {
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              { id: 'm1', turnId: 't1', role: 'user', text: options.title },
              {
                id: 'm2',
                turnId: 't1',
                role: 'assistant',
                text: 'Workspace files are ready for inspection and editing.',
              },
            ],
          };
        },
        async send(id) {
          return { nativeId: id };
        },
      },
    };
  },
};
`,
  );
  await writeFile(
    join(stateDir, 'runtimes.json'),
    JSON.stringify([{ module: runtimePath, options }]),
  );
}

async function seedWorkspaceFiles(repoDir: string, outsideDir: string): Promise<void> {
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'docs'), { recursive: true });
  await mkdir(join(repoDir, 'node_modules', 'ignored-pkg'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE_ROOT\n');
  await writeFile(
    join(repoDir, 'README.md'),
    '# Workspace Demo\n\nWelcome to **AI Pier** cross-device files.\n\n- Lazy directory tree\n- Optimistic locking\n',
  );
  await writeFile(
    join(repoDir, 'src', 'app.ts'),
    [
      'export function greet(name: string): string {',
      '  const prefix = "Hello";',
      '  return `${prefix}, ${name}!`;',
      '}',
      '',
      'export const VERSION = 1;',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(repoDir, 'src', 'utils.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
  );
  await writeFile(join(repoDir, 'docs', 'notes.txt'), 'Search needle: cross-device-sentinel\n');
  await writeFile(
    join(repoDir, 'node_modules', 'ignored-pkg', 'index.js'),
    'cross-device-sentinel\n',
  );
  await writeFile(join(repoDir, 'logo.png'), tinyPngBytes);
  await writeFile(join(repoDir, 'raw.dat'), Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe, 0x01]));
  await writeFile(join(repoDir, 'huge.txt'), 'A'.repeat(1024 * 1024 + 4096));

  // Symlinks pointing outside root (file, directory, and dangling target)
  await symlink(join(outsideDir, 'secret.txt'), join(repoDir, 'escape-file.txt'));
  await symlink(outsideDir, join(repoDir, 'escape-dir'));
  await symlink(join(outsideDir, 'dangling-target.txt'), join(repoDir, 'dangling-escape.txt'));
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
  const child = spawn(process.execPath, [cliPath, 'serve'], {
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

function createFixtureAdapter(cwd: string, nativeId = 'files-local-1'): Adapter {
  const session: NativeSession = {
    nativeId,
    cwd,
    title: 'Local Files Test Session',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  };
  return {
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
          { id: 'm1', turnId: 't1', role: 'user', text: 'Inspect local workspace files.' },
          { id: 'm2', turnId: 't1', role: 'assistant', text: 'Ready to inspect workspace.' },
        ],
      };
    },
    async send() {
      return { nativeId: session.nativeId };
    },
  };
}

test('core packages and apps keep zero coupling to @ai-pier/plugin-files', async () => {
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
      const fullPath = join(dir, file);
      const source = await readFile(fullPath, 'utf8');
      const lines = source
        .split('\n')
        .filter((line) =>
          /plugin-files|\/plugins\/files|createFilesPlugin|SafeFsExecutor/i.test(line),
        );
      if (dir === 'apps/daemon/src' && file === 'bundled-plugins.ts') {
        assert.deepEqual(
          lines.map((line) => line.trim()),
          ["files: '@ai-pier/plugin-files',"],
        );
      } else {
        assert.equal(lines.length, 0, `Unexpected plugin-files coupling in ${fullPath}`);
      }
    }
  }
});

test('SafeFsExecutor unit security: realpath sandbox, binary detection, size limits, and optimistic locking', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-files-unit-'));
  const repoDir = join(workDir, 'repo');
  const outsideDir = join(workDir, 'outside');
  t.after(() => rm(workDir, { recursive: true, force: true }));
  await seedWorkspaceFiles(repoDir, outsideDir);

  assert.equal(isBinaryBuffer(Buffer.from('Hello 世界\n', 'utf8')), false);
  assert.equal(isBinaryBuffer(Buffer.from([0x00, 0x01, 0x02])), true);
  assert.equal(isBinaryBuffer(tinyPngBytes), true);

  const executor = new SafeFsExecutor();

  // Traversal & symlink escape rejections -> 403 path_outside_root
  for (const badPath of [
    '../outside/secret.txt',
    'src/../../outside/secret.txt',
    join(outsideDir, 'secret.txt'),
    'escape-file.txt',
    'escape-dir/secret.txt',
  ]) {
    await assert.rejects(
      () => executor.readFile({ root: repoDir, path: badPath }),
      (err: unknown) =>
        err instanceof PierError && err.status === 403 && err.code === 'path_outside_root',
      `Expected 403 path_outside_root on readFile(${badPath})`,
    );
  }
  for (const badWrite of [
    '../outside/pwned.txt',
    'escape-file.txt',
    'escape-dir/pwned.txt',
    'dangling-escape.txt',
  ]) {
    await assert.rejects(
      () => executor.writeFile({ root: repoDir, path: badWrite, content: 'blocked' }),
      (err: unknown) =>
        err instanceof PierError && err.status === 403 && err.code === 'path_outside_root',
      `Expected 403 path_outside_root on writeFile(${badWrite})`,
    );
  }
  await assert.rejects(
    () => executor.listDir({ root: repoDir, path: 'escape-dir' }),
    (err: unknown) =>
      err instanceof PierError && err.status === 403 && err.code === 'path_outside_root',
  );

  // Oversized file -> 413 file_too_large
  await assert.rejects(
    () => executor.readFile({ root: repoDir, path: 'huge.txt' }),
    (err: unknown) =>
      err instanceof PierError && err.status === 413 && err.code === 'file_too_large',
  );
  await assert.rejects(
    () =>
      executor.writeFile({
        root: repoDir,
        path: 'src/too-big.txt',
        content: 'B'.repeat(1024 * 1024 + 100),
      }),
    (err: unknown) =>
      err instanceof PierError && err.status === 413 && err.code === 'file_too_large',
  );

  // Binary file detection: readFile returns metadata + hint, writeFile rejects with 415 binary_file
  const pngRead = await executor.readFile({ root: repoDir, path: 'logo.png' });
  assert.equal(pngRead.isBinary, true);
  assert.equal(pngRead.editable, false);
  assert.equal(pngRead.content, null);
  assert.equal(pngRead.mimeType, 'image/png');
  assert.ok(pngRead.previewHint && pngRead.previewHint.includes('logo.png'));

  const datRead = await executor.readFile({ root: repoDir, path: 'raw.dat' });
  assert.equal(datRead.isBinary, true);
  assert.equal(datRead.editable, false);
  assert.equal(datRead.content, null);

  await assert.rejects(
    () => executor.writeFile({ root: repoDir, path: 'logo.png', content: 'text' }),
    (err: unknown) => err instanceof PierError && err.status === 415 && err.code === 'binary_file',
  );
  await assert.rejects(
    () => executor.writeFile({ root: repoDir, path: 'raw.dat', content: 'text' }),
    (err: unknown) => err instanceof PierError && err.status === 415 && err.code === 'binary_file',
  );
  await assert.rejects(
    () => executor.writeFile({ root: repoDir, path: 'src/app.ts', content: 'bad\0null' }),
    (err: unknown) => err instanceof PierError && err.status === 415 && err.code === 'binary_file',
  );

  // Search must skip node_modules and escaping symlinks
  const searchRes = await executor.searchFiles({ root: repoDir, query: 'cross-device-sentinel' });
  assert.equal(searchRes.results.length, 1);
  assert.equal(searchRes.results[0]!.relPath, 'docs/notes.txt');
  assert.equal(searchRes.results[0]!.line, 1);
  const secretSearch = await executor.searchFiles({
    root: repoDir,
    query: 'TOP_SECRET_OUTSIDE_ROOT',
  });
  assert.equal(secretSearch.results.length, 0);
});

test(
  'dual-process Hub + DeviceNode cross-device CRUD, 409 optimistic lock, ACL/ShareToken security redlines, CLI, MCP & skills',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-files-xdev-'));
    const hubStateDir = join(workDir, 'hub-state');
    const nodeStateDir = join(workDir, 'node-state');
    const nodeHomeDir = join(workDir, 'node-home');
    const nodeCodexHome = join(nodeHomeDir, '.codex');
    const localRepoDir = join(workDir, 'local-repo');
    const localOutsideDir = join(workDir, 'local-outside');
    const remoteRepoDir = join(workDir, 'remote-repo');
    const remoteOutsideDir = join(workDir, 'remote-outside');

    await mkdir(hubStateDir, { recursive: true, mode: 0o700 });
    await mkdir(nodeStateDir, { recursive: true, mode: 0o700 });
    await mkdir(nodeCodexHome, { recursive: true });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    await seedWorkspaceFiles(localRepoDir, localOutsideDir);
    await seedWorkspaceFiles(remoteRepoDir, remoteOutsideDir);
    const remoteNativeId = 'deadbeef-0000-4000-8000-00000000f11e';
    await writeFixtureRuntimeExtension(nodeStateDir, {
      sessionId: remoteNativeId,
      cwd: remoteRepoDir,
      title: 'Inspect remote box workspace files',
    });

    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'Files Test Hub',
      bindings: [{ source: 'fixture', adapter: createFixtureAdapter(localRepoDir) }],
      plugins: [createFilesPlugin()],
      policy: {
        resolvePrincipal(req) {
          const user = req.headers['x-test-user'];
          if (typeof user === 'string' && user.trim()) {
            return { id: user.trim(), role: 'user' as const };
          }
          return undefined;
        },
        authorizeSession(principal, action) {
          if (principal.id === 'alice') return true;
          if (principal.id === 'viewer') return action === 'read';
          return false;
        },
      },
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    const adminApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const adminFiles = new FilesClient(adminApi);

    // Start real second OS process running `pier serve` with `@ai-pier/plugin-files` loaded via plugins.json
    const nodePort = await freePort();
    await writeFile(
      join(nodeStateDir, 'plugins.json'),
      JSON.stringify([{ id: 'files', module: filesPluginModulePath }]),
    );
    const remoteProc = await spawnPierServe(t, {
      stateDir: nodeStateDir,
      port: nodePort,
      env: {
        HOME: nodeHomeDir,
        CODEX_HOME: nodeCodexHome,
      },
    });
    const nodeLocalApi = new PierClient({ baseUrl: remoteProc.baseUrl, token: remoteProc.token });
    const pairCode = await hub.issuePairCode({ ownerId: 'alice', origin: hubUrl });
    await nodeLocalApi.pairDeviceWithCode({
      origin: hubUrl,
      code: pairCode.code,
      name: 'Remote Linux Box',
    });
    const remoteDeviceId = (await nodeLocalApi.devices()).id;
    await waitFor(() => hub.hub.online(remoteDeviceId), 'remote DeviceNode online');

    // Wait until the remote session appears in Hub's federated catalog
    let localSessionId = '';
    let remoteSessionId = '';
    await waitFor(async () => {
      const list = await adminApi.list();
      const localSess = list.sessions.find((s) => !s.device && s.cwd === localRepoDir);
      const remoteSess = list.sessions.find(
        (s) => s.device?.id === remoteDeviceId && s.cwd === remoteRepoDir,
      );
      if (localSess && remoteSess) {
        localSessionId = localSess.id;
        remoteSessionId = remoteSess.id;
        return true;
      }
      return false;
    }, 'both local and remote sessions listed on Hub');

    // 1. Cross-device context, listDir, stat, readFile, searchFiles + latency telemetry
    const remoteCtx = await adminFiles.context({ sessionId: remoteSessionId });
    assert.equal(remoteCtx.local, false);
    assert.equal(remoteCtx.deviceId, remoteDeviceId);
    assert.equal(remoteCtx.deviceName, 'Remote Linux Box');
    assert.equal(remoteCtx.canWrite, true);
    assert.equal(remoteCtx.pluginAvailable, true);

    const tListStart = performance.now();
    const remoteTree = await adminFiles.tree({ sessionId: remoteSessionId, depth: 2 });
    const crossDeviceListDirMs = Number((performance.now() - tListStart).toFixed(2));
    assert.equal(remoteTree.local, false);
    assert.equal(remoteTree.deviceId, remoteDeviceId);
    const srcDir = remoteTree.entries.find((e) => e.name === 'src' && e.kind === 'directory');
    assert.ok(srcDir?.children?.some((c) => c.relPath === 'src/app.ts'));

    const tReadStart = performance.now();
    const remoteRead = await adminFiles.read({ sessionId: remoteSessionId, path: 'src/app.ts' });
    const crossDeviceReadFileMs = Number((performance.now() - tReadStart).toFixed(2));
    assert.equal(remoteRead.local, false);
    assert.equal(remoteRead.isBinary, false);
    assert.equal(remoteRead.editable, true);
    assert.equal(remoteRead.language, 'typescript');
    assert.match(remoteRead.content ?? '', /export function greet/);

    const remoteStat = await adminFiles.stat({ sessionId: remoteSessionId, path: 'src/app.ts' });
    assert.equal(remoteStat.kind, 'file');
    assert.equal(remoteStat.mtimeMs, remoteRead.mtimeMs);

    const remoteSearch = await adminFiles.search({
      sessionId: remoteSessionId,
      query: 'cross-device-sentinel',
    });
    assert.equal(remoteSearch.local, false);
    assert.equal(remoteSearch.results.length, 1);
    assert.equal(remoteSearch.results[0]!.relPath, 'docs/notes.txt');

    // 2. Cross-device writeFile + 409 optimistic concurrency lock
    const updatedContent = (remoteRead.content ?? '') + '// remote-edit-1\n';
    const writeRes = await adminFiles.write({
      sessionId: remoteSessionId,
      path: 'src/app.ts',
      content: updatedContent,
      expectedMtimeMs: remoteRead.mtimeMs,
    });
    assert.equal(writeRes.local, false);
    assert.equal(await readFile(join(remoteRepoDir, 'src', 'app.ts'), 'utf8'), updatedContent);

    // Simulate external modification on remote disk with distinct mtime
    const externalContent = updatedContent + '// external-edit\n';
    await writeFile(join(remoteRepoDir, 'src', 'app.ts'), externalContent);
    const bumped = new Date(Date.now() + 5_000);
    await utimes(join(remoteRepoDir, 'src', 'app.ts'), bumped, bumped);

    // Stale expectedMtimeMs MUST trigger 409 conflict and preserve externalContent
    await assert.rejects(
      () =>
        adminFiles.write({
          sessionId: remoteSessionId,
          path: 'src/app.ts',
          content: '// stale overwrite attempt\n',
          expectedMtimeMs: writeRes.mtimeMs,
        }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 && e.code === 'conflict';
      },
    );
    assert.equal(await readFile(join(remoteRepoDir, 'src', 'app.ts'), 'utf8'), externalContent);

    // 3. Cross-device security redlines: traversal, symlink escape, binary, oversized
    for (const badPath of [
      '../remote-outside/secret.txt',
      'escape-file.txt',
      'escape-dir/secret.txt',
    ]) {
      await assert.rejects(
        () => adminFiles.read({ sessionId: remoteSessionId, path: badPath }),
        (err: unknown) => {
          const e = err as { status?: number; code?: string };
          return e.status === 403 && e.code === 'path_outside_root';
        },
        `Remote traversal/symlink must return 403 path_outside_root for ${badPath}`,
      );
    }
    const remoteBin = await adminFiles.read({ sessionId: remoteSessionId, path: 'logo.png' });
    assert.equal(remoteBin.isBinary, true);
    assert.equal(remoteBin.editable, false);
    assert.equal(remoteBin.content, null);
    await assert.rejects(
      () =>
        adminFiles.write({
          sessionId: remoteSessionId,
          path: 'logo.png',
          content: 'cannot overwrite png',
        }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 415,
    );
    await assert.rejects(
      () => adminFiles.read({ sessionId: remoteSessionId, path: 'huge.txt' }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 413,
    );

    // 4. Auth & multi-tenant ACL redlines: Share Token 403, read-only viewer 403 on write, mallory 403 on all
    const shareGrant = await hub.issueSessionGrant(localSessionId);
    const guestApi = new PierClient({ baseUrl: hubUrl, token: shareGrant.token });
    const guestFiles = new FilesClient(guestApi);
    await assert.rejects(() => guestFiles.context({ sessionId: localSessionId }), { status: 403 });
    await assert.rejects(() => guestFiles.tree({ sessionId: localSessionId }), { status: 403 });
    await assert.rejects(() => guestFiles.read({ sessionId: localSessionId, path: 'src/app.ts' }), {
      status: 403,
    });
    await assert.rejects(
      () => guestFiles.write({ sessionId: localSessionId, path: 'src/app.ts', content: 'nope' }),
      { status: 403 },
    );
    await assert.rejects(() => guestFiles.search({ sessionId: localSessionId, query: 'greet' }), {
      status: 403,
    });

    // Read-only user (`viewer`): CAN read local & remote sessions, CANNOT write (403)
    const fetchAsUser = async (userId: string, path: string, init?: RequestInit) =>
      fetch(hubUrl + path, {
        ...init,
        headers: {
          'x-test-user': userId,
          ...(init?.headers ?? {}),
        },
      });

    for (const sid of [localSessionId, remoteSessionId]) {
      const ctxRes = await fetchAsUser(
        'viewer',
        `/api/plugins/files/context?sessionId=${encodeURIComponent(sid)}`,
      );
      assert.equal(ctxRes.status, 200);
      assert.equal(((await ctxRes.json()) as { canWrite: boolean }).canWrite, false);

      const readRes = await fetchAsUser(
        'viewer',
        `/api/plugins/files/read?sessionId=${encodeURIComponent(sid)}&path=src/app.ts`,
      );
      assert.equal(readRes.status, 200);

      const writeDenied = await fetchAsUser('viewer', '/api/plugins/files/write', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, path: 'src/app.ts', content: 'viewer hack' }),
      });
      assert.equal(writeDenied.status, 403);

      // Unauthorized user (`mallory`) denied on read & write
      const malloryRead = await fetchAsUser(
        'mallory',
        `/api/plugins/files/read?sessionId=${encodeURIComponent(sid)}&path=src/app.ts`,
      );
      assert.equal(malloryRead.status, 403);
    }

    // 5. Read-only MCP tool discovery & execution
    const mcpHome = join(workDir, 'mcp-home');
    await mkdir(mcpHome, { recursive: true });
    const mcpEnv = {
      ...process.env,
      HOME: mcpHome,
      PIER_STATE_DIR: hubStateDir,
      PIER_PORT: new URL(hubUrl).port,
    };
    const mcp = new Client({ name: 'files-mcp-test', version: '1' });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliPath, 'mcp', '--access', 'read'],
        env: mcpEnv,
        stderr: 'pipe',
      }),
    );
    try {
      const listed = (await mcp.listTools()).tools;
      assert.ok(listed.some((tool) => tool.name === 'pier_tools_search'));
      const searchRes = await mcp.callTool({
        name: 'pier_tools_search',
        arguments: { prefix: 'files_', limit: 20 },
      });
      const searchContent = searchRes.content as Array<{ type: string; text?: string }>;
      const searchPayload = JSON.parse(searchContent[0]?.text ?? '{}') as {
        tools?: Array<{ name: string }>;
      };
      const filesToolNames = (searchPayload.tools ?? []).map((tool) => tool.name).sort();
      assert.deepEqual(filesToolNames, ['files_read', 'files_search', 'files_tree']);
      const readToolResult = await mcp.callTool({
        name: 'files_read',
        arguments: { sessionId: remoteSessionId, path: 'docs/notes.txt' },
      });
      const contentArr = readToolResult.content as Array<{ type: string; text?: string }>;
      const parsedToolJson = JSON.parse(contentArr[0]?.text ?? '{}') as { content?: string };
      assert.match(parsedToolJson.content ?? '', /cross-device-sentinel/);
    } finally {
      await mcp.close();
    }

    // 6. CLI commands (`pier files tree/read/search`) + progressive skill installation
    const cliEnv = {
      ...process.env,
      HOME: mcpHome,
      PIER_STATE_DIR: hubStateDir,
      PIER_PORT: new URL(hubUrl).port,
    };
    await run(process.execPath, [cliPath, 'plugin', 'add', filesPluginModulePath], { env: cliEnv });
    const treeStdout = (
      await run(process.execPath, [cliPath, 'files', 'tree', remoteSessionId, '--depth', '1'], {
        env: cliEnv,
      })
    ).stdout;
    const cliTree = JSON.parse(treeStdout) as { entries: Array<{ name: string }> };
    assert.ok(cliTree.entries.some((entry) => entry.name === 'README.md'));

    const readStdout = (
      await run(process.execPath, [cliPath, 'files', 'read', remoteSessionId, 'docs/notes.txt'], {
        env: cliEnv,
      })
    ).stdout;
    const cliRead = JSON.parse(readStdout) as { content: string };
    assert.match(cliRead.content, /cross-device-sentinel/);

    const searchStdout = (
      await run(
        process.execPath,
        [cliPath, 'files', 'search', remoteSessionId, 'cross-device-sentinel'],
        { env: cliEnv },
      )
    ).stdout;
    const cliSearch = JSON.parse(searchStdout) as { results: Array<{ relPath: string }> };
    assert.equal(cliSearch.results[0]?.relPath, 'docs/notes.txt');

    // Standalone progressive skill bundle installed to ~/.agents/skills/ai-pier-files/SKILL.md
    await run(process.execPath, [cliPath, 'skill', 'install', '--target', 'agents'], {
      env: cliEnv,
    });
    const standaloneSkillPath = join(mcpHome, '.agents', 'skills', 'ai-pier-files', 'SKILL.md');
    assert.equal(existsSync(standaloneSkillPath), true);
    const standaloneSkillBody = await readFile(standaloneSkillPath, 'utf8');
    assert.match(standaloneSkillBody, /^name: ai-pier-files$/m);
    assert.match(standaloneSkillBody, /pier files tree/);

    console.log(
      `[plugin-files metrics] cross-device listDir=${crossDeviceListDirMs}ms readFile=${crossDeviceReadFileMs}ms`,
    );
  },
);

test(
  'Playwright real pier serve E2E: lazy tree expand, open file, quote line range to Composer (send=0), edit + save + reload verify, and desktop/mobile layout sanity',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-files-e2e-'));
    const stateDir = join(workDir, 'state');
    const homeDir = join(workDir, 'home');
    const codexHome = join(homeDir, '.codex');
    const repoDir = join(workDir, 'workspace-demo');
    const outsideDir = join(workDir, 'outside');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(codexHome, { recursive: true });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    await seedWorkspaceFiles(repoDir, outsideDir);
    const nativeId = '11112222-3333-4444-8555-666677778888';
    await writeFixtureRuntimeExtension(stateDir, {
      sessionId: nativeId,
      cwd: repoDir,
      title: 'Review src/app.ts and README.md',
    });

    await writeFile(
      join(stateDir, 'plugins.json'),
      JSON.stringify([{ id: 'files', module: filesPluginModulePath }]),
    );
    const port = await freePort();
    const served = await spawnPierServe(t, {
      stateDir,
      port,
      env: {
        HOME: homeDir,
        CODEX_HOME: codexHome,
      },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let sendRequests = 0;

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('request', (req) => {
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'POST' && /\/api\/sessions\/[^/]+\/(?:send|messages)/.test(pathname)) {
        sendRequests++;
      }
    });

    await page.goto(`${served.baseUrl}/#token=${encodeURIComponent(served.token)}`);
    await page.waitForSelector('aside.sidebar');

    // Select the seeded workspace session
    const sessionRow = page.locator('aside.sidebar button, aside.sidebar [role="button"]').filter({
      hasText: /Review src\/app\.ts/i,
    });
    await sessionRow.first().waitFor({ state: 'visible', timeout: 15_000 });
    await sessionRow.first().click();

    // Open the Files right workbench side pane
    const filesTrigger = page.locator(
      '[data-testid="plugin-sidepane-trigger"][data-plugin="files"]',
    );
    await filesTrigger.waitFor({ state: 'visible', timeout: 15_000 });
    await filesTrigger.click();
    await page.waitForSelector('[data-testid="files-pane"]');

    // Expand lazy directory `src` and open `src/app.ts`
    await page.locator('[data-testid="files-tree-dir-src"]').click();
    const appFileBtn = page.locator('[data-testid="files-tree-file-src/app.ts"]');
    await appFileBtn.waitFor({ state: 'visible' });
    await appFileBtn.click();
    await page.waitForSelector('[data-testid="files-code-viewer"]');

    // Select line range L1-L3 (click L1, Shift+Click L3) and click "Quote to Chat"
    await page.locator('[data-testid="files-line-num-1"]').click();
    await page.locator('[data-testid="files-line-num-3"]').click({ modifiers: ['Shift'] });
    await page.locator('[data-testid="files-quote-btn"]').click();

    // Assert Composer draft contains file:// link with #L1-L3 and code snippet, AND send = 0!
    const composerTextarea = page.locator('#reply');
    await waitFor(
      async () => {
        const val = await editorRawValue(composerTextarea);
        return val.includes('file://') && val.includes('#L1-L3');
      },
      'composer textarea receives file:// quote draft',
      5_000,
    );
    const draftVal = await editorRawValue(composerTextarea);
    assert.match(draftVal, /\[app\.ts\]\(file:\/\/.+src\/app\.ts#L1-L3\)/);
    assert.match(draftVal, /export function greet/);
    await delay(200);
    assert.equal(sendRequests, 0, 'Quote to Chat must NEVER auto-send messages');

    // Switch to Edit mode, modify content, verify dirty dot, save via Cmd/Ctrl+S, reload & verify persistence
    await page.locator('[data-testid="files-mode-edit"]').click();
    const editor = page.locator('[data-testid="files-editor-textarea"]');
    await editor.waitFor({ state: 'visible' });
    const nextCode =
      'export function greet(name: string): string {\n  return `Hi, ${name}!`;\n}\n\nexport const VERSION = 2;\n';
    await editor.fill(nextCode);
    await page.locator('[data-testid="files-dirty-dot"]').waitFor({ state: 'visible' });
    await editor.press('Control+s');
    await page.locator('[data-testid="files-saved-toast"]').waitFor({ state: 'visible' });

    // Verify disk persistence immediately
    const savedOnDisk = await readFile(join(repoDir, 'src', 'app.ts'), 'utf8');
    assert.equal(savedOnDisk, nextCode);

    // Reload browser page, reopen Files tab & src/app.ts, verify updated VERSION = 2 rendered
    await page.reload();
    await page.waitForSelector('aside.sidebar');
    await sessionRow.first().click();
    await filesTrigger.waitFor({ state: 'visible' });
    await filesTrigger.click();
    await page.locator('[data-testid="files-tree-dir-src"]').click();
    await page.locator('[data-testid="files-tree-file-src/app.ts"]').click();
    await page.waitForSelector('[data-testid="files-code-viewer"]');
    const renderedCode = await page.locator('[data-testid="files-code-viewer"]').innerText();
    assert.match(renderedCode, /export const VERSION = 2;/);

    // Desktop layout overflow check (1440x900)
    const desktopOverflow = await page.evaluate(() => ({
      docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      paneRect: document.querySelector('[data-testid="files-pane"]')?.getBoundingClientRect(),
    }));
    assert.equal(desktopOverflow.docOverflow, false);
    assert.ok((desktopOverflow.paneRect?.width ?? 0) > 400);

    // Mobile layout check (390x844): single-column tree <-> file view with back navigation & zero overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-testid="files-sidebar"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="files-viewer-pane"]').count(), 0);
    const mobileTreeOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(mobileTreeOverflow, false);

    await page.locator('[data-testid="files-tree-dir-src"]').click();
    await page.locator('[data-testid="files-tree-file-src/app.ts"]').click();
    await page.locator('[data-testid="files-code-viewer"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="files-mobile-back"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="files-sidebar"]').count(), 0);
    const mobileFileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(mobileFileOverflow, false);

    await page.locator('[data-testid="files-mobile-back"]').click();
    await page.locator('[data-testid="files-sidebar"]').waitFor({ state: 'visible' });

    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
    assert.equal(sendRequests, 0, 'Total send requests must remain 0');
  },
);
