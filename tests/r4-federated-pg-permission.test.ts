import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { createPostgresHubStorage } from '../packages/hub/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { advisoryLockKey, postgresTables } from '../apps/daemon/src/storage/postgres-schema.ts';
import type {
  PgPoolClientLike,
  PgPoolLike,
  SqlQueryResult,
} from '../apps/daemon/src/storage/types.ts';

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(30);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startEmbeddedPostgres() {
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  const port = Number(portRaw);
  return {
    db,
    server,
    connectionString: `postgres://postgres@${host}:${port}/postgres`,
    async close() {
      await server.stop();
      await db.close();
    },
  };
}

function makePermissionAdapter(
  cwd: string,
  nativeId: string,
  hooks?: {
    onPermissionModes?: () => Promise<void> | void;
    onSetPermissionMode?: (mode: string) => Promise<void> | void;
  },
) {
  let currentMode = 'ask-user';
  const appliedModes: string[] = [];
  const session = (): NativeSession => ({
    nativeId,
    title: `Session ${nativeId}`,
    cwd,
    updatedAt: new Date().toISOString(),
    activity: { state: 'running' },
  });
  const adapter: Adapter = {
    agent: 'codex',
    permissionModes: async () => {
      await hooks?.onPermissionModes?.();
      return [
        { id: 'ask-user', label: 'Ask', description: 'Ask', isDefault: true },
        { id: 'auto-review', label: 'Auto', description: 'Auto' },
        { id: 'read-only', label: 'Read Only', description: 'Read Only' },
        { id: 'full-access', label: 'Full Access', description: 'Full Access' },
      ];
    },
    setPermissionMode: async (_id, mode) => {
      await hooks?.onSetPermissionMode?.(mode);
      appliedModes.push(mode);
      currentMode = mode;
      return { permissionMode: mode };
    },
    list: async () => [session()],
    lookup: async (id) => {
      if (id !== nativeId) throw new PierError('session_not_found', 'missing', 404);
      return session();
    },
    read: async (id) => {
      if (id !== nativeId) throw new PierError('session_not_found', 'missing', 404);
      return {
        session: session(),
        messages: [],
        access: { mode: 'reply' },
        canConfigureReply: true,
        replySelection: { model: 'gpt-5.4', permissionMode: currentMode },
      };
    },
    send: async (id) => ({ nativeId: id, turnId: 't-1' }),
  };
  return {
    adapter,
    appliedModes,
    getCurrentMode: () => currentMode,
  };
}

/**
 * Wrap a real `max: 1` `pg.Pool` to assert strict single-connection non-reentrancy:
 * any nested `pool.query()` or second `pool.connect()` while the sole connection is
 * checked out fails fast (instead of hanging until timeout) and is recorded for assertions.
 */
function wrapStrictSingleConnectionPool(pool: Pool) {
  let checkedOut = 0;
  let maxConcurrentCheckouts = 0;
  let strictGuardEnabled = false;
  let poolQueriesWhileCheckedOut = 0;
  let nestedConnectsWhileCheckedOut = 0;

  const wrapped: PgPoolLike = {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<TRow>> {
      if (strictGuardEnabled && checkedOut >= 1) {
        poolQueriesWhileCheckedOut += 1;
        throw new Error(
          `Single-connection PG pool self-deadlock detected: pool.query() invoked while ${checkedOut} client is already checked out (SQL: ${sql.slice(0, 80)})`,
        );
      }
      return pool.query(sql, params as unknown[] | undefined) as Promise<SqlQueryResult<TRow>>;
    },
    async connect(): Promise<PgPoolClientLike> {
      if (strictGuardEnabled && checkedOut >= 1) {
        nestedConnectsWhileCheckedOut += 1;
      }
      const client = await pool.connect();
      checkedOut += 1;
      maxConcurrentCheckouts = Math.max(maxConcurrentCheckouts, checkedOut);
      let released = false;
      return {
        query<TRow extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<SqlQueryResult<TRow>> {
          return client.query(sql, params as unknown[] | undefined) as Promise<
            SqlQueryResult<TRow>
          >;
        },
        release(err?: Error | boolean) {
          if (!released) {
            released = true;
            checkedOut = Math.max(0, checkedOut - 1);
          }
          client.release(err);
        },
      };
    },
    async end() {
      await pool.end();
    },
  };

  return {
    pool: wrapped,
    setStrictGuard(enabled: boolean) {
      strictGuardEnabled = enabled;
    },
    stats: () => ({
      maxConcurrentCheckouts,
      poolQueriesWhileCheckedOut,
      nestedConnectsWhileCheckedOut,
    }),
  };
}

