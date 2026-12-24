import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PierError,
  resolveAdapterBoundCwd,
  type Adapter,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { isProcessAlive } from '../apps/daemon/src/daemon-control.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { deviceNodeIdentity } from '../apps/daemon/src/device-node-identity.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import {
  RuntimeBrokerClient,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';
import { openOrLaunchBrokerSocket } from '../apps/daemon/src/runtime-broker-process.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  extractBoundCwdFromError,
  INVALID_DIRECTORY_CODE,
  isPathWithinBoundCwd,
  normalizeComparablePath,
} from '../apps/web/src/bound-cwd.ts';
import { buildFailedSendRecord } from '../apps/web/src/composer-failed-send.ts';
import { parseFailedSend } from '../apps/web/src/draft-schema.ts';

const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const unix = { skip: process.platform === 'win32', timeout: 60_000 };

test('normalizeComparablePath and isPathWithinBoundCwd handle POSIX, Windows, trailing slashes, prefix collisions, and unexpanded tilde safely', () => {
  assert.equal(normalizeComparablePath('/data00/home/xubaifu///'), '/data00/home/xubaifu');
  assert.equal(normalizeComparablePath('c:\\Users\\Alice\\repo\\'), 'C:/Users/Alice/repo');
  assert.equal(normalizeComparablePath('/'), '/');
  assert.equal(normalizeComparablePath('c:\\'), 'C:/');

  // Exact match and subdirectories
  assert.equal(isPathWithinBoundCwd('/data00/home/xubaifu', '/data00/home/xubaifu'), true);
  assert.equal(isPathWithinBoundCwd('/data00/home/xubaifu/', '/data00/home/xubaifu'), true);
  assert.equal(isPathWithinBoundCwd('/data00/home/xubaifu/sub/app', '/data00/home/xubaifu'), true);

  // Prefix collision must NOT match
  assert.equal(isPathWithinBoundCwd('/data00/home/xubaifu-other', '/data00/home/xubaifu'), false);
  assert.equal(isPathWithinBoundCwd('/data00/home', '/data00/home/xubaifu'), false);

  // Tilde must never falsely match an absolute path (or vice versa)
  assert.equal(isPathWithinBoundCwd('~/ai-pier-promo', '/data00/home/xubaifu'), false);
  assert.equal(isPathWithinBoundCwd('/data00/home/xubaifu', '~/ai-pier-promo'), false);
  assert.equal(isPathWithinBoundCwd('~/repo/sub', '~/repo'), true);
  assert.equal(isPathWithinBoundCwd('~/repo2', '~/repo'), false);

  // Windows separators and drive letter case
  assert.equal(isPathWithinBoundCwd('C:\\Users\\Alice\\repo\\pkg', 'c:/users/alice/repo'), true);
  assert.equal(isPathWithinBoundCwd('C:\\Users\\Alice\\repo2', 'C:\\Users\\Alice\\repo'), false);
  assert.equal(isPathWithinBoundCwd('C:\\anything', 'c:\\'), true);

  // Empty inputs
  assert.equal(isPathWithinBoundCwd('', '/data00/home/xubaifu'), false);
  assert.equal(isPathWithinBoundCwd('/data00/home/xubaifu', ''), false);
});

test('extractBoundCwdFromError prefers structured details.boundCwd and parses legacy Chinese/English error messages', () => {
  assert.equal(
    extractBoundCwdFromError(
      { boundCwd: '  /data00/home/xubaifu  ' },
      '当前绑定项目目录为 /other/path，请在该目录下新建会话。',
    ),
    '/data00/home/xubaifu',
  );

  // Legacy runtime-agy-app message format
  assert.equal(
    extractBoundCwdFromError(
      undefined,
      'Antigravity App Sidecar 当前绑定项目目录为 /data00/home/xubaifu，请在该目录下新建会话。',
    ),
    '/data00/home/xubaifu',
  );

  // Path with spaces
  assert.equal(
    extractBoundCwdFromError(
      undefined,
      'Antigravity App Sidecar 当前绑定项目目录为 /Users/alice/My Project，请在该目录下新建会话。',
    ),
    '/Users/alice/My Project',
  );

  // English / Windows message
  assert.equal(
    extractBoundCwdFromError(
      undefined,
      'Current bound workspace directory: C:\\Users\\Alice\\repo, please create inside it.',
    ),
    'C:\\Users\\Alice\\repo',
  );

  // Unrelated invalid_directory message without a bound workspace
  assert.equal(extractBoundCwdFromError(undefined, '工作目录不存在或不可访问。'), undefined);
});

