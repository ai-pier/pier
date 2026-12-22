import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import {
  PierError,
  type Adapter,
  type DaemonStatus,
  type NativeSession,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import {
  CORE_SKIP_PLUGIN_INIT_COMMANDS,
  createCoreCliProgram,
} from '../apps/daemon/src/cli-program.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { matchesSessionSearch } from '../packages/react/src/sidebar/search-index.ts';

const execFileAsync = promisify(execFile);

class SimpleTestAdapter implements Adapter {
  readonly agent = 'codex';
  readonly label = 'Codex';
  listCalls = 0;
  readonly sessions = new Map<string, NativeSession>();

  seed(nativeId: string, cwd: string, overrides: Partial<NativeSession> = {}): void {
    this.sessions.set(nativeId, {
      nativeId,
      title: `Session ${nativeId}`,
      cwd,
      updatedAt: '2026-12-22T10:00:00.000Z',
      activity: { state: 'idle' },
      ...overrides,
    });
  }

  async list(): Promise<NativeSession[]> {
    this.listCalls += 1;
    return [...this.sessions.values()];
  }

  async lookup(nativeId: string): Promise<NativeSession> {
    const found = this.sessions.get(nativeId);
    if (!found) throw new PierError('not_found', '会话不存在。', 404);
    return found;
  }

  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    return {
      session,
      messages: [],
      access: { mode: 'reply' as const },
    };
  }

  async send(nativeId: string) {
    return { nativeId };
  }
}

test('Task 1: Electron-as-Node argv parsing succeeds with { from: "node" } when process.versions.electron is set and defaultApp is undefined', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-electron-argv-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  // 1. In-process Commander check under simulated embedded Electron desktop host (ELECTRON_RUN_AS_NODE=1)
  const versions = process.versions as Record<string, string | undefined>;
  const proc = process as NodeJS.Process & { defaultApp?: boolean };
  const hadElectron = Object.prototype.hasOwnProperty.call(versions, 'electron');
  const prevElectron = versions.electron;
  const hadDefaultApp = Object.prototype.hasOwnProperty.call(proc, 'defaultApp');
  const prevDefaultApp = proc.defaultApp;

  Object.defineProperty(versions, 'electron', {
    value: '35.0.0',
    configurable: true,
    enumerable: true,
    writable: true,
  });
  if (hadDefaultApp) {
    delete proc.defaultApp;
  }

  try {
    let calledDaemonStatus = false;
    const printed: unknown[] = [];
    const mockStatus: DaemonStatus = {
      running: true,
      version: '0.1.0-test',
      pid: 12345,
      deviceId: 'dev-1',
      deviceName: 'desktop-host',
      role: 'hub',
      paired: false,
      hubOnline: true,
      deviceCount: 0,
      onlineDeviceCount: 0,
      sessionCount: 3,
      catalogCached: true,
      issues: [],
    };
    const program = createCoreCliProgram({
      config: configuration({ PIER_PORT: '19998', PIER_STATE_DIR: stateDir }),
      client: () =>
        ({
          daemonStatus: async () => {
            calledDaemonStatus = true;
            return mockStatus;
          },
        }) as unknown as PierClient,
      output: (value) => printed.push(value),
      exitOverride: true,
    });

    await program.parseAsync(
      ['/opt/managed-desktop-app/electron', '/opt/managed-desktop-app/cli.js', 'status', '--fast'],
      { from: 'node' },
    );
    assert.equal(calledDaemonStatus, true);
    assert.equal(printed.length, 1);
    assert.equal((printed[0] as { running: boolean }).running, true);
    assert.equal((printed[0] as { sessionCount: number }).sessionCount, 3);
  } finally {
    if (hadElectron) {
      Object.defineProperty(versions, 'electron', {
        value: prevElectron,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } else {
      delete versions.electron;
    }
    if (hadDefaultApp) {
      proc.defaultApp = prevDefaultApp;
    }
  }

  // 2. End-to-end real CLI entrypoint under simulated Electron-as-Node preload
  const preload =
    'data:text/javascript,' +
    encodeURIComponent(
      `Object.defineProperty(process.versions, 'electron', { value: '35.0.0', configurable: true });
       delete process.defaultApp;`,
    );
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    PIER_PORT: '19997',
    PIER_STATE_DIR: stateDir,
  };

  const versionRun = await execFileAsync(
    process.execPath,
    ['--import', preload, 'apps/daemon/src/cli.ts', '--version'],
    { env },
  );
  assert.match(versionRun.stdout.trim(), /^\d+\.\d+\.\d+/);

  const statusRun = await execFileAsync(
    process.execPath,
    ['--import', preload, 'apps/daemon/src/cli.ts', 'status', '--fast'],
    { env },
  );
  const statusJson = JSON.parse(statusRun.stdout) as { running: boolean; port: number };
  assert.equal(statusJson.running, false);
  assert.equal(statusJson.port, 19997);
});

