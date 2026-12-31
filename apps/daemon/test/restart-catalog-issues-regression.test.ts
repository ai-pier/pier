import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Adapter, type NativeSession, type Session } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { resolveLiveCatalogIssues } from '../src/catalog-live-issues.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { NativeObserver } from '../src/observer.ts';
import { ProviderStore } from '../src/provider-store.ts';
import { RuntimeBrokerClient } from '../src/runtime-broker-client.ts';
import {
  BROKER_DETACHED_MESSAGE,
  BrokerDetachedError,
  BrokerPeer,
  type BrokerAttachment,
} from '../src/runtime-broker-protocol.ts';
import { buildServer } from '../src/server.ts';
import { SessionDirectory } from '../src/session-directory.ts';
import { ShutdownPhases } from '../src/shutdown-phases.ts';
import {
  isDaemonRestartSourceIssue,
  isTransientBrokerConnectionIssue,
  reconcileSourceHealth,
} from '../src/storage/observation/source-health.ts';
import { postgresEventTables } from '../src/storage/postgres-events-schema.ts';
import { PostgresEventStorage } from '../src/storage/postgres-events.ts';
import type { PgRunner } from '../src/storage/postgres.ts';
import { asEventStorage, asJournalStorage } from '../src/storage/sqlite.ts';
import type { SqlExecutor } from '../src/storage/types.ts';

