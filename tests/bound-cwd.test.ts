import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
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
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import {
  RuntimeBrokerClient,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';
import { openOrLaunchBrokerSocket } from '../apps/daemon/src/runtime-broker-process.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  extractBoundCwdFromError,
  INVALID_DIRECTORY_CODE,
  isFailedSendForTarget,
  isPathWithinBoundCwd,
  normalizeComparablePath,
} from '../apps/web/src/bound-cwd.ts';
import { buildFailedSendRecord } from '../apps/web/src/composer-failed-send.ts';
import { parseFailedSend } from '../apps/web/src/draft-schema.ts';
import { startFederatedDevice } from './fixtures/federated-device.ts';

const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const unix = { skip: process.platform === 'win32', timeout: 60_000 };

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeout = 10_000,
) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= deadline) assert.fail('Timed out waiting for ' + label);
    await delay(25);
  }
}

test('normalizeComparablePath and isPathWithinBoundCwd handle lexical .., ., POSIX/Windows separators, prefix collisions, and tilde safely', () => {
  assert.equal(normalizeComparablePath('/workspace/project///'), '/workspace/project');
  assert.equal(normalizeComparablePath('/ws/proj/../secret'), '/ws/secret');
  assert.equal(normalizeComparablePath('/ws/proj/a/./b/..'), '/ws/proj/a');
  assert.equal(normalizeComparablePath('/../../etc'), '/etc');
  assert.equal(normalizeComparablePath('~/repo/../other'), '~/other');
  assert.equal(normalizeComparablePath('c:\\Users\\Alice\\repo\\'), 'C:/Users/Alice/repo');
  assert.equal(normalizeComparablePath('/'), '/');
  assert.equal(normalizeComparablePath('c:\\'), 'C:/');

  // Exact match and subdirectories
  assert.equal(isPathWithinBoundCwd('/workspace/project', '/workspace/project'), true);
  assert.equal(isPathWithinBoundCwd('/workspace/project/', '/workspace/project'), true);
  assert.equal(isPathWithinBoundCwd('/workspace/project/sub/app', '/workspace/project'), true);
  assert.equal(isPathWithinBoundCwd('/ws/proj/a/./b/..', '/ws/proj'), true);

  // Lexical traversal escaping boundCwd MUST be rejected
  assert.equal(isPathWithinBoundCwd('/ws/proj/../secret', '/ws/proj'), false);
  assert.equal(isPathWithinBoundCwd('~/repo/../other', '~/repo'), false);
  assert.equal(
    isPathWithinBoundCwd('C:\\Users\\Alice\\repo\\..\\secret', 'C:\\Users\\Alice\\repo'),
    false,
  );

  // Prefix collision must NOT match
  assert.equal(isPathWithinBoundCwd('/workspace/project-other', '/workspace/project'), false);
  assert.equal(isPathWithinBoundCwd('/workspace', '/workspace/project'), false);

  // Tilde must never falsely match an absolute path (or vice versa)
  assert.equal(isPathWithinBoundCwd('~/other-repo', '/workspace/project'), false);
  assert.equal(isPathWithinBoundCwd('/workspace/project', '~/other-repo'), false);
  assert.equal(isPathWithinBoundCwd('~/repo/sub', '~/repo'), true);
  assert.equal(isPathWithinBoundCwd('~/repo2', '~/repo'), false);

  // Windows separators and drive letter case
  assert.equal(isPathWithinBoundCwd('C:\\Users\\Alice\\repo\\pkg', 'c:/users/alice/repo'), true);
  assert.equal(isPathWithinBoundCwd('C:\\Users\\Alice\\repo2', 'C:\\Users\\Alice\\repo'), false);
  assert.equal(isPathWithinBoundCwd('C:\\anything', 'c:\\'), true);

  // Empty inputs
  assert.equal(isPathWithinBoundCwd('', '/workspace/project'), false);
  assert.equal(isPathWithinBoundCwd('/workspace/project', ''), false);
});