test('buildFailedSendRecord and parseFailedSend preserve extracted boundCwd for invalid_directory failures', () => {
  const structuredErr = new PierClientError(
    INVALID_DIRECTORY_CODE,
    'Directory mismatch',
    409,
    undefined,
    { boundCwd: '/workspace/ide-root' },
  );
  const record1 = buildFailedSendRecord(structuredErr, 'zh', 'req-1');
  assert.equal(record1.code, INVALID_DIRECTORY_CODE);
  assert.equal(record1.boundCwd, '/workspace/ide-root');
  assert.equal(parseFailedSend(record1)?.boundCwd, '/workspace/ide-root');

  const legacyErr = new PierClientError(
    INVALID_DIRECTORY_CODE,
    'Antigravity App Sidecar 当前绑定项目目录为 /data00/home/xubaifu，请在该目录下新建会话。',
    409,
  );
  const record2 = buildFailedSendRecord(legacyErr, 'zh', 'req-2');
  assert.equal(record2.code, INVALID_DIRECTORY_CODE);
  assert.equal(record2.boundCwd, '/data00/home/xubaifu');
  assert.equal(parseFailedSend(record2)?.boundCwd, '/data00/home/xubaifu');
});

test('PierService, HTTP /api/runtimes, and /api/create/catalog expose static and dynamic Adapter.boundCwd', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-bound-cwd-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let dynamicBound: string | undefined = join(dir, 'ide-workspace-a');
  const stubSession: NativeSession = {
    nativeId: 's1',
    cwd: dir,
    title: 'Sample',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };

  const makeAdapter = (agent: string, boundCwd?: Adapter['boundCwd']): Adapter => ({
    agent,
    ...(boundCwd !== undefined ? { boundCwd } : {}),
    list: async () => [stubSession],
    lookup: async () => stubSession,
    read: async () => ({ session: stubSession, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'created-1' }),
  });

  const staticAdapter = makeAdapter('static-ide', join(dir, 'static-ws'));
  const dynamicAdapter = makeAdapter('dynamic-ide', () => dynamicBound);
  const openAdapter = makeAdapter('open-cli');

  assert.equal(resolveAdapterBoundCwd(staticAdapter), join(dir, 'static-ws'));
  assert.equal(resolveAdapterBoundCwd(dynamicAdapter), join(dir, 'ide-workspace-a'));
  assert.equal(resolveAdapterBoundCwd(openAdapter), undefined);

  const service = new PierService(
    [
      { adapter: staticAdapter, source: join(dir, 's1') },
      { adapter: dynamicAdapter, source: join(dir, 's2') },
      { adapter: openAdapter, source: join(dir, 's3') },
    ],
    () => true,
  );

  const journal = new SendJournal(dir);
  const app = buildServer({ service, journal });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    journal.close();
  });

  const client = new PierClient({ baseUrl, token: journal.token });

  const runtimes = await client.runtimes();
  assert.equal(runtimes.find((r) => r.id === 'static-ide')?.boundCwd, join(dir, 'static-ws'));
  assert.equal(
    runtimes.find((r) => r.id === 'dynamic-ide')?.boundCwd,
    join(dir, 'ide-workspace-a'),
  );
  assert.equal(runtimes.find((r) => r.id === 'open-cli')?.boundCwd, undefined);

  // Catalog snapshot also exposes boundCwd.
  const catalogRes = await fetch(`${baseUrl}/api/create/catalog`, {
    headers: { Authorization: `Bearer ${journal.token}` },
  });
  assert.equal(catalogRes.status, 200);
  const catalog = (await catalogRes.json()) as {
    runtimes: Array<{ id: string; boundCwd?: string }>;
  };
  assert.equal(
    catalog.runtimes.find((r) => r.id === 'dynamic-ide')?.boundCwd,
    join(dir, 'ide-workspace-a'),
  );

  // Dynamic boundCwd updates reflect immediately on next read.
  dynamicBound = join(dir, 'ide-workspace-b');
  const updated = await client.runtimes();
  assert.equal(updated.find((r) => r.id === 'dynamic-ide')?.boundCwd, join(dir, 'ide-workspace-b'));

  dynamicBound = undefined;
  const cleared = await client.runtimes();
  assert.equal(cleared.find((r) => r.id === 'dynamic-ide')?.boundCwd, undefined);
});