test('Task 2: split CLI bundle avoids heavy static imports and CORE_SKIP_PLUGIN_INIT_COMMANDS covers core commands safely', async (t) => {
  // Verify CORE_SKIP_PLUGIN_INIT_COMMANDS includes lightweight core commands and preserves plugin-aware commands
  for (const fastCmd of [
    '-v',
    '--version',
    'status',
    'list',
    'read',
    'send',
    'create',
    'fork',
    'wait',
    'share',
    'provider',
    'runtime',
    'settings',
    'disconnect',
    'join',
    'start',
    'open',
    'devices',
    'doctor',
  ]) {
    assert.ok(
      CORE_SKIP_PLUGIN_INIT_COMMANDS.has(fastCmd),
      `Expected "${fastCmd}" to be in CORE_SKIP_PLUGIN_INIT_COMMANDS`,
    );
  }
  for (const pluginAwareCmd of ['serve', 'skill', 'mcp', 'help', '-h', '--help']) {
    assert.equal(
      CORE_SKIP_PLUGIN_INIT_COMMANDS.has(pluginAwareCmd),
      false,
      `"${pluginAwareCmd}" must NOT skip plugin initialization`,
    );
  }

  // Verify esbuild split output keeps cli.js static startup graph free of heavy server/DB/crypto/UI packages
  const outRoot = await mkdtemp(join(tmpdir(), 'pier-split-check-'));
  t.after(async () => {
    await rm(outRoot, { recursive: true, force: true });
  });
  const runtimeDependencies: Record<string, string> = {};
  for (const name of ['packages/sdk', 'apps/daemon']) {
    const manifest = JSON.parse(await readFile(join(name, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      if (!range.startsWith('workspace:')) runtimeDependencies[dep] = range;
    }
  }
  const outDir = join(outRoot, 'apps/daemon/src');
  const res = await build({
    absWorkingDir: process.cwd(),
    entryPoints: { cli: 'apps/daemon/src/cli.ts' },
    outdir: outDir,
    external: Object.keys(runtimeDependencies),
    bundle: true,
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    metafile: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    banner: {
      js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);',
    },
  });
  const cliEntryOut = join(outDir, 'cli.js');
  await writeFile(cliEntryOut, '#!/usr/bin/env node\n' + (await readFile(cliEntryOut, 'utf8')));
  if (process.platform !== 'win32') await chmod(cliEntryOut, 0o755);

  const outputs = res.metafile.outputs;
  const entryKey = Object.keys(outputs).find((k) => k.endsWith('/cli.js'));
  assert.ok(entryKey, 'Expected cli.js output');

  const visited = new Set<string>();
  const staticExternals = new Set<string>();
  const walkStatic = (key: string) => {
    if (visited.has(key)) return;
    visited.add(key);
    const meta = outputs[key];
    if (!meta) return;
    for (const imp of meta.imports) {
      if (imp.kind !== 'import-statement') continue;
      if (imp.external) {
        if (!imp.path.startsWith('node:')) staticExternals.add(imp.path);
      } else {
        walkStatic(imp.path);
      }
    }
  };
  walkStatic(entryKey);

  const forbidden = [
    'fastify',
    '@fastify/sse',
    '@fastify/static',
    '@fastify/websocket',
    'pg',
    'selfsigned',
    'sharp',
    'open',
    'ws',
    'zod',
    'ajv',
    'pino',
    'eventsource',
    'vscode-jsonrpc/node',
    '@modelcontextprotocol/sdk/server/index.js',
  ];
  for (const pkg of forbidden) {
    assert.equal(
      staticExternals.has(pkg),
      false,
      `cli.js static startup graph must not import "${pkg}" (got: ${[...staticExternals].join(', ')})`,
    );
  }
  const entryText = await readFile(cliEntryOut, 'utf8');
  assert.ok(entryText.startsWith('#!/usr/bin/env node\n'));
  const chunkKeys = Object.keys(outputs).filter((k) => k.includes('/chunks/'));
  assert.ok(chunkKeys.length > 0, 'Expected code-split chunks under chunks/');
  for (const chunkKey of chunkKeys.slice(0, 5)) {
    const chunkText = await readFile(chunkKey, 'utf8');
    assert.equal(chunkText.startsWith('#!'), false, `Chunk ${chunkKey} must not contain a shebang`);
  }
});

test('Task 3: GET /api/daemon/status enforces auth & tenant isolation, uses pure in-memory cachedSummary, and powers SDK + CLI --fast', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-daemon-status-'));
  const workDir = join(root, 'work');
  await mkdir(workDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const adapter = new SimpleTestAdapter();
  adapter.seed('s-1', workDir, { title: 'Visible 1' });
  adapter.seed('s-2', workDir, { title: 'Visible 2' });
  adapter.seed('s-hidden', workDir, { title: 'Hidden' });

  const journal = new SendJournal(root);
  const events = new EventStore(root);
  const devicesStore = new DevicesStore(root);
  const hub = new DeviceHub(devicesStore);
  const service = new FederatedService(
    [{ adapter, source: join(root, 'codex') }],
    () => true,
    hub,
    journal,
  );

  // Seed catalog into EventStore directly without calling directory.read()
  const initialList = await service.list();
  events.catalog(initialList, () => true, ['codex'], { mode: 'reconcile', request: 1 });
  const hiddenId = initialList.sessions.find((s) => s.nativeId === 's-hidden')!.id;
  journal.setSessionIsolation(hiddenId, { visibility: 'hidden' });

  // Seed two paired devices owned by different tenants via the public store API
  const aliceDevId = randomUUID();
  const bobDevId = randomUUID();
  devicesStore.enroll(aliceDevId, 'Alice Box', randomUUID(), 'alice');
  devicesStore.enroll(bobDevId, 'Bob Box', randomUUID(), 'bob');

  const app = buildServer({
    service,
    journal,
    events,
    hub,
    version: '0.1.0-status-test',
    policy: {
      resolvePrincipal: (req) => {
        const auth = req.headers.authorization;
        if (auth === 'Bearer user-alice') return { id: 'alice', role: 'user' };
        return undefined;
      },
    },
  });
  const addr = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
  });

  // 1. Unauthenticated request is rejected with 401
  const unauth = await app.inject({ method: 'GET', url: '/api/daemon/status' });
  assert.equal(unauth.statusCode, 401);

  // 2. Single-session share token is rejected with 403
  const visibleId = initialList.sessions.find((s) => s.nativeId === 's-1')!.id;
  const grant = journal.issueSessionGrant(visibleId, 'read-only', { ttlSeconds: 600 });
  const shareRes = await app.inject({
    method: 'GET',
    url: '/api/daemon/status',
    headers: { authorization: 'Bearer ' + grant.token },
  });
  assert.equal(shareRes.statusCode, 403);

  // 3. Admin probe BEFORE any directory.read(): catalogCached=false, zero adapter.list() fan-out
  // Wait for NativeObserver's initial startup scan to settle so we isolate daemonStatus() calls.
  await new Promise((resolve) => setTimeout(resolve, 60));
  const listCallsBefore = adapter.listCalls;
  const sdkClient = new PierClient({ baseUrl: addr, token: journal.token });
  const coldStatus = await sdkClient.daemonStatus();
  await sdkClient.daemonStatus();
  assert.equal(adapter.listCalls, listCallsBefore, 'daemonStatus must never trigger adapter.list');
  assert.equal(coldStatus.running, true);
  assert.equal(coldStatus.version, '0.1.0-status-test');
  assert.equal(coldStatus.pid, process.pid);
  assert.equal(coldStatus.role, 'hub');
  assert.equal(coldStatus.paired, false);
  assert.equal(coldStatus.hubOnline, true);
  assert.equal(coldStatus.deviceCount, 2);
  assert.equal(coldStatus.onlineDeviceCount, 0);
  assert.equal(coldStatus.catalogCached, false);
  assert.equal(coldStatus.sessionCount, 0);
  assert.deepEqual(coldStatus.issues, []);

  // 4. Prime catalog via GET /api/sessions, then verify daemonStatus reflects cached visible count (2, excluding hidden)
  const sessionsRes = await sdkClient.list();
  assert.equal(sessionsRes.sessions.length, 2);
  const warmStatus = await sdkClient.daemonStatus();
  assert.equal(warmStatus.catalogCached, true);
  assert.equal(warmStatus.sessionCount, 2);
  assert.equal(adapter.listCalls, listCallsBefore);

  // 5. Non-admin tenant user sees ONLY their own device count and NEVER host pid, maintenance, or global sessionCount
  const aliceRes = await app.inject({
    method: 'GET',
    url: '/api/daemon/status',
    headers: { authorization: 'Bearer user-alice' },
  });
  assert.equal(aliceRes.statusCode, 200);
  const aliceStatus = aliceRes.json() as DaemonStatus;
  assert.equal(aliceStatus.running, true);
  assert.equal(aliceStatus.pid, undefined);
  assert.equal(aliceStatus.maintenance, undefined);
  assert.equal(aliceStatus.sessionCount, undefined);
  assert.equal(aliceStatus.deviceCount, 1);
  assert.equal(aliceStatus.onlineDeviceCount, 0);
  assert.equal(aliceStatus.catalogCached, true);

  // 6. CLI `pier status` reuses cached daemonStatus without calling local.list(), and `--fast` only calls daemonStatus()
  let listCalled = 0;
  let devicesCalled = 0;
  let daemonStatusCalled = 0;
  const outputs: unknown[] = [];
  const port = Number(new URL(addr).port);
  const program = createCoreCliProgram({
    config: configuration({ PIER_PORT: String(port), PIER_STATE_DIR: root }),
    client: () =>
      ({
        daemonStatus: async () => {
          daemonStatusCalled += 1;
          return sdkClient.daemonStatus();
        },
        devices: async () => {
          devicesCalled += 1;
          return sdkClient.devices();
        },
        runtimes: async () => sdkClient.runtimes(),
        list: async () => {
          listCalled += 1;
          return sdkClient.list();
        },
        requestJson: (path: string) => sdkClient.requestJson(path),
      }) as unknown as PierClient,
    output: (v) => outputs.push(v),
    exitOverride: true,
  });

  await program.parseAsync(['node', 'pier', 'status', '--fast'], { from: 'node' });
  assert.equal(daemonStatusCalled, 1);
  assert.equal(devicesCalled, 0);
  assert.equal(listCalled, 0);
  assert.equal((outputs[0] as { sessionCount: number }).sessionCount, 2);

  await program.parseAsync(['node', 'pier', 'status'], { from: 'node' });
  assert.equal(daemonStatusCalled, 2);
  assert.equal(devicesCalled, 1);
  assert.equal(
    listCalled,
    0,
    'default pier status must skip local.list() when daemonStatus.catalogCached is true',
  );
  assert.equal((outputs[1] as { sessionCount: number }).sessionCount, 2);
});