test(
  'R4-4: FederatedService forwards signal and beforeApply on both local and remote sessions with zero runtime/RPC writes on failure',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-r4-4-'));
    const hubDir = join(root, 'hub');
    const nodeDir = join(root, 'node');
    for (const dir of [hubDir, nodeDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    }
    t.after(() => rm(root, { recursive: true, force: true }));

    let pauseLocalModes = false;
    let enteredLocalModes!: () => void;
    let localModesEntered = new Promise<void>((resolve) => {
      enteredLocalModes = resolve;
    });
    let releaseLocalModes!: () => void;
    let localModesGate = new Promise<void>((resolve) => {
      releaseLocalModes = resolve;
    });

    const localHarness = makePermissionAdapter(hubDir, 'r4-4-local', {
      onPermissionModes: async () => {
        if (pauseLocalModes) {
          pauseLocalModes = false;
          enteredLocalModes();
          await localModesGate;
        }
      },
    });
    const remoteHarness = makePermissionAdapter(nodeDir, 'r4-4-remote');

    const hubJournal = new SendJournal(hubDir);
    const hubStore = new DevicesStore(hubDir, 'Hub');
    const hub = new DeviceHub(hubStore);
    const hubService = new FederatedService(
      [{ adapter: localHarness.adapter, source: join(hubDir, 'src-codex') }],
      () => true,
      hub,
      hubJournal,
    );
    const hubNode = new DeviceNode(hubStore, hubService, hubJournal);
    const hubServer = buildServer({
      service: hubService,
      journal: hubJournal,
      hub,
      node: hubNode,
    });
    const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
    await hubNode.start();

    const nodeJournal = new SendJournal(nodeDir);
    const nodeStore = new DevicesStore(nodeDir, 'RemoteNode');
    const nodeHub = new DeviceHub(nodeStore);
    const nodeService = new FederatedService(
      [{ adapter: remoteHarness.adapter, source: join(nodeDir, 'src-codex') }],
      () => true,
      nodeHub,
      nodeJournal,
    );
    const nodeClient = new DeviceNode(nodeStore, nodeService, nodeJournal);
    const nodeServer = buildServer({
      service: nodeService,
      journal: nodeJournal,
      hub: nodeHub,
      node: nodeClient,
    });
    const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
    await nodeClient.start();

    t.after(async () => {
      releaseLocalModes();
      await nodeClient.close();
      await hubNode.close();
      await nodeServer.close();
      await hubServer.close();
      nodeJournal.close();
      hubJournal.close();
      nodeStore.close();
      hubStore.close();
    });

    const hubClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });
    const nodeApi = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });
    const { link } = await hubClient.deviceInvitation(hubUrl);
    await nodeApi.joinDevice(link);
    await waitFor(() => hub.online(nodeStore.id), 'node paired');
    await waitFor(
      async () => (await hubClient.list()).sessions.some((s) => s.nativeId === 'r4-4-remote'),
      'remote session synced',
    );

    const sessions = (await hubClient.list()).sessions;
    const localId = sessions.find((s) => s.nativeId === 'r4-4-local')!.id;
    const remoteId = sessions.find((s) => s.nativeId === 'r4-4-remote')!.id;

    // Spy on hub.call to assert 0 remote setPermissionMode RPCs leave the Hub on rejected guards.
    let remoteSetPermRpcCount = 0;
    const originalCall = hub.call.bind(hub);
    hub.call = (async (...args: Parameters<typeof hub.call>) => {
      if (args[1] === 'setPermissionMode') remoteSetPermRpcCount += 1;
      return originalCall(...args);
    }) as typeof hub.call;

    // 1. Local session via FederatedService: pre-aborted signal & failing beforeApply => 0 runtime writes
    const localAborted = new AbortController();
    localAborted.abort();
    await assert.rejects(
      () =>
        hubService.setSessionPermissionMode(localId, 'full-access', {
          signal: localAborted.signal,
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    assert.equal(localHarness.appliedModes.length, 0);

    let localBeforeApplyCalls = 0;
    await assert.rejects(
      () =>
        hubService.setSessionPermissionMode(localId, 'full-access', {
          beforeApply: async () => {
            localBeforeApplyCalls += 1;
            throw new PierError('permission_conflict', 'lock lost before local apply', 409);
          },
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    assert.equal(localBeforeApplyCalls, 1);
    assert.equal(localHarness.appliedModes.length, 0);

    // Abort mid-flight while permissionModes() is awaiting -> blocked before setPermissionMode
    const midAbort = new AbortController();
    pauseLocalModes = true;
    const midReq = hubService.setSessionPermissionMode(localId, 'full-access', {
      signal: midAbort.signal,
    });
    await localModesEntered;
    midAbort.abort();
    releaseLocalModes();
    await assert.rejects(
      () => midReq,
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    assert.equal(localHarness.appliedModes.length, 0);

    // Local happy path: beforeApply executes strictly before adapter.setPermissionMode
    const localOrder: string[] = [];
    const localResult = await hubService.setSessionPermissionMode(localId, 'auto-review', {
      beforeApply: async () => {
        localOrder.push('beforeApply');
        assert.equal(localHarness.appliedModes.length, 0);
      },
    });
    localOrder.push(`applied:${localResult.permissionMode}`);
    assert.deepEqual(localOrder, ['beforeApply', 'applied:auto-review']);
    assert.deepEqual(localHarness.appliedModes, ['auto-review']);

    // 2. Remote session via FederatedService: pre-aborted signal, failing beforeApply, abort during beforeApply => 0 RPCs
    const remoteAborted = new AbortController();
    remoteAborted.abort();
    await assert.rejects(
      () =>
        hubService.setSessionPermissionMode(remoteId, 'full-access', {
          signal: remoteAborted.signal,
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    assert.equal(remoteSetPermRpcCount, 0);
    assert.equal(remoteHarness.appliedModes.length, 0);

    let remoteBeforeApplyCalls = 0;
    await assert.rejects(
      () =>
        hubService.setSessionPermissionMode(remoteId, 'full-access', {
          beforeApply: async () => {
            remoteBeforeApplyCalls += 1;
            assert.equal(
              remoteSetPermRpcCount,
              0,
              'beforeApply MUST run before sending remote RPC',
            );
            throw new PierError('permission_conflict', 'lock lost before remote RPC', 409);
          },
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    assert.equal(remoteBeforeApplyCalls, 1);
    assert.equal(remoteSetPermRpcCount, 0);
    assert.equal(remoteHarness.appliedModes.length, 0);

    const abortDuringBeforeApply = new AbortController();
    await assert.rejects(
      () =>
        hubService.setSessionPermissionMode(remoteId, 'full-access', {
          signal: abortDuringBeforeApply.signal,
          beforeApply: async () => {
            abortDuringBeforeApply.abort();
          },
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    assert.equal(remoteSetPermRpcCount, 0);
    assert.equal(remoteHarness.appliedModes.length, 0);

    // Remote happy path: beforeApply runs strictly before RPC, then remote runtime updates
    const remoteOrder: string[] = [];
    const remoteResult = await hubService.setSessionPermissionMode(remoteId, 'read-only', {
      beforeApply: async () => {
        remoteOrder.push('beforeApply');
        assert.equal(remoteSetPermRpcCount, 0);
      },
    });
    remoteOrder.push(`applied:${remoteResult.permissionMode}`);
    assert.deepEqual(remoteOrder, ['beforeApply', 'applied:read-only']);
    assert.equal(remoteSetPermRpcCount, 1);
    assert.deepEqual(remoteHarness.appliedModes, ['read-only']);

    // 3. Production HTTP route with FederatedService: dropped lock detected by beforeApply => 409 & 0 RPCs
    const asyncHubJournal = asJournalStorage(hubJournal);
    const droppedLockJournal = new Proxy(asyncHubJournal, {
      get(target, prop) {
        if (prop === 'withSessionPermissionLock') {
          return async <T>(
            _sid: string,
            fn: (ctx: { assertLockHeld(): Promise<void> }) => Promise<T>,
          ) => {
            let calls = 0;
            return fn({
              assertLockHeld: async () => {
                calls += 1;
                if (calls >= 2) {
                  throw new PierError(
                    'permission_conflict',
                    '该会话的权限锁事务连接已断开，请刷新后重试。',
                    409,
                  );
                }
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const droppedServer = buildServer({
      service: hubService,
      journal: droppedLockJournal,
      hub,
    });
    const droppedUrl = await droppedServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => droppedServer.close());
    const droppedClient = new PierClient({ baseUrl: droppedUrl, token: hubJournal.token });

    const rpcBeforeDrop = remoteSetPermRpcCount;
    const localBeforeDrop = localHarness.appliedModes.length;
    await assert.rejects(
      () => droppedClient.setSessionPermissionMode(localId, 'full-access'),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'permission_conflict',
    );
    await assert.rejects(
      () => droppedClient.setSessionPermissionMode(remoteId, 'full-access'),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'permission_conflict',
    );
    assert.equal(localHarness.appliedModes.length, localBeforeDrop);
    assert.equal(remoteSetPermRpcCount, rpcBeforeDrop);
    assert.equal(remoteHarness.getCurrentMode(), 'read-only');
  },
);

test(
  'R4-5: FederatedService + PostgresStorage with strict max:1 pool executes concurrent remote permission switches without self-deadlock while enforcing beforeApply',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-r4-5-'));
    const hubDir = join(root, 'hub');
    const nodeDir = join(root, 'node');
    for (const dir of [hubDir, nodeDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    }
    const pg = await startEmbeddedPostgres();

    const rawPool = new Pool({
      connectionString: pg.connectionString,
      max: 1,
      connectionTimeoutMillis: 2_000,
    });
    rawPool.on('error', () => undefined);
    const strict = wrapStrictSingleConnectionPool(rawPool);
    const storage = createPostgresHubStorage({
      stateDir: hubDir,
      pool: strict.pool,
      closePoolOnClose: true,
      schema: 'pier_r4_5_single_pool',
    });
    await storage.init();

    const hub = new DeviceHub(storage.devices);
    const hubService = new FederatedService([], () => true, hub, storage.journal);
    const hubServer = buildServer({
      service: hubService,
      journal: storage.journal,
      hub,
    });
    const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });

    let pauseFirstRemoteApply = false;
    let firstRemoteEntered!: () => void;
    const firstRemoteEnteredPromise = new Promise<void>((resolve) => {
      firstRemoteEntered = resolve;
    });
    let releaseFirstRemote!: () => void;
    const firstRemoteGate = new Promise<void>((resolve) => {
      releaseFirstRemote = resolve;
    });

    const remoteHarness = makePermissionAdapter(nodeDir, 'r4-5-remote', {
      onSetPermissionMode: async (mode) => {
        if (pauseFirstRemoteApply && mode === 'auto-review') {
          pauseFirstRemoteApply = false;
          firstRemoteEntered();
          await firstRemoteGate;
        }
      },
    });
    const nodeJournal = new SendJournal(nodeDir);
    const nodeStore = new DevicesStore(nodeDir, 'NodeR45');
    const nodeHub = new DeviceHub(nodeStore);
    const nodeService = new FederatedService(
      [{ adapter: remoteHarness.adapter, source: join(nodeDir, 'src-codex') }],
      () => true,
      nodeHub,
      nodeJournal,
    );
    const nodeClient = new DeviceNode(nodeStore, nodeService, nodeJournal);
    const nodeServer = buildServer({
      service: nodeService,
      journal: nodeJournal,
      hub: nodeHub,
      node: nodeClient,
    });
    const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
    await nodeClient.start();

    t.after(async () => {
      releaseFirstRemote();
      strict.setStrictGuard(false);
      await nodeClient.close();
      await nodeServer.close();
      await hubServer.close();
      nodeJournal.close();
      nodeStore.close();
      await storage.close();
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    const hubClient = new PierClient({ baseUrl: hubUrl, token: storage.journal.token });
    const nodeApi = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });
    const { link } = await hubClient.deviceInvitation(hubUrl);
    await nodeApi.joinDevice(link);
    await waitFor(() => hub.online(nodeStore.id), 'node paired to PG hub');
    await waitFor(
      async () => (await hubClient.list()).sessions.some((s) => s.nativeId === 'r4-5-remote'),
      'remote session listed on PG hub',
    );
    const remoteId = (await hubClient.list()).sessions.find(
      (s) => s.nativeId === 'r4-5-remote',
    )!.id;

    // Enable strict guard: ANY nested pool.query() while the single PG client is checked out throws immediately!
    strict.setStrictGuard(true);

    // Execute overlapping concurrent remote permission switches over the single-connection PG pool:
    // Req 1 holds the sole PG connection across the remote RPC while Req 2 arrives concurrently.
    pauseFirstRemoteApply = true;
    const req1 = hubClient.setSessionPermissionMode(remoteId, 'auto-review');
    await firstRemoteEnteredPromise;
    const req2 = hubClient.setSessionPermissionMode(remoteId, 'read-only');
    await delay(80);
    releaseFirstRemote();
    const [first, second] = await Promise.all([req1, req2]);
    assert.equal(first.permissionMode, 'auto-review');
    assert.equal(second.permissionMode, 'read-only');

    const stats = strict.stats();
    assert.equal(stats.maxConcurrentCheckouts, 1, 'pool max:1 must never check out >1 client');
    assert.equal(
      stats.poolQueriesWhileCheckedOut,
      0,
      'PostgresDevicesStorage.get inside withSessionPermissionLock MUST reuse active tx executor (0 nested pool.query calls)',
    );
    assert.deepEqual(remoteHarness.appliedModes, ['auto-review', 'read-only']);
    assert.equal(remoteHarness.getCurrentMode(), 'read-only');
    assert.deepEqual(await storage.journal.sessionPermissionPreference(remoteId), {
      mode: 'read-only',
      revision: 2,
    });

    // Stale expectedRevision on remote session over max:1 pool rejects 409 before touching remote RPC
    const staleRes = await fetch(
      `${hubUrl}/api/sessions/${encodeURIComponent(remoteId)}/permission-mode`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${storage.journal.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'full-access', expectedRevision: 1 }),
      },
    );
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as { error?: { code?: string } };
    assert.equal(staleBody.error?.code, 'permission_conflict');
    assert.deepEqual(remoteHarness.appliedModes, ['auto-review', 'read-only']);
    assert.equal(strict.stats().poolQueriesWhileCheckedOut, 0);
  },
);

test(
  'R4-6: Mixed legacy Hub (15s perm-lock lease row) and new Hub (pg_advisory_xact_lock) isolate bidirectionally with zero deadlock, zero split-brain, 409 timeout, and expired lease cleanup',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-r4-6-'));
    const pg = await startEmbeddedPostgres();

    const schema = 'pier_r4_6_mixed_hub';
    const tables = postgresTables(schema);
    const newHubStorage = createPostgresHubStorage({
      stateDir: join(root, 'new-hub'),
      connectionString: pg.connectionString,
      schema,
      max: 2,
    });
    await newHubStorage.init();
    const legacyPool = new Pool({ connectionString: pg.connectionString, max: 4 });
    legacyPool.on('error', () => undefined);
    t.after(async () => {
      await legacyPool.end();
      await newHubStorage.close();
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    const sessionId = 'codex.111111111111111111111111.mixed-hub-s1';
    const settingKey = `perm-lock:${sessionId}`;
    const permAdvisoryKey = advisoryLockKey(
      'ai-pier:session-permission',
      `${schema}\0${sessionId}`,
    );
    const writeAdvisoryKey = advisoryLockKey(
      'ai-pier:session-permission-write',
      `${schema}\0${sessionId}`,
    );

    // Exact legacy Hub (dd4ce425) lock/renew/write/release helpers on an independent PG pool
    const runLegacyTx = async <T>(
      fn: (client: import('pg').PoolClient) => Promise<T>,
    ): Promise<T> => {
      const client = await legacyPool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    };

    const legacyAcquireLease = (owner: string, leaseMs = 15_000) =>
      runLegacyTx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [permAdvisoryKey]);
        const now = Date.now();
        await client.query(
          `INSERT INTO ${tables.journalSettings} (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [settingKey, JSON.stringify({ owner, expiresAt: now + leaseMs })],
        );
      });

    const legacyRenewLease = (owner: string, leaseMs = 15_000) =>
      runLegacyTx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [permAdvisoryKey]);
        const res = await client.query<{ value: string }>(
          `SELECT value FROM ${tables.journalSettings} WHERE key = $1 FOR UPDATE`,
          [settingKey],
        );
        const parsed = res.rows[0]?.value
          ? (JSON.parse(res.rows[0].value) as { owner: string })
          : undefined;
        assert.equal(parsed?.owner, owner);
        await client.query(`UPDATE ${tables.journalSettings} SET value = $2 WHERE key = $1`, [
          settingKey,
          JSON.stringify({ owner, expiresAt: Date.now() + leaseMs }),
        ]);
      });

    const legacyRememberPermission = (mode: string) =>
      runLegacyTx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [writeAdvisoryKey]);
        const cur = await client.query<{ revision: number }>(
          `SELECT revision FROM ${tables.sessionPermissions} WHERE session_id = $1 FOR UPDATE`,
          [sessionId],
        );
        const nextRev = cur.rows[0] ? Number(cur.rows[0].revision) + 1 : 1;
        const now = new Date().toISOString();
        if (cur.rows[0]) {
          await client.query(
            `UPDATE ${tables.sessionPermissions} SET permission_mode = $2, updated_at = $3, revision = $4 WHERE session_id = $1`,
            [sessionId, mode, now, nextRev],
          );
        } else {
          await client.query(
            `INSERT INTO ${tables.sessionPermissions} (session_id, permission_mode, updated_at, revision) VALUES ($1, $2, $3, 1)`,
            [sessionId, mode, now],
          );
        }
      });

    const legacyReleaseLease = (owner: string) =>
      runLegacyTx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [permAdvisoryKey]);
        const res = await client.query<{ value: string }>(
          `SELECT value FROM ${tables.journalSettings} WHERE key = $1 FOR UPDATE`,
          [settingKey],
        );
        const parsed = res.rows[0]?.value
          ? (JSON.parse(res.rows[0].value) as { owner: string })
          : undefined;
        assert.equal(parsed?.owner, owner);
        await client.query(`DELETE FROM ${tables.journalSettings} WHERE key = $1`, [settingKey]);
      });

    // 1. Old Hub first -> holds unexpired perm-lock:<id>. New Hub waits outside tx (releasing advisory lock!)
    //    so Old Hub can renew, write, and release without deadlocking; then New Hub enters and sees rev=1.
    const legacyOwner = randomUUID();
    await legacyAcquireLease(legacyOwner, 15_000);

    let newHubEntered = false;
    let newHubObservedRev = -1;
    const newHubSwitch = newHubStorage.journal.withSessionPermissionLock!(
      sessionId,
      async (ctx) => {
        newHubEntered = true;
        await ctx.assertLockHeld();
        const pref = await newHubStorage.journal.sessionPermissionPreference(sessionId);
        newHubObservedRev = pref.revision;
        const ok = await newHubStorage.journal.rememberSessionPermissionMode(
          sessionId,
          'read-only',
          {
            expectedRevision: pref.revision,
          },
        );
        assert.equal(ok, true);
        return 'new-hub-done';
      },
      { waitTimeoutMs: 5_000 },
    );

    await delay(100);
    assert.equal(
      newHubEntered,
      false,
      'New Hub MUST yield while legacy Hub holds an unexpired perm-lock:<id> lease',
    );

    // While New Hub is polling, legacy Hub MUST be able to renew, write, and release with ZERO deadlock!
    await legacyRenewLease(legacyOwner, 15_000);
    assert.equal(newHubEntered, false);
    await legacyRememberPermission('full-access');
    assert.equal(newHubEntered, false);
    await legacyReleaseLease(legacyOwner);

    assert.equal(await newHubSwitch, 'new-hub-done');
    assert.equal(newHubEntered, true);
    assert.equal(newHubObservedRev, 1, 'New Hub must observe legacy Hub committed revision 1');
    assert.deepEqual(await newHubStorage.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 2,
    });

    // 2. Timeout (409 permission_conflict) for withSessionPermissionLock AND standalone direct writers
    const blockingOwner = randomUUID();
    await legacyAcquireLease(blockingOwner, 15_000);

    let timedOutBodyCalls = 0;
    await assert.rejects(
      () =>
        newHubStorage.journal.withSessionPermissionLock!(
          sessionId,
          async () => {
            timedOutBodyCalls += 1;
          },
          { waitTimeoutMs: 120 },
        ),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    assert.equal(timedOutBodyCalls, 0);

    await assert.rejects(
      () =>
        newHubStorage.journal.rememberSessionPermissionMode(sessionId, 'full-access', {
          waitTimeoutMs: 120,
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    await assert.rejects(
      () =>
        newHubStorage.journal.lockSessionPermissionMode(sessionId, 'read-only', {
          waitTimeoutMs: 120,
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_conflict' && err.status === 409,
    );
    assert.deepEqual(await newHubStorage.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 2,
    });
    assert.equal(await newHubStorage.journal.sessionPermissionLock(sessionId), undefined);

    // Direct writers proceed cleanly once legacy Hub releases its lease
    const directWrite = newHubStorage.journal.rememberSessionPermissionMode(sessionId, 'ask-user', {
      waitTimeoutMs: 5_000,
    });
    await delay(60);
    await legacyReleaseLease(blockingOwner);
    assert.equal(await directWrite, true);
    assert.deepEqual(await newHubStorage.journal.sessionPermissionPreference(sessionId), {
      mode: 'ask-user',
      revision: 3,
    });

    // 3. Expired legacy perm-lock:<id> row is automatically cleaned up inside New Hub's transaction
    await legacyPool.query(
      `INSERT INTO ${tables.journalSettings} (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [settingKey, JSON.stringify({ owner: 'crashed-legacy-hub', expiresAt: Date.now() - 5_000 })],
    );
    await newHubStorage.journal.withSessionPermissionLock!(
      sessionId,
      async () => {
        const ok = await newHubStorage.journal.rememberSessionPermissionMode(
          sessionId,
          'auto-review',
          {
            expectedRevision: 3,
          },
        );
        assert.equal(ok, true);
      },
      { waitTimeoutMs: 2_000 },
    );
    const remainingLease = await legacyPool.query<{ key: string }>(
      `SELECT key FROM ${tables.journalSettings} WHERE key = $1`,
      [settingKey],
    );
    assert.deepEqual(remainingLease.rows, [], 'Expired legacy perm-lock:<id> row must be deleted');
    assert.deepEqual(await newHubStorage.journal.sessionPermissionPreference(sessionId), {
      mode: 'auto-review',
      revision: 4,
    });

    // 4. Bidirectional check: New Hub first -> Old Hub blocks on BOTH session-permission and
    //    session-permission-write advisory locks until New Hub commits!
    // Pre-warm two connections in legacyPool before entering New Hub's open BEGIN transaction,
    // because embedded PGLiteSocketServer defers brand-new TCP handshakes while a transaction is open.
    const [warmA, warmB] = await Promise.all([legacyPool.connect(), legacyPool.connect()]);
    warmA.release();
    warmB.release();

    let newEnteredBidirectional!: () => void;
    const newEnteredPromise = new Promise<void>((resolve) => {
      newEnteredBidirectional = resolve;
    });
    let releaseNewHub!: () => void;
    const newHubGate = new Promise<void>((resolve) => {
      releaseNewHub = resolve;
    });

    const newHubFirst = newHubStorage.journal.withSessionPermissionLock!(sessionId, async () => {
      newEnteredBidirectional();
      await newHubGate;
      await newHubStorage.journal.rememberSessionPermissionMode(sessionId, 'read-only', {
        expectedRevision: 4,
      });
    });
    await newEnteredPromise;

    let legacyAcquiredAfterNew = false;
    const legacySecondOwner = randomUUID();
    const legacySecondAcquire = legacyAcquireLease(legacySecondOwner, 15_000).then(() => {
      legacyAcquiredAfterNew = true;
    });
    let legacyWroteAfterNew = false;
    const legacyDirectWrite = legacyRememberPermission('full-access').then(() => {
      legacyWroteAfterNew = true;
    });

    await delay(120);
    assert.equal(
      legacyAcquiredAfterNew,
      false,
      'Old Hub acquire MUST block on ai-pier:session-permission while New Hub holds tx lock',
    );
    assert.equal(
      legacyWroteAfterNew,
      false,
      'Old Hub rememberPermission MUST block on ai-pier:session-permission-write while New Hub holds tx lock',
    );

    releaseNewHub();
    await Promise.all([newHubFirst, legacySecondAcquire, legacyDirectWrite]);
    await legacyReleaseLease(legacySecondOwner);
    assert.equal(legacyAcquiredAfterNew, true);
    assert.equal(legacyWroteAfterNew, true);
    assert.deepEqual(await newHubStorage.journal.sessionPermissionPreference(sessionId), {
      mode: 'full-access',
      revision: 6,
    });
  },
);