test('Federation deviceNodeIdentity -> DeviceHub -> FederatedService.remoteRuntimes propagates boundCwd', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-bound-cwd-fed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stubSession: NativeSession = {
    nativeId: 's1',
    cwd: dir,
    title: 'Remote',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const ideAdapter: Adapter = {
    agent: 'ide-sidecar',
    supportsPierMcp: true,
    boundCwd: '/remote/workspace/project',
    list: async () => [stubSession],
    lookup: async () => stubSession,
    read: async () => ({ session: stubSession, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'r-1' }),
  };
  const cliAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    list: async () => [],
    lookup: async () => stubSession,
    read: async () => ({ session: stubSession, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'r-2' }),
  };
  const nodeService = new PierService(
    [
      { adapter: ideAdapter, source: join(dir, 'ide'), label: 'IDE Sidecar' },
      { adapter: cliAdapter, source: join(dir, 'cli'), label: 'Codex' },
    ],
    () => true,
  );

  const identity = deviceNodeIdentity(
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    nodeService,
    [],
    false,
  );
  assert.deepEqual(identity.runtimeBoundCwds, {
    'ide-sidecar': '/remote/workspace/project',
  });

  // Verify FederatedService.remoteRuntimes surfaces boundCwd from hub link state.
  const deviceId = '11111111-1111-4111-8111-111111111111';
  const fakeHub = {
    store: {
      get: async (id: string) =>
        id === deviceId ? { id: deviceId, name: 'Remote Box', sessions: [] } : undefined,
    },
    pierCreationSources: () =>
      identity.creationSources.map((s) => ({
        ...s,
        label: identity.runtimeLabels[s.agent],
      })),
    runtimeWireApis: () => identity.runtimeWireApis,
    runtimeBoundCwds: () => identity.runtimeBoundCwds,
    supportsCreationControls: () => true,
  } as unknown as DeviceHub;

  const fedJournal = new SendJournal(dir);
  t.after(() => fedJournal.close());
  const fed = new FederatedService([], () => true, fakeHub, fedJournal);
  const remoteRuntimes = await fed.remoteRuntimes(deviceId);
  assert.equal(
    remoteRuntimes.find((r) => r.id === 'ide-sidecar')?.boundCwd,
    '/remote/workspace/project',
  );
  assert.equal(remoteRuntimes.find((r) => r.id === 'codex')?.boundCwd, undefined);
});

test(
  'RuntimeBrokerServer projects and dynamically syncs Adapter.boundCwd across broker proxy',
  unix,
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-bound-cwd-broker-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const boundFile = join(root, 'bound.txt');
    await writeFile(boundFile, join(root, 'ws-initial'));

    const modPath = join(root, 'bound-broker-rt.mjs');
    await writeFile(
      modPath,
      `import { existsSync, readFileSync } from 'node:fs';
const root = ${JSON.stringify(root)};
const boundFile = ${JSON.stringify(boundFile)};
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'bound-rt',
  label: 'Bound Broker Runtime',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'bound-rt',
        boundCwd() {
          if (!existsSync(boundFile)) return undefined;
          const v = readFileSync(boundFile, 'utf8').trim();
          return v || undefined;
        },
        async list() { return []; },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send(id) { return { nativeId: id }; },
        async create() { return { nativeId: 'c1' }; },
      },
    };
  },
};
`,
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: modPath }]));

    const journal = new SendJournal(state);
    const events = new EventStore(state);
    const providers = new ProviderStore(state);
    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const socket = await openOrLaunchBrokerSocket(entry, { stateDir: state, env });
    const client = new RuntimeBrokerClient(socket, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      events: asEventStorage(events),
      providers,
      servers: () => ({}),
    });
    const pidFile = join(state, 'runtime-broker.pid');

    t.after(async () => {
      await client.detachForShutdown().catch(() => undefined);
      await stopRuntimeBroker(state, { force: true }).catch(() => undefined);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        if (isProcessAlive(pid)) process.kill(pid, 'SIGTERM');
      }
      journal.close();
      events.close();
      await rm(root, { recursive: true, force: true });
    });

    await client.attach();
    const service = new PierService(client.bindings, () => true);

    assert.equal(
      service.runtimeSources().find((r) => r.id === 'bound-rt')?.boundCwd,
      join(root, 'ws-initial'),
    );

    // Change bound directory on disk; next broker call refreshes capabilities automatically.
    await writeFile(boundFile, join(root, 'ws-switched'));
    await service.list();
    assert.equal(
      service.runtimeSources().find((r) => r.id === 'bound-rt')?.boundCwd,
      join(root, 'ws-switched'),
    );

    // Clear bound directory; proxy must remove stale boundCwd rather than keeping old value.
    await rm(boundFile, { force: true });
    await service.list();
    assert.equal(service.runtimeSources().find((r) => r.id === 'bound-rt')?.boundCwd, undefined);
  },
);
