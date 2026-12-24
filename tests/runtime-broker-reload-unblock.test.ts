import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  PierError,
  type Adapter,
  type BrokerBlockingDetails,
  type NativeSession,
  type RuntimeBrokerReloadResult,
  type RuntimeBrokerStatusSummary,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { openLocalPier } from '../packages/sdk/src/local.ts';
import { isProcessAlive, readLiveDaemonPid } from '../apps/daemon/src/daemon-control.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  inspectRuntimeBroker,
  RuntimeBrokerClient,
} from '../apps/daemon/src/runtime-broker-client.ts';
import { normalizeBrokerStatusSummary } from '../apps/daemon/src/runtime-broker-control.ts';
import type { BrokerReplacement } from '../apps/daemon/src/runtime-broker-replacement.ts';
import {
  buildReloadRequiredError,
  buildRuntimeBusyError,
  probeBrokerStatus,
  type HostedRuntimeProbeTarget,
  type InFlightOperationMeta,
} from '../apps/daemon/src/runtime-broker-status.ts';
import {
  BrokerPeer,
  type BrokerAttachment,
  type BrokerMessage,
  type BrokerOperationRecord,
  type BrokerStatus,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  formatBrokerBlockingSummary,
  parseBrokerBlockingDetails,
} from '../apps/web/src/runtime-reload-details.ts';

const run = promisify(execFile);
const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/broker-runtime.ts', import.meta.url));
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

function makeTarget(
  agent: string,
  listFn: Adapter['list'],
  overrides: Partial<HostedRuntimeProbeTarget> = {},
): HostedRuntimeProbeTarget {
  return {
    agent,
    prefix: `${agent}.src`,
    writeTouched: false,
    managedSessions: new Set<string>(),
    reachable: false,
    fingerprint: {
      module: `/tmp/${agent}.mjs`,
      mtimeMs: 1,
      size: 10,
      optionsJson: '{}',
      runtimeEnvJson: '{}',
      runtimeEnvDigest: 'digest',
    },
    binding: {
      source: `/tmp/${agent}`,
      label: agent,
      adapter: {
        agent,
        list: listFn,
        lookup: async () => {
          throw new PierError('session_not_found', 'not found', 404);
        },
        read: async () => {
          throw new PierError('session_not_found', 'not found', 404);
        },
        send: async (nativeId) => ({ nativeId }),
      },
    },
    ...overrides,
  };
}

const baseMeta = {
  pid: 4242,
  epoch: 'epoch-test',
  socketPath: '/tmp/pier-test.sock',
  startedAt: '2026-12-23T00:00:00.000Z',
  brokerVersion: '0.16.0',
};