function makePgliteRunner(pglite: PGlite): PgRunner {
  const exec: SqlExecutor = {
    async query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await pglite.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    query: exec.query,
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return pglite.transaction(async (tx) =>
        fn({
          async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
            const res = await tx.query<R>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      return true;
    },
    async close() {},
  };
}

function makeNativeSession(nativeId: string): NativeSession {
  return {
    nativeId,
    title: `Session ${nativeId}`,
    cwd: '/workspace',
    updatedAt: '2026-12-31T17:00:00.000Z',
    activity: { state: 'idle' },
  };
}

function makeSession(agent: string, id: string): Session {
  return {
    id: `${agent}.src.${id}`,
    nativeId: id,
    agent,
    title: `Session ${id}`,
    cwd: '/workspace',
    updatedAt: '2026-12-31T17:00:00.000Z',
    activity: { state: 'idle' },
  };
}

function captureLogger() {
  const entries: Array<{ level: string; fields: Record<string, unknown>; msg: string }> = [];
  const push = (level: string) => (fields: Record<string, unknown>, msg: string) => {
    entries.push({ level, fields, msg });
  };
  return {
    entries,
    logger: {
      debug: push('debug'),
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
    } as unknown as ConstructorParameters<typeof NativeObserver>[2],
  };
}

test('graceful shutdown BrokerDetachedError never logs source_unavailable or poisons catalog_issues / source_health', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-restart-shutdown-'));
  const store = new EventStore(dir);
  let shuttingDown = false;
  let triggerDetachError = false;

  const agents = ['agy', 'claude', 'codex', 'gemini', 'opencode'] as const;
  const bindings = agents.map((agent) => ({
    source: `/${agent}`,
    adapter: {
      agent,
      async list() {
        if (triggerDetachError) {
          throw new BrokerDetachedError();
        }
        return [makeNativeSession(`${agent}-1`)];
      },
    } as unknown as Adapter,
  }));

  const service = new PierService(bindings, () => true);
  const { entries, logger } = captureLogger();
  const observer = new NativeObserver(store, service, logger, 60_000, {
    isShuttingDown: () => shuttingDown,
  });

  t.after(async () => {
    await observer.close();
    await service.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const publish = () =>
    (
      observer as unknown as {
        publishCatalog: (work: {
          requested: number;
          completed: number;
          reconciledAt: number;
        }) => Promise<ReadonlySet<string>>;
      }
    ).publishCatalog({ requested: 1, completed: 0, reconciledAt: 0 });

  // 1. Initial healthy scan persists all 5 sources cleanly.
  await publish();
  assert.equal(store.catalogAfter(0)?.list.sessions.length, 5);
  assert.deepEqual(store.catalogAfter(0)?.list.issues, []);

  // 2. Simulate daemon graceful shutdown racing with in-flight broker detach across all 5 sources.
  shuttingDown = true;
  triggerDetachError = true;
  await publish();

  const warnLogs = entries.filter(
    (e) => e.level === 'warn' && e.msg === 'pier.events.source_unavailable',
  );
  assert.equal(warnLogs.length, 0, 'shutdown detach must never emit source_unavailable warns');
  assert.deepEqual(store.catalogAfter(0)?.list.issues, []);
  assert.equal(store.catalogAfter(0)?.list.sessions.length, 5, 'existing sessions stay intact');
  assert.ok(
    store.sourceHealth().every((rec) => rec.status === 'healthy'),
    'source_health must stay healthy during shutdown',
  );

  // 3. Even outside explicit shutdown flag, daemon_restarting / service_restarting / BrokerDetachedError
  //    must never pollute source_health, catalog_issues, or live issues, and must not prune sessions.
  shuttingDown = false;
  await publish();
  assert.equal(
    entries.filter((e) => e.level === 'warn' && e.msg === 'pier.events.source_unavailable').length,
    0,
  );
  assert.deepEqual(store.catalogAfter(0)?.list.issues, []);
  assert.equal(store.catalogAfter(0)?.list.sessions.length, 5);
  assert.deepEqual(await resolveLiveCatalogIssues(service, store), []);
});

test('SQLite + PostgreSQL symmetry: persisted legacy restart pollution clears immediately on startup while preserving real source failures', async (t) => {
  const pollutedIssues = [
    { agent: 'agy', code: 'delivery_unknown', message: BROKER_DETACHED_MESSAGE },
    { agent: 'claude', code: 'delivery_unknown', message: BROKER_DETACHED_MESSAGE },
    { agent: 'codex', code: 'daemon_restarting', message: '服务正在重启' },
    { agent: 'gemini', code: 'service_restarting', message: '服务正在重启' },
    {
      agent: 'opencode',
      code: 'delivery_unknown',
      message: '运行时托管连接已中断，请核对原会话。',
    },
    {
      agent: 'optional',
      code: 'cli_not_installed',
      message: '未安装 CLI',
      severity: 'warning' as const,
    },
    { agent: 'broken', code: 'source_timeout', message: '目录枚举超时' },
  ];

  // --- SQLite ---
  const dir = await mkdtemp(join(tmpdir(), 'pier-restart-clear-sqlite-'));
  const sqliteStore = new EventStore(dir);
  t.after(async () => {
    sqliteStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Seed legacy pre-fix polluted state directly into SQLite (as an older v0.16.54 daemon wrote on shutdown).
  sqliteStore.catalog(
    {
      sessions: [makeSession('agy', '1'), makeSession('codex', '2')],
      issues: [
        {
          agent: 'opencode',
          code: 'delivery_unknown',
          message: '运行时托管连接已中断，请核对原会话。',
        },
        {
          agent: 'optional',
          code: 'cli_not_installed',
          message: '未安装 CLI',
          severity: 'warning',
        },
        { agent: 'broken', code: 'source_timeout', message: '目录枚举超时' },
      ],
    },
    () => true,
    ['agy', 'claude', 'codex', 'gemini', 'opencode', 'optional', 'broken'],
    { mode: 'reconcile', request: 1 },
  );
  // Inject raw pre-fix degraded rows simulating v0.16.54 shutdown persistence.
  const rawSqliteDb = (sqliteStore as unknown as { db: import('node:sqlite').DatabaseSync }).db;
  const nowIso = '2026-12-31T17:06:23.865Z';
  for (const issue of pollutedIssues.slice(0, 4)) {
    rawSqliteDb
      .prepare(
        `INSERT OR REPLACE INTO source_health (
           workspace_id, device_id, source_key, status, category, severity,
           published_code, published_message, last_error_code, last_error_message,
           failure_count, consecutive_failures, consecutive_successes,
           last_scan_seq, state_version, first_failed_at, last_failed_at,
           last_succeeded_at, updated_at
         ) VALUES ('local', 'local', ?, 'degraded', 'transient', 'error', ?, ?, ?, ?, 1, 1, 0, 1, 2, ?, ?, NULL, ?)`,
      )
      .run(
        issue.agent,
        issue.code,
        issue.message,
        issue.code,
        issue.message,
        nowIso,
        nowIso,
        nowIso,
      );
  }
  rawSqliteDb
    .prepare("INSERT OR REPLACE INTO event_settings VALUES ('catalog_issues', ?)")
    .run(JSON.stringify(pollutedIssues));

  // Even BEFORE startup cleanup completes, SessionDirectory read boundary suppresses restart issues.
  const dummyService = new PierService([], () => true);
  const directory = new SessionDirectory(sqliteStore, dummyService, new AbortController().signal);
  const beforeClear = await directory.local();
  assert.equal(
    beforeClear.list.issues.some((i) => isDaemonRestartSourceIssue(i)),
    false,
    'SessionDirectory must never surface daemon restart issues',
  );
  await dummyService.close();

  // Startup / reconnect cleanup converges all 5 transient restart/disconnect issues immediately.
  const clearedSqlite = sqliteStore.clearTransientRestartIssues();
  assert.equal(clearedSqlite, 5);
  const remainingSqliteIssues = sqliteStore.catalogAfter(0)?.list.issues ?? [];
  assert.deepEqual(
    remainingSqliteIssues.map((i) => [i.agent, i.code]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['broken', 'source_timeout'],
      ['optional', 'cli_not_installed'],
    ],
  );
  for (const agent of ['agy', 'claude', 'codex', 'gemini', 'opencode']) {
    const rec = sqliteStore.sourceHealth().find((r) => r.sourceKey === agent);
    assert.equal(rec?.status, 'healthy', `${agent} must converge to healthy`);
    assert.equal(rec?.publishedCode, '');
  }
  assert.equal(sqliteStore.clearTransientRestartIssues(), 0, 'cleanup must be idempotent');

  // --- PostgreSQL (PGlite) ---
  const pglite = new PGlite();
  await pglite.waitReady;
  const runner = makePgliteRunner(pglite);
  const pgStore = new PostgresEventStorage(runner, postgresEventTables('public'));
  await pgStore.init();
  t.after(async () => {
    await pgStore.close();
    await pglite.close();
  });

  await pgStore.catalog(
    {
      sessions: [makeSession('agy', '1'), makeSession('codex', '2')],
      issues: [
        {
          agent: 'opencode',
          code: 'delivery_unknown',
          message: '运行时托管连接已中断，请核对原会话。',
        },
        {
          agent: 'optional',
          code: 'cli_not_installed',
          message: '未安装 CLI',
          severity: 'warning',
        },
        { agent: 'broken', code: 'source_timeout', message: '目录枚举超时' },
      ],
    },
    () => true,
    ['agy', 'claude', 'codex', 'gemini', 'opencode', 'optional', 'broken'],
    { mode: 'reconcile', request: 1 },
  );
  for (const issue of pollutedIssues.slice(0, 4)) {
    await pglite.query(
      `INSERT INTO public.pier_event_source_health (
         workspace_id, device_id, source_key, status, category, severity,
         published_code, published_message, last_error_code, last_error_message,
         failure_count, consecutive_failures, consecutive_successes,
         last_scan_seq, state_version, first_failed_at, last_failed_at,
         last_succeeded_at, updated_at
       ) VALUES ('local', 'local', $1, 'degraded', 'transient', 'error', $2, $3, $4, $5, 1, 1, 0, 1, 2, $6, $7, NULL, $8)
       ON CONFLICT (workspace_id, device_id, source_key) DO UPDATE SET
         status = EXCLUDED.status, published_code = EXCLUDED.published_code,
         published_message = EXCLUDED.published_message, updated_at = EXCLUDED.updated_at`,
      [issue.agent, issue.code, issue.message, issue.code, issue.message, nowIso, nowIso, nowIso],
    );
  }
  await pglite.query(
    `INSERT INTO public.pier_event_settings (key, value) VALUES ('catalog_issues', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [JSON.stringify(pollutedIssues)],
  );

  const clearedPg = await pgStore.clearTransientRestartIssues();
  assert.equal(clearedPg, 5);
  const remainingPgIssues = (await pgStore.catalogAfter(0))?.list.issues ?? [];
  assert.deepEqual(
    remainingPgIssues.map((i) => [i.agent, i.code]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['broken', 'source_timeout'],
      ['optional', 'cli_not_installed'],
    ],
  );
  assert.equal(await pgStore.clearTransientRestartIssues(), 0, 'PG cleanup must be idempotent');
});

test('reconcileSourceHealth recovers transient delivery_unknown on first clean scan while keeping 2-scan hysteresis for real errors', () => {
  const step1 = reconcileSourceHealth(new Map(), {
    agents: ['codex', 'claude'],
    issues: [
      { agent: 'codex', code: 'delivery_unknown', message: '运行时托管连接已中断，请核对原会话。' },
      { agent: 'claude', code: 'source_timeout', message: '超时' },
    ],
    completeScan: true,
    scanSeq: 1,
    nowIso: '2026-12-31T17:06:23.000Z',
  });
  const map1 = new Map(step1.nextRecords.map((r) => [r.sourceKey, r]));
  assert.equal(map1.get('codex')?.status, 'degraded');
  assert.equal(map1.get('claude')?.status, 'degraded');

  // First clean scan (even indexed / non-complete): transient broker disconnect recovers immediately;
  // real `source_timeout` retains 2-scan hysteresis.
  const step2 = reconcileSourceHealth(map1, {
    agents: ['codex', 'claude'],
    issues: [],
    completeScan: false,
    scanSeq: 2,
    nowIso: '2026-12-31T17:06:30.000Z',
  });
  const map2 = new Map(step2.nextRecords.map((r) => [r.sourceKey, r]));
  assert.equal(map2.get('codex')?.status, 'healthy');
  assert.equal(map2.get('claude')?.status, 'degraded');

  // Restart classification helper accuracy check
  assert.equal(
    isDaemonRestartSourceIssue({ code: 'delivery_unknown', message: BROKER_DETACHED_MESSAGE }),
    true,
  );
  assert.equal(
    isDaemonRestartSourceIssue({
      code: 'delivery_unknown',
      message: '运行时托管连接已中断，请核对原会话。',
    }),
    false,
  );
  assert.equal(
    isTransientBrokerConnectionIssue({
      code: 'delivery_unknown',
      message: '运行时托管连接已中断，请核对原会话。',
    }),
    true,
  );
});

test('new daemon boot onReady + RuntimeBrokerClient handshake clears persisted restart issues automatically', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-restart-boot-'));
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const providers = new ProviderStore(dir, {});

  // Persist a pre-upgrade transient disconnect error as if the previous daemon died mid-scan.
  events.catalog(
    {
      sessions: [makeSession('codex', 's1')],
      issues: [
        {
          agent: 'codex',
          code: 'delivery_unknown',
          message: '运行时托管连接已中断，请核对原会话。',
        },
      ],
    },
    () => true,
    ['codex'],
    { mode: 'reconcile', request: 1 },
  );
  assert.equal(events.catalogAfter(0)?.list.issues.length, 1);

  // Start a minimal fake broker and verify RuntimeBrokerClient.attach() clears persisted transient issues.
  const server = createServer();
  const brokerPeers: BrokerPeer[] = [];
  server.on('connection', (sock) => {
    const peer = new BrokerPeer(sock, async (msg) => {
      if (msg.method === 'broker.attach') {
        const attachment: BrokerAttachment = {
          epoch: 'epoch-fresh',
          brokerVersion: '0.16.55',
          bindings: [],
          bindingMutations: [],
          activeOperations: [],
          settledOperations: [],
          replayEvents: [],
          reloadRecommended: false,
          pendingUpgrade: false,
        };
        return attachment;
      }
      if (msg.method === 'broker.ack') return { ok: true };
      return {};
    });
    brokerPeers.push(peer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const connectSock = (): Promise<Socket> =>
    new Promise((resolve, reject) => {
      const sock = connect({ host: '127.0.0.1', port });
      sock.once('connect', () => resolve(sock));
      sock.once('error', reject);
    });

  const sock = await connectSock();
  const brokerClient = new RuntimeBrokerClient(sock, {
    stateDir: dir,
    hostVersion: '0.16.55',
    journal: asJournalStorage(journal),
    events: asEventStorage(events),
    providers,
    servers: () => ({}),
    relaunch: connectSock,
  });

  t.after(async () => {
    await brokerClient.detachForShutdown();
    for (const p of brokerPeers) p.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    events.close();
    journal.close();
    await providers.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(await brokerClient.attach(false), true);
  // Wait one microtask for async clearPersistedTransientIssues triggered on attach.
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(
    events.catalogAfter(0)?.list.issues,
    [],
    'broker attach handshake must clear persisted transient disconnect issues',
  );

  const service = new PierService(
    [
      {
        source: '/codex',
        adapter: {
          agent: 'codex',
          async list() {
            return [makeNativeSession('s1')];
          },
        } as unknown as Adapter,
      },
    ],
    () => true,
  );
  const initialList = await service.list();
  assert.equal(initialList.sessions.length, 1);

  // Re-pollute with the service's real session ID and verify fresh buildServer() onReady clears it!
  events.catalog(
    {
      sessions: initialList.sessions,
      issues: [
        {
          agent: 'codex',
          code: 'delivery_unknown',
          message: '运行时托管连接已中断，请核对原会话。',
        },
      ],
    },
    () => true,
    ['codex'],
    { mode: 'reconcile', request: 2 },
  );
  const phases = new ShutdownPhases();
  const app = buildServer({
    service,
    journal,
    events,
    shutdownPhases: phases,
    runtimeBroker: brokerClient.control(),
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    await service.close();
  });

  const res = await app.inject({
    method: 'GET',
    url: '/api/sessions',
    headers: { authorization: `Bearer ${journal.token}` },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json<{ issues: unknown[]; sessions: Array<{ activity: { state: string } }> }>();
  assert.deepEqual(body.issues, [], 'fresh daemon startup must serve zero stale restart issues');
  assert.equal(body.sessions[0]?.activity.state, 'idle');

  // Simulate an unexpected broker disconnect + reconnect: persisted transient disconnect issues clear automatically.
  events.catalog(
    {
      sessions: initialList.sessions,
      issues: [
        {
          agent: 'codex',
          code: 'delivery_unknown',
          message: '运行时托管连接已中断，请核对原会话。',
        },
      ],
    },
    () => true,
    ['codex'],
    { mode: 'reconcile', request: 3 },
  );
  assert.equal(events.catalogAfter(0)?.list.issues.length, 1);
  for (const peer of brokerPeers) peer.disconnect();
  for (let i = 0; i < 40; i += 1) {
    if ((events.catalogAfter(0)?.list.issues.length ?? 1) === 0) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.deepEqual(
    events.catalogAfter(0)?.list.issues,
    [],
    'broker reconnect handshake must clear persisted transient disconnect issues',
  );
});