test('Task 4: 1,000-session scale directory caching, revision invalidation, ETag 304, and sidebar search/grouping', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-1k-scale-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const adapter = new SimpleTestAdapter();
  const now = Date.now();
  for (let i = 0; i < 1000; i++) {
    adapter.seed(`sess-${String(i).padStart(4, '0')}`, `/workspace/repo-${i % 50}`, {
      title: `Work item #${i}`,
      updatedAt: new Date(now - i * 60_000).toISOString(),
      activity:
        i % 25 === 0
          ? { state: 'running', since: new Date(now - 5000).toISOString() }
          : { state: 'idle' },
    });
  }

  const journal = new SendJournal(root);
  const events = new EventStore(root);
  const service = new PierService([{ adapter, source: join(root, 'codex') }], () => true);
  const list = await service.list();
  events.catalog(list, () => true, ['codex'], { mode: 'reconcile', request: 1 });

  let fullCatalogReads = 0;
  let incrementalChecks = 0;
  const origCatalogAfter = events.catalogAfter.bind(events);
  events.catalogAfter = (rev: number) => {
    const res = origCatalogAfter(rev);
    if (rev === 0) fullCatalogReads += 1;
    else {
      incrementalChecks += 1;
      if (res) fullCatalogReads += 1;
    }
    return res;
  };

  const controller = new AbortController();
  const directory = new SessionDirectory(events, service, controller.signal);

  assert.equal(directory.cachedSummary().cached, false);
  const first = await directory.read();
  assert.equal(first.sessions.length, 1000);
  assert.equal(fullCatalogReads, 1);
  assert.equal(directory.cachedSummary().cached, true);
  assert.equal(directory.cachedSummary().sessionCount, 1000);

  // Subsequent reads with unchanged catalog_revision must reuse cached local sessions (no full re-parse)
  const second = await directory.read();
  assert.equal(second.sessions.length, 1000);
  assert.equal(fullCatalogReads, 1);
  assert.equal(incrementalChecks, 1);

  // Updating catalog bumps catalog_revision and immediately invalidates the cached snapshot
  adapter.seed('sess-1000', '/workspace/repo-0', {
    title: 'Newest session #1000',
    updatedAt: new Date(now + 60_000).toISOString(),
  });
  const nextList = await service.list();
  events.catalog(nextList, () => true, ['codex'], { mode: 'reconcile', request: 2 });
  const third = await directory.read();
  assert.equal(third.sessions.length, 1001);
  assert.equal(third.sessions[0]!.nativeId, 'sess-1000');
  assert.equal(fullCatalogReads, 2);
  assert.equal(directory.cachedSummary().sessionCount, 1001);

  // Verify sidebar search matching across all 1,001 sessions
  const matched = third.sessions.filter((s: Session) =>
    matchesSessionSearch(s, 'newest session #1000', 'Local'),
  );
  assert.equal(matched.length, 1);
  assert.equal(matched[0]!.nativeId, 'sess-1000');
});