test('probeBrokerStatus ignores external active sessions and untouched slow/failing runtimes', async () => {
  const logs: Array<{ event: string; extra?: Record<string, unknown> }> = [];
  let slowUntouchedListCalled = false;
  let failingUntouchedListCalled = false;

  const codexTarget = makeTarget(
    'codex',
    async () => [
      {
        nativeId: 'ext-running',
        title: 'External Codex App turn',
        cwd: '/tmp/repo',
        updatedAt: '2026-12-23T00:00:00.000Z',
        activity: { state: 'running' },
      },
      {
        nativeId: 'ext-approval',
        title: 'External CLI approval',
        cwd: '/tmp/repo',
        updatedAt: '2026-12-23T00:00:00.000Z',
        activity: { state: 'waiting-approval' },
      },
      {
        nativeId: 'pier-finished',
        title: 'Finished Pier session',
        cwd: '/tmp/repo',
        updatedAt: '2026-12-23T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
    {
      writeTouched: true,
      managedSessions: new Set(['pier-finished']),
    },
  );

  const slowUntouched = makeTarget('slow-untouched', async () => {
    slowUntouchedListCalled = true;
    await delay(10_000);
    return [];
  });

  const failingUntouched = makeTarget('failing-untouched', async () => {
    failingUntouchedListCalled = true;
    throw new PierError('runtime_unavailable', 'Desktop sidecar closed', 503);
  });

  const hosted = new Map<string, HostedRuntimeProbeTarget>([
    ['codex', codexTarget],
    ['slow-untouched', slowUntouched],
    ['failing-untouched', failingUntouched],
  ]);

  const t0 = performance.now();
  const status = await probeBrokerStatus({
    meta: baseMeta,
    hosted,
    operations: new Map(),
    operationMeta: new Map(),
    unackedDurableEvents: 0,
    pendingBindings: 0,
    changed: true,
    perRuntimeTimeoutMs: 500,
    log: (event, extra) => logs.push({ event, extra }),
  });

  assert.ok(performance.now() - t0 < 400, 'untouched runtimes must not delay status probe');
  assert.equal(slowUntouchedListCalled, false);
  assert.equal(failingUntouchedListCalled, false);
  assert.equal(status.activeSessions, 0);
  assert.equal(status.pendingApprovals, 0);
  assert.equal(status.unknownRuntimes, 0);
  assert.equal(status.pendingUpgrade, false);
  assert.equal(status.reloadRecommended, true);
  assert.deepEqual(status.blockingSessions, []);
  assert.deepEqual(status.blockingRuntimes, []);
  // Settled Pier session must be pruned so a later external turn in it cannot re-lock the broker.
  assert.equal(codexTarget.managedSessions.has('pier-finished'), false);
  assert.equal(logs.length, 0);
});

test('probeBrokerStatus protects real broker-managed turns and isolates per-runtime timeouts', async () => {
  const logs: Array<{ event: string; extra?: Record<string, unknown> }> = [];

  const codexTarget = makeTarget(
    'codex',
    async () => [
      {
        nativeId: 'pier-active',
        title: 'Refactor auth middleware',
        cwd: '/tmp/repo',
        updatedAt: '2026-12-23T00:00:00.000Z',
        activity: { state: 'waiting-approval' },
      },
      {
        nativeId: 'external-ignored',
        title: 'External Desktop session',
        cwd: '/tmp/repo',
        updatedAt: '2026-12-23T00:00:00.000Z',
        activity: { state: 'running' },
      },
    ],
    {
      writeTouched: true,
      managedSessions: new Set(['pier-active']),
    },
  );

  const slowTouched = makeTarget(
    'claude',
    async () => {
      await delay(500);
      return [];
    },
    { writeTouched: true },
  );

  const hosted = new Map<string, HostedRuntimeProbeTarget>([
    ['codex', codexTarget],
    ['claude', slowTouched],
  ]);

  const operations = new Map<string, BrokerOperationRecord>([
    ['req-1', { requestId: 'req-1', state: 'in_flight' }],
  ]);
  const operationMeta = new Map<string, InFlightOperationMeta>([
    ['req-1', { requestId: 'req-1', agent: 'codex', method: 'send', nativeId: 'pier-inflight' }],
  ]);

  const status = await probeBrokerStatus({
    meta: baseMeta,
    hosted,
    operations,
    operationMeta,
    unackedDurableEvents: 0,
    pendingBindings: 0,
    changed: true,
    perRuntimeTimeoutMs: 60,
    log: (event, extra) => logs.push({ event, extra }),
  });

  // Per-runtime timeout isolation: claude timed out, yet codex results were NOT discarded!
  assert.equal(status.activeSessions, 1);
  assert.equal(status.pendingApprovals, 1);
  assert.equal(status.activeOperations, 1);
  assert.equal(status.unknownRuntimes, 1);
  assert.equal(status.pendingUpgrade, true);
  assert.equal(status.reloadRecommended, false);
  assert.ok(
    status.blockingSessions.some(
      (item) =>
        item.agent === 'codex' &&
        item.nativeId === 'pier-active' &&
        item.state === 'waiting-approval' &&
        item.title === 'Refactor auth middleware',
    ),
  );
  assert.ok(
    status.blockingSessions.some(
      (item) =>
        item.agent === 'codex' && item.nativeId === 'pier-inflight' && item.state === 'in-flight',
    ),
  );
  assert.ok(
    status.blockingRuntimes.some(
      (item) => item.agent === 'claude' && item.reason === 'list-timeout',
    ),
  );
  assert.ok(
    logs.some((entry) => entry.event === 'status_list_timeout' && entry.extra?.agent === 'claude'),
  );

  const reloadErr = buildReloadRequiredError(status);
  assert.equal(reloadErr.code, 'runtime_reload_required');
  assert.equal(reloadErr.status, 409);
  const parsed = parseBrokerBlockingDetails(reloadErr.details);
  assert.ok(parsed);
  assert.equal(parsed.activeSessions, 1);
  assert.equal(parsed.unknownRuntimes, 1);
  assert.match(
    formatBrokerBlockingSummary(parsed, false),
    /codex.*待审批.*Refactor auth middleware/,
  );
  assert.match(
    formatBrokerBlockingSummary(parsed, true),
    /codex.*waiting approval.*Refactor auth middleware/,
  );
  assert.match(formatBrokerBlockingSummary(parsed, false), /claude.*状态探测超时/);

  const busyErr = buildRuntimeBusyError(status);
  assert.equal(busyErr.code, 'runtime_busy');
  assert.equal(busyErr.status, 409);
  assert.ok(parseBrokerBlockingDetails(busyErr.details));
});

test('normalizeBrokerStatusSummary includes pendingBindings in busy calculation matching server pending()', () => {
  const baseStatus: BrokerStatus = {
    ...baseMeta,
    running: true,
    runtimeFingerprints: [],
    agents: ['codex'],
    activeOperations: 0,
    unsettledReceipts: 0,
    activeSessions: 0,
    unknownRuntimes: 0,
    unackedDurableEvents: 0,
    pendingBindings: 2,
    pendingApprovals: 0,
    pendingQuestions: 0,
    pendingUpgrade: true,
    reloadRecommended: false,
    blockingRuntimes: [],
    blockingSessions: [],
  };

  const busySummary = normalizeBrokerStatusSummary(baseStatus, {
    hostVersion: '0.16.1',
    replacementPending: true,
    clientActiveOperations: 0,
  });
  assert.equal(busySummary.pendingBindings, 2);
  assert.equal(busySummary.pendingUpgrade, true);
  assert.equal(busySummary.reloadRecommended, false);

  const idleSummary = normalizeBrokerStatusSummary(
    { ...baseStatus, pendingBindings: 0, pendingUpgrade: false, reloadRecommended: true },
    {
      hostVersion: '0.16.1',
      replacementPending: true,
      clientActiveOperations: 0,
    },
  );
  assert.equal(idleSummary.pendingBindings, 0);
  assert.equal(idleSummary.pendingUpgrade, false);
  assert.equal(idleSummary.reloadRecommended, true);
});

test('manual reload claims handoff and cancels BrokerReplacement retry before preflight status RPC', async (t) => {
  const startFakeBroker = async (
    handler: (message: BrokerMessage) => Promise<unknown> | unknown,
  ): Promise<{ server: Server; port: number; close: () => Promise<void> }> => {
    const server = createServer();
    const peers = new Set<BrokerPeer>();
    const sockets = new Set<Socket>();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    server.on('connection', (socket) => {
      sockets.add(socket);
      const peer = new BrokerPeer(socket, async (message) => handler(message));
      peers.add(peer);
      socket.on('close', () => {
        peers.delete(peer);
        sockets.delete(socket);
      });
    });
    return {
      server,
      port: address.port,
      close: async () => {
        for (const peer of peers) peer.disconnect();
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  };

  const connectSocket = async (port: number): Promise<Socket> => {
    const socket = createConnection(port, '127.0.0.1');
    await once(socket, 'connect');
    return socket;
  };

  let oldShutdownCalls = 0;
  let preflightStatusEnteredResolve: (() => void) | undefined;
  const preflightStatusEntered = new Promise<void>((resolve) => {
    preflightStatusEnteredResolve = resolve;
  });

  const makeAttachment = (epoch: string, brokerVersion: string): BrokerAttachment => ({
    epoch,
    brokerVersion,
    bindings: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    replayEvents: [],
    reloadRecommended: false,
    pendingUpgrade: brokerVersion !== '0.16.0',
  });

  const makeBrokerStatus = (pid: number, epoch: string, brokerVersion: string): BrokerStatus => ({
    pid,
    epoch,
    socketPath: '/tmp/fake.sock',
    startedAt: '2026-12-23T00:00:00.000Z',
    brokerVersion,
    running: true,
    runtimeFingerprints: [],
    agents: [],
    activeOperations: 0,
    unsettledReceipts: 0,
    activeSessions: 0,
    unknownRuntimes: 0,
    unackedDurableEvents: 0,
    pendingBindings: 0,
    pendingApprovals: 0,
    pendingQuestions: 0,
    pendingUpgrade: false,
    reloadRecommended: brokerVersion !== '0.16.0',
    blockingRuntimes: [],
    blockingSessions: [],
  });

  const oldBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') return makeAttachment('epoch-old', '0.15.9');
    if (message.method === 'broker.status') {
      preflightStatusEnteredResolve?.();
      // Hold preflight longer than replaceRetryDelayMs (25ms) to prove replacement timer cannot interleave.
      await delay(90);
      return makeBrokerStatus(1001, 'epoch-old', '0.15.9');
    }
    if (message.method === 'broker.shutdown') {
      oldShutdownCalls += 1;
      // First call is attach-time decideReplacement -> reject busy to arm the 25ms retry timer.
      if (oldShutdownCalls === 1) {
        throw new PierError('runtime_busy', 'busy on attach', 409);
      }
      return { stopped: true, pid: 1001 };
    }
    return {};
  });
  const newBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') return makeAttachment('epoch-new', '0.16.0');
    if (message.method === 'broker.status') return makeBrokerStatus(2002, 'epoch-new', '0.16.0');
    return {};
  });
  t.after(async () => {
    await oldBroker.close();
    await newBroker.close();
  });

  let relaunchCalls = 0;
  const socket = await connectSocket(oldBroker.port);
  const client = new RuntimeBrokerClient(socket, {
    stateDir: '/tmp/pier-p2-overlap-test',
    journal: {
      runtimeBindings: async () => ({ mcpAccess: [], sessionProviders: [] }),
      applyRuntimeBinding: async () => undefined,
      reconcileOperation: async () => undefined,
    } as unknown as ConstructorParameters<typeof RuntimeBrokerClient>[1]['journal'],
    events: {
      brokerCursor: async () => 0,
    } as unknown as ConstructorParameters<typeof RuntimeBrokerClient>[1]['events'],
    providers: {
      list: () => [],
      listAsync: async () => [],
    } as unknown as ConstructorParameters<typeof RuntimeBrokerClient>[1]['providers'],
    servers: (() => ({})) as ConstructorParameters<typeof RuntimeBrokerClient>[1]['servers'],
    hostVersion: '0.16.0',
    replaceRetryDelayMs: 25,
    relaunch: async () => {
      relaunchCalls += 1;
      return connectSocket(newBroker.port);
    },
  });
  t.after(() => client.detachForShutdown().catch(() => undefined));

  // Attach keeps stale broker alive and arms the 25ms replacement retry timer.
  assert.equal(await client.attach(), true);
  assert.equal(oldShutdownCalls, 1);

  const replacement = (client as unknown as { replacement: BrokerReplacement }).replacement;
  assert.equal(replacement.pending, true);

  // Start manual reload immediately while the 25ms retry timer is armed.
  const reloadPromise = client.reload({ force: false });
  await preflightStatusEntered;
  // Even a direct concurrent replacement attempt during preflight must be blocked by manualReloading.
  assert.equal(await replacement.tryReplace(), 'busy');

  const result = await reloadPromise;
  assert.equal(result.reloaded, true);
  assert.equal(result.forced, false);
  assert.equal(result.previousPid, 1001);
  assert.equal(result.status.pid, 2002);
  assert.equal(oldShutdownCalls, 2, 'only one post-attach shutdown should execute (zero overlap)');
  assert.equal(relaunchCalls, 1, 'exactly one relaunch should execute');
  assert.equal(replacement.pending, false);
});