test('extractBoundCwdFromError prefers structured details.boundCwd and parses legacy Chinese/English error messages including trailing periods', () => {
  assert.equal(
    extractBoundCwdFromError(
      { boundCwd: '  /workspace/project  ' },
      '当前绑定项目目录为 /other/path，请在该目录下新建会话。',
    ),
    '/workspace/project',
  );

  // Legacy Chinese sidecar message format
  assert.equal(
    extractBoundCwdFromError(
      undefined,
      'Legacy IDE Sidecar 当前绑定项目目录为 /workspace/project，请在该目录下新建会话。',
    ),
    '/workspace/project',
  );

  // Path with spaces
  assert.equal(
    extractBoundCwdFromError(
      undefined,
      'Legacy IDE Sidecar 当前绑定项目目录为 /Users/alice/My Project，请在该目录下新建会话。',
    ),
    '/Users/alice/My Project',
  );

  // English sentence terminated by period + space (including dotted path segments)
  assert.equal(
    extractBoundCwdFromError(
      undefined,
      'Bound workspace directory is /Users/alice/app. Please switch.',
    ),
    '/Users/alice/app',
  );
  assert.equal(
    extractBoundCwdFromError(
      undefined,
      'Bound workspace directory is /Users/alice/v1.2/my.app. Please switch.',
    ),
    '/Users/alice/v1.2/my.app',
  );
  assert.equal(
    extractBoundCwdFromError(
      undefined,
      'Bound project directory: "/workspace/My App". Please switch.',
    ),
    '/workspace/My App',
  );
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

test('buildFailedSendRecord, parseFailedSend, and isFailedSendForTarget enforce (deviceId, agent) ownership with legacy compatibility', () => {
  const structuredErr = new PierClientError(
    INVALID_DIRECTORY_CODE,
    'Directory mismatch',
    409,
    undefined,
    { boundCwd: '/workspace/ide-root' },
  );
  const record1 = buildFailedSendRecord(structuredErr, 'zh', 'req-1', {
    agent: 'ide-sidecar',
    deviceId: '',
  });
  assert.equal(record1.code, INVALID_DIRECTORY_CODE);
  assert.equal(record1.boundCwd, '/workspace/ide-root');
  assert.equal(record1.agent, 'ide-sidecar');
  assert.equal(record1.deviceId, '');
  const parsed1 = parseFailedSend(record1);
  assert.equal(parsed1?.boundCwd, '/workspace/ide-root');
  assert.equal(parsed1?.agent, 'ide-sidecar');
  assert.equal(parsed1?.deviceId, '');

  assert.equal(isFailedSendForTarget(parsed1, { agent: 'ide-sidecar', deviceId: '' }), true);
  assert.equal(isFailedSendForTarget(parsed1, { agent: 'codex', deviceId: '' }), false);
  assert.equal(
    isFailedSendForTarget(parsed1, { agent: 'ide-sidecar', deviceId: 'remote-dev-1' }),
    false,
  );

  // Legacy failedSend without agent/deviceId stays compatible.
  const legacyErr = new PierClientError(
    INVALID_DIRECTORY_CODE,
    'Legacy IDE Sidecar 当前绑定项目目录为 /workspace/project，请在该目录下新建会话。',
    409,
  );
  const record2 = buildFailedSendRecord(legacyErr, 'zh', 'req-2');
  assert.equal(record2.boundCwd, '/workspace/project');
  assert.equal(parseFailedSend(record2)?.boundCwd, '/workspace/project');
  assert.equal(isFailedSendForTarget(record2, { agent: 'any-agent', deviceId: '' }), true);
});

test('resolveAdapterBoundCwd isolates throwing third-party getters and PierService/HTTP expose static & dynamic boundCwd', async (t) => {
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
  const throwingAdapter = makeAdapter('broken-ide', () => {
    throw new Error('sidecar getter exploded');
  });
  const openAdapter = makeAdapter('open-cli');

  assert.equal(resolveAdapterBoundCwd(staticAdapter), join(dir, 'static-ws'));
  assert.equal(resolveAdapterBoundCwd(dynamicAdapter), join(dir, 'ide-workspace-a'));
  assert.equal(resolveAdapterBoundCwd(throwingAdapter), undefined);
  assert.equal(resolveAdapterBoundCwd(openAdapter), undefined);

  const service = new PierService(
    [
      { adapter: staticAdapter, source: join(dir, 's1') },
      { adapter: dynamicAdapter, source: join(dir, 's2') },
      { adapter: throwingAdapter, source: join(dir, 's3') },
      { adapter: openAdapter, source: join(dir, 's4') },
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
  assert.equal(runtimes.find((r) => r.id === 'broken-ide')?.boundCwd, undefined);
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
  assert.equal(
    (await client.runtimes()).find((r) => r.id === 'dynamic-ide')?.boundCwd,
    join(dir, 'ide-workspace-b'),
  );
  dynamicBound = undefined;
  assert.equal((await client.runtimes()).find((r) => r.id === 'dynamic-ide')?.boundCwd, undefined);
});

test('real DeviceNode <-> DeviceHub WebSocket link refreshes dynamic boundCwd updates and clears without reconnecting', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-bound-cwd-ws-'));
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(nodeDir, { recursive: true, mode: 0o700 });

  let remoteBound: string | undefined = '/remote/workspace/alpha';
  const stubSession: NativeSession = {
    nativeId: 's1',
    cwd: nodeDir,
    title: 'Remote Session',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const hubAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    list: async () => [],
    lookup: async () => stubSession,
    read: async () => ({ session: stubSession, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'h1' }),
  };
  const nodeAdapter: Adapter = {
    agent: 'ide-sidecar',
    supportsPierMcp: true,
    boundCwd: () => remoteBound,
    list: async () => [stubSession],
    lookup: async () => stubSession,
    read: async () => ({ session: stubSession, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'n1' }),
  };

  const hubDev = await startFederatedDevice(hubAdapter, hubDir, 'Hub', join(hubDir, 'src'));
  const nodeDev = await startFederatedDevice(nodeAdapter, nodeDir, 'Node', join(nodeDir, 'src'));
  t.after(async () => {
    await nodeDev.node.close();
    await hubDev.node.close();
    await nodeDev.server.close();
    await hubDev.server.close();
    nodeDev.journal.close();
    hubDev.journal.close();
    nodeDev.store.close();
    hubDev.store.close();
    await rm(root, { recursive: true, force: true });
  });

  const { link } = await hubDev.client.deviceInvitation(hubDev.url);
  await nodeDev.client.joinDevice(link);
  const remoteId = nodeDev.store.id;
  await waitFor(() => hubDev.hub.online(remoteId), 'remote node online');

  // 1. Handshake snapshot + live RPC reports initial boundCwd.
  const initial = await hubDev.client.runtimes({ deviceId: remoteId });
  assert.equal(initial.find((r) => r.id === 'ide-sidecar')?.boundCwd, '/remote/workspace/alpha');

  // 2. Remote IDE switches workspace while WebSocket stays connected -> Hub observes new boundCwd!
  remoteBound = '/remote/workspace/beta';
  const switched = await hubDev.client.runtimes({ deviceId: remoteId });
  assert.equal(switched.find((r) => r.id === 'ide-sidecar')?.boundCwd, '/remote/workspace/beta');

  // 3. Remote IDE sidecar closes / clears boundCwd -> Hub clears stale boundCwd!
  remoteBound = undefined;
  const cleared = await hubDev.client.runtimes({ deviceId: remoteId });
  assert.equal(cleared.find((r) => r.id === 'ide-sidecar')?.boundCwd, undefined);
});

test(
  'RuntimeBrokerServer projects and dynamically syncs Adapter.boundCwd across both success and error broker calls',
  unix,
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-bound-cwd-broker-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const boundFile = join(root, 'bound.txt');
    const failListFile = join(root, 'fail-list.flag');
    await writeFile(boundFile, join(root, 'ws-initial'));

    const modPath = join(root, 'bound-broker-rt.mjs');
    await writeFile(
      modPath,
      `import { existsSync, readFileSync } from 'node:fs';
const root = ${JSON.stringify(root)};
const boundFile = ${JSON.stringify(boundFile)};
const failListFile = ${JSON.stringify(failListFile)};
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
        async list() {
          if (existsSync(failListFile)) {
            throw new Error('sidecar temporarily offline');
          }
          return [];
        },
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

    // 1. Success path refreshes boundCwd.
    await writeFile(boundFile, join(root, 'ws-switched'));
    await service.list();
    assert.equal(
      service.runtimeSources().find((r) => r.id === 'bound-rt')?.boundCwd,
      join(root, 'ws-switched'),
    );

    // 2. Error path (adapter throws when sidecar stops and clears boundCwd) MUST still sync and clear proxy!
    await rm(boundFile, { force: true });
    await writeFile(failListFile, '1');
    const erroredList = await service.list();
    assert.ok(erroredList.issues.length > 0, 'list() should surface adapter error as issue');
    assert.equal(
      service.runtimeSources().find((r) => r.id === 'bound-rt')?.boundCwd,
      undefined,
      'broker error path must still clear stale boundCwd on proxy',
    );
  },
);
