import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { isProcessAlive } from '../apps/daemon/src/daemon-control.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import {
  inspectRuntimeBroker,
  RuntimeBrokerClient,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';
import { openOrLaunchBrokerSocket } from '../apps/daemon/src/runtime-broker-process.ts';
import type { BrokerExpectedRuntime } from '../apps/daemon/src/runtime-broker-protocol.ts';

const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const unix = { skip: process.platform === 'win32', timeout: 60_000 };

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeout = 15_000,
) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= deadline) assert.fail('Timed out waiting for ' + label);
    await delay(25);
  }
}

function expectedRuntimeFor(
  id: string,
  modulePath: string,
  options: Record<string, unknown> = {},
): BrokerExpectedRuntime {
  const st = statSync(modulePath);
  return {
    id,
    module: modulePath,
    mtimeMs: st.mtimeMs,
    size: st.size,
    optionsJson: JSON.stringify(options),
  };
}

function makeRuntimeModuleSource(params: {
  id: string;
  label: string;
  root: string;
  busyFlag: string;
  versionTag: string;
  extraPadding?: string;
}) {
  return `import { existsSync } from 'node:fs';
const root = ${JSON.stringify(params.root)};
const busyFlag = ${JSON.stringify(params.busyFlag)};
const versionTag = ${JSON.stringify(params.versionTag)};
// padding: ${params.extraPadding ?? ''}
let counter = 0;
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: ${JSON.stringify(params.id)},
  label: ${JSON.stringify(params.label)},
  create({ options }) {
    const rev = options?.revision ?? 0;
    const makeSession = (nativeId) => ({
      nativeId,
      cwd: root,
      title: versionTag + ':rev' + rev + ':pid' + process.pid,
      updatedAt: new Date().toISOString(),
      activity: { state: nativeId === 'active-1' && existsSync(busyFlag) ? 'running' : 'idle' },
    });
    return {
      source: root,
      adapter: {
        agent: ${JSON.stringify(params.id)},
        async list() { return [makeSession('active-1')]; },
        async lookup(id) { return makeSession(id); },
        async read(id) {
          return {
            session: makeSession(id),
            access: { mode: 'reply' },
            messages: [],
          };
        },
        async send(id) { return { nativeId: id }; },
        async create() {
          counter += 1;
          return { nativeId: versionTag + '-created-' + counter + '-rev' + rev };
        },
        async fork(id) {
          counter += 1;
          return { nativeId: versionTag + '-forked-' + id + '-' + counter + '-rev' + rev };
        },
      },
    };
  },
};
`;
}