test('HTTP /api/runtime-broker/status and /reload enforce strict admin auth, validation, graceful busy 409, and force reload', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-rb-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const session: NativeSession = {
    nativeId: 's1',
    cwd: dir,
    title: 'Sample',
    updatedAt: '2026-12-23T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    list: async () => [session],
    lookup: async () => session,
    read: async () => ({ session, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => ({ nativeId }),
  };

  let busy = true;
  let currentPid = 1001;
  const busyDetails: BrokerBlockingDetails = {
    activeSessions: 1,
    activeOperations: 0,
    unsettledReceipts: 0,
    unackedDurableEvents: 0,
    pendingApprovals: 1,
    pendingQuestions: 0,
    unknownRuntimes: 0,
    blockingRuntimes: [{ agent: 'codex', reason: 'active-session', activeSessions: 1 }],
    blockingSessions: [
      {
        agent: 'codex',
        sessionId: 'codex.src.s1',
        nativeId: 's1',
        title: 'Fix build',
        state: 'waiting-approval',
      },
    ],
    pendingUpgrade: true,
    reloadRecommended: false,
  };

  const makeStatus = (): RuntimeBrokerStatusSummary => ({
    running: true,
    hosted: true,
    pid: currentPid,
    epoch: `epoch-${currentPid}`,
    startedAt: '2026-12-23T00:00:00.000Z',
    brokerVersion: busy ? '0.15.9' : '0.16.0',
    hostVersion: '0.16.0',
    agents: ['codex'],
    activeOperations: 0,
    unsettledReceipts: 0,
    activeSessions: busy ? 1 : 0,
    unknownRuntimes: 0,
    unackedDurableEvents: 0,
    pendingApprovals: busy ? 1 : 0,
    pendingQuestions: 0,
    pendingUpgrade: busy,
    reloadRecommended: false,
    blockingRuntimes: busy ? busyDetails.blockingRuntimes : [],
    blockingSessions: busy ? busyDetails.blockingSessions : [],
  });

  const journal = new SendJournal(dir);
  const app = buildServer({
    service: new PierService([{ adapter, source: dir }], () => true),
    journal,
    policy: {
      resolvePrincipal: async (req) => {
        if (req.headers['x-test-user'] === 'regular-user') {
          return { id: 'alice', role: 'user' };
        }
        return undefined;
      },
    },
    runtimeBroker: {
      status: async () => makeStatus(),
      reload: async (options) => {
        if (!options?.force && busy) {
          throw new PierError('runtime_busy', '仍有活跃会话', 409, undefined, busyDetails);
        }
        const previousPid = currentPid;
        busy = false;
        currentPid = 2002;
        return {
          reloaded: true,
          forced: Boolean(options?.force),
          previousPid,
          status: makeStatus(),
        } satisfies RuntimeBrokerReloadResult;
      },
    },
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    journal.close();
  });

  // 1. Anonymous access MUST fail with 401.
  const anonStatus = await fetch(`${baseUrl}/api/runtime-broker/status`);
  assert.equal(anonStatus.status, 401);
  const anonReload = await fetch(`${baseUrl}/api/runtime-broker/reload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(anonReload.status, 401);

  // 2. Non-admin user principal MUST fail with 403.
  const userStatus = await fetch(`${baseUrl}/api/runtime-broker/status`, {
    headers: { 'x-test-user': 'regular-user' },
  });
  assert.equal(userStatus.status, 403);
  const userReload = await fetch(`${baseUrl}/api/runtime-broker/reload`, {
    method: 'POST',
    headers: { 'x-test-user': 'regular-user', 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: false }),
  });
  assert.equal(userReload.status, 403);

  // 3. Share token MUST fail with 403.
  const admin = new PierClient({ baseUrl, token: journal.token });
  const listed = await admin.list();
  const share = await admin.createSessionShare(listed.sessions[0]!.id, {
    password: 'share-password-123',
    mode: 'reply',
  });
  const shareLogin = await admin.loginShare(share.id, 'share-password-123');
  const shareReload = await fetch(`${baseUrl}/api/runtime-broker/reload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${shareLogin.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(shareReload.status, 403);

  // 4. Invalid request body / unknown fields rejected with 400.
  const badBody = await fetch(`${baseUrl}/api/runtime-broker/reload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${journal.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ force: 'yes', extra: 1 }),
  });
  assert.equal(badBody.status, 400);

  // 5. Admin status returns structured blockers.
  const st = await admin.runtimeBrokerStatus();
  assert.equal(st.running, true);
  assert.equal(st.pendingUpgrade, true);
  assert.equal(st.blockingSessions.length, 1);
  assert.equal(st.blockingSessions[0]?.title, 'Fix build');

  // 6. Graceful reload while busy returns 409 runtime_busy with structured details.
  await assert.rejects(admin.reloadRuntimeBroker({ force: false }), (error: unknown) => {
    assert.ok(error instanceof PierClientError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'runtime_busy');
    const parsed = parseBrokerBlockingDetails(error.details);
    assert.equal(parsed?.blockingSessions[0]?.title, 'Fix build');
    return true;
  });

  // 7. Force reload succeeds and returns fresh status.
  const reloaded = await admin.reloadRuntimeBroker({ force: true });
  assert.equal(reloaded.reloaded, true);
  assert.equal(reloaded.forced, true);
  assert.equal(reloaded.previousPid, 1001);
  assert.equal(reloaded.status.pid, 2002);
  assert.equal(reloaded.status.pendingUpgrade, false);
});

test(
  'live broker replaces automatically despite external active sessions & slow untouched runtime, protects real active turns, and supports force reload self-heal via HTTP',
  unix,
  async (t: TestContext) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-rb-unblock-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });

    const externalBusyMod = join(root, 'external-busy.mjs');
    await writeFile(
      externalBusyMod,
      `export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'ext-busy',
  label: 'External Busy',
  create() {
    return {
      source: ${JSON.stringify(root)},
      adapter: {
        agent: 'ext-busy',
        async observe(listener) {
          const timer = setTimeout(() => {
            listener({ nativeId: 'ext-1', scope: 'session' });
          }, 20);
          timer.unref();
          return () => clearTimeout(timer);
        },
        async list() {
          return [
            {
              nativeId: 'ext-1',
              cwd: ${JSON.stringify(root)},
              title: 'External Desktop Session',
              updatedAt: new Date().toISOString(),
              activity: { state: 'waiting-approval' },
            },
          ];
        },
        async lookup(id) {
          return {
            nativeId: id,
            cwd: ${JSON.stringify(root)},
            title: 'External Desktop Session',
            updatedAt: new Date().toISOString(),
            activity: { state: 'waiting-approval' },
          };
        },
        async read(id) {
          return {
            session: await this.lookup(id),
            access: { mode: 'read-only', reason: 'external' },
            messages: [],
          };
        },
        async send(id) { return { nativeId: id }; },
      },
    };
  },
};`,
    );

    const untouchedSlowMod = join(root, 'untouched-slow.mjs');
    await writeFile(
      untouchedSlowMod,
      `export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'slow-idle',
  label: 'Slow Untouched',
  create() {
    return {
      source: ${JSON.stringify(root)},
      adapter: {
        agent: 'slow-idle',
        async list() {
          await new Promise((resolve) => setTimeout(resolve, 15_000));
          return [];
        },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send() { throw new Error('missing'); },
      },
    };
  },
};`,
    );

    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([
        { module: fixture, options: { revision: 1 } },
        { module: externalBusyMod },
        { module: untouchedSlowMod },
      ]),
    );

    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = (probe.address() as { port: number }).port;
    probe.close();
    await once(probe, 'close');

    const env = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
      PIER_PORT: String(port),
      PIER_PROJECTS: JSON.stringify([root]),
      PIER_LOG_LEVEL: 'info',
      PIER_RUNTIME_BROKER_IDLE_MS: '300000',
    };
    const cli = async (...args: string[]) =>
      JSON.parse((await run(process.execPath, [entry, ...args], { env, timeout: 25_000 })).stdout);
    const pidFile = join(state, 'runtime-broker.pid');

    t.after(async () => {
      try {
        const daemonPid = readLiveDaemonPid(state);
        if (daemonPid) {
          process.kill(daemonPid, 'SIGTERM');
          await waitFor(() => !isProcessAlive(daemonPid), 'daemon cleanup');
        }
        if (existsSync(pidFile)) {
          const brokerPid = Number(readFileSync(pidFile, 'utf8'));
          if (isProcessAlive(brokerPid)) {
            process.kill(brokerPid, 'SIGTERM');
            await waitFor(() => !isProcessAlive(brokerPid), 'broker cleanup');
          }
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    await cli('connect');
    const client = openLocalPier(env);
    // Let external-busy passive observe() fire so we prove passive observe() does NOT mark writeTouched.
    await delay(80);

    const status1 = await client.runtimeBrokerStatus();
    assert.equal(status1.running, true);
    assert.equal(status1.activeSessions, 0);
    assert.equal(status1.unknownRuntimes, 0);
    const firstBrokerPid = status1.pid!;

    // Trigger config drift and restart daemon: broker MUST replace cleanly without deadlocking
    // on ext-busy's external session or slow-idle's 15s list().
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([
        { module: fixture, options: { revision: 2 } },
        { module: externalBusyMod },
        { module: untouchedSlowMod },
      ]),
    );
    await cli('connect', '--restart');

    const status2 = await client.runtimeBrokerStatus();
    assert.equal(status2.running, true);
    assert.notEqual(status2.pid, firstBrokerPid, 'idle stale broker must replace automatically');
    assert.equal(status2.pendingUpgrade, false);
    const secondBrokerPid = status2.pid!;

    // Now start a REAL Pier-managed active turn on broker-test -> waiting-approval.
    const sessions = (await client.list()).sessions;
    const brokerSession = sessions.find((s) => s.agent === 'broker-test');
    assert.ok(brokerSession);
    const liveDetail = await client.read(brokerSession.id);
    const nativePid = Number(liveDetail.session.title);
    assert.ok(isProcessAlive(nativePid), 'broker-test native child must be alive');
    const turnReqId = crypto.randomUUID();
    const activeTurn = client.send(brokerSession.id, 'Keep broker genuinely busy', turnReqId);
    await waitFor(
      async () => (await client.readLive(brokerSession.id)).messages[0]?.text === 'before|',
      'first delta on active turn',
    );
    process.kill(nativePid, 'SIGUSR2');
    await activeTurn;
    await waitFor(
      async () => (await client.approvals(brokerSession.id)).length === 1,
      'waiting approval',
    );

    // Drift config while the real Pier turn is waiting for approval and restart daemon.
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([
        { module: fixture, options: { revision: 3 } },
        { module: externalBusyMod },
        { module: untouchedSlowMod },
      ]),
    );
    await cli('connect', '--restart');
    const daemonPid = readLiveDaemonPid(state)!;

    // Real active Pier turn MUST keep the stale broker alive and report exact blockers.
    const busyStatus = await client.runtimeBrokerStatus();
    assert.equal(busyStatus.pid, secondBrokerPid);
    assert.equal(busyStatus.pendingUpgrade, true);
    assert.equal(busyStatus.activeSessions, 1);
    assert.equal(busyStatus.pendingApprovals, 1);
    assert.equal(busyStatus.blockingSessions.length, 1);
    assert.equal(busyStatus.blockingSessions[0]?.agent, 'broker-test');
    assert.equal(busyStatus.blockingSessions[0]?.state, 'waiting-approval');

    // `pier doctor` must report pendingUpgrade and recovery hint (slow-idle catalog issue may exit 1).
    let doctorStdout = '';
    try {
      doctorStdout = (await run(process.execPath, [entry, 'doctor'], { env, timeout: 25_000 }))
        .stdout;
    } catch (error) {
      doctorStdout = String((error as { stdout?: unknown }).stdout ?? '');
    }
    const doctorOut = JSON.parse(doctorStdout) as {
      runtimeBroker?: { pendingUpgrade?: boolean };
      runtimeBrokerHint?: string;
    };
    assert.equal(doctorOut.runtimeBroker?.pendingUpgrade, true);
    assert.match(String(doctorOut.runtimeBrokerHint ?? ''), /pier runtime stop --force/);

    // Creating a new session on a healthy registered runtime MUST NOT be blocked by 409
    // while pendingUpgrade waits for active sessions to finish.
    const unblockedReqId = crypto.randomUUID();
    const unblockedCreate = client.create(
      'broker-test',
      root,
      'Non-blocking create while upgrade pending',
      unblockedReqId,
      { pierMcp: 'read' },
    );
    await waitFor(() => {
      const writesFile = join(root, 'writes');
      if (!existsSync(writesFile)) return false;
      return readFileSync(writesFile, 'utf8').includes(unblockedReqId);
    }, 'non-blocking create write delivered');
    process.kill(nativePid, 'SIGUSR2');
    const unblockedReceipt = await unblockedCreate;
    assert.ok(unblockedReceipt.sessionId, 'create must succeed while pendingUpgrade is true');
    // Original active session stays intact and still waiting approval.
    assert.equal((await client.approvals(brokerSession.id)).length, 1);

    // Non-force HTTP reload refuses with 409 runtime_busy and preserves the active turn.
    await assert.rejects(client.reloadRuntimeBroker({ force: false }), (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'runtime_busy');
      return true;
    });
    assert.equal((await inspectRuntimeBroker(state)).running, true);

    // Explicit force HTTP reload restarts the broker, self-heals without daemon restart, and unblocks create!
    const reloadResult = await client.reloadRuntimeBroker({ force: true });
    assert.equal(reloadResult.reloaded, true);
    assert.equal(reloadResult.forced, true);
    assert.equal(reloadResult.previousPid, secondBrokerPid);
    assert.notEqual(reloadResult.status.pid, secondBrokerPid);
    assert.equal(reloadResult.status.pendingUpgrade, false);
    assert.equal(readLiveDaemonPid(state), daemonPid, 'daemon PID must stay unchanged');

    const freshDetail = await client.read(brokerSession.id);
    const freshNativePid = Number(freshDetail.session.title);
    assert.ok(
      Number.isSafeInteger(freshNativePid) &&
        freshNativePid !== nativePid &&
        isProcessAlive(freshNativePid),
      'fresh broker must spawn a live native child',
    );
    const createdReqId = crypto.randomUUID();
    const createPromise = client.create(
      'broker-test',
      root,
      'Fresh create after reload',
      createdReqId,
      { pierMcp: 'read' },
    );
    await waitFor(() => {
      const writesFile = join(root, 'writes');
      if (!existsSync(writesFile)) return false;
      return readFileSync(writesFile, 'utf8').includes(createdReqId);
    }, 'fresh create write delivered');
    process.kill(freshNativePid, 'SIGUSR2');
    const receipt = await createPromise;
    assert.ok(receipt.sessionId, 'create must succeed immediately after force reload');
  },
);