async function createHarness(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-rb-nonblock-')));
  const state = join(root, 'state');
  await mkdir(state, { mode: 0o700 });
  const journal = new SendJournal(state);
  const events = new EventStore(state);
  const providers = new ProviderStore(state);
  const pidFile = join(state, 'runtime-broker.pid');
  const activeClients = new Set<RuntimeBrokerClient>();

  t.after(async () => {
    for (const client of activeClients) {
      await client.detachForShutdown().catch(() => undefined);
    }
    try {
      await stopRuntimeBroker(state, { force: true }).catch(() => undefined);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        if (isProcessAlive(pid)) {
          process.kill(pid, 'SIGTERM');
          await waitFor(() => !isProcessAlive(pid), 'broker exit', 5_000).catch(() => undefined);
        }
      }
    } finally {
      journal.close();
      events.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  async function attachClient(options: {
    env?: NodeJS.ProcessEnv;
    hostVersion?: string;
    expectedRuntimes?: BrokerExpectedRuntime[];
    replaceRetryDelayMs?: number;
  }) {
    const env = options.env ?? { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const socket = await openOrLaunchBrokerSocket(entry, { stateDir: state, env });
    const client = new RuntimeBrokerClient(socket, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      events: asEventStorage(events),
      providers,
      servers: () => ({}),
      expectedRuntimes: options.expectedRuntimes,
      hostVersion: options.hostVersion,
      replaceRetryDelayMs: options.replaceRetryDelayMs ?? 60,
      relaunch: () => openOrLaunchBrokerSocket(entry, { stateDir: state, env }),
    });
    activeClients.add(client);
    await client.attach();
    return client;
  }

  return { root, state, attachClient, activeClients };
}

test(
  'in-place runtime package upgrade (mtime/size drift) keeps active session alive, allows create & fork without 409, and hot-replaces automatically once idle',
  unix,
  async (t) => {
    const { root, state, attachClient, activeClients } = await createHarness(t);
    const modPath = join(root, 'alpha-rt.mjs');
    const busyFlag = join(root, 'alpha-busy.flag');

    await writeFile(
      modPath,
      makeRuntimeModuleSource({
        id: 'alpha-rt',
        label: 'Alpha Runtime',
        root,
        busyFlag,
        versionTag: 'v1',
      }),
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: modPath }]));

    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const client1 = await attachClient({
      env,
      expectedRuntimes: [expectedRuntimeFor('alpha-rt', modPath)],
    });
    const service1 = new PierService(client1.bindings, () => true);
    const [initialSession] = (await service1.list()).sessions;
    assert.ok(initialSession);

    // Start an active session managed by Pier so broker stays pinned during upgrade.
    await writeFile(busyFlag, '1');
    await (
      await service1.prepareSend(
        initialSession.id,
        'Keep active',
        undefined,
        undefined,
        crypto.randomUUID(),
      )
    ).deliver();

    const beforeStatus = await client1.inspectStatus();
    assert.equal(beforeStatus.running, true);
    assert.equal(beforeStatus.pendingUpgrade, false);
    const oldPid = beforeStatus.pid!;

    // Detach client1 (simulating daemon restart / reconnect after in-place npm upgrade).
    await client1.detachForShutdown();
    activeClients.delete(client1);

    // In-place overwrite: same path, different mtimeMs and size (v1 -> v2).
    await delay(20);
    await writeFile(
      modPath,
      makeRuntimeModuleSource({
        id: 'alpha-rt',
        label: 'Alpha Runtime',
        root,
        busyFlag,
        versionTag: 'v2',
        extraPadding: 'upgraded-package-bytes-change-size-and-mtime',
      }),
    );

    const client2 = await attachClient({
      env,
      expectedRuntimes: [expectedRuntimeFor('alpha-rt', modPath)],
      replaceRetryDelayMs: 60,
    });
    const service2 = new PierService(client2.bindings, () => true);

    // Active session keeps old broker PID alive and reports pendingUpgrade === true.
    const driftedStatus = await client2.inspectStatus();
    assert.equal(driftedStatus.pid, oldPid, 'active session must keep old broker alive');
    assert.equal(driftedStatus.pendingUpgrade, true);
    assert.equal(driftedStatus.activeSessions, 1);

    // Graceful reload still protects the active session with 409 runtime_busy.
    await assert.rejects(client2.reload({ force: false }), (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'runtime_busy');
      return true;
    });

    // Both create and fork MUST succeed with zero 409 blocking while pendingUpgrade is true!
    const createdWhileDrifted = await (
      await service2.prepareCreate('alpha-rt', root, crypto.randomUUID(), 'Create during upgrade')
    ).deliver();
    assert.match(createdWhileDrifted.nativeId, /^v1-created-/);

    const forkedWhileDrifted = await (
      await service2.prepareFork(initialSession.id, {
        text: 'Fork during upgrade',
        requestId: crypto.randomUUID(),
      })
    ).deliver();
    assert.match(forkedWhileDrifted.nativeId, /^v1-forked-/);

    // Active session stayed alive and undisturbed throughout.
    assert.equal((await client2.inspectStatus()).pid, oldPid);
    assert.equal((await service2.read(initialSession.id)).session.activity.state, 'running');

    // Once active session becomes idle, BrokerReplacement hot-replaces automatically!
    await rm(busyFlag, { force: true });
    await waitFor(async () => {
      const st = await client2.inspectStatus();
      return st.running && st.pid !== oldPid && st.pendingUpgrade === false;
    }, 'automatic hot-replacement after active session drains');

    const newStatus = await client2.inspectStatus();
    assert.notEqual(newStatus.pid, oldPid);
    assert.equal(newStatus.pendingUpgrade, false);

    // Post-replacement create now runs the upgraded v2 module!
    const createdAfterUpgrade = await (
      await service2.prepareCreate(
        'alpha-rt',
        root,
        crypto.randomUUID(),
        'Create after automatic hot-replace',
      )
    ).deliver();
    assert.match(createdAfterUpgrade.nativeId, /^v2-created-/);
  },
);

test(
  'hostVersion drift and env/options drift allow create & fork without 409 while busy, then auto-replace once idle',
  unix,
  async (t) => {
    const { root, state, attachClient, activeClients } = await createHarness(t);
    const modPath = join(root, 'beta-rt.mjs');
    const busyFlag = join(root, 'beta-busy.flag');

    await writeFile(
      modPath,
      makeRuntimeModuleSource({
        id: 'beta-rt',
        label: 'Beta Runtime',
        root,
        busyFlag,
        versionTag: 'beta',
      }),
    );
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: modPath, options: { revision: 1 } }]),
    );

    const env1 = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
      ANTHROPIC_BASE_URL: 'https://v1.example',
    };
    const client1 = await attachClient({
      env: env1,
      expectedRuntimes: [expectedRuntimeFor('beta-rt', modPath, { revision: 1 })],
    });
    const service1 = new PierService(client1.bindings, () => true);
    const [session] = (await service1.list()).sessions;
    assert.ok(session);
    await writeFile(busyFlag, '1');
    await (
      await service1.prepareSend(session.id, 'Hold busy', undefined, undefined, crypto.randomUUID())
    ).deliver();
    const oldPid = (await client1.inspectStatus()).pid!;
    await client1.detachForShutdown();
    activeClients.delete(client1);

    // 1) hostVersion drift only
    const clientHostDrift = await attachClient({
      env: env1,
      hostVersion: '99.99.99-test-upgrade',
      expectedRuntimes: [expectedRuntimeFor('beta-rt', modPath, { revision: 1 })],
      replaceRetryDelayMs: 60,
    });
    const serviceHostDrift = new PierService(clientHostDrift.bindings, () => true);
    const hostDriftStatus = await clientHostDrift.inspectStatus();
    assert.equal(hostDriftStatus.pid, oldPid);
    assert.equal(hostDriftStatus.pendingUpgrade, true);

    const createdHostDrift = await (
      await serviceHostDrift.prepareCreate(
        'beta-rt',
        root,
        crypto.randomUUID(),
        'Create on hostVersion drift',
      )
    ).deliver();
    assert.match(createdHostDrift.nativeId, /^beta-created-.*-rev1$/);
    const forkedHostDrift = await (
      await serviceHostDrift.prepareFork(session.id, {
        text: 'Fork on hostVersion drift',
        requestId: crypto.randomUUID(),
      })
    ).deliver();
    assert.match(forkedHostDrift.nativeId, /^beta-forked-.*-rev1$/);
    await clientHostDrift.detachForShutdown();
    activeClients.delete(clientHostDrift);

    // 2) env + options drift simultaneously
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: modPath, options: { revision: 2 } }]),
    );
    const env2 = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
      ANTHROPIC_BASE_URL: 'https://v2.example',
    };
    const clientEnvOptDrift = await attachClient({
      env: env2,
      expectedRuntimes: [expectedRuntimeFor('beta-rt', modPath, { revision: 2 })],
      replaceRetryDelayMs: 60,
    });
    const serviceEnvOptDrift = new PierService(clientEnvOptDrift.bindings, () => true);
    const envOptStatus = await clientEnvOptDrift.inspectStatus();
    assert.equal(envOptStatus.pid, oldPid);
    assert.equal(envOptStatus.pendingUpgrade, true);

    const createdEnvOpt = await (
      await serviceEnvOptDrift.prepareCreate(
        'beta-rt',
        root,
        crypto.randomUUID(),
        'Create on env+options drift',
      )
    ).deliver();
    assert.match(createdEnvOpt.nativeId, /^beta-created-.*-rev1$/);
    const forkedEnvOpt = await (
      await serviceEnvOptDrift.prepareFork(session.id, {
        text: 'Fork on env+options drift',
        requestId: crypto.randomUUID(),
      })
    ).deliver();
    assert.match(forkedEnvOpt.nativeId, /^beta-forked-.*-rev1$/);

    // Release active session -> auto hot-replace kicks in and picks up revision 2.
    await rm(busyFlag, { force: true });
    await waitFor(async () => {
      const st = await clientEnvOptDrift.inspectStatus();
      return st.running && st.pid !== oldPid && st.pendingUpgrade === false;
    }, 'auto-replace after env+options drift');

    const postReplace = await (
      await serviceEnvOptDrift.prepareCreate(
        'beta-rt',
        root,
        crypto.randomUUID(),
        'Create on fresh broker rev2',
      )
    ).deliver();
    assert.match(postReplace.nativeId, /^beta-created-.*-rev2$/);
  },
);

test(
  'explicitly removed runtime still rejects create & fork with 409 runtime_reload_required while healthy sibling runtime stays unblocked',
  unix,
  async (t) => {
    const { root, state, attachClient, activeClients } = await createHarness(t);
    const keepMod = join(root, 'keep-rt.mjs');
    const removeMod = join(root, 'remove-rt.mjs');
    const keepBusy = join(root, 'keep-busy.flag');
    const removeBusy = join(root, 'remove-busy.flag');

    await writeFile(
      keepMod,
      makeRuntimeModuleSource({
        id: 'keep-rt',
        label: 'Keep Runtime',
        root,
        busyFlag: keepBusy,
        versionTag: 'keep',
      }),
    );
    await writeFile(
      removeMod,
      makeRuntimeModuleSource({
        id: 'remove-rt',
        label: 'Remove Runtime',
        root,
        busyFlag: removeBusy,
        versionTag: 'rem',
      }),
    );
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: keepMod }, { module: removeMod }]),
    );

    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const client1 = await attachClient({
      env,
      expectedRuntimes: [
        expectedRuntimeFor('keep-rt', keepMod),
        expectedRuntimeFor('remove-rt', removeMod),
      ],
    });
    const service1 = new PierService(client1.bindings, () => true);
    const sessions1 = (await service1.list()).sessions;
    const keepSession = sessions1.find((s) => s.agent === 'keep-rt')!;
    const removeSession = sessions1.find((s) => s.agent === 'remove-rt')!;
    assert.ok(keepSession && removeSession);

    // Keep broker busy via keep-rt active session.
    await writeFile(keepBusy, '1');
    await (
      await service1.prepareSend(
        keepSession.id,
        'Keep active',
        undefined,
        undefined,
        crypto.randomUUID(),
      )
    ).deliver();
    const oldPid = (await client1.inspectStatus()).pid!;
    await client1.detachForShutdown();
    activeClients.delete(client1);

    // Explicitly remove remove-rt from runtimes.json (simulating `pier runtime remove`).
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: keepMod }]));

    const client2 = await attachClient({
      env,
      expectedRuntimes: [expectedRuntimeFor('keep-rt', keepMod)],
      replaceRetryDelayMs: 60,
    });
    const service2 = new PierService(client2.bindings, () => true);

    const brokerStatus = await inspectRuntimeBroker(state);
    assert.equal(brokerStatus.running, true);
    if (brokerStatus.running) {
      assert.equal(brokerStatus.pid, oldPid);
      assert.equal(brokerStatus.pendingUpgrade, true);
    }

    // Healthy registered runtime keep-rt remains fully unblocked for create & fork.
    const keepCreated = await (
      await service2.prepareCreate(
        'keep-rt',
        root,
        crypto.randomUUID(),
        'Create on healthy sibling',
      )
    ).deliver();
    assert.match(keepCreated.nativeId, /^keep-created-/);
    const keepForked = await (
      await service2.prepareFork(keepSession.id, {
        text: 'Fork on healthy sibling',
        requestId: crypto.randomUUID(),
      })
    ).deliver();
    assert.match(keepForked.nativeId, /^keep-forked-/);

    // Explicitly removed ghost runtime MUST reject both create and fork with 409 runtime_reload_required.
    // Call through the broker binding directly (PierService still exposes bindings returned by attach,
    // or removed ghost adapter in hosted map).
    const removedBinding = client1.bindings.find((b) => b.adapter.agent === 'remove-rt');
    assert.ok(removedBinding);
    const brokerPeerDirect = (
      client2 as unknown as {
        peer: {
          request: (req: unknown) => Promise<unknown>;
        };
      }
    ).peer;
    await assert.rejects(
      brokerPeerDirect.request({
        method: 'broker.call',
        call: {
          agent: 'remove-rt',
          method: 'create',
          args: [root, 'Ghost create', undefined, undefined, { requestId: crypto.randomUUID() }],
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.status, 409);
        assert.equal(error.code, 'runtime_reload_required');
        return true;
      },
    );
    await assert.rejects(
      brokerPeerDirect.request({
        method: 'broker.call',
        call: {
          agent: 'remove-rt',
          method: 'fork',
          args: ['active-1', { text: 'Ghost fork', requestId: crypto.randomUUID() }],
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.status, 409);
        assert.equal(error.code, 'runtime_reload_required');
        return true;
      },
    );

    // Once keep-rt becomes idle, broker auto-replaces and completely drops remove-rt.
    await rm(keepBusy, { force: true });
    await waitFor(async () => {
      const st = await client2.inspectStatus();
      return st.running && st.pid !== oldPid && st.pendingUpgrade === false;
    }, 'auto-replace removes ghost runtime');
    const finalStatus = await client2.inspectStatus();
    assert.deepEqual(finalStatus.agents, ['keep-rt']);
  },
);
